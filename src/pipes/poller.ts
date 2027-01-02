// Deterministic background poller and webhook ingress for DB-configured `ingestion_pipes`.
//
// Runs with zero LLM calls:
//   1. Claims one due enabled non-webhook pipe via `FOR UPDATE SKIP LOCKED`
//   2. Dispatches to its registered `PipeClient` (`syndication` | `json_api` | `search_query`)
//   3. Applies per-pipe ingest guards (maxAgeDays, regex pre-filter, maxItemsPerPoll)
//   4. Enqueues surviving items into `ingestion_queue` (`source_kind = 'pipe'`)
//   5. Advances watermarks (`etag`, `lastModified`, `cursor`, `nextPollAt`) ONLY after enqueue commits
//   6. Emits a VictoriaLogs warning when an enabled pipe exceeds `expectedCadenceDays`
import { and, asc, eq, lte, ne, sql } from "drizzle-orm";
import { log } from "../core/logger";
import type { Db } from "../db";
import * as s from "../db/schema";
import { enqueueIngestionItems } from "../ingestion/enqueue";
import type { PipeIngestPayload } from "../ingestion/adapters/pipe";
import { getPipeClient } from "./clients/registry";
import { SearchQueryBudgetExceededError } from "./clients/searchQuery";
import { normalizeWebhookPayload, verifyWebhookSignature } from "./clients/webhook";
import { applyIngestGuards, isPipeStale } from "./guards";
import { PipeHttpError } from "./transport";
import {
  DEFAULT_PIPE_GUARDS,
  minPollIntervalFor,
  parsePipeConfig,
  pipeIngestGuardsSchema,
  type NormalizedPipeItem,
  type WebhookConfig,
} from "./types";

const pipeLog = log.child("pipes");

const LEASE_MS = 120_000;
const MAX_BACKOFF_MS = 24 * 3600_000;
const AUTO_PAUSE_PERMANENT_FAILURES = 10;

function sanitizeError(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  const firstLine = raw.split(/\r?\n/)[0] ?? raw;
  return firstLine.trim().slice(0, 200) || "unknown error";
}

function toIngestPayloads(
  pipe: s.IngestionPipeRow,
  items: readonly NormalizedPipeItem[],
  fetchedAt: Date,
): PipeIngestPayload[] {
  const fetchedIso = fetchedAt.toISOString();
  return items.map((item) => ({
    pipeId: pipe.id,
    pipeSlug: pipe.slug,
    pipeTopic: pipe.topic,
    dedupKey: item.dedupKey,
    guid: item.guid,
    canonicalUrl: item.canonicalUrl,
    contentHash: item.contentHash,
    title: item.title,
    url: item.url,
    author: item.author,
    summary: item.summary,
    bodyText: item.bodyText,
    rawMeta: item.rawMeta,
    publishedAt: item.publishedAt ? item.publishedAt.toISOString() : null,
    fetchedAt: fetchedIso,
    retentionDays: pipe.retentionDays,
  }));
}

export interface PollOutcome {
  slug: string;
  kind: s.IngestionPipeRow["kind"];
  status: "not_modified" | "ok" | "budget_capped" | "error";
  fetched: number;
  enqueued: number;
  deduplicated: number;
  droppedTooOld: number;
  droppedByFilter: number;
  droppedByCap: number;
  error?: string;
}

async function runClaimedPipe(
  db: Db,
  pipe: s.IngestionPipeRow,
  options: { now?: Date; signal?: AbortSignal; fetcher?: typeof fetch } = {},
): Promise<PollOutcome> {
  const now = options.now ?? new Date();
  const pollIntervalSecs = Math.max(pipe.pollIntervalSecs, minPollIntervalFor(pipe.kind));
  const guards = pipeIngestGuardsSchema.safeParse(pipe.guards).success
    ? pipeIngestGuardsSchema.parse(pipe.guards)
    : DEFAULT_PIPE_GUARDS;

  try {
    const config = parsePipeConfig(pipe.kind, pipe.config);
    const client = getPipeClient(pipe.kind);
    const result = await client.fetch({
      pipeId: pipe.id,
      slug: pipe.slug,
      config,
      etag: pipe.etag,
      lastModified: pipe.lastModified,
      cursor: pipe.cursor,
      now,
      signal: options.signal,
      fetcher: options.fetcher,
    });

    if (result.notModified) {
      const nextPollAt = new Date(now.getTime() + pollIntervalSecs * 1000);
      await db
        .update(s.ingestionPipes)
        .set({
          status: "ok",
          consecutiveFailures: 0,
          lastError: null,
          lastFetchedAt: now,
          nextPollAt,
          leaseUntil: new Date(0),
          etag: result.etag ?? pipe.etag,
          lastModified: result.lastModified ?? pipe.lastModified,
          updatedAt: now,
        })
        .where(eq(s.ingestionPipes.id, pipe.id));

      if (isPipeStale({ enabled: pipe.enabled, lastNewItemAt: pipe.lastNewItemAt, createdAt: pipe.createdAt, guards }, now)) {
        pipeLog.warn(`Pipe "${pipe.slug}" has not produced a new item within expectedCadenceDays`, {
          pipe: pipe.slug,
          topic: pipe.topic,
          expected_cadence_days: guards.expectedCadenceDays,
        });
      }

      return {
        slug: pipe.slug,
        kind: pipe.kind,
        status: "not_modified",
        fetched: 0,
        enqueued: 0,
        deduplicated: 0,
        droppedTooOld: 0,
        droppedByFilter: 0,
        droppedByCap: 0,
      };
    }

    const guarded = applyIngestGuards(result.items, guards, now);
    const payloads = toIngestPayloads(pipe, guarded.kept, now);
    const batch = await enqueueIngestionItems("pipe", payloads, db, { now });

    // Advance watermarks ONLY after enqueueIngestionItems commits cleanly.
    const nextPollAt = new Date(now.getTime() + pollIntervalSecs * 1000);
    const gotNew = batch.enqueued + batch.exempt + batch.updated > 0;
    const lastNewItemAt = gotNew ? now : pipe.lastNewItemAt;

    await db
      .update(s.ingestionPipes)
      .set({
        status: "ok",
        consecutiveFailures: 0,
        lastError: null,
        lastFetchedAt: now,
        lastNewItemAt,
        nextPollAt,
        leaseUntil: new Date(0),
        etag: result.etag !== undefined ? result.etag : pipe.etag,
        lastModified: result.lastModified !== undefined ? result.lastModified : pipe.lastModified,
        cursor: result.cursor !== undefined ? result.cursor : pipe.cursor,
        updatedAt: now,
      })
      .where(eq(s.ingestionPipes.id, pipe.id));

    if (
      !gotNew &&
      isPipeStale({ enabled: pipe.enabled, lastNewItemAt, createdAt: pipe.createdAt, guards }, now)
    ) {
      pipeLog.warn(`Pipe "${pipe.slug}" has not produced a new item within expectedCadenceDays`, {
        pipe: pipe.slug,
        topic: pipe.topic,
        expected_cadence_days: guards.expectedCadenceDays,
      });
    }

    return {
      slug: pipe.slug,
      kind: pipe.kind,
      status: "ok",
      fetched: result.items.length,
      enqueued: batch.enqueued + batch.exempt + batch.updated,
      deduplicated: batch.deduplicated,
      droppedTooOld: guarded.droppedTooOld,
      droppedByFilter: guarded.droppedByFilter,
      droppedByCap: guarded.droppedByCap,
    };
  } catch (error) {
    if (error instanceof SearchQueryBudgetExceededError) {
      // Wait until next UTC midnight + 5 min before retrying a budget-capped search pipe.
      const tomorrow = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1, 0, 5, 0));
      await db
        .update(s.ingestionPipes)
        .set({
          status: "ok",
          lastFetchedAt: now,
          nextPollAt: tomorrow,
          leaseUntil: new Date(0),
          updatedAt: now,
        })
        .where(eq(s.ingestionPipes.id, pipe.id));
      return {
        slug: pipe.slug,
        kind: pipe.kind,
        status: "budget_capped",
        fetched: 0,
        enqueued: 0,
        deduplicated: 0,
        droppedTooOld: 0,
        droppedByFilter: 0,
        droppedByCap: 0,
      };
    }

    const failures = pipe.consecutiveFailures + 1;
    const isPermanent = error instanceof PipeHttpError && error.permanent;
    const shouldAutoPause = isPermanent && failures >= AUTO_PAUSE_PERMANENT_FAILURES;
    const retryAfterMs =
      error instanceof PipeHttpError && error.retryAfterSeconds
        ? error.retryAfterSeconds * 1000
        : null;
    const backoffMs =
      retryAfterMs ??
      Math.min(MAX_BACKOFF_MS, pollIntervalSecs * 1000 * 2 ** Math.min(failures, 6));
    const message = sanitizeError(error);

    await db
      .update(s.ingestionPipes)
      .set({
        status: shouldAutoPause ? "paused" : "error",
        enabled: shouldAutoPause ? false : pipe.enabled,
        consecutiveFailures: failures,
        lastError: message,
        lastFetchedAt: now,
        nextPollAt: new Date(now.getTime() + backoffMs),
        leaseUntil: new Date(0),
        updatedAt: now,
      })
      .where(eq(s.ingestionPipes.id, pipe.id));

    pipeLog.warn(`Pipe "${pipe.slug}" poll failed (${failures} consecutive): ${message}`, {
      pipe: pipe.slug,
      kind: pipe.kind,
      failures,
      auto_paused: shouldAutoPause,
    });

    return {
      slug: pipe.slug,
      kind: pipe.kind,
      status: "error",
      fetched: 0,
      enqueued: 0,
      deduplicated: 0,
      droppedTooOld: 0,
      droppedByFilter: 0,
      droppedByCap: 0,
      error: message,
    };
  }
}

/** Claim and poll one due non-webhook pipe using `FOR UPDATE SKIP LOCKED`. Returns null when none due. */
export async function pollNextDuePipe(
  db: Db,
  options: { now?: Date; signal?: AbortSignal; fetcher?: typeof fetch } = {},
): Promise<PollOutcome | null> {
  const now = options.now ?? new Date();
  const leaseUntil = new Date(now.getTime() + LEASE_MS);

  const claimed = await db.transaction(async (tx) => {
    const [due] = await tx
      .select()
      .from(s.ingestionPipes)
      .where(
        and(
          eq(s.ingestionPipes.enabled, true),
          ne(s.ingestionPipes.kind, "webhook"),
          lte(s.ingestionPipes.nextPollAt, now),
          lte(s.ingestionPipes.leaseUntil, now),
        ),
      )
      .orderBy(asc(s.ingestionPipes.nextPollAt))
      .limit(1)
      .for("update", { skipLocked: true });

    if (!due) return null;
    const [updated] = await tx
      .update(s.ingestionPipes)
      .set({ leaseUntil, updatedAt: now })
      .where(eq(s.ingestionPipes.id, due.id))
      .returning();
    return updated ?? null;
  });

  if (!claimed) return null;
  return runClaimedPipe(db, claimed, options);
}

/** Manually trigger one poll of a specific non-webhook pipe by slug (ignores `nextPollAt`). */
export async function pollPipeBySlug(
  db: Db,
  slug: string,
  options: { now?: Date; signal?: AbortSignal; fetcher?: typeof fetch } = {},
): Promise<PollOutcome> {
  const [pipe] = await db
    .select()
    .from(s.ingestionPipes)
    .where(eq(s.ingestionPipes.slug, slug))
    .limit(1);
  if (!pipe) throw new Error(`No ingestion pipe named "${slug}"`);
  if (pipe.kind === "webhook") {
    throw new Error(`Pipe "${slug}" is a webhook pipe and cannot be polled`);
  }
  return runClaimedPipe(db, pipe, options);
}

/** Authenticate, normalize, guard, and enqueue a push payload for a `webhook` pipe. */
export async function ingestWebhookPayload(
  db: Db,
  slug: string,
  rawBody: string,
  headers: Headers,
  options: { now?: Date; env?: Record<string, string | undefined> } = {},
): Promise<
  | { ok: true; enqueued: number; deduplicated: number; dropped: number }
  | { ok: false; status: number; error: string }
> {
  const now = options.now ?? new Date();
  const [pipe] = await db
    .select()
    .from(s.ingestionPipes)
    .where(eq(s.ingestionPipes.slug, slug))
    .limit(1);
  if (!pipe || pipe.kind !== "webhook") {
    return { ok: false, status: 404, error: "unknown_webhook_pipe" };
  }
  if (!pipe.enabled) {
    return { ok: false, status: 409, error: "pipe_paused" };
  }

  const config = parsePipeConfig("webhook", pipe.config) as WebhookConfig;
  const auth = verifyWebhookSignature(config, rawBody, headers, options.env);
  if (!auth.ok) {
    return { ok: false, status: 401, error: auth.reason };
  }

  let items: NormalizedPipeItem[];
  try {
    items = normalizeWebhookPayload(config, rawBody);
  } catch (error) {
    return { ok: false, status: 400, error: sanitizeError(error) };
  }

  const guards = pipeIngestGuardsSchema.safeParse(pipe.guards).success
    ? pipeIngestGuardsSchema.parse(pipe.guards)
    : DEFAULT_PIPE_GUARDS;
  const guarded = applyIngestGuards(items, guards, now);
  const payloads = toIngestPayloads(pipe, guarded.kept, now);
  const batch = await enqueueIngestionItems("pipe", payloads, db, { now });

  const gotNew = batch.enqueued + batch.exempt + batch.updated > 0;
  await db
    .update(s.ingestionPipes)
    .set({
      status: "ok",
      consecutiveFailures: 0,
      lastError: null,
      lastFetchedAt: now,
      ...(gotNew ? { lastNewItemAt: now } : {}),
      updatedAt: now,
    })
    .where(eq(s.ingestionPipes.id, pipe.id));

  return {
    ok: true,
    enqueued: batch.enqueued + batch.exempt + batch.updated,
    deduplicated: batch.deduplicated,
    dropped: guarded.droppedTooOld + guarded.droppedByFilter + guarded.droppedByCap,
  };
}

/** Count rows in `pipe_items` grouped by `pipe_id`, for the Pipes UI / API. */
export async function countItemsByPipe(db: Db): Promise<Map<string, number>> {
  const rows = await db
    .select({
      pipeId: s.pipeItems.pipeId,
      count: sql<number>`count(*)::int`,
    })
    .from(s.pipeItems)
    .groupBy(s.pipeItems.pipeId);
  return new Map(rows.map((r) => [r.pipeId, Number(r.count)]));
}

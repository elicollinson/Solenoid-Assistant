// Background scanning worker for the ingestion queue.
//
// Runs inside `solenoid-worker`. Before claiming each item, checks the pause
// gate (`checkIngestionGate`): if an external inference hold is active, a
// workflow is running, chat is active, or chat finished less than
// `INGESTION_CHAT_IDLE_MS` (default 5m) ago, scanning yields cleanly and
// resumes automatically once the coast is clear.
//
// Uses `FOR UPDATE SKIP LOCKED` with a 5-minute lease so concurrent workers
// never double-scan an item and a crashed worker's lease recovers on its own.
import type { Screener } from "@elicollinson/solenoid-engine";
import { and, asc, desc, eq, lte, or } from "drizzle-orm";
import { log } from "../core/logger";
import { ulid, type Db } from "../db";
import * as s from "../db/schema";
import { MAX_SCREENED_CHARS } from "../safety/screeningRecord";
import { checkIngestionGate, configuredChatIdleMs } from "./gate";
import { getIngestionAdapter } from "./registry";
import {
  contentHashOf,
  screenableTextOf,
  type GatePauseReason,
  type ScanStepResult,
} from "./types";

const EPOCH = new Date(0);

export const MAX_SCAN_ATTEMPTS = 5;
export const SCAN_LEASE_MS = 5 * 60_000;
export const DEFAULT_INGESTION_POLL_MS = 5_000;
export const DEFAULT_INGESTION_PACE_MS = 250;

function validScore(score: unknown): number | null {
  return typeof score === "number" && Number.isFinite(score) && score >= 0 && score <= 1
    ? score
    : null;
}

function sanitizeError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return (message.split("\n")[0] ?? message).slice(0, 500);
}

function retryDelayMs(attempts: number): number {
  return Math.min(3_600_000, 30_000 * 2 ** Math.max(0, attempts - 1));
}

export interface ProcessOneOptions {
  /** Base prompt-injection screener (without `recordScreening` side-effects). */
  screener: Screener | null | undefined;
  now?: () => Date;
  chatIdleMs?: number;
  maxAttempts?: number;
  leaseMs?: number;
  /** For focused unit tests that want to exercise scanning without gate checks. */
  bypassGate?: boolean;
}

/**
 * Attempt to claim and scan a single queued item.
 *
 * Returns `{ outcome: "paused" | "idle" | "clean" | "released_match" | "flagged" | "retry_scheduled" | "failed" }`.
 */
export async function processOneIngestionItem(
  db: Db,
  options: ProcessOneOptions,
): Promise<ScanStepResult> {
  const nowFn = options.now ?? (() => new Date());
  const now = nowFn();
  const maxAttempts = options.maxAttempts ?? MAX_SCAN_ATTEMPTS;
  const leaseMs = options.leaseMs ?? SCAN_LEASE_MS;

  if (!options.bypassGate) {
    const gate = await checkIngestionGate(db, {
      now,
      chatIdleMs: options.chatIdleMs,
      screenerAvailable: Boolean(options.screener),
    });
    if (gate.paused) {
      return { outcome: "paused", gate };
    }
  } else if (!options.screener) {
    return {
      outcome: "paused",
      gate: {
        paused: true,
        reason: "screener_disabled",
        resumeAt: null,
        detail: "Prompt-injection screening is disabled; queued items remain pending.",
      },
    };
  }

  // Claim the newest-occurred ready row first (tie-breaking by enqueue order)
  // so live incoming mail jumps ahead of older historic backfill batches.
  const claimed = await db.transaction(async (tx) => {
    const [next] = await tx
      .select()
      .from(s.ingestionQueue)
      .where(
        or(
          and(
            eq(s.ingestionQueue.status, "pending"),
            lte(s.ingestionQueue.nextRetryAt, now),
          ),
          and(
            eq(s.ingestionQueue.status, "scanning"),
            lte(s.ingestionQueue.leaseUntil, now),
          ),
        ),
      )
      .orderBy(desc(s.ingestionQueue.occurredAt), asc(s.ingestionQueue.enqueuedAt), asc(s.ingestionQueue.id))
      .for("update", { skipLocked: true })
      .limit(1);

    if (!next) return undefined;

    const leaseUntil = new Date(now.getTime() + leaseMs);
    await tx
      .update(s.ingestionQueue)
      .set({
        status: "scanning",
        leaseUntil,
        updatedAt: now,
      })
      .where(eq(s.ingestionQueue.id, next.id));

    return next;
  });

  if (!claimed) {
    return { outcome: "idle" };
  }

  const adapter = getIngestionAdapter(claimed.sourceKind);
  const parsed = adapter.parsePayload(claimed.payload);
  const parts = adapter.extractScreenableText(parsed);
  const fullText = screenableTextOf(parts);
  const hash = contentHashOf(parts);
  const summary = adapter.summarizeForReview(parsed);

  // Honor any existing human Release for this exact text hash.
  const [priorRelease] = await db
    .select({ id: s.screeningEvents.id })
    .from(s.screeningEvents)
    .where(
      and(
        eq(s.screeningEvents.contentHash, hash),
        eq(s.screeningEvents.resolution, "released"),
      ),
    )
    .limit(1);

  if (priorRelease) {
    const doneAt = nowFn();
    await db.transaction(async (tx) => {
      await adapter.commit(tx as unknown as Db, parsed);
      await tx
        .update(s.ingestionQueue)
        .set({
          status: "released",
          contentHash: hash,
          screeningEventId: priorRelease.id,
          leaseUntil: EPOCH,
          lastError: null,
          scannedAt: doneAt,
          promotedAt: doneAt,
          updatedAt: doneAt,
        })
        .where(eq(s.ingestionQueue.id, claimed.id));
    });
    return {
      outcome: "released_match",
      itemId: claimed.id,
      sourceKind: claimed.sourceKind,
      screeningEventId: priorRelease.id,
    };
  }

  const startedMs = Date.now();
  let result: Awaited<ReturnType<Screener>>;
  try {
    result = await options.screener!({
      type: "text",
      content: parts,
      origin: "external",
      boundary: "input",
    });
  } catch (error) {
    const durationMs = Math.max(0, Date.now() - startedMs);
    const doneAt = nowFn();
    const errorMessage = sanitizeError(error);
    const nextAttempts = claimed.attempts + 1;

    if (nextAttempts < maxAttempts) {
      const nextRetryAt = new Date(doneAt.getTime() + retryDelayMs(nextAttempts));
      await db.transaction(async (tx) => {
        await tx
          .update(s.ingestionQueue)
          .set({
            status: "pending",
            attempts: nextAttempts,
            nextRetryAt,
            leaseUntil: EPOCH,
            lastError: errorMessage,
            updatedAt: doneAt,
          })
          .where(eq(s.ingestionQueue.id, claimed.id));
        await tx.insert(s.ingestionScanEvents).values({
          id: ulid(doneAt.getTime()),
          queueItemId: claimed.id,
          sourceKind: claimed.sourceKind,
          verdict: "error",
          durationMs,
          scannedAt: doneAt,
        });
      });
      return {
        outcome: "retry_scheduled",
        itemId: claimed.id,
        sourceKind: claimed.sourceKind,
      };
    }

    const eventId = ulid(doneAt.getTime());
    await db.transaction(async (tx) => {
      await tx.insert(s.screeningEvents).values({
        id: eventId,
        at: doneAt,
        outcome: "error",
        boundary: "ingestion",
        origin: "external",
        error: errorMessage,
        content: fullText.slice(0, MAX_SCREENED_CHARS),
        contentChars: fullText.length,
        contentHash: hash,
        service: "solenoid-worker",
        component: "ingestion-scanner",
        sourceKind: claimed.sourceKind,
        ingestionItemId: claimed.id,
        sourceSummary: summary,
      });
      await tx
        .update(s.ingestionQueue)
        .set({
          status: "failed",
          contentHash: hash,
          attempts: nextAttempts,
          screeningEventId: eventId,
          leaseUntil: EPOCH,
          lastError: errorMessage,
          scannedAt: doneAt,
          updatedAt: doneAt,
        })
        .where(eq(s.ingestionQueue.id, claimed.id));
      await tx.insert(s.ingestionScanEvents).values({
        id: ulid(doneAt.getTime()),
        queueItemId: claimed.id,
        sourceKind: claimed.sourceKind,
        verdict: "error",
        durationMs,
        screeningEventId: eventId,
        scannedAt: doneAt,
      });
    });
    return {
      outcome: "failed",
      itemId: claimed.id,
      sourceKind: claimed.sourceKind,
      screeningEventId: eventId,
    };
  }

  const durationMs = Math.max(0, Date.now() - startedMs);
  const doneAt = nowFn();
  const assessment = result.assessment;
  const score = validScore(assessment?.score);
  const filters = assessment?.matchedFilters?.length ? [...assessment.matchedFilters] : [];
  const provider = assessment?.provider ?? null;
  const label = assessment?.label ?? null;

  if (result.decision === "allow") {
    await db.transaction(async (tx) => {
      await adapter.commit(tx as unknown as Db, parsed);
      await tx
        .update(s.ingestionQueue)
        .set({
          status: "clean",
          contentHash: hash,
          payload: null,
          screeningEventId: null,
          leaseUntil: EPOCH,
          lastError: null,
          scannedAt: doneAt,
          promotedAt: doneAt,
          updatedAt: doneAt,
        })
        .where(eq(s.ingestionQueue.id, claimed.id));
      await tx.insert(s.ingestionScanEvents).values({
        id: ulid(doneAt.getTime()),
        queueItemId: claimed.id,
        sourceKind: claimed.sourceKind,
        verdict: "clean",
        provider,
        label: label ?? "BENIGN",
        score,
        filters,
        durationMs,
        scannedAt: doneAt,
      });
    });
    return {
      outcome: "clean",
      itemId: claimed.id,
      sourceKind: claimed.sourceKind,
    };
  }

  // Flagged (`quarantine` or `block`, or any non-allow decision): withhold from
  // internal stores and surface on the Screening page for human review.
  const eventId = ulid(doneAt.getTime());
  await db.transaction(async (tx) => {
    if (adapter.remove) {
      await adapter.remove(tx as unknown as Db, claimed.externalId, claimed.occurredAt);
    }
    await tx.insert(s.screeningEvents).values({
      id: eventId,
      at: doneAt,
      outcome: "quarantined",
      boundary: "ingestion",
      origin: "external",
      label,
      score,
      filters: filters.length ? filters : null,
      provider,
      content: fullText.slice(0, MAX_SCREENED_CHARS),
      contentChars: fullText.length,
      contentHash: hash,
      service: "solenoid-worker",
      component: "ingestion-scanner",
      sourceKind: claimed.sourceKind,
      ingestionItemId: claimed.id,
      sourceSummary: summary,
    });
    await tx
      .update(s.ingestionQueue)
      .set({
        status: "flagged",
        contentHash: hash,
        screeningEventId: eventId,
        leaseUntil: EPOCH,
        lastError: null,
        scannedAt: doneAt,
        updatedAt: doneAt,
      })
      .where(eq(s.ingestionQueue.id, claimed.id));
    await tx.insert(s.ingestionScanEvents).values({
      id: ulid(doneAt.getTime()),
      queueItemId: claimed.id,
      sourceKind: claimed.sourceKind,
      verdict: "flagged",
      provider,
      label,
      score,
      filters,
      durationMs,
      screeningEventId: eventId,
      scannedAt: doneAt,
    });
  });

  return {
    outcome: "flagged",
    itemId: claimed.id,
    sourceKind: claimed.sourceKind,
    screeningEventId: eventId,
  };
}

export interface IngestionWorkerOptions {
  screener: Screener | null | undefined;
  pollMs?: number;
  paceMs?: number;
  chatIdleMs?: number;
  now?: () => Date;
}

export interface IngestionWorkerHandle {
  stop(): Promise<void>;
}

function configuredMs(key: string, fallback: number): number {
  const raw = process.env[key];
  if (!raw) return fallback;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= 0 ? Math.floor(parsed) : fallback;
}

/**
 * Start the long-running background ingestion scanner loop for `solenoid-worker`.
 *
 * Drains items continuously while the gate is open and work is queued,
 * re-checking the gate before every item so an incoming chat turn or workflow
 * run pauses scanning immediately. Logs pause/resume transitions once rather
 * than on every poll tick.
 */
export function startIngestionWorker(
  db: Db,
  options: IngestionWorkerOptions,
): IngestionWorkerHandle {
  const scannerLog = log.child("ingestion-scanner");
  const pollMs = options.pollMs ?? configuredMs("INGESTION_POLL_MS", DEFAULT_INGESTION_POLL_MS);
  const paceMs = options.paceMs ?? configuredMs("INGESTION_ITEM_PACE_MS", DEFAULT_INGESTION_PACE_MS);
  const chatIdleMs = options.chatIdleMs ?? configuredChatIdleMs();

  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let inFlight: Promise<void> | undefined;
  let lastPauseReason: GatePauseReason | null = null;

  const scheduleNext = (delayMs: number) => {
    if (stopped) return;
    timer = setTimeout(tick, delayMs);
    timer.unref?.();
  };

  const tick = () => {
    if (stopped || inFlight) return;
    inFlight = (async () => {
      try {
        while (!stopped) {
          const step = await processOneIngestionItem(db, {
            screener: options.screener,
            chatIdleMs,
            now: options.now,
          });

          if (step.outcome === "paused") {
            const reason = step.gate?.reason ?? null;
            if (reason !== lastPauseReason) {
              lastPauseReason = reason;
              scannerLog.info(`Ingestion scanning paused (${reason ?? "unknown"})`, {
                reason: reason ?? "unknown",
                resume_at: step.gate?.resumeAt ?? null,
              });
            }
            return;
          }

          if (lastPauseReason !== null) {
            scannerLog.info("Ingestion scanning resumed", { previous_reason: lastPauseReason });
            lastPauseReason = null;
          }

          if (step.outcome === "idle") {
            return;
          }

          if (step.outcome === "flagged") {
            scannerLog.warn("Ingestion item flagged for prompt injection; withheld from internal store", {
              source_kind: step.sourceKind ?? "unknown",
              item_id: step.itemId ?? "",
              screening_event_id: step.screeningEventId ?? "",
            });
          } else if (step.outcome === "failed") {
            scannerLog.warn("Ingestion item failed screening past retry limit; surfaced on Screening page", {
              source_kind: step.sourceKind ?? "unknown",
              item_id: step.itemId ?? "",
              screening_event_id: step.screeningEventId ?? "",
            });
          } else if (step.outcome === "retry_scheduled") {
            scannerLog.warn("Ingestion screening attempt failed; retry scheduled", {
              source_kind: step.sourceKind ?? "unknown",
              item_id: step.itemId ?? "",
            });
          }

          if (paceMs > 0 && !stopped) {
            await Bun.sleep(paceMs);
          }
        }
      } catch (error) {
        scannerLog.warn("Ingestion scanner tick failed; will retry", {
          error: sanitizeError(error),
        });
      }
    })().finally(() => {
      inFlight = undefined;
      scheduleNext(pollMs);
    });
  };

  tick();

  return {
    async stop(): Promise<void> {
      stopped = true;
      if (timer) clearTimeout(timer);
      await inFlight;
    },
  };
}

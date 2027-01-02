// Durable PostgreSQL CRUD and windowed item queries for `ingestion_pipes` and `pipe_items`.
import { and, asc, eq, gte, inArray, lte, type SQL } from "drizzle-orm";
import { ulid, type Db } from "../db";
import * as s from "../db/schema";
import type { ClusterablePipeItem } from "./clustering";
import {
  DEFAULT_PIPE_GUARDS,
  PIPE_SLUG_RE,
  minPollIntervalFor,
  parsePipeConfig,
  pipeIngestGuardsSchema,
  type PipeClientConfig,
  type PipeClientKind,
  type PipeCreator,
  type PipeIngestGuards,
} from "./types";

export class InvalidPipeSlugError extends Error {
  constructor(slug: string) {
    super(`Invalid pipe slug "${slug}": must start with a-z and contain 2-63 chars of a-z, 0-9, _ or -`);
    this.name = "InvalidPipeSlugError";
  }
}

export class PipeAlreadyExistsError extends Error {
  constructor(slug: string) {
    super(`An ingestion pipe named "${slug}" already exists`);
    this.name = "PipeAlreadyExistsError";
  }
}

export class NoSuchPipeError extends Error {
  constructor(slug: string) {
    super(`No ingestion pipe named "${slug}" exists`);
    this.name = "NoSuchPipeError";
  }
}

function normalizeSlug(raw: string): string {
  const slug = raw.trim().toLowerCase();
  if (!PIPE_SLUG_RE.test(slug)) throw new InvalidPipeSlugError(raw);
  return slug;
}

export async function listPipes(db: Db, filter: { topic?: string; enabledOnly?: boolean } = {}) {
  const clauses: SQL[] = [];
  if (filter.topic) clauses.push(eq(s.ingestionPipes.topic, filter.topic.trim().toLowerCase()));
  if (filter.enabledOnly) clauses.push(eq(s.ingestionPipes.enabled, true));
  return db
    .select()
    .from(s.ingestionPipes)
    .where(clauses.length ? and(...clauses) : undefined)
    .orderBy(asc(s.ingestionPipes.topic), asc(s.ingestionPipes.slug));
}

export async function getPipeBySlug(db: Db, rawSlug: string): Promise<s.IngestionPipeRow | null> {
  const slug = rawSlug.trim().toLowerCase();
  const [row] = await db
    .select()
    .from(s.ingestionPipes)
    .where(eq(s.ingestionPipes.slug, slug))
    .limit(1);
  return row ?? null;
}

export interface CreatePipeInput {
  slug: string;
  name: string;
  description?: string;
  kind: PipeClientKind;
  topic?: string;
  enabled?: boolean;
  pollIntervalSecs?: number;
  config: unknown;
  guards?: unknown;
  retentionDays?: number;
  createdBy?: PipeCreator;
}

export async function createPipe(
  db: Db,
  input: CreatePipeInput,
  now: Date = new Date(),
): Promise<s.IngestionPipeRow> {
  const slug = normalizeSlug(input.slug);
  const existing = await getPipeBySlug(db, slug);
  if (existing) throw new PipeAlreadyExistsError(slug);

  const config: PipeClientConfig = parsePipeConfig(input.kind, input.config);
  const guards: PipeIngestGuards = input.guards
    ? pipeIngestGuardsSchema.parse(input.guards)
    : DEFAULT_PIPE_GUARDS;
  const minInterval = minPollIntervalFor(input.kind);
  const pollIntervalSecs = Math.max(input.pollIntervalSecs ?? (input.kind === "search_query" ? 86_400 : 1800), minInterval);
  const retentionDays = Math.min(Math.max(input.retentionDays ?? 30, 1), 365);

  const [row] = await db
    .insert(s.ingestionPipes)
    .values({
      id: ulid(now.getTime()),
      slug,
      name: input.name.trim().slice(0, 120),
      description: (input.description ?? "").trim().slice(0, 500),
      kind: input.kind,
      topic: (input.topic ?? "general").trim().toLowerCase().slice(0, 64) || "general",
      enabled: input.enabled ?? true,
      pollIntervalSecs,
      config,
      guards,
      status: input.enabled === false ? "paused" : "idle",
      nextPollAt: now,
      leaseUntil: new Date(0),
      retentionDays,
      createdBy: input.createdBy ?? "user",
      revision: 1,
      createdAt: now,
      updatedAt: now,
    })
    .returning();

  return row!;
}

export interface UpdatePipeInput {
  name?: string;
  description?: string;
  topic?: string;
  pollIntervalSecs?: number;
  config?: unknown;
  guards?: unknown;
  retentionDays?: number;
}

export async function updatePipe(
  db: Db,
  rawSlug: string,
  patch: UpdatePipeInput,
  now: Date = new Date(),
): Promise<s.IngestionPipeRow> {
  const existing = await getPipeBySlug(db, rawSlug);
  if (!existing) throw new NoSuchPipeError(rawSlug);

  const config =
    patch.config !== undefined ? parsePipeConfig(existing.kind, patch.config) : existing.config;
  const guards =
    patch.guards !== undefined ? pipeIngestGuardsSchema.parse(patch.guards) : existing.guards;
  const minInterval = minPollIntervalFor(existing.kind);
  const pollIntervalSecs =
    patch.pollIntervalSecs !== undefined
      ? Math.max(patch.pollIntervalSecs, minInterval)
      : existing.pollIntervalSecs;
  const retentionDays =
    patch.retentionDays !== undefined
      ? Math.min(Math.max(patch.retentionDays, 1), 365)
      : existing.retentionDays;

  const [updated] = await db
    .update(s.ingestionPipes)
    .set({
      ...(patch.name !== undefined ? { name: patch.name.trim().slice(0, 120) } : {}),
      ...(patch.description !== undefined
        ? { description: patch.description.trim().slice(0, 500) }
        : {}),
      ...(patch.topic !== undefined
        ? { topic: patch.topic.trim().toLowerCase().slice(0, 64) || "general" }
        : {}),
      pollIntervalSecs,
      config,
      guards,
      retentionDays,
      revision: existing.revision + 1,
      // Reset conditional headers when config changes so the next poll fetches fresh data
      ...(patch.config !== undefined ? { etag: null, lastModified: null, nextPollAt: now } : {}),
      updatedAt: now,
    })
    .where(eq(s.ingestionPipes.id, existing.id))
    .returning();

  return updated!;
}

export async function setPipeEnabled(
  db: Db,
  rawSlug: string,
  enabled: boolean,
  now: Date = new Date(),
): Promise<s.IngestionPipeRow> {
  const existing = await getPipeBySlug(db, rawSlug);
  if (!existing) throw new NoSuchPipeError(rawSlug);

  const [updated] = await db
    .update(s.ingestionPipes)
    .set({
      enabled,
      status: enabled ? "idle" : "paused",
      consecutiveFailures: enabled ? 0 : existing.consecutiveFailures,
      lastError: enabled ? null : existing.lastError,
      ...(enabled ? { nextPollAt: now } : {}),
      updatedAt: now,
    })
    .where(eq(s.ingestionPipes.id, existing.id))
    .returning();

  return updated!;
}

export async function deletePipe(db: Db, rawSlug: string): Promise<boolean> {
  const existing = await getPipeBySlug(db, rawSlug);
  if (!existing) return false;
  await db.delete(s.ingestionPipes).where(eq(s.ingestionPipes.id, existing.id));
  return true;
}

/** Query clean, screened `pipe_items` in a time window for `pipes_list_new`. */
export async function queryPipeItemsWindow(
  db: Db,
  params: {
    since: Date;
    until: Date;
    topic?: string;
    pipeSlugs?: readonly string[];
    limit?: number;
  },
): Promise<ClusterablePipeItem[]> {
  const clauses: SQL[] = [
    gte(s.pipeItems.fetchedAt, params.since),
    lte(s.pipeItems.fetchedAt, params.until),
  ];
  if (params.topic) {
    clauses.push(eq(s.ingestionPipes.topic, params.topic.trim().toLowerCase()));
  }
  if (params.pipeSlugs && params.pipeSlugs.length > 0) {
    clauses.push(
      inArray(
        s.ingestionPipes.slug,
        params.pipeSlugs.map((slug) => slug.trim().toLowerCase()),
      ),
    );
  }

  const rows = await db
    .select({
      id: s.pipeItems.id,
      pipeSlug: s.ingestionPipes.slug,
      title: s.pipeItems.title,
      url: s.pipeItems.url,
      canonicalUrl: s.pipeItems.canonicalUrl,
      summary: s.pipeItems.summary,
      bodyText: s.pipeItems.bodyText,
      publishedAt: s.pipeItems.publishedAt,
      fetchedAt: s.pipeItems.fetchedAt,
      contentHash: s.pipeItems.contentHash,
      embedding: s.pipeItems.embedding,
    })
    .from(s.pipeItems)
    .innerJoin(s.ingestionPipes, eq(s.pipeItems.pipeId, s.ingestionPipes.id))
    .where(and(...clauses))
    .orderBy(asc(s.pipeItems.fetchedAt), asc(s.pipeItems.id))
    .limit(params.limit ?? 100);

  return rows;
}

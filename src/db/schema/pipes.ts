// DB-configured ingestion pipes and their screened, normalized items.
//
// `ingestion_pipes` holds declarative configs (created/edited by chat, UI, or
// approved workflows) across four generic pipe clients (`syndication`,
// `json_api`, `webhook`, `search_query`). Never stores raw secrets: authenticated
// feeds reference a `credproxy` route or a webhook secret env var name.
//
// `pipe_items` holds only clean or human-released items promoted through
// `ingestion_queue` (`source_kind = 'pipe'`), optionally carrying a pgvector
// embedding for cross-source semantic story clustering.
import { sql } from "drizzle-orm";
import { check, customType, index, integer, pgTable, text, uniqueIndex } from "drizzle-orm/pg-core";
import { boolTrue, inList, json, ts, tsReq } from "./_shared";
import {
  PIPE_CLIENT_KIND,
  PIPE_CREATOR,
  PIPE_STATUS,
  type PipeClientConfig,
  type PipeIngestGuards,
} from "../../pipes/types";

const EPOCH = new Date(0);

/** Nullable pgvector column (`pipe_items` are embedded asynchronously after commit). */
const optionalVector = () =>
  customType<{ data: Float32Array; driverData: string }>({
    dataType() {
      return "vector";
    },
    toDriver(v) {
      return `[${Array.from(v).join(",")}]`;
    },
    fromDriver(v) {
      const s = typeof v === "string" ? v : String(v);
      return Float32Array.from(s.slice(1, -1).split(",").filter(Boolean).map(Number));
    },
  })();

export const ingestionPipes = pgTable(
  "ingestion_pipes",
  {
    id: text().primaryKey(),
    slug: text().notNull().unique(),
    name: text().notNull(),
    description: text().notNull().default(""),
    kind: text({ enum: PIPE_CLIENT_KIND }).notNull(),
    topic: text().notNull().default("general"),
    enabled: boolTrue(),
    pollIntervalSecs: integer().notNull().default(1800),
    config: json<PipeClientConfig>().notNull(),
    guards: json<PipeIngestGuards>().notNull(),
    etag: text(),
    lastModified: text(),
    cursor: text(),
    status: text({ enum: PIPE_STATUS }).notNull().default("idle"),
    consecutiveFailures: integer().notNull().default(0),
    lastError: text(),
    lastFetchedAt: ts(),
    lastNewItemAt: ts(),
    nextPollAt: tsReq().default(EPOCH),
    leaseUntil: tsReq().default(EPOCH),
    retentionDays: integer().notNull().default(30),
    createdBy: text({ enum: PIPE_CREATOR }).notNull().default("user"),
    revision: integer().notNull().default(1),
    createdAt: tsReq(),
    updatedAt: tsReq(),
  },
  (t) => [
    check("ingestion_pipes_kind_check", inList(t.kind, PIPE_CLIENT_KIND)),
    check("ingestion_pipes_status_check", inList(t.status, PIPE_STATUS)),
    check("ingestion_pipes_creator_check", inList(t.createdBy, PIPE_CREATOR)),
    check("ingestion_pipes_interval_check", sql`${t.pollIntervalSecs} >= 300`),
    check("ingestion_pipes_retention_check", sql`${t.retentionDays} >= 1`),
    index("ingestion_pipes_due")
      .on(t.nextPollAt, t.leaseUntil)
      .where(sql`${t.enabled} = true AND ${t.kind} <> 'webhook'`),
    index("ingestion_pipes_topic").on(t.topic, t.enabled),
  ],
);

export const pipeItems = pgTable(
  "pipe_items",
  {
    id: text().primaryKey(),
    pipeId: text()
      .notNull()
      .references(() => ingestionPipes.id, { onDelete: "cascade" }),
    guid: text(),
    canonicalUrl: text(),
    contentHash: text().notNull(),
    dedupKey: text().notNull(),
    title: text().notNull(),
    url: text(),
    author: text(),
    summary: text(),
    bodyText: text(),
    rawMeta: json<Record<string, unknown>>().notNull(),
    embedding: optionalVector(),
    embeddingModel: text(),
    publishedAt: ts(),
    fetchedAt: tsReq(),
    expiresAt: tsReq(),
  },
  (t) => [
    uniqueIndex("pipe_items_pipe_dedup").on(t.pipeId, t.dedupKey),
    index("pipe_items_canonical_url").on(t.canonicalUrl),
    index("pipe_items_fetched").on(t.fetchedAt, t.id),
    index("pipe_items_expires").on(t.expiresAt),
  ],
);

export type IngestionPipeRow = typeof ingestionPipes.$inferSelect;
export type PipeItemRow = typeof pipeItems.$inferSelect;

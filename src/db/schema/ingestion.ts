// The ingestion and prompt-injection scanning queue.
//
// External content (iMessages, email, and future sources such as screenshots
// and financial transactions) registers here before reaching internal stores
// and indexes. A background worker in `solenoid-worker` claims pending rows,
// runs them through the configured prompt-injection screener while chat and
// workflows are idle, and either promotes clean items into their target store
// or withholds flagged items onto the Screening page for human review.
//
// `ingestion_queue` holds the live staging, deduplication, and lease state
// (one row per `(source_kind, external_id)`). Its staged `payload` is cleared
// once a row is promoted (`clean`), `exempt`, or `deleted` so private message
// bodies are not duplicated across tables; it is kept on `flagged`, `failed`,
// and `released` rows so a human can inspect, release-to-ingest, retry, or
// undo a release.
//
// `ingestion_scan_events` is an append-only, PII-free log of scan verdicts
// (zero message text) used to compute attack positive rates and confirmed
// positive rates per input type over selectable time windows.
import { sql } from "drizzle-orm";
import { check, doublePrecision, index, integer, pgTable, text, uniqueIndex } from "drizzle-orm/pg-core";
import { inList, json, ts, tsReq } from "./_shared";
import { screeningEvents } from "./screening";

/**
 * Input types known to the ingestion queue.
 * - imessage: active in v1 (incoming messages scanned; outgoing & empty exempt)
 * - email: active adapter, ready for when the email collector lands
 * - screenshot: stub / TODO pending image-based prompt-injection screening
 * - finance: stub / TODO for future SimpleFin transaction text screening
 *
 * Contacts are intentionally exempt and write directly to `source_records`.
 */
export const INGESTION_SOURCE_KIND = ["imessage", "email", "screenshot", "finance", "pipe"] as const;
export type IngestionSourceKind = (typeof INGESTION_SOURCE_KIND)[number];

/**
 * Lifecycle state of one staged `(source_kind, external_id)` item:
 * - pending: waiting to be claimed by the background scanning worker
 * - scanning: currently leased by a worker
 * - clean: screened benign and committed to its internal store (`payload` cleared)
 * - flagged: withheld by the screener; linked to `screening_events` (`payload` kept for Release)
 * - released: human reviewed the flagged item and released it into its internal store (`payload` kept for Undo)
 * - exempt: bypassed scanning per adapter policy (e.g. outgoing `isFromMe`) and committed immediately (`payload` cleared)
 * - failed: screener errored/abstained past retry limit; linked to `screening_events` (`payload` kept for Retry/Release)
 * - deleted: removed upstream during inventory reconciliation (`payload` cleared)
 */
export const INGESTION_STATUS = [
  "pending",
  "scanning",
  "clean",
  "flagged",
  "released",
  "exempt",
  "failed",
  "deleted",
] as const;
export type IngestionStatus = (typeof INGESTION_STATUS)[number];

/** Outcome of one screening attempt recorded in `ingestion_scan_events`. */
export const INGESTION_SCAN_VERDICT = ["clean", "flagged", "error"] as const;
export type IngestionScanVerdict = (typeof INGESTION_SCAN_VERDICT)[number];

export const ingestionQueue = pgTable("ingestion_queue", {
  id: text().primaryKey(),
  sourceKind: text({ enum: INGESTION_SOURCE_KIND }).notNull(),
  /** Natural key from the upstream source (e.g. iMessage `sourceId`, email message id). */
  externalId: text().notNull(),
  /** SHA-256 of canonical JSON payload; deduplicates periodic collector re-uploads. */
  revision: text().notNull(),
  /** SHA-256 of the exact text screened (matches `screening_events.content_hash`). Null when exempt. */
  contentHash: text(),
  /** When the underlying message or document occurred upstream. */
  occurredAt: tsReq(),
  status: text({ enum: INGESTION_STATUS }).notNull().default("pending"),
  /** Why an exempt row bypassed scanning (e.g. "outgoing_own_message", "empty_body"). */
  exemptReason: text(),
  /**
   * Staged source payload. Nulled out once `clean`, `exempt`, or `deleted` to avoid
   * duplicating private text; kept while `pending`, `scanning`, `failed`, `flagged`,
   * or `released` so scanning, Retry, Release-to-ingest, and Undo Release work.
   */
  payload: json<Record<string, unknown>>(),
  /** Linked Screening page record when `flagged`, `released`, or `failed`. */
  screeningEventId: text().references(() => screeningEvents.id, { onDelete: "set null" }),
  /** Failed screening attempts on the current `revision`. */
  attempts: integer().notNull().default(0),
  /** Earliest time the worker may attempt this row again after a transient failure. */
  nextRetryAt: tsReq().default(new Date(0)),
  /** Crash-recovery lease held while `status = 'scanning'`. */
  leaseUntil: tsReq().default(new Date(0)),
  /** Sanitized first-line error message from the last failed attempt (max 500 chars). */
  lastError: text(),
  enqueuedAt: tsReq(),
  scannedAt: ts(),
  promotedAt: ts(),
  updatedAt: tsReq(),
}, (t) => [
  uniqueIndex("ingestion_queue_source_external").on(t.sourceKind, t.externalId),
  index("ingestion_queue_claim").on(t.status, t.nextRetryAt, t.leaseUntil, t.occurredAt, t.enqueuedAt),
  index("ingestion_queue_source_status").on(t.sourceKind, t.status),
  index("ingestion_queue_occurred").on(t.sourceKind, t.occurredAt),
  check("ingestion_queue_source_kind_check", inList(t.sourceKind, INGESTION_SOURCE_KIND)),
  check("ingestion_queue_status_check", inList(t.status, INGESTION_STATUS)),
]);

/**
 * Append-only, PII-free log of every ingestion scan verdict.
 *
 * Stores zero message content so positive-rate telemetry can be retained
 * across time windows and survive edits, deletions, or queue cleanup.
 */
export const ingestionScanEvents = pgTable("ingestion_scan_events", {
  id: text().primaryKey(),
  /** Plain id of the `ingestion_queue` row; survives deletions or re-enqueues. */
  queueItemId: text().notNull(),
  sourceKind: text({ enum: INGESTION_SOURCE_KIND }).notNull(),
  verdict: text({ enum: INGESTION_SCAN_VERDICT }).notNull(),
  provider: text(),
  label: text(),
  score: doublePrecision(),
  filters: json<string[]>(),
  durationMs: integer(),
  /** Plain id of the corresponding `screening_events` row when `flagged` or `error`. */
  screeningEventId: text(),
  scannedAt: tsReq(),
}, (t) => [
  index("ingestion_scan_events_kind_at").on(t.sourceKind, t.scannedAt),
  index("ingestion_scan_events_screening").on(t.screeningEventId),
  check("ingestion_scan_events_source_kind_check", inList(t.sourceKind, INGESTION_SOURCE_KIND)),
  check("ingestion_scan_events_verdict_check", inList(t.verdict, INGESTION_SCAN_VERDICT)),
  check("ingestion_scan_events_score_check", sql`${t.score} is null or (${t.score} >= 0 and ${t.score} <= 1)`),
]);

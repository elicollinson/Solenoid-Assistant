import { createHash } from "node:crypto";
import type { Db } from "../db";
import {
  INGESTION_SCAN_VERDICT,
  INGESTION_SOURCE_KIND,
  INGESTION_STATUS,
  type IngestionScanVerdict,
  type IngestionSourceKind,
  type IngestionStatus,
} from "../db/schema/ingestion";

export {
  INGESTION_SCAN_VERDICT,
  INGESTION_SOURCE_KIND,
  INGESTION_STATUS,
  type IngestionScanVerdict,
  type IngestionSourceKind,
  type IngestionStatus,
};

/**
 * Contract for any content source that enters Solenoid Assistant through the
 * ingestion and prompt-injection scanning queue.
 *
 * Adding a new source type means implementing this interface and registering
 * it once in `./registry.ts`.
 */
export interface IngestionAdapter<TPayload = Record<string, unknown>> {
  /** Stable database key matching `INGESTION_SOURCE_KIND`. */
  readonly kind: IngestionSourceKind;
  /** Human-readable name shown in logs, API responses, and the Screening UI. */
  readonly label: string;
  /**
   * - `active`: accepts items into `ingestion_queue` and commits clean items.
   * - `stub`: documented placeholder (e.g. awaiting image-based screening);
   *   refuses enqueue until activated.
   */
  readonly mode: "active" | "stub";
  /** Short, self-documenting explanation of what is scanned or why this adapter is a stub. */
  readonly notes: string;
  /** Validate and normalize a raw incoming item payload. */
  parsePayload(raw: unknown): TPayload;
  /** Stable natural key within this `kind` (e.g. iMessage `sourceId`, email message id). */
  externalIdOf(payload: TPayload): string;
  /** Timestamp when the underlying item occurred upstream. */
  occurredAtOf(payload: TPayload): Date;
  /**
   * Decide whether an incoming item should be dropped BEFORE entering
   * `ingestion_queue` (for example, emails from Junk/Trash mailboxes or
   * senders matching the operator's spam blocklist). Dropped items never burn
   * screener calls and never enter internal stores.
   */
  shouldDrop?(
    db: Db,
    payload: TPayload,
    now: Date,
  ): Promise<{ drop: true; reason: string } | { drop: false }>;
  /**
   * Decide whether this item should be sent to the prompt-injection screener.
   * Returning `{ scan: false, reason }` marks the item `exempt` and commits it
   * immediately without touching the screener or skewing attack positive rates.
   */
  shouldScan(payload: TPayload): { scan: true } | { scan: false; reason: string };
  /** Extract the exact non-empty text parts handed to the prompt-injection screener. */
  extractScreenableText(payload: TPayload): readonly [string, ...string[]];
  /** Safe metadata summary for the Screening UI (never includes raw body text). */
  summarizeForReview(payload: TPayload): string;
  /**
   * Idempotently promote a `clean`, `exempt`, or human-`released` item into its
   * internal store/index. Runs inside a database transaction.
   */
  commit(db: Db, payload: TPayload): Promise<void>;
  /**
   * Idempotently remove a previously committed item from its internal store
   * when an edited revision is flagged, a human undoes a release, or an item
   * disappears upstream. Runs inside a database transaction.
   */
  remove?(db: Db, externalId: string, occurredAt: Date): Promise<void>;
}

/** Public, serializable metadata describing one registered adapter. */
export interface IngestionAdapterMeta {
  kind: IngestionSourceKind;
  label: string;
  mode: "active" | "stub";
  notes: string;
}

export type GatePauseReason =
  | "screener_disabled"
  | "inference_hold"
  | "workflow_running"
  | "chat_active"
  | "chat_cooldown";

export interface GateStatus {
  paused: boolean;
  reason: GatePauseReason | null;
  /** ISO timestamp when a cooldown or hold is expected to clear, if known. */
  resumeAt: string | null;
  /** Human-readable explanation suitable for logs and UI status badges. */
  detail: string | null;
}

export interface EnqueueBatchResult {
  kind: IngestionSourceKind;
  received: number;
  enqueued: number;
  exempt: number;
  deduplicated: number;
  updated: number;
  /** Items dropped pre-queue (e.g. junk mailbox or spam-list match). Present when > 0. */
  filtered?: number;
}

export type ScanStepOutcome =
  | "paused"
  | "idle"
  | "clean"
  | "released_match"
  | "flagged"
  | "retry_scheduled"
  | "failed";

export interface ScanStepResult {
  outcome: ScanStepOutcome;
  itemId?: string;
  sourceKind?: IngestionSourceKind;
  screeningEventId?: string;
  gate?: GateStatus;
}

export const INGESTION_STATS_WINDOWS = ["24h", "7d", "30d", "all"] as const;
export type IngestionStatsWindow = (typeof INGESTION_STATS_WINDOWS)[number];

export interface SourceScanMetrics {
  sourceKind: IngestionSourceKind;
  label: string;
  mode: "active" | "stub";
  notes: string;
  /** Live queue counts by status (independent of the metrics time window). */
  queue: {
    pending: number;
    scanning: number;
    flagged: number;
    failed: number;
    clean: number;
    released: number;
    exempt: number;
  };
  /** Scan telemetry within the selected time window. */
  window: {
    /** Conclusive scans (`clean + flagged`), excluding screener errors and exempt items. */
    scanned: number;
    clean: number;
    flagged: number;
    /** Flagged items within this window that a human subsequently released as safe. */
    released: number;
    errors: number;
    /** `flagged / scanned`, or null when `scanned === 0`. */
    positiveRate: number | null;
    /** `(flagged - released) / scanned`, or null when `scanned === 0`. */
    confirmedPositiveRate: number | null;
  };
}

export interface IngestionOverview {
  window: IngestionStatsWindow;
  gate: GateStatus;
  totals: {
    pending: number;
    scanning: number;
    flagged: number;
    failed: number;
    scanned: number;
    flaggedEvents: number;
    released: number;
    errors: number;
    positiveRate: number | null;
    confirmedPositiveRate: number | null;
  };
  bySource: SourceScanMetrics[];
}

/**
 * Canonical SHA-256 of the text passed to the screener.
 *
 * Uses the exact same `"\n\n"` join as `src/safety/screeningRecord.ts`, so a
 * human Release on the Screening page matches both ingestion scans and runtime
 * tool-output screens by hash.
 */
export function screenableTextOf(parts: readonly [string, ...string[]]): string {
  return parts.join("\n\n");
}

export function contentHashOf(parts: readonly [string, ...string[]]): string {
  return createHash("sha256").update(screenableTextOf(parts)).digest("hex");
}

export function payloadRevisionOf(payload: unknown): string {
  return createHash("sha256").update(JSON.stringify(payload)).digest("hex");
}

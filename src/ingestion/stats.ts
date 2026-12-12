// Queue depth and attack positive-rate analytics across input types.
import { and, count, eq, gte, sql } from "drizzle-orm";
import type { Db } from "../db";
import * as s from "../db/schema";
import { checkIngestionGate, type CheckGateOptions } from "./gate";
import { listIngestionAdapters } from "./registry";
import type {
  IngestionOverview,
  IngestionSourceKind,
  IngestionStatsWindow,
  IngestionStatus,
  SourceScanMetrics,
} from "./types";

const WINDOW_MS: Record<Exclude<IngestionStatsWindow, "all">, number> = {
  "24h": 24 * 3_600_000,
  "7d": 7 * 24 * 3_600_000,
  "30d": 30 * 24 * 3_600_000,
};

function cutoffFor(window: IngestionStatsWindow, now: Date): Date | undefined {
  if (window === "all") return undefined;
  return new Date(now.getTime() - WINDOW_MS[window]);
}

function rate(numerator: number, denominator: number): number | null {
  if (denominator <= 0) return null;
  return numerator / denominator;
}

export interface LoadOverviewOptions extends CheckGateOptions {
  window?: IngestionStatsWindow;
}

/**
 * Load live queue counts, pause-gate status, and per-source attack positive
 * rates for the Screening UI and `/api/ingestion/status`.
 */
export async function loadIngestionOverview(
  db: Db,
  options: LoadOverviewOptions = {},
): Promise<IngestionOverview> {
  const now = options.now ?? new Date();
  const window: IngestionStatsWindow = options.window ?? "30d";
  const cutoff = cutoffFor(window, now);

  const gate = await checkIngestionGate(db, {
    now,
    chatIdleMs: options.chatIdleMs,
    screenerAvailable: options.screenerAvailable,
  });

  // 1. Live queue depth by (source_kind, status).
  const queueRows = await db
    .select({
      sourceKind: s.ingestionQueue.sourceKind,
      status: s.ingestionQueue.status,
      n: count(),
    })
    .from(s.ingestionQueue)
    .groupBy(s.ingestionQueue.sourceKind, s.ingestionQueue.status);

  const queueMap = new Map<IngestionSourceKind, Record<IngestionStatus, number>>();
  for (const row of queueRows) {
    let counts = queueMap.get(row.sourceKind);
    if (!counts) {
      counts = {
        pending: 0,
        scanning: 0,
        clean: 0,
        flagged: 0,
        released: 0,
        exempt: 0,
        failed: 0,
        deleted: 0,
      };
      queueMap.set(row.sourceKind, counts);
    }
    counts[row.status] = row.n;
  }

  // 2. Scan verdicts within the selected time window, joined with human releases.
  const scanWhere = cutoff ? gte(s.ingestionScanEvents.scannedAt, cutoff) : undefined;
  const verdictRows = await db
    .select({
      sourceKind: s.ingestionScanEvents.sourceKind,
      verdict: s.ingestionScanEvents.verdict,
      n: count(),
    })
    .from(s.ingestionScanEvents)
    .where(scanWhere)
    .groupBy(s.ingestionScanEvents.sourceKind, s.ingestionScanEvents.verdict);

  const releasedWhere = cutoff
    ? and(
        eq(s.ingestionScanEvents.verdict, "flagged"),
        eq(s.screeningEvents.resolution, "released"),
        gte(s.ingestionScanEvents.scannedAt, cutoff),
      )
    : and(
        eq(s.ingestionScanEvents.verdict, "flagged"),
        eq(s.screeningEvents.resolution, "released"),
      );

  const releasedRows = await db
    .select({
      sourceKind: s.ingestionScanEvents.sourceKind,
      n: sql<number>`count(*)::int`,
    })
    .from(s.ingestionScanEvents)
    .innerJoin(
      s.screeningEvents,
      eq(s.ingestionScanEvents.screeningEventId, s.screeningEvents.id),
    )
    .where(releasedWhere)
    .groupBy(s.ingestionScanEvents.sourceKind);

  const verdictMap = new Map<IngestionSourceKind, { clean: number; flagged: number; error: number }>();
  for (const row of verdictRows) {
    const entry = verdictMap.get(row.sourceKind) ?? { clean: 0, flagged: 0, error: 0 };
    entry[row.verdict] = row.n;
    verdictMap.set(row.sourceKind, entry);
  }

  const releasedMap = new Map<IngestionSourceKind, number>();
  for (const row of releasedRows) {
    releasedMap.set(row.sourceKind, row.n);
  }

  const bySource: SourceScanMetrics[] = listIngestionAdapters().map((meta) => {
    const q = queueMap.get(meta.kind);
    const v = verdictMap.get(meta.kind) ?? { clean: 0, flagged: 0, error: 0 };
    const released = Math.min(v.flagged, releasedMap.get(meta.kind) ?? 0);
    const scanned = v.clean + v.flagged;
    const confirmed = Math.max(0, v.flagged - released);

    return {
      sourceKind: meta.kind,
      label: meta.label,
      mode: meta.mode,
      notes: meta.notes,
      queue: {
        pending: q?.pending ?? 0,
        scanning: q?.scanning ?? 0,
        flagged: q?.flagged ?? 0,
        failed: q?.failed ?? 0,
        clean: q?.clean ?? 0,
        released: q?.released ?? 0,
        exempt: q?.exempt ?? 0,
      },
      window: {
        scanned,
        clean: v.clean,
        flagged: v.flagged,
        released,
        errors: v.error,
        positiveRate: rate(v.flagged, scanned),
        confirmedPositiveRate: rate(confirmed, scanned),
      },
    };
  });

  const pending = bySource.reduce((acc, s) => acc + s.queue.pending, 0);
  const scanning = bySource.reduce((acc, s) => acc + s.queue.scanning, 0);
  const flagged = bySource.reduce((acc, s) => acc + s.queue.flagged, 0);
  const failed = bySource.reduce((acc, s) => acc + s.queue.failed, 0);
  const scanned = bySource.reduce((acc, s) => acc + s.window.scanned, 0);
  const flaggedEvents = bySource.reduce((acc, s) => acc + s.window.flagged, 0);
  const released = bySource.reduce((acc, s) => acc + s.window.released, 0);
  const errors = bySource.reduce((acc, s) => acc + s.window.errors, 0);

  return {
    window,
    gate,
    totals: {
      pending,
      scanning,
      flagged,
      failed,
      scanned,
      flaggedEvents,
      released,
      errors,
      positiveRate: rate(flaggedEvents, scanned),
      confirmedPositiveRate: rate(Math.max(0, flaggedEvents - released), scanned),
    },
    bySource,
  };
}

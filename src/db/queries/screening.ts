// Reads for the Screening page, and the sweep that ages its rows out.
import { and, count, desc, eq, getTableColumns, lt, sql, type SQL } from "drizzle-orm";
import type { Db } from "../index";
import * as s from "../schema";
import {
  SCREENING_OUTCOMES,
  type ScreeningDetail,
  type ScreeningEvent,
  type ScreeningOutcomeName,
  type ScreeningPayload,
} from "../../shared/screening";

type Row = typeof s.screeningEvents.$inferSelect;

function toEvent(row: Omit<Row, "content">, repeats: number): ScreeningEvent {
  return {
    id: row.id,
    at: row.at.toISOString(),
    outcome: row.outcome,
    boundary: row.boundary,
    origin: row.origin,
    label: row.label,
    score: row.score,
    filters: row.filters ?? [],
    provider: row.provider,
    error: row.error,
    tool: row.tool,
    toolArgs: row.toolArgs == null ? null : typeof row.toolArgs === "string" ? row.toolArgs : JSON.stringify(row.toolArgs),
    service: row.service,
    runId: row.runId,
    workflow: row.workflow,
    sessionId: row.sessionId,
    contentChars: row.contentChars,
    repeats,
  };
}

/** How many other rows hold the same text as each of these. */
function repeatsOf(db: Db, hashes: readonly string[]): Map<string, number> {
  const seen = new Map<string, number>();
  for (const hash of new Set(hashes)) {
    const [row] = db.select({ n: count() }).from(s.screeningEvents).where(eq(s.screeningEvents.contentHash, hash)).all();
    seen.set(hash, Math.max(0, (row?.n ?? 1) - 1));
  }
  return seen;
}

export function loadScreening(
  db: Db,
  filter: { outcome?: ScreeningOutcomeName; run?: string; workflow?: string; limit?: number; offset?: number } = {},
): ScreeningPayload {
  const where: SQL[] = [];
  if (filter.outcome) where.push(eq(s.screeningEvents.outcome, filter.outcome));
  if (filter.run) where.push(eq(s.screeningEvents.runId, filter.run));
  if (filter.workflow) where.push(eq(s.screeningEvents.workflow, filter.workflow));
  const matching = where.length ? and(...where) : undefined;

  // The text is left out of a list: it can be a hundred thousand characters a row.
  const { content: _content, ...columns } = getTableColumns(s.screeningEvents);
  const rows = db
    .select(columns)
    .from(s.screeningEvents)
    .where(matching)
    .orderBy(desc(s.screeningEvents.at), desc(s.screeningEvents.id))
    .limit(filter.limit ?? 30)
    .offset(filter.offset ?? 0)
    .all();
  const [total] = db.select({ n: count() }).from(s.screeningEvents).where(matching).all();

  const counts = Object.fromEntries(SCREENING_OUTCOMES.map((name) => [name, 0])) as Record<ScreeningOutcomeName, number>;
  for (const row of db.select({ outcome: s.screeningEvents.outcome, n: count() }).from(s.screeningEvents).groupBy(s.screeningEvents.outcome).all()) {
    counts[row.outcome] = row.n;
  }
  const repeats = repeatsOf(db, rows.map((row) => row.contentHash));
  return { total: total?.n ?? 0, counts, events: rows.map((row) => toEvent(row, repeats.get(row.contentHash) ?? 0)) };
}

export function loadScreeningEvent(db: Db, id: string): ScreeningDetail | undefined {
  const [row] = db.select().from(s.screeningEvents).where(eq(s.screeningEvents.id, id)).limit(1).all();
  if (!row) return undefined;
  const { content, ...rest } = row;
  return {
    ...toEvent(rest, repeatsOf(db, [row.contentHash]).get(row.contentHash) ?? 0),
    content,
    cut: row.contentChars > content.length,
  };
}

/** How many of a run's screens ended each way, for the run's own page. */
export function screeningOfRun(db: Db, runId: string): Array<{ outcome: ScreeningOutcomeName; n: number }> {
  return db
    .select({ outcome: s.screeningEvents.outcome, n: sql<number>`count(*)` })
    .from(s.screeningEvents)
    .where(eq(s.screeningEvents.runId, runId))
    .groupBy(s.screeningEvents.outcome)
    .all();
}

/** Remove screening rows older than `days`. Answers how many. */
export function sweepScreeningEvents(db: Db, now: Date, days: number): number {
  const cutoff = new Date(now.getTime() - days * 24 * 3600_000);
  const [old] = db.select({ n: count() }).from(s.screeningEvents).where(lt(s.screeningEvents.at, cutoff)).all();
  if (old?.n) db.delete(s.screeningEvents).where(lt(s.screeningEvents.at, cutoff)).run();
  return old?.n ?? 0;
}

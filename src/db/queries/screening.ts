// Reads for the Screening page, and the sweep that ages its rows out.
import { and, count, desc, eq, getTableColumns, inArray, lt, sql, type SQL } from "drizzle-orm";
import { skipPendingWindows } from "../../logMonitoring/state";
import type { Db } from "../index";
import * as s from "../schema";
import { SCREENING_OUTCOMES, type ScreeningDetail, type ScreeningEvent, type ScreeningOutcomeName, type ScreeningPayload } from "../../shared/screening";
type Row = typeof s.screeningEvents.$inferSelect;
function toEvent(row: Omit<Row, "content">, repeats: number, textReleased: boolean): ScreeningEvent {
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
    resolution: row.resolution,
    resolvedAt: row.resolvedAt?.toISOString() ?? null,
    resolutionNote: row.resolutionNote,
    textReleased
  };
}

/** How many other rows hold the same text as each of these. */
async function repeatsOf(db: Db, hashes: readonly string[]): Promise<Map<string, number>> {
  const seen = new Map<string, number>();
  for (const hash of new Set(hashes)) {
    const [row] = await db.select({
      n: count()
    }).from(s.screeningEvents).where(eq(s.screeningEvents.contentHash, hash));
    seen.set(hash, Math.max(0, (row?.n ?? 1) - 1));
  }
  return seen;
}

/** Which of these texts a person has released. */
async function releasedOf(db: Db, hashes: readonly string[]): Promise<Set<string>> {
  const unique = [...new Set(hashes)];
  if (!unique.length) return new Set();
  return new Set((await db.select({
    hash: s.screeningEvents.contentHash
  }).from(s.screeningEvents).where(and(inArray(s.screeningEvents.contentHash, unique), eq(s.screeningEvents.resolution, "released")))).map(row => row.hash));
}
export class ScreeningActionError extends Error {}

/**
 * Release an event: a person has read the text and says it is safe. The same
 * text is let through from then on, in any run. Not for text that was only
 * observed, which was let through already.
 */
export async function releaseScreeningEvent(db: Db, id: string, now: Date = new Date()): Promise<void> {
  const [row] = await db.select({
    outcome: s.screeningEvents.outcome,
    chars: s.screeningEvents.contentChars,
    content: s.screeningEvents.content
  }).from(s.screeningEvents).where(eq(s.screeningEvents.id, id)).limit(1);
  if (!row) throw new ScreeningActionError("No screening event with that id");
  if (row.outcome === "observed") throw new ScreeningActionError("This text was let through already, so there is nothing to release");
  // Counted as it was written (JS string length), not by SQLite, which counts an emoji as one.
  if (row.chars > row.content.length) throw new ScreeningActionError("Only part of this text was kept, so it cannot be read in full and is not released");
  await db.update(s.screeningEvents).set({
    resolution: "released",
    resolvedAt: now,
    resolutionNote: null
  }).where(eq(s.screeningEvents.id, id));
}

/** Take a release back: the text is screened again from now on. */
export async function unreleaseScreeningEvent(db: Db, id: string): Promise<void> {
  const [row] = await db.select({
    hash: s.screeningEvents.contentHash
  }).from(s.screeningEvents).where(eq(s.screeningEvents.id, id)).limit(1);
  if (!row) throw new ScreeningActionError("No screening event with that id");
  await db.update(s.screeningEvents).set({
    resolution: null,
    resolvedAt: null,
    resolutionNote: null
  }).where(and(eq(s.screeningEvents.contentHash, row.hash), eq(s.screeningEvents.resolution, "released")));
}

/**
 * Skip: move the log scan past the window this event stopped it on, without
 * that window being reviewed. Only for an event of the log monitoring workflow.
 */
export async function skipScreeningEvent(db: Db, id: string, now: Date = new Date()): Promise<string> {
  const [row] = await db.select({
    workflow: s.screeningEvents.workflow
  }).from(s.screeningEvents).where(eq(s.screeningEvents.id, id)).limit(1);
  if (!row) throw new ScreeningActionError("No screening event with that id");
  if (row.workflow !== "log-monitoring") throw new ScreeningActionError("Only a log monitoring scan has a window to skip");
  let windows: Array<{
    from: number;
    to: number;
  }>;
  try {
    windows = await skipPendingWindows(db, now.getTime());
  } catch (error) {
    throw new ScreeningActionError(error instanceof Error ? error.message : String(error));
  }
  if (!windows.length) throw new ScreeningActionError("The log scan is not stuck on a window: it has already moved on");
  const note = windows.map(window => `Skipped the logs from ${new Date(window.from).toISOString()} to ${new Date(window.to).toISOString()} without review.`).join(" ");
  await db.update(s.screeningEvents).set({
    resolution: "skipped",
    resolvedAt: now,
    resolutionNote: note
  }).where(eq(s.screeningEvents.id, id));
  return note;
}
export async function loadScreening(db: Db, filter: {
  outcome?: ScreeningOutcomeName;
  run?: string;
  workflow?: string;
  limit?: number;
  offset?: number;
} = {}): Promise<ScreeningPayload> {
  const where: SQL[] = [];
  if (filter.outcome) where.push(eq(s.screeningEvents.outcome, filter.outcome));
  if (filter.run) where.push(eq(s.screeningEvents.runId, filter.run));
  if (filter.workflow) where.push(eq(s.screeningEvents.workflow, filter.workflow));
  const matching = where.length ? and(...where) : undefined;

  // The text is left out of a list: it can be a hundred thousand characters a row.
  const {
    content: _content,
    ...columns
  } = getTableColumns(s.screeningEvents);
  const rows = await db.select(columns).from(s.screeningEvents).where(matching).orderBy(desc(s.screeningEvents.at), desc(s.screeningEvents.id)).limit(filter.limit ?? 30).offset(filter.offset ?? 0);
  const [total] = await db.select({
    n: count()
  }).from(s.screeningEvents).where(matching);
  const counts = Object.fromEntries(SCREENING_OUTCOMES.map(name => [name, 0])) as Record<ScreeningOutcomeName, number>;
  for (const row of await db.select({
    outcome: s.screeningEvents.outcome,
    n: count()
  }).from(s.screeningEvents).groupBy(s.screeningEvents.outcome)) {
    counts[row.outcome] = row.n;
  }
  const repeats = await repeatsOf(db, rows.map(row => row.contentHash));
  const released = await releasedOf(db, rows.map(row => row.contentHash));
  return {
    total: total?.n ?? 0,
    counts,
    events: rows.map(row => toEvent(row, repeats.get(row.contentHash) ?? 0, released.has(row.contentHash)))
  };
}
export async function loadScreeningEvent(db: Db, id: string): Promise<ScreeningDetail | undefined> {
  const [row] = await db.select().from(s.screeningEvents).where(eq(s.screeningEvents.id, id)).limit(1);
  if (!row) return undefined;
  const {
    content,
    ...rest
  } = row;
  return {
    ...toEvent(rest, (await repeatsOf(db, [row.contentHash])).get(row.contentHash) ?? 0, (await releasedOf(db, [row.contentHash])).has(row.contentHash)),
    content,
    cut: row.contentChars > content.length
  };
}

/** How many of a run's screens ended each way, for the run's own page. */
export async function screeningOfRun(db: Db, runId: string): Promise<{ outcome: string; n: number }[]> {
  return await db.select({
    outcome: s.screeningEvents.outcome,
    n: sql<number>`count(*)::int`
  }).from(s.screeningEvents).where(eq(s.screeningEvents.runId, runId)).groupBy(s.screeningEvents.outcome);
}

/** Remove screening rows older than `days`. Answers how many. */
export async function sweepScreeningEvents(db: Db, now: Date, days: number): Promise<number> {
  const cutoff = new Date(now.getTime() - days * 24 * 3600_000);
  const [old] = await db.select({
    n: count()
  }).from(s.screeningEvents).where(lt(s.screeningEvents.at, cutoff));
  if (old?.n) await db.delete(s.screeningEvents).where(lt(s.screeningEvents.at, cutoff));
  return old?.n ?? 0;
}
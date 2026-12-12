// The Activity feed, a page at a time, with repeats folded.
//
// The feed used to arrive whole inside /api/home, and every entry carried every
// tool call of its run. One screenshot run made 1,119 calls and narrated each in
// an entry of its own, so the answer held 1,118 × 1,119 calls — 125 MB — and the
// rail could not draw until it landed. So the feed is its
// own read now: fifty entries at a time, newest first, and a run of identical
// messages counts as one entry (see ActivityRepeat in ../../shared/activity).
//
// Paging is by cursor, not offset: an offset shifts under you as new entries
// arrive at the top, and the next page would repeat or skip some.
import { and, asc, desc, eq, gte, inArray, isNull, lt, lte, or, sql, type SQL } from "drizzle-orm";
import type { Db } from "../index";
import * as s from "../schema";
import type { HomeAction, HomeFeedItem, HomeToolCallsPayload } from "../../shared/home";
import type { ActivityEntry, ActivityFilter, ActivityPage } from "../../shared/activity";
import { clock, dayKey, dayLabel, duration, localHour } from "./_format";

export type * from "../../shared/activity";

export const PAGE_SIZE = 50;
const MAX_PAGE_SIZE = 200;
/** Rows read from the database per step while a page fills up. A long repeat
 *  takes several steps; an ordinary page takes one. */
const BATCH = 500;

type Row = typeof s.activityItems.$inferSelect;

export class BadCursorError extends Error {
  constructor(cursor: string) {
    super(`Not a feed cursor: ${cursor}`);
    this.name = "BadCursorError";
  }
}

// ── cursors ──────────────────────────────────────────────────────────────
// "<occurredAt ms>.<id>". The id breaks ties between entries in the same
// millisecond, so the order is total and a page boundary is never ambiguous.

interface Cursor {
  at: Date;
  id: string;
}

export function cursorOf(row: { occurredAt: Date; id: string }): string {
  return `${row.occurredAt.getTime()}.${row.id}`;
}

export function parseCursor(cursor: string): Cursor {
  const dot = cursor.indexOf(".");
  const ms = Number(cursor.slice(0, dot));
  const id = cursor.slice(dot + 1);
  if (dot <= 0 || !Number.isSafeInteger(ms) || !id) throw new BadCursorError(cursor);
  return { at: new Date(ms), id };
}

/** Strictly older than the cursor, in feed order. */
function olderThan(c: Cursor): SQL {
  const t = s.activityItems;
  return or(lt(t.occurredAt, c.at), and(eq(t.occurredAt, c.at), lt(t.id, c.id)))!;
}

/** At or newer than the cursor, in feed order. */
function atOrNewerThan(c: Cursor): SQL {
  const t = s.activityItems;
  return or(gte(t.occurredAt, new Date(c.at.getTime() + 1)), and(eq(t.occurredAt, c.at), gte(t.id, c.id)))!;
}

/** At or older than the cursor, in feed order. */
function atOrOlderThan(c: Cursor): SQL {
  const t = s.activityItems;
  return or(lt(t.occurredAt, c.at), and(eq(t.occurredAt, c.at), lte(t.id, c.id)))!;
}

const FEED_ORDER = [desc(s.activityItems.occurredAt), desc(s.activityItems.id)];

function filterBy(filter: ActivityFilter): SQL | undefined {
  if (filter === "needs-you") return eq(s.activityItems.state, "attention");
  if (filter === "running") return eq(s.activityItems.state, "running");
  return undefined;
}

// ── what folds ───────────────────────────────────────────────────────────

/**
 * The buttons still live on the feed, by the entry they hang off.
 *
 * An action that was pressed, or whose decision is settled, is not drawn — and
 * an entry with nothing to press is one that may fold into a repeat.
 */
async function liveActions(db: Db, subjectIds?: readonly string[]) {
  const open = new Set(
    (await db.select({ id: s.decisions.id }).from(s.decisions).where(eq(s.decisions.state, "open"))).map((d) => d.id),
  );
  const where = subjectIds
    ? and(isNull(s.actions.invokedAt), inArray(s.actions.subjectId, [...subjectIds]))
    : isNull(s.actions.invokedAt);
  const bySubject = new Map<string, HomeAction[]>();
  for (const a of await db.select().from(s.actions).where(where).orderBy(asc(s.actions.ordinal))) {
    if (a.decisionId && !open.has(a.decisionId)) continue;
    const list = bySubject.get(a.subjectId) ?? [];
    list.push({ id: a.id, label: a.label, stance: a.stance, effectKind: a.effectKind, effect: a.effect, decisionId: a.decisionId });
    bySubject.set(a.subjectId, list);
  }
  return { open, bySubject };
}

type Shape = Pick<Row, "id" | "occurredAt" | "state" | "title" | "badge" | "workflowId" | "decisionId">;

/** What makes two entries "the same message", or null for one that never folds. */
function repeatKey(row: Shape, open: ReadonlySet<string>, withButtons: ReadonlySet<string>): string | null {
  if (withButtons.has(row.id)) return null;
  if (row.decisionId && open.has(row.decisionId)) return null;
  return JSON.stringify([row.state, row.title, row.badge, row.workflowId]);
}

interface Run<R> {
  key: string | null;
  rows: R[];
}

/**
 * Fold a stream of rows, newest first, into entries — stopping once `limit`
 * entries are full and the next row would start another. A run is never split
 * across two pages, because the page only ends where the message changes.
 */
async function fold<R extends Shape>(
  read: (after: Cursor | null) => Promise<R[]>,
  start: Cursor | null,
  limit: number,
  keyOf: (row: R) => string | null,
): Promise<{ runs: Run<R>[]; next: string | null }> {
  const runs: Run<R>[] = [];
  let after = start;
  for (;;) {
    const rows = await read(after);
    for (const row of rows) {
      const key = keyOf(row);
      const last = runs.at(-1);
      if (last && key != null && last.key === key) {
        last.rows.push(row);
        continue;
      }
      if (runs.length === limit) return { runs, next: cursorOf(last!.rows.at(-1)!) };
      runs.push({ key, rows: [row] });
    }
    if (rows.length < BATCH) return { runs, next: null };
    const tail = rows.at(-1)!;
    after = { at: tail.occurredAt, id: tail.id };
  }
}

// ── drawing an entry ─────────────────────────────────────────────────────

/** The design groups the feed by day, and calls today's early entries
 *  "this morning" rather than "today". */
export function sectionLabel(occurredAt: Date, now: Date): string {
  const today = dayKey(now);
  const yesterday = dayKey(new Date(now.getTime() - 86_400_000));
  const key = dayKey(occurredAt);
  if (key === today) return localHour(occurredAt) < 12 ? "This morning" : "Today";
  if (key === yesterday) return "Yesterday";
  return dayLabel(occurredAt);
}

function span(newest: Date, oldest: Date): string {
  if (dayKey(newest) === dayKey(oldest)) return `${clock(oldest)}–${clock(newest)}`;
  return `${dayLabel(oldest)} ${clock(oldest)} – ${dayLabel(newest)} ${clock(newest)}`;
}

/**
 * The entries' prose and buttons — read for the entries on this page only.
 * Tool calls are read when asked for (loadActivityToolCalls).
 */
async function draw(db: Db, rows: readonly Row[], open: ReadonlySet<string>, actions: Map<string, HomeAction[]>): Promise<HomeFeedItem[]> {
  if (!rows.length) return [];
  const ids = rows.map((r) => r.id);

  const accounts = new Map<string, string>();
  for (const n of await db
    .select({ subjectId: s.narratives.subjectId, text: s.narratives.text })
    .from(s.narratives)
    .where(and(eq(s.narratives.slot, "account"), inArray(s.narratives.subjectId, ids)))
    ) {
    accounts.set(n.subjectId, n.text);
  }

  return rows.map((item) => {
    const isGate = item.decisionId != null && open.has(item.decisionId);
    return {
      id: item.id,
      state: item.state,
      title: item.title,
      badge: item.badge,
      // A running item is dated from when it started, not when it will end.
      time: item.state === "running" ? `since ${clock(item.occurredAt)}` : clock(item.occurredAt),
      framed: item.framed,
      prominent: item.prominence === "prominent",
      account: accounts.get(item.id) ?? null,
      toolSummary: item.toolSummary,
      hasToolCalls: item.runId != null,
      progress:
        item.progressValue != null && item.progressTotal != null
          ? { value: item.progressValue, total: item.progressTotal }
          : null,
      decisionId: isGate ? item.decisionId : null,
      actions: isGate || !item.decisionId ? (actions.get(item.id) ?? []) : [],
    };
  });
}

function clampLimit(limit: number | undefined): number {
  if (limit == null || !Number.isFinite(limit)) return PAGE_SIZE;
  return Math.min(MAX_PAGE_SIZE, Math.max(1, Math.floor(limit)));
}

// ── the reads ────────────────────────────────────────────────────────────

export interface ActivityQuery {
  /** A cursor from the previous page's `next`. */
  before?: string;
  limit?: number;
  filter?: ActivityFilter;
  now?: Date;
}

/** One page of the feed, repeats folded. */
export async function loadActivity(db: Db, query: ActivityQuery = {}): Promise<ActivityPage> {
  const now = query.now ?? new Date();
  const limit = clampLimit(query.limit);
  const where = filterBy(query.filter ?? "all");
  const { open, bySubject } = await liveActions(db);
  const withButtons = new Set(bySubject.keys());

  const { runs, next } = await fold<Row>(
    (after) =>
      db
        .select()
        .from(s.activityItems)
        .where(and(isNull(s.activityItems.dismissedAt), where, after ? olderThan(after) : undefined))
        .orderBy(...FEED_ORDER)
        .limit(BATCH)
        ,
    query.before ? parseCursor(query.before) : null,
    limit,
    (row) => repeatKey(row, open, withButtons),
  );

  const drawn = await draw(db, runs.map((r) => r.rows[0]!), open, bySubject);
  const entries: ActivityEntry[] = runs.map((run, i) => {
    const newest = run.rows[0]!;
    const oldest = run.rows.at(-1)!;
    return {
      section: sectionLabel(newest.occurredAt, now),
      item: drawn[i]!,
      repeat:
        run.rows.length > 1
          ? { count: run.rows.length, span: span(newest.occurredAt, oldest.occurredAt), from: cursorOf(newest), through: cursorOf(oldest) }
          : null,
    };
  });
  return { entries, next };
}

/** The rows of one repeat, newest first: the entries between `from` and
 *  `through` (inclusive) that still say what `from` says. */
export async function repeatRows(db: Db, from: string, through: string): Promise<{ where: SQL } | null> {
  const first = parseCursor(from);
  const last = parseCursor(through);
  const [head] = await db.select().from(s.activityItems).where(eq(s.activityItems.id, first.id)).limit(1);
  if (!head) return null;
  const t = s.activityItems;
  return {
    where: and(
      isNull(t.dismissedAt),
      atOrOlderThan(first),
      atOrNewerThan(last),
      eq(t.state, head.state),
      eq(t.title, head.title),
      head.badge == null ? isNull(t.badge) : eq(t.badge, head.badge),
      head.workflowId == null ? isNull(t.workflowId) : eq(t.workflowId, head.workflowId),
    )!,
  };
}

export interface RepeatQuery {
  from: string;
  through: string;
  before?: string;
  limit?: number;
  now?: Date;
}

/** One page of what a repeat folded away, each entry on its own. */
export async function loadActivityRepeat(db: Db, query: RepeatQuery): Promise<ActivityPage> {
  const now = query.now ?? new Date();
  const limit = clampLimit(query.limit);
  const range = await repeatRows(db, query.from, query.through);
  if (!range) return { entries: [], next: null };
  const before = query.before ? parseCursor(query.before) : null;

  const rows = await db
    .select()
    .from(s.activityItems)
    .where(and(range.where, before ? olderThan(before) : undefined))
    .orderBy(...FEED_ORDER)
    .limit(limit + 1)
    ;
  const page = rows.slice(0, limit);
  const { open, bySubject } = await liveActions(db, page.map((r) => r.id));
  const drawn = await draw(db, page, open, bySubject);
  return {
    entries: drawn.map((item, i) => ({ section: sectionLabel(page[i]!.occurredAt, now), item, repeat: null })),
    next: rows.length > limit ? cursorOf(page.at(-1)!) : null,
  };
}

/**
 * How many entries the feed holds, counted the way it is drawn: a repeat is
 * one. Reads only the columns that decide folding, so it stays cheap for the
 * rail even when the table is long.
 */
export async function countActivityEntries(db: Db): Promise<number> {
  const { open, bySubject } = await liveActions(db);
  const withButtons = new Set(bySubject.keys());
  let count = 0;
  let previous: string | null | undefined;
  for (const row of await db
    .select({
      id: s.activityItems.id,
      occurredAt: s.activityItems.occurredAt,
      state: s.activityItems.state,
      title: s.activityItems.title,
      badge: s.activityItems.badge,
      workflowId: s.activityItems.workflowId,
      decisionId: s.activityItems.decisionId,
    })
    .from(s.activityItems)
    .where(isNull(s.activityItems.dismissedAt))
    .orderBy(...FEED_ORDER)
    ) {
    const key = repeatKey(row, open, withButtons);
    if (key == null || key !== previous) count++;
    previous = key;
  }
  return count;
}

/** The most calls one strip lists; the run's trace has the rest. */
export const TOOL_CALL_LIMIT = 100;

/** The tool calls of the run behind one entry, or null for no such entry. */
export async function loadActivityToolCalls(db: Db, itemId: string): Promise<HomeToolCallsPayload | null> {
  const [item] = await db
    .select({ runId: s.activityItems.runId })
    .from(s.activityItems)
    .where(eq(s.activityItems.id, itemId))
    .limit(1)
    ;
  if (!item) return null;
  if (!item.runId) return { calls: [], more: 0 };
  const steps = await db
    .select({ name: s.runSteps.name, detail: s.runSteps.detail, durationMs: s.runSteps.durationMs })
    .from(s.runSteps)
    .where(and(eq(s.runSteps.isTool, true), eq(s.runSteps.runId, item.runId)))
    .orderBy(asc(s.runSteps.ordinal))
    .limit(TOOL_CALL_LIMIT + 1)
    ;
  const [{ n } = { n: 0 }] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(s.runSteps)
    .where(and(eq(s.runSteps.isTool, true), eq(s.runSteps.runId, item.runId)))
    ;
  return {
    calls: steps.slice(0, TOOL_CALL_LIMIT).map((step) => ({ name: step.name, arg: step.detail, duration: duration(step.durationMs) })),
    more: Math.max(0, n - TOOL_CALL_LIMIT),
  };
}

// The feed a page at a time, with repeated messages folded.
//
// What these guard: a run of the same message is one entry and anything
// different breaks it; a page ends only where the message changes, so a run is
// never split; filters and cursors compose; the rail counts what is drawn; and
// dismissing a run clears exactly that run.
import { Elysia } from "elysia";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { ulid } from "../ids";
import type { Db } from "../index";
import { createTestDb } from "../test";
import * as s from "../schema";
import { TOOL_CALL_LIMIT, countActivityEntries, loadActivity, loadActivityRepeat, loadActivityToolCalls, parseCursor, type ActivityPage } from "./activity";
import { dismissActivityRepeat } from "../mutations/dismissActivity";
import { loadHome } from "./home";
import { createUiRoutes } from "../../http/routes/ui";

let db: Db;
let teardown: () => Promise<void>;
const NOW = new Date("2026-10-27T15:00:00Z");
let minute = 0;

beforeEach(async () => {
  const t = await createTestDb("activity-query");
  db = t.db;
  teardown = t.teardown;
  minute = 0;
});

afterEach(async () => {
  await teardown();
});

/** Add one entry, a minute older than the last, so insertion order is feed order. */
async function add(title: string, over: Partial<typeof s.activityItems.$inferInsert> = {}): Promise<string> {
  const at = new Date(NOW.getTime() - ++minute * 60_000);
  const id = ulid(at.getTime());
  await db.insert(s.entities).values({ id, kind: "activity_item", createdAt: at, updatedAt: at });
  await db.insert(s.activityItems).values({ id, occurredAt: at, state: "failed", title, ...over });
  return id;
}

async function addMany(n: number, title: string, over: Partial<typeof s.activityItems.$inferInsert> = {}) {
  for (let i = 0; i < n; i++) await add(title, over);
}

/** Give an entry a live gate: an open decision and a button on it. */
async function gate(itemId: string) {
  const at = new Date(NOW.getTime() - minute * 60_000);
  const decisionId = ulid();
  await db.insert(s.entities).values({ id: decisionId, kind: "decision", createdAt: at, updatedAt: at });
  await db.insert(s.decisions)
    .values({ id: decisionId, subjectId: itemId, title: "Retry?", body: "", state: "open", blocking: false, openedAt: at });
  await db.update(s.activityItems).set({ decisionId }).where(idEq(itemId));
  await db.insert(s.actions)
    .values({ id: ulid(), subjectId: itemId, decisionId, ordinal: 0, label: "Retry", stance: "danger", effectKind: "resolve", effect: {}, createdAt: at });
}

const idEq = (id: string) => eq(s.activityItems.id, id);

const shape = (page: ActivityPage) => page.entries.map((e) => [e.item.title, e.repeat?.count ?? 1]);

describe("folding", () => {
  test("a run of the same message is one entry, and anything different breaks it", async () => {
    await addMany(3, "no tool called tavily_search");
    await add("collections_save_screenshot ran", { state: "done" });
    await addMany(2, "no tool called tavily_search");

    const page = await loadActivity(db, { now: NOW });
    expect(shape(page)).toEqual([
      ["no tool called tavily_search", 3],
      ["collections_save_screenshot ran", 1],
      ["no tool called tavily_search", 2],
    ]);
    expect(page.next).toBeNull();
  });

  test("successes fold too: any identical message does", async () => {
    await addMany(4, "okf_create ran and finished.", { state: "done", badge: "okf.write" });
    expect(shape(await loadActivity(db, { now: NOW }))).toEqual([["okf_create ran and finished.", 4]]);
  });

  test("the same title in a different state or badge is a different message", async () => {
    await add("sync", { state: "failed" });
    await add("sync", { state: "done" });
    await add("sync", { state: "done", badge: "calendar.write" });
    expect(shape(await loadActivity(db, { now: NOW }))).toEqual([
      ["sync", 1],
      ["sync", 1],
      ["sync", 1],
    ]);
  });

  test("an entry still asking for an answer is never folded", async () => {
    await addMany(2, "Approve the retry?", { state: "attention" });
    await gate(await add("Approve the retry?", { state: "attention" }));
    await addMany(2, "Approve the retry?", { state: "attention" });
    expect(shape(await loadActivity(db, { now: NOW }))).toEqual([
      ["Approve the retry?", 2],
      ["Approve the retry?", 1],
      ["Approve the retry?", 2],
    ]);
  });

  test("the drawn entry is the newest, and the span reads oldest to newest", async () => {
    const newest = await add("no tool called tavily_search");
    await addMany(2, "no tool called tavily_search");
    const [entry] = (await loadActivity(db, { now: NOW })).entries;
    expect(entry?.item.id).toBe(newest);
    expect(entry?.repeat?.span).toMatch(/^\d\d:\d\d–\d\d:\d\d$/);
    expect(parseCursor(entry!.repeat!.from).id).toBe(newest);
  });
});

describe("paging", () => {
  test("pages hold `limit` entries and chain by cursor without gaps or repeats", async () => {
    for (let i = 0; i < 7; i++) await add(`entry ${i}`);
    const first = await loadActivity(db, { now: NOW, limit: 3 });
    const second = await loadActivity(db, { now: NOW, limit: 3, before: first.next! });
    const third = await loadActivity(db, { now: NOW, limit: 3, before: second.next! });
    expect([...first.entries, ...second.entries, ...third.entries].map((e) => e.item.title)).toEqual(
      [0, 1, 2, 3, 4, 5, 6].map((i) => `entry ${i}`),
    );
    expect(third.next).toBeNull();
  });

  test("a repeat at the page boundary is never split", async () => {
    await add("a");
    await add("b");
    await addMany(600, "no tool called tavily_search"); // longer than one read batch
    await add("c");

    const first = await loadActivity(db, { now: NOW, limit: 3 });
    expect(shape(first)).toEqual([
      ["a", 1],
      ["b", 1],
      ["no tool called tavily_search", 600],
    ]);
    const second = await loadActivity(db, { now: NOW, limit: 3, before: first.next! });
    expect(shape(second)).toEqual([["c", 1]]);
    expect(second.next).toBeNull();
  });

  test("filters apply before paging, so a match on an unloaded page is still found", async () => {
    await add("running now", { state: "running" });
    for (let i = 0; i < 10; i++) await add(`noise ${i}`);
    await add("needs you", { state: "attention" });

    expect(shape(await loadActivity(db, { now: NOW, filter: "needs-you", limit: 2 }))).toEqual([["needs you", 1]]);
    expect(shape(await loadActivity(db, { now: NOW, filter: "running" }))).toEqual([["running now", 1]]);
  });

  test("dismissed entries are not drawn", async () => {
    const gone = await add("gone");
    await add("kept");
    await db.update(s.activityItems).set({ dismissedAt: NOW }).where(idEq(gone));
    expect(shape(await loadActivity(db, { now: NOW }))).toEqual([["kept", 1]]);
  });
});

describe("a repeat, opened", () => {
  test("lists its members a page at a time and stops at its own edges", async () => {
    await add("before");
    await addMany(5, "no tool called tavily_search");
    await add("after");
    const run = (await loadActivity(db, { now: NOW })).entries[1]!.repeat!;

    const first = await loadActivityRepeat(db, { from: run.from, through: run.through, limit: 3, now: NOW });
    const second = await loadActivityRepeat(db, { from: run.from, through: run.through, before: first.next!, limit: 3, now: NOW });
    expect(first.entries.length).toBe(3);
    expect(second.entries.length).toBe(2);
    expect(second.next).toBeNull();
    for (const e of [...first.entries, ...second.entries]) expect(e.item.title).toBe("no tool called tavily_search");
  });
});

describe("dismissing a repeat", () => {
  test("clears that run and nothing either side of it", async () => {
    await add("before");
    await addMany(4, "no tool called tavily_search");
    await add("after");
    await addMany(2, "no tool called tavily_search");
    const run = (await loadActivity(db, { now: NOW })).entries[1]!.repeat!;

    expect(await dismissActivityRepeat(db, run.from, run.through, NOW)).toBe(4);
    expect(shape(await loadActivity(db, { now: NOW }))).toEqual([
      ["before", 1],
      ["after", 1],
      ["no tool called tavily_search", 2],
    ]);
  });
});

describe("the rail's count", () => {
  test("counts entries as drawn: a repeat is one", async () => {
    await addMany(1043, "no tool called tavily_search");
    await add("collections_save_screenshot ran", { state: "done" });
    await addMany(19, "no tool called tavily_extract");
    expect(await countActivityEntries(db)).toBe(3);
    const activity = (await loadHome(db, NOW)).rail.groups.flatMap((g) => g.items).find((i) => i.label === "Activity");
    expect(activity?.count).toBe(3);
  });

  test("the home read stays small however long the feed is", async () => {
    await addMany(1000, "no tool called tavily_search");
    expect(JSON.stringify(await loadHome(db, NOW)).length).toBeLessThan(4_000);
  });
});

describe("tool calls", () => {
  /** One run that made `calls` tool calls and narrated each in its own entry —
   *  the shape of the runaway screenshot run. */
  async function runaway(calls: number) {
    const at = new Date(NOW.getTime() - 3_600_000);
    const mint = async (kind: (typeof s.ENTITY_KIND)[number]) => {
      const id = ulid();
      await db.insert(s.entities).values({ id, kind, createdAt: at, updatedAt: at });
      return id;
    };
    const workflowId = await mint("workflow");
    await db.insert(s.workflows).values({ id: workflowId, slug: "screenshots", name: "Screenshots", triggerKind: "on_demand", createdAt: at });
    const runId = await mint("workflow_run");
    await db.insert(s.workflowRuns).values({ id: runId, workflowId, ordinal: 1, trigger: "manual", state: "done", startedAt: at });
    for (let i = 0; i < calls; i++) {
      await db.insert(s.runSteps).values({ id: await mint("run_step"), runId, ordinal: i, name: "collections_save_screenshot", isTool: true, durationMs: 100 });
      await add("collections_save_screenshot ran and finished.", { state: "done", runId, workflowId, toolSummary: "1 tool call" });
    }
  }

  test("the feed carries none of them, however long the run", async () => {
    await runaway(300);
    const page = await loadActivity(db, { now: NOW });
    expect(page.entries[0]?.item.hasToolCalls).toBe(true);
    expect(JSON.stringify(page).length).toBeLessThan(5_000);
  });

  test("opening the strip reads them, capped, and says how many more", async () => {
    await runaway(TOOL_CALL_LIMIT + 20);
    const [entry] = (await loadActivity(db, { now: NOW })).entries;
    const calls = (await loadActivityToolCalls(db, entry!.item.id))!;
    expect(calls.calls.length).toBe(TOOL_CALL_LIMIT);
    expect(calls.more).toBe(20);
  });

  test("an entry with no run has none, and an unknown entry is not found", async () => {
    const id = await add("a note");
    expect(await loadActivityToolCalls(db, id)).toEqual({ calls: [], more: 0 });
    expect(await loadActivityToolCalls(db, "nope")).toBeNull();
  });
});

describe("the routes", () => {
  test("a malformed cursor is refused, not read as the first page", async () => {
    const app = new Elysia().use(createUiRoutes(() => db));
    const response = await app.handle(new Request("http://localhost/api/activity?before=nonsense"));
    expect(response.status).toBe(400);
  });

  test("dismiss answers with how many it cleared", async () => {
    await addMany(3, "no tool called tavily_search");
    const run = (await loadActivity(db, { now: NOW })).entries[0]!.repeat!;
    const app = new Elysia().use(createUiRoutes(() => db));
    const response = await app.handle(
      new Request("http://localhost/api/activity/repeat/dismiss", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ from: run.from, through: run.through }),
      }),
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ dismissed: 3 });
  });
});

// The stores a workflow run is kept in, and what expires.
//
// What these guard: runs are claimed first in, first out, one process at a
// time; a stopped run's children wait; a change of state is applied only from
// the state it was expected in; and what a finished run left behind goes after
// thirty days while the record of which keys finished stays.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { contentHash, type NewRun } from "@elicollinson/solenoid-engine";
import { eq } from "drizzle-orm";
import { DrizzleCheckpointStore } from "../../db/chatCheckpoints";
import { createTestDb } from "../../db/test";
import type { Db } from "../../db";
import * as s from "../../db/schema";
import { retentionDays, sweepExpiredRuns } from "./retention";
import { DrizzleIdempotencyStore, DrizzleListStore, DrizzleQueueStore, DrizzleScratchStore, runGrants, setRunGrant } from "./store";

let db: Db;
let teardown: () => Promise<void>;
let clock: number;
let store: DrizzleQueueStore;

beforeEach(async () => {
  const t = await createTestDb("workflows-v2-store");
  db = t.db; teardown = t.teardown;
  clock = Date.parse("2026-11-30T12:00:00Z");
  store = new DrizzleQueueStore(db, () => new Date(clock++));
  const at = new Date(clock);
  await db.insert(s.entities).values({ id: "wf", kind: "workflow", createdAt: at, updatedAt: at });
  await db.insert(s.workflows).values({ id: "wf", slug: "w", name: "W", triggerKind: "on_demand", createdAt: at });
});
afterEach(async () => {
  await teardown();
});

/** A workflow run row, and the parent agent run that has its id. */
async function parent(id: string): Promise<void> {
  const at = new Date(clock);
  await db.insert(s.entities).values({ id, kind: "workflow_run", createdAt: at, updatedAt: at });
  await db.insert(s.workflowRuns).values({ id, workflowId: "wf", ordinal: Number(id.replace(/\D/g, "")) || 1, trigger: "manual", state: "queued" });
  await store.insert([{ id, role: "parent", rootId: id, scope: "wf", skill: "sweep", skillRevision: 1, key: "parent", params: {}, items: [] }]);
}
const child = (id: string, rootId: string, key = id): NewRun => ({
  id, role: "child", rootId, scope: "wf", batchId: "b1", skill: "ingest", skillRevision: 1, key,
  params: { limit: 2 }, items: [{ key, ref: { kind: "photo", id: key, version: "h" } }],
});

describe("the queue store", () => {
  test("a run reads back as it was written", async () => {
    await parent("run1");
    await store.insert([child("c1", "run1")]);
    expect((await store.get("c1"))).toMatchObject({
      id: "c1", role: "child", rootId: "run1", scope: "wf", batchId: "b1", skill: "ingest", state: "queued",
      attempts: 0, params: { limit: 2 }, items: [{ key: "c1", ref: { kind: "photo", id: "c1", version: "h" } }],
    });
    expect((await store.get("nope"))).toBeUndefined();
  });

  test("claims the longest queued of a role, and never the same run twice", async () => {
    await parent("run1");
    expect((await store.claim("parent", "w1"))?.id).toBe("run1");
    await store.insert([child("c1", "run1"), child("c2", "run1"), child("c3", "run1")]);
    expect((await store.claim("child", "w1"))).toMatchObject({ id: "c1", state: "running", worker: "w1" });
    expect((await store.claim("child", "w2"))?.id).toBe("c2");
    expect((await store.claim("parent", "w1"))).toBeUndefined();
    expect((await store.claim("child", "w1"))?.id).toBe("c3");
    expect((await store.claim("child", "w1"))).toBeUndefined();
  });

  test("a child is not claimed while its parent is stopped, and is once it is not", async () => {
    await parent("run1");
    await store.insert([child("c1", "run1")]);
    await store.update("run1", ["queued"], { state: "stopped" });
    expect((await store.claim("child", "w1"))).toBeUndefined();
    await store.update("run1", ["stopped"], { state: "queued" });
    expect((await store.claim("child", "w1"))?.id).toBe("c1");
  });

  test("a change is applied only from the state it expected", async () => {
    await parent("run1");
    expect((await store.update("run1", ["running"], { state: "done" }))).toBe(false);
    expect((await store.get("run1"))!.state).toBe("queued");
    expect((await store.update("run1", ["queued"], { state: "paused", pause: { capability: "c.write", tool: "c_save", interruptId: "i1", at: "2026-11-30T12:00:00.000Z" } }))).toBe(true);
    // An answer and a cancel arrive together: only the first finds it paused.
    expect((await store.update("run1", ["paused"], { state: "queued", pause: null, resume: { kind: "answer", interruptId: "i1", allow: true } }))).toBe(true);
    expect((await store.update("run1", ["paused"], { state: "cancelled" }))).toBe(false);
    expect((await store.get("run1"))).toMatchObject({ state: "queued", resume: { kind: "answer", interruptId: "i1", allow: true } });
    expect((await store.get("run1"))!.pause).toBeUndefined();
  });

  test("lists by root, role, state, batch and skill, oldest first", async () => {
    await parent("run1");
    await parent("run2");
    await store.insert([child("c1", "run1"), child("c2", "run1"), child("c3", "run2")]);
    await store.update("c2", ["queued"], { state: "done", output: { outcome: "saved" } });
    expect((await store.list({ rootId: "run1", role: "child" })).map((r) => r.id)).toEqual(["c1", "c2"]);
    expect((await store.list({ rootId: "run1", states: ["done"] })).map((r) => [r.id, r.output])).toEqual([["c2", { outcome: "saved" }]]);
    expect((await store.list({ role: "child", skill: "ingest", batchId: "b1" }))).toHaveLength(3);
    expect((await store.list({ states: [] }))).toEqual([]);
  });

  test("keeps children ordered across batch boundaries without duplicates", async () => {
    await parent("root");
    await store.insert([
      child("child-c", "root"),
      child("child-a", "root"),
      child("child-b", "root"),
    ]);
    // The root is in chunk one and the children are in chunk two. Each child
    // matches both queries, and insert() gives them distinct microseconds.
    const ids = [
      "root",
      ...Array.from({ length: 499 }, (_, i) => `missing-${i}`),
      "child-c",
      "child-a",
      "child-b",
    ];
    const result = await store.parentAndChildren(ids);
    expect(result.get("root")?.children.map((run) => run.id)).toEqual(["child-c", "child-a", "child-b"]);
  });

  test("keeps what became of a key, and a workflow's state only once it is committed", async () => {
    await parent("run1");
    await store.putKey({ scope: "wf", skill: "ingest", key: "k", outcome: "failed", attempts: 1, revision: 1, updatedAt: "2026-11-30T12:00:00.000Z" });
    await store.putKey({ scope: "wf", skill: "ingest", key: "k", outcome: "dead", attempts: 3, revision: 1, updatedAt: "2026-11-30T13:00:00.000Z" });
    expect((await store.key("wf", "ingest", "k"))).toMatchObject({ outcome: "dead", attempts: 3 });
    expect((await store.key("wf", "ingest", "other"))).toBeUndefined();

    await store.stageState("run1", { cursor: 7 });
    expect((await store.stagedState("run1"))).toEqual({ value: { cursor: 7 } });
    expect((await store.state("wf"))).toBeUndefined();
    await store.commitState("run1", "wf");
    expect((await store.state("wf"))).toEqual({ cursor: 7 });
    expect((await store.stagedState("run1"))).toBeUndefined();
  });

  test("a run's own grants are kept on the run", async () => {
    await parent("run1");
    await setRunGrant(db, "run1", "collections.write", "allow");
    await setRunGrant(db, "run1", "okf.write", "deny");
    expect(await runGrants(db, "run1")).toEqual({ "collections.write": "allow", "okf.write": "deny" });
    expect(await runGrants(db, "nope")).toEqual({});
  });
});

describe("lists, scratch and kept results", () => {
  test("a list keeps its items in order", async () => {
    await parent("run1");
    const lists = new DrizzleListStore(db);
    const list = await lists.create({ rootId: "run1", items: [{ key: "a", ref: { kind: "photo", id: "a" } }, { key: "b", ref: { kind: "photo", id: "b" } }] });
    expect(list).toMatchObject({ kind: "list", count: 2 });
    expect((await lists.read(list.id))?.map((item) => item.key)).toEqual(["a", "b"]);
    expect(await lists.read("nope")).toBeUndefined();
  });

  test("scratch is named by its hash, written once, and stays private once it is", async () => {
    const scratch = new DrizzleScratchStore(db);
    const ref = await scratch.put({ text: "a question", private: false });
    expect(ref).toEqual({ kind: "scratch", id: contentHash("a question") });
    await scratch.put({ text: "a question", private: true });
    await scratch.put({ text: "a question", private: false });
    expect(await scratch.get(ref.id)).toEqual({ text: "a question", private: true });
    expect(await db.select().from(s.scratchContent)).toHaveLength(1);
  });

  test("a kept result is the first one", async () => {
    await parent("run1");
    const kept = new DrizzleIdempotencyStore(db);
    expect(await kept.get("k")).toBeUndefined();
    await kept.put("k", { result: { saved: 1 }, tool: "c_save", rootId: "run1" });
    await kept.put("k", { result: { saved: 2 }, tool: "c_save", rootId: "run1" });
    expect(await kept.get("k")).toEqual({ result: { saved: 1 } });
  });
});

describe("retention", () => {
  test("thirty days unless the setting says otherwise", async () => {
    expect(retentionDays({})).toBe(30);
    expect(retentionDays({ WORKFLOW_RETENTION_DAYS: "7" })).toBe(7);
    expect(retentionDays({ WORKFLOW_RETENTION_DAYS: "nonsense" })).toBe(30);
  });

  test("what a run left behind goes thirty days after it came to rest, and the finished keys stay", async () => {
    const now = new Date("2026-11-30T12:00:00Z");
    const days = (n: number) => new Date(now.getTime() - n * 24 * 3600_000).toISOString();
    const checkpoints = new DrizzleCheckpointStore(db);
    const lists = new DrizzleListStore(db);
    const scratch = new DrizzleScratchStore(db);
    const kept = new DrizzleIdempotencyStore(db);

    for (const [id, ended] of [["run1", 31], ["run2", 29]] as const) {
      await parent(id);
      await store.insert([child(`${id}-c`, id)]);
      await store.update(`${id}-c`, undefined, { state: "done", endedAt: days(ended) });
      await store.update(id, undefined, { state: "done", endedAt: days(ended) });
      await store.putKey({ scope: "wf", skill: "ingest", key: `${id}-c`, outcome: "done", attempts: 0, revision: 1, updatedAt: days(ended) });
      await lists.create({ rootId: id, items: [] });
      await scratch.put({ text: `text of ${id}`, private: false, rootId: id });
      await kept.put(`key-${id}`, { result: 1, tool: "t", rootId: id });
      await checkpoints.save({ sessionId: id, status: "idle", kind: "turn_end", device: { id: "d", name: "d" }, transcript: [], thread: [] });
    }
    // Paused, so not at rest: however old, its clock has not started.
    await parent("run3");
    await store.insert([child("run3-c", "run3")]);
    await store.update("run3", undefined, { state: "sleeping" });
    await db.update(s.agentRuns).set({ updatedAt: new Date(days(90)), createdAt: new Date(days(90)) }).where(eq(s.agentRuns.rootId, "run3"));

    expect(await sweepExpiredRuns(db, now, 30)).toBe(1);
    expect((await store.list({ role: "child" })).map((r) => r.id).sort()).toEqual(["run2-c", "run3-c"]);
    expect(await db.select({ id: s.referenceLists.rootId }).from(s.referenceLists)).toEqual([{ id: "run2" }]);
    expect(await db.select({ id: s.scratchContent.rootId }).from(s.scratchContent)).toEqual([{ id: "run2" }]);
    expect(await kept.get("key-run1")).toBeUndefined();
    expect(await kept.get("key-run2")).toBeDefined();
    expect(await checkpoints.load("run1")).toBeUndefined();
    expect(await checkpoints.load("run2")).toBeDefined();
    // The parent's own row and the record of what finished are kept.
    expect((await store.get("run1"))?.state).toBe("done");
    expect((await store.key("wf", "ingest", "run1-c"))?.outcome).toBe("done");
    // Nothing more to clear the second time.
    expect(await sweepExpiredRuns(db, now, 30)).toBe(0);
  });

  test("a stopped run rests from its last change", async () => {
    const now = new Date("2026-11-30T12:00:00Z");
    await parent("run1");
    await store.insert([child("run1-c", "run1")]);
    await store.update("run1", undefined, { state: "stopped" });
    expect(await sweepExpiredRuns(db, now, 30)).toBe(0);
    await db.update(s.agentRuns).set({ updatedAt: new Date(now.getTime() - 31 * 24 * 3600_000) }).where(eq(s.agentRuns.id, "run1"));
    expect(await sweepExpiredRuns(db, now, 30)).toBe(1);
    expect((await store.list({ role: "child" }))).toEqual([]);
  });
});

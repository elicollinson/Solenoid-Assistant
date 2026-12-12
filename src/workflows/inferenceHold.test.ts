// Lending the inference host out: holds, what they report, and the routes
// another machine's scripts call. That the worker's queue claims nothing while
// one is live is ./v2/runtime.test.ts's to check.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { type Db } from "../db";
import { createTestDb } from "../db/test";
import * as s from "../db/schema";
import { createInferenceRoutes } from "../http/routes/inference";
import { chatBusy, holdForChat, holdInference, inferenceHeld, inferenceStatus, releaseForChat, releaseInference, type InferenceHoldStatus } from "./inferenceHold";
import { ensureBuiltinSkills } from "../db/skills";
import { requestWorkflowRun } from "./runner";
import { syncWorkflowCatalog } from "./sync";
import { linkCatalogSkills } from "./v2/link";

let db: Db;
let teardown: () => Promise<void>;
const at = (minutes: number) => new Date(Date.UTC(2026, 9, 24, 3, minutes));

beforeEach(async () => {
  const t = await createTestDb("inference-hold");
  db = t.db;
  teardown = t.teardown;
  await syncWorkflowCatalog(db);
  await ensureBuiltinSkills(db);
  await linkCatalogSkills(db);
});

afterEach(async () => {
  await teardown();
});

describe("holds", () => {
  test("are named, so one holder releasing leaves another's hold in place", async () => {
    await holdInference(db, { holder: "evals:a" }, at(0));
    await holdInference(db, { holder: "evals:b", reason: "sweep" }, at(1));
    expect((await releaseInference(db, "evals:a", at(2))).holds.map((hold) => hold.holder)).toEqual(["evals:b"]);
    expect(await inferenceHeld(db, at(2))).toBe(true);
    expect((await releaseInference(db, "evals:b", at(3))).held).toBe(false);
  });

  test("renew rather than stack when the same holder asks again", async () => {
    await holdInference(db, { holder: "evals", minutes: 10 }, at(0));
    const renewed = await holdInference(db, { holder: "evals", minutes: 60 }, at(5));
    expect(renewed.holds).toHaveLength(1);
    expect(renewed.holds[0]!.expiresAt).toBe(at(65).toISOString());
  });

  test("expire, so a script that dies before releasing cannot pause forever", async () => {
    await holdInference(db, { holder: "evals", minutes: 10 }, at(0));
    expect(await inferenceHeld(db, at(9))).toBe(true);
    expect(await inferenceHeld(db, at(10))).toBe(false);
    // And the lapsed one does not block the same holder from holding again.
    expect((await holdInference(db, { holder: "evals", minutes: 10 }, at(20))).held).toBe(true);
  });

  test("refuse a holder name that could not be released safely", async () => {
    await expect(holdInference(db, { holder: "evals; drop" })).rejects.toThrow();
  });
});

describe("a chat turn's own hold", () => {
  test("is seen by the workflow queue and not by anything that queues a run a person asked for", async () => {
    const now = new Date("2026-11-30T12:00:00Z");
    await holdForChat(db, "conversation-1", now);
    expect(await chatBusy(db, now)).toBe(true);
    // Not a hold in the other sense: a run asked for from chat still starts, and an eval script's status is unchanged.
    expect(await inferenceHeld(db, now)).toBe(false);
    expect((await inferenceStatus(db, now)).holds).toEqual([]);

    await holdForChat(db, "conversation-2", now);
    await releaseForChat(db, "conversation-1", now);
    expect(await chatBusy(db, now)).toBe(true);
    await releaseForChat(db, "conversation-2", now);
    expect(await chatBusy(db, now)).toBe(false);
  });

  test("runs out on its own, so a server that died mid-turn does not hold the queue for long", async () => {
    const now = new Date("2026-11-30T12:00:00Z");
    await holdForChat(db, "conversation-1", now);
    expect(await chatBusy(db, new Date(now.getTime() + 9 * 60_000))).toBe(true);
    expect(await chatBusy(db, new Date(now.getTime() + 11 * 60_000))).toBe(false);
  });
});

describe("what a hold reports as queued", () => {
  test("is the runs asked for and not yet started, whoever asked", async () => {
    await holdInference(db, { holder: "evals" }, at(0));
    const fromChat = await requestWorkflowRun(db, "log-monitoring", {}, { now: at(1), source: { kind: "chat" } });
    await requestWorkflowRun(db, "message-extraction", {}, { now: at(2), trigger: "schedule" });
    expect((await inferenceStatus(db, at(3))).queued).toBe(2);

    // Started, as the worker would once the hold lifts.
    await db.update(s.workflowRuns).set({ state: "running" }).where(eq(s.workflowRuns.id, fromChat.runId));
    expect((await releaseInference(db, "evals", at(4))).queued).toBe(1);
  });
});

describe("routes", () => {
  const token = "t".repeat(40);
  const routes = () => createInferenceRoutes(() => db);
  const call = (path: string, init: RequestInit = {}, bearer: string | null = token) =>
    routes().handle(new Request(`http://localhost${path}`, {
      ...init,
      headers: { "Content-Type": "application/json", ...(bearer ? { Authorization: `Bearer ${bearer}` } : {}) },
    }));
  const status = async (response: Response) => (await response.json()) as InferenceHoldStatus;

  beforeEach(() => { process.env.INFERENCE_HOLD_TOKEN = token; });
  afterEach(() => { delete process.env.INFERENCE_HOLD_TOKEN; });

  test("refuse without the token, and refuse everything while it is unset", async () => {
    expect((await call("/api/inference/hold", {}, null)).status).toBe(401);
    expect((await call("/api/inference/hold", {}, "wrong")).status).toBe(401);
    delete process.env.INFERENCE_HOLD_TOKEN;
    expect((await call("/api/inference/hold")).status).toBe(401);
  });

  test("hold, report, and release", async () => {
    const held = await call("/api/inference/hold", { method: "POST", body: JSON.stringify({ holder: "evals", minutes: 30 }) });
    expect(held.status).toBe(200);
    expect((await status(held)).held).toBe(true);
    expect((await status(await call("/api/inference/hold"))).holds[0]?.holder).toBe("evals");
    const released = await call("/api/inference/release", { method: "POST", body: JSON.stringify({ holder: "evals" }) });
    expect((await status(released)).held).toBe(false);
  });

  test("answer a malformed request with 400, not 500", async () => {
    expect((await call("/api/inference/hold", { method: "POST", body: "{" })).status).toBe(400);
    expect((await call("/api/inference/hold", { method: "POST", body: JSON.stringify({ minutes: 5 }) })).status).toBe(400);
  });
});

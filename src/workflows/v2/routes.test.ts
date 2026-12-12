// A skill-run workflow through the same routes the Workflows screen uses.
//
// The routes speak for the server, which gives commands; the test's runtime
// stands in for the worker, which does the work. What these guard: Run queues
// rather than runs; the three answers to a paused write reach the subagents
// waiting on it; a run can be killed and a stopped one continued; and the
// detail the screen draws says where the subagents stand.
import { afterEach, describe, expect, test } from "bun:test";
import { Elysia } from "elysia";
import { and, eq, isNull } from "drizzle-orm";
import * as s from "../../db/schema";
import { updateSkill } from "../../db/skills";
import { createUiRoutes } from "../../http/routes/ui";
import type { WorkflowDetailPayload } from "../../shared/workflows";
import { NOW, call, childScript, parentScript, say, testWorld, type TestWorld } from "./testing";
import { requestSkillRun } from "./runs";

let w: TestWorld;
let app: Elysia;
afterEach(async () => {
  await w?.close();
});

async function world(): Promise<void> {
  w = await testWorld();
  w.model.scripts.set("screenshot-ingestion", parentScript);
  w.model.scripts.set("ingest-screenshot", childScript);
  app = new Elysia().use(createUiRoutes(() => w.db)) as unknown as Elysia;
}

const post = (path: string, body?: unknown) =>
  app.handle(new Request(`http://localhost${path}`, {
    method: "POST",
    ...(body === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
  }));
const detail = async (): Promise<WorkflowDetailPayload> =>
  (await app.handle(new Request("http://localhost/api/workflows/screenshot-ingestion"))).json() as Promise<WorkflowDetailPayload>;
/** A refusal or an answer, read as the two fields these tests look at. */
const read = async (response: Response) => (await response.json()) as { error: string; outcome: string };
const WINDOW = { start: new Date(NOW.getTime() - 24 * 3600_000).toISOString(), end: NOW.toISOString() };
const revoke = async () =>
  w.db.update(s.workflowPermissions).set({ retiredAt: NOW })
    .where(and(eq(s.workflowPermissions.capability, "collections.write"), isNull(s.workflowPermissions.retiredAt)));

/** A run admitted under the rule, which is then revoked before the worker starts it. */
async function admittedThenRevoked(): Promise<string> {
  const { runId } = await requestSkillRun(w.db, await w.workflow(), WINDOW, { now: NOW });
  await revoke();
  return runId;
}

describe("Run", () => {
  test("queues the run for the worker and answers at once", async () => {
    await world();
    await w.addScreenshot("shot-1");
    const response = await post("/api/workflows/screenshot-ingestion/run", { args: WINDOW });
    expect(response.status).toBe(202);
    expect(await response.json()).toMatchObject({ ordinal: 1, label: "Run 1", queued: true });
    expect((await detail()).executions[0]).toMatchObject({ badge: "queued" });

    await w.runtime.queue.idle();
    const after = await detail();
    expect(after.executions[0]).toMatchObject({ badge: "done" });
    expect(after.subagents).toEqual({ line: "done 1", waiting: 0 });
    expect(after.changed).toEqual(["ingest-screenshot: done 1.", "ingest-screenshot outcome: saved 1."]);
  });

  test("says why when the workflow cannot run", async () => {
    await world();
    const first = await post("/api/workflows/screenshot-ingestion/run", { args: {} });
    expect(first.status).toBe(202);
    const second = await post("/api/workflows/screenshot-ingestion/run", { args: {} });
    expect(second.status).toBe(409);
    expect((await read(second)).error).toContain("Run 1 is still going");

    const bad = await post("/api/workflows/screenshot-ingestion/run", { args: { hoursBack: 4 } });
    expect(bad.status).toBe(409);
  });

  test("refuses an argument the skill does not take with a 400", async () => {
    await world();
    const response = await post("/api/workflows/screenshot-ingestion/run", { args: { hoursBack: 4 } });
    expect(response.status).toBe(400);
    expect((await read(response)).error).toContain("takes no parameter called hoursBack");
  });
});

describe("Run later", () => {
  const SLUG = "/api/workflows/screenshot-ingestion";
  const remove = (path: string) => app.handle(new Request(`http://localhost${path}`, { method: "DELETE" }));
  const inAnHour = () => new Date(Date.now() + 3600_000).toISOString();

  test("leaves one run waiting for its time, listed on the detail without its arguments", async () => {
    await world();
    const at = inAnHour();
    const response = await post(`${SLUG}/run-at`, { at, args: WINDOW });
    expect(response.status).toBe(200);
    const waiting = (await response.json()) as { id: string; runAt: string };
    expect(waiting.runAt).toBe(at);

    const after = await detail();
    expect(after.oneOffRuns).toEqual([{ id: waiting.id, runAt: at }]);
    // Nothing started: the worker does that when the time comes.
    expect(after.executions).toEqual([]);
    const [row] = await w.db.select().from(s.workflowOneOffRuns);
    expect(row).toMatchObject({ createdBy: "user", args: WINDOW });
  });

  test("takes a time with an offset, and lists the soonest first", async () => {
    await world();
    const later = new Date(Date.now() + 2 * 86_400_000).toISOString();
    const sooner = new Date(Date.now() + 86_400_000).toISOString().replace("Z", "+00:00");
    expect((await post(`${SLUG}/run-at`, { at: later })).status).toBe(200);
    expect((await post(`${SLUG}/run-at`, { at: sooner })).status).toBe(200);
    expect((await detail()).oneOffRuns.map((run) => run.runAt)).toEqual([new Date(sooner).toISOString(), later]);
  });

  test("refuses a time that has passed or is not one with a 400, and an unknown workflow with a 404", async () => {
    await world();
    const past = await post(`${SLUG}/run-at`, { at: new Date(Date.now() - 60_000).toISOString() });
    expect(past.status).toBe(400);
    expect((await read(past)).error).toContain("a time still to come");
    const nonsense = await post(`${SLUG}/run-at`, { at: "next Tuesday-ish" });
    expect(nonsense.status).toBe(400);
    expect((await read(nonsense)).error).toContain("a real date and time");
    expect((await post("/api/workflows/no-such-workflow/run-at", { at: inAnHour() })).status).toBe(404);
    expect((await detail()).oneOffRuns).toEqual([]);
  });

  test("a waiting run can be called off once, and only under its own workflow", async () => {
    await world();
    const { id } = (await (await post(`${SLUG}/run-at`, { at: inAnHour() })).json()) as { id: string };

    expect((await remove(`/api/workflows/no-such-workflow/run-at/${id}`)).status).toBe(404);
    expect((await detail()).oneOffRuns).toHaveLength(1);

    const cancelled = await remove(`${SLUG}/run-at/${id}`);
    expect(cancelled.status).toBe(200);
    expect(await cancelled.json()).toEqual({ cancelled: true });
    expect((await detail()).oneOffRuns).toEqual([]);

    expect((await remove(`${SLUG}/run-at/${id}`)).status).toBe(404);
    expect((await remove(`${SLUG}/run-at/nope`)).status).toBe(404);
  });
});

describe("the run view's payload", () => {
  test("draws the parent, its batch and its subagents folded by how they ended", async () => {
    await world();
    await w.addScreenshot("shot-1", 3);
    await w.addScreenshot("shot-2", 2);
    await w.addScreenshot("shot-3", 1);
    w.model.scripts.set("ingest-screenshot", (turn) =>
      /uuid: shot-3/.test(turn.opening.content) ? call("submit_result", { outcome: "rejected", reason: "a settings screen" }) : childScript(turn));
    await post("/api/workflows/screenshot-ingestion/run", { args: WINDOW });
    await w.runtime.queue.idle();

    const run = (await detail()).executions[0]!;
    const [root] = run.detail!.trace;
    expect(root).toMatchObject({ name: "screenshot-ingestion", detail: "done", state: "ok" });
    const [batch] = root!.children;
    expect(batch).toMatchObject({ name: "batch 1 · ingest-screenshot", detail: "done 3", state: "ok" });
    expect(batch!.children.map((node) => [node.name, node.detail])).toEqual([
      ["2 × ingest-screenshot", "saved"],
      ["shot-3", "rejected"],
    ]);
    expect(run.detail!.output).toBe("Went through the window. Everything that could be saved was.");
    expect(run.detail!.references.map((r) => [r.kind, r.ref, r.state, r.image])).toEqual([
      ["photo", "shot-1", "saved", "/api/photos/shot-1/image"],
      ["photo", "shot-2", "saved", "/api/photos/shot-2/image"],
      ["photo", "shot-3", "rejected", "/api/photos/shot-3/image"],
    ]);
    expect(run.detail!.references[0]!.hash).toMatch(/^[a-f0-9]{64}$/);
  });

  test("lists each subagent with the item it was given and what it answered", async () => {
    await world();
    await w.addScreenshot("shot-1", 3);
    await w.addScreenshot("shot-2", 2);
    await w.addScreenshot("shot-3", 1);
    w.model.scripts.set("ingest-screenshot", (turn) => {
      if (/uuid: shot-2/.test(turn.opening.content)) return call("submit_result", { outcome: "rejected", reason: "a settings screen" });
      return childScript(turn);
    });
    await post("/api/workflows/screenshot-ingestion/run", { args: WINDOW });
    await w.runtime.queue.idle();

    const subagents = (await detail()).executions[0]!.detail!.subagents;
    expect(subagents.map((run) => [run.skill, run.key, run.state, run.mark, run.outcome, run.reason, run.error, run.items])).toEqual([
      ["ingest-screenshot", "shot-1", "done", "ok", "saved", null, null, 1],
      ["ingest-screenshot", "shot-2", "done", "ok", "rejected", "a settings screen", null, 1],
      ["ingest-screenshot", "shot-3", "done", "ok", "saved", null, null, 1],
    ]);
    // The whole answer comes too, for the ones written to be read.
    expect(subagents[2]!.output).toEqual({ outcome: "saved", name: "Film shot-3" });
    expect(subagents.every((run) => run.private === false)).toBe(true);
  });

  test("a very long answer is cut for the page, and still says how it ended", async () => {
    await world();
    await w.addScreenshot("shot-1", 1);
    await post("/api/workflows/screenshot-ingestion/run", { args: WINDOW });
    await w.runtime.queue.idle();
    await w.db.update(s.agentRuns).set({ output: { outcome: "saved", notes: "n".repeat(9000) } }).where(eq(s.agentRuns.role, "child"));
    const [run] = (await detail()).executions[0]!.detail!.subagents;
    expect(run!.outcome).toBe("saved");
    expect(typeof run!.output).toBe("string");
    expect((run!.output as string).length).toBeLessThan(4100);
    expect(run!.output as string).toContain("characters in all");
  });

  test("a failed subagent carries its error, and a private one still carries its answer", async () => {
    await world();
    await w.addScreenshot("shot-1", 2);
    await w.addScreenshot("shot-2", 1);
    await post("/api/workflows/screenshot-ingestion/run", { args: WINDOW });
    await w.runtime.queue.idle();
    // Set on the stored rows: the read is what is under test, not how a run comes to fail.
    const rows = await w.db.select().from(s.agentRuns).where(eq(s.agentRuns.role, "child"));
    const byKey = (key: string) => rows.find((row) => row.key === key)!.id;
    await w.db.update(s.agentRuns).set({ state: "failed", output: null, error: "the image could not be read", attempts: 2 }).where(eq(s.agentRuns.id, byKey("shot-1")));
    await w.db.update(s.agentRuns).set({ private: true, output: { outcome: "kept_separate", reason: "not the same film" } }).where(eq(s.agentRuns.id, byKey("shot-2")));

    const subagents = (await detail()).executions[0]!.detail!.subagents;
    expect(subagents.find((run) => run.key === "shot-1")).toMatchObject({
      state: "failed", mark: "failed", outcome: null, reason: null, error: "the image could not be read", output: null, attempts: 2,
    });
    // Private means untraced and unlogged; the run record still shows its owner the answer.
    expect(subagents.find((run) => run.key === "shot-2")).toMatchObject({
      private: true, outcome: "kept_separate", reason: "not the same film", output: { outcome: "kept_separate", reason: "not the same film" },
    });
  });

  test("serves the image a reference names, and nothing for one it does not hold", async () => {
    await world();
    await w.addScreenshot("shot-1");
    const image = await app.handle(new Request("http://localhost/api/photos/shot-1/image"));
    expect(image.status).toBe(200);
    expect((await image.arrayBuffer()).byteLength).toBeGreaterThan(60);
    expect((await app.handle(new Request("http://localhost/api/photos/nope/image"))).status).toBe(404);
  });

  test("shows the skill tree, and what stands between it and a run", async () => {
    await world();
    const approved = (await detail()).skill!;
    expect(approved.blockers).toEqual([]);
    expect(approved.skills.map((skill) => [skill.slug, skill.role, skill.toolGroups, skill.changed])).toEqual([
      ["screenshot-ingestion", "parent", ["photos"], false],
      ["ingest-screenshot", "subagent", ["tavily", "collections"], false],
    ]);
    expect(approved.skills[1]!.capabilities).toEqual([
      { capability: "collections.write", label: "Collections", mode: "allow", answered: true },
    ]);

    await updateSkill(w.db, "ingest-screenshot", { instructions: "Look twice, then save it." });
    const edited = (await detail()).skill!;
    expect(edited.skills[1]!.changed).toBe(true);
    expect(edited.approvable).toBe(true);
    expect(edited.blockers).toEqual(["the skill ingest-screenshot has changed since it was approved"]);

    await revoke();
    const unanswered = (await detail()).skill!;
    expect(unanswered.approvable).toBe(false);
    expect(unanswered.skills[1]!.capabilities[0]).toMatchObject({ answered: false });
  });
});

describe("approving", () => {
  test("is refused while a write is unanswered, and clears the edit once each has an answer", async () => {
    await world();
    await updateSkill(w.db, "ingest-screenshot", { instructions: "Look twice, then save it." });
    await revoke();
    const refused = await post("/api/workflows/screenshot-ingestion/approve");
    expect(refused.status).toBe(409);
    expect((await read(refused)).error).toContain("has no allow or deny yet");

    const allowed = await app.handle(new Request("http://localhost/api/workflows/screenshot-ingestion/permissions", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ capability: "collections.write", mode: "allow" }),
    }));
    expect(allowed.status).toBe(200);
    const approved = await post("/api/workflows/screenshot-ingestion/approve");
    expect(approved.status).toBe(200);
    expect(await approved.json()).toEqual({
      approved: [
        { slug: "screenshot-ingestion", revision: 1 },
        { slug: "ingest-screenshot", revision: 2 },
      ],
    });
    expect((await detail()).skill!.blockers).toEqual([]);
  });
});

describe("a paused write, answered from the screen", () => {
  test("the gate's first button releases every subagent waiting on it", async () => {
    await world();
    await w.addScreenshot("shot-1");
    await w.addScreenshot("shot-2");
    await admittedThenRevoked();
    await w.runtime.queue.idle();

    const waiting = await detail();
    expect(waiting.badge).toBe("needs you");
    expect(waiting.subagents).toEqual({ line: "paused 2", waiting: 2 });
    expect(waiting.progress).toEqual({ value: 0, total: 2 });
    const [allow] = waiting.gate!.actions;
    expect(allow).toMatchObject({ label: "Allow for this run", effectKind: "set_policy" });

    const answered = await post("/api/workflows/decisions", { actionId: allow!.id });
    expect(answered.status).toBe(200);
    expect((await read(answered)).outcome).toContain("2 waiting subagents carry on");
    // Pressed again, in another tab: it was already answered.
    expect((await post("/api/workflows/decisions", { actionId: allow!.id })).status).toBe(409);

    await w.runtime.queue.idle();
    const after = await detail();
    expect(after.badge).toBe("done");
    expect(after.gate).toBeNull();
    expect(after.subagents).toEqual({ line: "done 2", waiting: 0 });
  });

  test("the third button fails them, and nothing is saved", async () => {
    await world();
    await w.addScreenshot("shot-1");
    await admittedThenRevoked();
    await w.runtime.queue.idle();
    const deny = (await detail()).gate!.actions[2]!;
    const answered = await post("/api/workflows/decisions", { actionId: deny.id });
    expect((await answered.json())).toMatchObject({ ran: false });
    await w.runtime.queue.idle();
    const run = (await detail()).executions[0]!;
    expect(run.detail!.trace[0]!.children[0]!.children[0]).toMatchObject({ name: "shot-1", detail: "failed", note: "not approved", state: "failed" });
    expect(await w.db.select().from(s.collectionSources)).toEqual([]);
  });
});

describe("killing and continuing", () => {
  test("Kill run cancels a run that is waiting on an answer", async () => {
    await world();
    await w.addScreenshot("shot-1");
    const runId = await admittedThenRevoked();
    await w.runtime.queue.idle();
    const stopped = await post("/api/workflows/screenshot-ingestion/stop");
    expect(await stopped.json()).toEqual({ runId });
    await w.runtime.queue.idle();
    const after = await detail();
    expect(after.badge).toBe("stopped");
    expect(after.gate).toBeNull();
    expect((await post("/api/workflows/screenshot-ingestion/stop")).status).toBe(409);
  });

  test("a stopped run says why, and Continue carries it on", async () => {
    await world();
    await updateSkill(w.db, "screenshot-ingestion", { maxSteps: 2 });
    await post("/api/workflows/screenshot-ingestion/approve");
    w.model.scripts.set("screenshot-ingestion", (turn) => {
      if (turn.said.startsWith("This run was stopped")) return say("Carried on and finished.");
      return turn.messages.at(-1)!.content.startsWith("This is your last turn") ? say("Out of steps.") : call("photos_fetch_screenshots", {});
    });
    await post("/api/workflows/screenshot-ingestion/run", { args: WINDOW });
    await w.runtime.queue.idle();
    expect((await detail()).stopped).toBe("it ran out of steps before finishing");

    const continued = await post("/api/workflows/screenshot-ingestion/continue");
    expect(continued.status).toBe(200);
    await w.runtime.queue.idle();
    const after = await detail();
    expect(after.stopped).toBeNull();
    expect(after.badge).toBe("done");
    // Nothing stopped is left to continue.
    expect((await post("/api/workflows/screenshot-ingestion/continue")).status).toBe(409);
  });
});

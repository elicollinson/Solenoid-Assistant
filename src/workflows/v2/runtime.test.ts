// Screenshot ingestion as a skill-run workflow, end to end: a real database,
// the real tool groups, the real resolvers, and a model that answers from a
// script.
//
// What these guard: the parent never sees a screenshot and each subagent sees
// exactly one; a save is governed by the workflow's permission and a missing
// answer becomes one question a person can answer for all of them; the run
// record the screen reads says what the queue did; and a checkpoint keeps the
// reference, never the image.
import { afterEach, describe, expect, test } from "bun:test";
import { RUN_STATES } from "@elicollinson/solenoid-engine";
import { and, eq, isNull } from "drizzle-orm";
import * as s from "../../db/schema";
import { updateSkill } from "../../db/skills";
import { loadWorkflow } from "../../db/queries/workflows";
import { approveWorkflowTree, workflowTree } from "./link";
import { SkillRunRefused, answerRunPermission, cancelActiveRun, continueStoppedRun, releaseAnsweredPauses, requestSkillRun } from "./runs";
import { DrizzleQueueStore, setRunGrant } from "./store";
import { NOW, call, childScript, parentScript, say, testWorld, uuidOf, type TestWorld } from "./testing";

let w: TestWorld;
afterEach(async () => {
  await w?.close();
});

async function world(): Promise<TestWorld> {
  w = await testWorld();
  w.model.scripts.set("screenshot-ingestion", parentScript);
  w.model.scripts.set("ingest-screenshot", childScript);
  return w;
}

const children = (runId: string) => new DrizzleQueueStore(w.db).list({ rootId: runId, role: "child" });
const savedUuids = () => w.db.select({ uuid: s.collectionSources.screenshotUuid }).from(s.collectionSources).all().map((r) => r.uuid).sort();
const revokeCollections = () =>
  w.db.update(s.workflowPermissions)
    .set({ retiredAt: NOW })
    .where(and(eq(s.workflowPermissions.capability, "collections.write"), isNull(s.workflowPermissions.retiredAt)))
    .run();
const actionsOf = (decisionId: string) =>
  w.db.select().from(s.actions).where(eq(s.actions.decisionId, decisionId)).orderBy(s.actions.ordinal).all();
const openQuestion = (runId: string) =>
  w.db.select().from(s.decisions).where(and(eq(s.decisions.subjectId, runId), eq(s.decisions.state, "open"))).get();

describe("the engine's states and this database's", () => {
  test("are the same list, so the CHECK cannot reject a state the queue writes", () => {
    expect([...s.AGENT_RUN_STATE]).toEqual([...RUN_STATES]);
  });
});

describe("a run of screenshot ingestion", () => {
  test("saves each screenshot in the window through its own subagent", async () => {
    await world();
    w.addScreenshot("shot-1", 3);
    w.addScreenshot("shot-2", 2);
    w.addScreenshot("shot-3", 1);
    const runId = await w.run();

    expect(savedUuids()).toEqual(["shot-1", "shot-2", "shot-3"]);
    expect(children(runId).map((c) => [c.key, c.state, c.output])).toEqual([
      ["shot-1", "done", { outcome: "saved", name: "Film shot-1" }],
      ["shot-2", "done", { outcome: "saved", name: "Film shot-2" }],
      ["shot-3", "done", { outcome: "saved", name: "Film shot-3" }],
    ]);

    const row = w.runRow(runId);
    expect(row.state).toBe("done");
    expect([row.stepIndex, row.stepTotal]).toEqual([3, 3]);
    expect(row.endedAt).not.toBeNull();
    expect(w.db.select({ text: s.runEffects.text }).from(s.runEffects).where(eq(s.runEffects.runId, runId)).all().map((e) => e.text)).toEqual([
      "ingest-screenshot: done 3.",
      "ingest-screenshot outcome: saved 3.",
    ]);
    expect(w.db.select({ text: s.narratives.text }).from(s.narratives).where(eq(s.narratives.subjectId, runId)).all().map((n) => n.text)).toEqual([
      "Went through the window. Everything that could be saved was.",
    ]);
    expect(loadWorkflow(w.db, "screenshot-ingestion", NOW)!.stats.find((s) => s.label === "Clean runs")?.value).toBe("1");
  });

  test("a run is clean only if no subagent's key was left failed", async () => {
    await world();
    w.addScreenshot("shot-1");
    w.addScreenshot("shot-2");
    const cleanRuns = () => loadWorkflow(w.db, "screenshot-ingestion", NOW)!.stats.find((s) => s.label === "Clean runs")?.value;
    // shot-2's answer never fits the skill, so it ends failed.
    w.model.scripts.set("ingest-screenshot", (turn) =>
      uuidOf(turn.opening) === "shot-2" && turn.step > 0 ? call("submit_result", { outcome: "lost" }) : childScript(turn),
    );
    const runId = await w.run();
    expect(w.runRow(runId).state).toBe("done");
    expect(children(runId).filter((c) => c.key === "shot-2").map((c) => c.state)).toEqual(["failed"]);
    expect(cleanRuns()).toBe("0");
  });

  test("each subagent is given one image and its uuid; the parent is given a list and no image", async () => {
    await world();
    w.addScreenshot("shot-1");
    w.addScreenshot("shot-2");
    await w.run();

    const subagentOpenings = w.model.calls.filter((c) => c.skill === "ingest-screenshot").map((c) => c.messages.find((m) => m.role === "user")!);
    for (const opening of subagentOpenings) {
      expect(opening.images).toHaveLength(1);
      expect(opening.content).toContain("[Image 1 attached to this message]");
      expect(opening.content).toMatch(/Screenshot uuid: shot-\d/);
    }
    expect(new Set(subagentOpenings.map(uuidOf))).toEqual(new Set(["shot-1", "shot-2"]));

    for (const parent of w.model.calls.filter((c) => c.skill === "screenshot-ingestion")) {
      expect(parent.messages.some((m) => m.images?.length)).toBe(false);
    }
    const fetched = JSON.parse(w.model.calls.filter((c) => c.skill === "screenshot-ingestion")[1]!.messages.at(-1)!.content);
    expect(fetched).toMatchObject({ list: { kind: "list", count: 2 }, inWindow: 2, alreadyInCollections: 0 });
    expect(fetched.sample.map((item: { key: string }) => item.key)).toEqual(["shot-1", "shot-2"]);
  });

  test("a subagent holds its skill's groups and nothing else", async () => {
    await world();
    w.addScreenshot("shot-1");
    let offered: string[] = [];
    const original = w.model.chat.bind(w.model);
    w.model.chat = (messages, opts) => {
      if (/\(ingest-screenshot\)/.test(messages[0]?.content ?? "")) offered = opts.tools.map((t) => t.function.name);
      return original(messages, opts);
    };
    await w.run();
    expect(offered.sort()).toEqual(["collections_list", "collections_save_screenshot", "submit_result", "tavily_extract", "tavily_search"]);
  });

  test("screenshots already in Collections are passed over, and an empty window queues nothing", async () => {
    await world();
    w.addScreenshot("shot-1");
    await w.run();
    w.addScreenshot("shot-2");
    const second = await w.run();
    expect(children(second).map((c) => c.key)).toEqual(["shot-2"]);

    const third = await w.run();
    expect(children(third)).toEqual([]);
    expect(w.runRow(third).state).toBe("done");
    expect(w.model.calls.at(-1)!.messages.at(-1)!.content).toContain('"alreadyInCollections":2');
  });

  test("a screenshot an earlier run rejected is passed over, until the skill is edited or it is asked for", async () => {
    await world();
    w.addScreenshot("shot-1");
    w.addScreenshot("shot-2");
    // shot-2 shows nothing worth saving.
    w.model.scripts.set("ingest-screenshot", (turn) =>
      uuidOf(turn.opening) === "shot-2" ? call("submit_result", { outcome: "rejected", reason: "An error dialog." }) : childScript(turn),
    );
    const first = await w.run();
    expect(children(first).map((c) => [c.key, (c.output as { outcome: string }).outcome])).toEqual([["shot-1", "saved"], ["shot-2", "rejected"]]);

    const second = await w.run();
    expect(children(second)).toEqual([]);
    expect(w.model.calls.at(-1)!.messages.at(-1)!.content).toContain('"alreadyRejected":1');

    // An edit to the skill is a new judge: what the old one rejected is looked at again.
    updateSkill(w.db, "ingest-screenshot", { description: "Subagent: look at one screenshot and save what it shows, more generously." });
    approveWorkflowTree(w.db, "screenshot-ingestion", NOW);
    const third = await w.run();
    expect(children(third).map((c) => c.key)).toEqual(["shot-2"]);
  });

  test("a tool group's budget is held to in code: a call past it is answered and not made", async () => {
    await world();
    w.addScreenshot("shot-1");
    updateSkill(w.db, "ingest-screenshot", { toolBudgets: { collections: 2 } });
    approveWorkflowTree(w.db, "screenshot-ingestion", NOW);
    const answers: unknown[] = [];
    w.model.scripts.set("ingest-screenshot", ({ step, last }) => {
      if (step > 0) answers.push(last);
      return step < 3 ? call("collections_list", {}) : call("submit_result", { outcome: "rejected", reason: "Out of budget." });
    });
    const runId = await w.run();
    expect(children(runId).map((c) => c.state)).toEqual(["done"]);
    expect(answers.slice(0, 2).every((answer) => !(answer as { error?: string }).error)).toBe(true);
    expect((answers[2] as { error: string }).error).toContain("The budget of 2 collections calls for this run is spent");
  });

  test("a finished subagent keeps no checkpoints", async () => {
    await world();
    w.addScreenshot("shot-1");
    const runId = await w.run();
    const [child] = children(runId);
    expect(w.db.select().from(s.chatSessions).where(eq(s.chatSessions.id, child!.sessionId!)).all()).toEqual([]);
    // The parent's stays, under the run's own id.
    expect(w.db.select().from(s.chatSessions).where(eq(s.chatSessions.id, runId)).all()).toHaveLength(1);
  });

  test("the run's log says what happened, in order", async () => {
    await world();
    w.addScreenshot("shot-1");
    const runId = await w.run();
    const lines = w.db.select({ text: s.runLogs.text }).from(s.runLogs).where(eq(s.runLogs.runId, runId)).orderBy(s.runLogs.seq).all().map((l) => l.text);
    expect(lines[0]).toBe("Run 1 queued by you. The worker starts it when the parent slot is free.");
    expect(lines.some((l) => l.includes("asleep until they finish"))).toBe(true);
    expect(lines.some((l) => l.includes("queued to hear the summary"))).toBe(true);
    expect(lines.at(-1)).toBe("Run 1 finished with 1 subagent.");
  });
});

describe("a save with no answer yet", () => {
  test("pauses every subagent on one question, shown on the run and sent to the phone once", async () => {
    await world();
    w.addScreenshot("shot-1");
    w.addScreenshot("shot-2");
    w.addScreenshot("shot-3");
    // Revoked after the tree was approved: the rule a run finds is the rule now.
    revokeCollections();
    const runId = requestSkillRunUnchecked();
    await w.runtime.queue.idle();

    expect(children(runId).map((c) => c.state)).toEqual(["paused", "paused", "paused"]);
    expect(savedUuids()).toEqual([]);
    expect(w.runRow(runId).state).toBe("attention");

    const question = openQuestion(runId)!;
    expect(question.title).toBe("Screenshot ingestion wants to write to Collections: 3 waiting");
    expect(question.blocking).toBe(true);
    expect(actionsOf(question.id).map((a) => a.label)).toEqual(["Allow for this run", "Always allow for this workflow", "Don't allow"]);
    expect(w.notified).toHaveLength(1);

    // It is the gate the Workflows screen draws for this run.
    const detail = loadWorkflow(w.db, "screenshot-ingestion", NOW)!;
    expect(detail.badge).toBe("needs you");
    expect(detail.gate?.id).toBe(question.id);
    expect(detail.gate?.actions).toHaveLength(3);
  });

  test("the checkpoint a paused subagent stops at holds the reference, never the image", async () => {
    await world();
    w.addScreenshot("shot-1");
    revokeCollections();
    const runId = requestSkillRunUnchecked();
    await w.runtime.queue.idle();
    const [child] = children(runId);
    const stored = JSON.stringify(
      w.db.select().from(s.chatCheckpoints).where(eq(s.chatCheckpoints.sessionId, child!.sessionId!)).all(),
    );
    expect(stored).toContain('"kind":"photo"');
    expect(stored).not.toContain("iVBORw0KGgo");
    expect(stored).not.toContain("/9j/");
    expect(stored).not.toContain('"images"');
  });

  test('"Allow for this run" lets them all carry on from where they stopped, once each', async () => {
    await world();
    w.addScreenshot("shot-1");
    w.addScreenshot("shot-2");
    revokeCollections();
    const runId = requestSkillRunUnchecked();
    await w.runtime.queue.idle();
    const asked = w.model.calls.filter((c) => c.skill === "ingest-screenshot").length;
    const [allow] = actionsOf(openQuestion(runId)!.id);

    const answered = await answerRunPermission(w.runtime, w.db, allow!.id, NOW);
    expect(answered.released).toBe(2);
    await w.runtime.queue.idle();

    expect(savedUuids()).toEqual(["shot-1", "shot-2"]);
    expect(w.runRow(runId).state).toBe("done");
    expect(openQuestion(runId)).toBeUndefined();
    // One more model call each: the answer. The save was made from the checkpoint.
    expect(w.model.calls.filter((c) => c.skill === "ingest-screenshot").length).toBe(asked + 2);
    // For this run alone: the workflow's own rule is still unanswered.
    expect(workflowTree(w.db, w.workflow)!.blockers.some((b) => b.includes("collections.write"))).toBe(true);
  });

  test("subagents left paused under an answer already given are released by the worker's check", async () => {
    await world();
    w.addScreenshot("shot-1");
    w.addScreenshot("shot-2");
    revokeCollections();
    const runId = requestSkillRunUnchecked();
    await w.runtime.queue.idle();
    // Nothing answered: there is nothing to release.
    expect(await releaseAnsweredPauses(w.runtime, w.db, NOW)).toBe(0);

    // The answer was recorded and the release never happened (the server stopped between the two).
    setRunGrant(w.db, runId, "collections.write", "allow");
    expect(await releaseAnsweredPauses(w.runtime, w.db, NOW)).toBe(2);
    await w.runtime.queue.idle();
    expect(savedUuids()).toEqual(["shot-1", "shot-2"]);
    expect(w.runRow(runId).state).toBe("done");
    expect(await releaseAnsweredPauses(w.runtime, w.db, NOW)).toBe(0);
  });

  test('"Always allow for this workflow" also writes the standing rule', async () => {
    await world();
    w.addScreenshot("shot-1");
    revokeCollections();
    const runId = requestSkillRunUnchecked();
    await w.runtime.queue.idle();
    const always = actionsOf(openQuestion(runId)!.id)[1]!;
    await answerRunPermission(w.runtime, w.db, always.id, NOW);
    await w.runtime.queue.idle();
    expect(savedUuids()).toEqual(["shot-1"]);
    expect(workflowTree(w.db, w.workflow)!.blockers).toEqual([]);
  });

  test('"Don\'t allow" fails them as not approved and nothing is saved', async () => {
    await world();
    w.addScreenshot("shot-1");
    w.addScreenshot("shot-2");
    revokeCollections();
    const runId = requestSkillRunUnchecked();
    await w.runtime.queue.idle();
    const deny = actionsOf(openQuestion(runId)!.id)[2]!;
    await answerRunPermission(w.runtime, w.db, deny.id, NOW);
    await w.runtime.queue.idle();

    expect(children(runId).map((c) => [c.state, c.error])).toEqual([
      ["failed", "not approved"],
      ["failed", "not approved"],
    ]);
    expect(savedUuids()).toEqual([]);
    expect(w.runRow(runId).state).toBe("done");
    const settled = w.db.select().from(s.decisions).where(eq(s.decisions.subjectId, runId)).get()!;
    expect(settled.state).toBe("resolved");
  });

  test("a question nobody answers runs out, and the run does not ask it again", async () => {
    let clock = NOW.getTime();
    w = await testWorld({ now: () => new Date(clock) });
    w.model.scripts.set("screenshot-ingestion", (turn) => {
      // As its instructions say: one retry of what failed.
      const failed = /failed: (\{.*\})/.exec(turn.said)?.[1];
      const queued = turn.messages.filter((m) => m.toolCalls?.some((c) => c.name === "subagents_queue")).length;
      if (failed && queued < 2) return call("subagents_queue", { skill: "ingest-screenshot", items: JSON.parse(failed) });
      if (queued === 2 && turn.messages.at(-1)!.role === "tool") return say("Retrying once.");
      return parentScript(turn);
    });
    w.model.scripts.set("ingest-screenshot", (turn) =>
      turn.step === 1 && /NOTHING WAS WRITTEN/.test(turn.messages.at(-1)!.content)
        ? call("submit_result", { outcome: "rejected", reason: "saving was not permitted" })
        : childScript(turn));
    w.addScreenshot("shot-1");
    revokeCollections();
    const runId = requestSkillRunUnchecked();
    await w.runtime.queue.idle();
    expect(openQuestion(runId)).toBeDefined();

    clock += 61 * 60_000;
    await w.runtime.queue.idle();

    const runs = children(runId);
    expect(runs.map((c) => [c.state, c.error ?? (c.output as { outcome: string }).outcome])).toEqual([
      ["failed", "not approved: nobody answered within 60 minutes"],
      // The retry was refused the save at once, said so, and no second question was asked.
      ["done", "rejected"],
    ]);
    expect(openQuestion(runId)).toBeUndefined();
    expect(w.db.select().from(s.decisions).where(eq(s.decisions.subjectId, runId)).get()!.state).toBe("expired");
    expect(w.notified).toHaveLength(1);
    expect(w.runRow(runId).state).toBe("done");
    expect(savedUuids()).toEqual([]);
  });

  test("cancelling the run dismisses its question", async () => {
    await world();
    w.addScreenshot("shot-1");
    revokeCollections();
    const runId = requestSkillRunUnchecked();
    await w.runtime.queue.idle();
    expect(await cancelActiveRun(w.runtime, w.db, w.workflow)).toBe(runId);
    await w.runtime.queue.idle();
    expect(w.runRow(runId).state).toBe("cancelled");
    expect(openQuestion(runId)).toBeUndefined();
    expect(w.db.select().from(s.decisions).where(eq(s.decisions.subjectId, runId)).get()!.state).toBe("dismissed");
  });
});

describe("asking for a run", () => {
  test("is refused while the tree has an unanswered capability, and says which", async () => {
    await world();
    revokeCollections();
    expect(() => requestSkillRun(w.db, w.workflow, {}, { now: NOW })).toThrow(/can't be run: "collections.write" \(declared by ingest-screenshot\) has no allow or deny yet/);
  });

  test("is refused after a skill in the tree is edited, until the tree is approved again", async () => {
    await world();
    updateSkill(w.db, "ingest-screenshot", { instructions: "Look harder, then save it." });
    expect(() => requestSkillRun(w.db, w.workflow, {}, { now: NOW })).toThrow(/ingest-screenshot has changed since it was approved/);

    const tree = approveWorkflowTree(w.db, "screenshot-ingestion", NOW);
    expect(tree.blockers).toEqual([]);
    expect(requestSkillRun(w.db, w.workflow, {}, { now: NOW }).ordinal).toBe(1);
  });

  test("is refused while a run of the workflow is still going", async () => {
    await world();
    requestSkillRun(w.db, w.workflow, {}, { now: NOW });
    expect(() => requestSkillRun(w.db, w.workflow, {}, { now: NOW })).toThrow(SkillRunRefused);
    expect(() => requestSkillRun(w.db, w.workflow, {}, { now: NOW })).toThrow(/Run 1 is still going/);
  });

  test("is refused for an argument the skill does not take", async () => {
    await world();
    expect(() => requestSkillRun(w.db, w.workflow, { limit: 5 }, { now: NOW })).toThrow(/takes no parameter called limit/);
  });
});

describe("a skill edited while a run is going", () => {
  test("is not queued under the old approval, and the parent is told why", async () => {
    await world();
    w.addScreenshot("shot-1");
    w.model.scripts.set("screenshot-ingestion", (turn) => {
      // Edited between the fetch and the queue call.
      if (turn.step === 1) updateSkill(w.db, "ingest-screenshot", { instructions: "Look twice, then save it." });
      return parentScript(turn);
    });
    const runId = await w.run();
    expect(children(runId)).toEqual([]);
    expect(savedUuids()).toEqual([]);
    const told = w.model.calls.filter((c) => c.skill === "screenshot-ingestion").at(-1)!.messages.at(-1)!;
    expect(told.content).toContain('The skill "ingest-screenshot" has changed since this workflow was approved');
    expect(w.runRow(runId).state).toBe("done");
    // The next run is refused until the tree is approved again.
    expect(() => requestSkillRun(w.db, w.workflow, {}, { now: NOW })).toThrow(/has changed since it was approved/);
  });
});

describe("a parent that runs out of steps", () => {
  test("stops the run, which a person continues", async () => {
    await world();
    updateSkill(w.db, "screenshot-ingestion", { maxSteps: 2 });
    approveWorkflowTree(w.db, "screenshot-ingestion", NOW);
    w.model.scripts.set("screenshot-ingestion", (turn) => {
      if (turn.said.startsWith("This run was stopped")) return say("Carried on and finished.");
      return turn.messages.at(-1)!.content.startsWith("This is your last turn")
        ? say("I ran out of steps.")
        : call("photos_fetch_screenshots", {});
    });
    const runId = await w.run();
    expect(w.runRow(runId)).toMatchObject({ state: "attention", error: "it ran out of steps before finishing" });
    expect(loadWorkflow(w.db, "screenshot-ingestion", NOW)!.badge).toBe("needs you");

    expect(await continueStoppedRun(w.runtime, w.db, w.workflow)).toBe(runId);
    await w.runtime.queue.idle();
    expect(w.runRow(runId)).toMatchObject({ state: "done", error: null });
  });
});

/** Open a run past the approval check: for a rule revoked while a run was already admitted. */
function requestSkillRunUnchecked(): string {
  const now = NOW;
  const workflow = w.workflow;
  // Admitted under the rule as it stood; the rule is then revoked before the worker starts it.
  w.db.insert(s.workflowPermissions)
    .values({ id: "temp-allow", workflowId: workflow.id, capability: "collections.write", mode: "allow", createdAt: now, createdBy: "user" })
    .run();
  const { runId } = requestSkillRun(w.db, workflow, {
    start: new Date(NOW.getTime() - 24 * 3600_000).toISOString(),
    end: NOW.toISOString(),
  }, { now });
  w.db.delete(s.workflowPermissions).where(eq(s.workflowPermissions.id, "temp-allow")).run();
  return runId;
}

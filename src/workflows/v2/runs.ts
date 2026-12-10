// Asking for a workflow run, and telling one what to do.
//
// What the Run button, the schedule, chat and the three buttons under a paused
// write all come down to. Each is a change to rows: the run a person asked for
// is written as `queued` and the worker's queue takes it from there, so a
// request returns at once and the one limit on model use is the worker's.
import { parseSkillParams, type HeadlessRun } from "@elicollinson/solenoid-engine";
import { and, desc, eq, inArray } from "drizzle-orm";
import { ulid, type Db } from "../../db";
import { grantWorkflowPermission } from "../../db/mutations/workflows";
import * as s from "../../db/schema";
import { safeJson } from "../../core/tracing";
import { workflowSkill, workflowTree } from "./link";
import { isRunPermissionEffect, settlePermissionQuestion, writeRunLog, type RunPermissionEffect } from "./record";
import type { WorkflowRuntime } from "./runtime";
import { DrizzleQueueStore, runGrants, setRunGrant } from "./store";
type Workflow = typeof s.workflows.$inferSelect;

/** The request cannot become a run, and why. HTTP 409. */
export class SkillRunRefused extends Error {
  constructor(slug: string, why: string) {
    super(`Workflow "${slug}" can't be run: ${why}`);
    this.name = "SkillRunRefused";
  }
}

/** The arguments do not fit the skill's parameters. HTTP 400. */
export class SkillRunArgsError extends Error {
  constructor(slug: string, issue: string) {
    super(`Invalid arguments for workflow "${slug}": ${issue}`);
    this.name = "SkillRunArgsError";
  }
}

/** States of a run row that mean a run of the workflow is still going. */
const ACTIVE = ["queued", "running", "attention"] as const;

/** The run of this workflow that is still going, if one is. */
export async function activeRun(db: Db, workflowId: string) {
  const [run] = await db.select().from(s.workflowRuns).where(and(eq(s.workflowRuns.workflowId, workflowId), inArray(s.workflowRuns.state, [...ACTIVE]))).orderBy(desc(s.workflowRuns.ordinal)).limit(1);
  return run;
}
export interface SkillRunRequest {
  trigger?: typeof s.RUN_TRIGGER[number];
  source?: {
    kind: "chat";
    conversationId?: string;
  };
  guidance?: string;
  now?: Date;
}

/**
 * Open a run of a skill-run workflow: the run row the screen draws, and the
 * parent agent run the worker will claim. Both in one transaction, so there is
 * never one without the other.
 *
 * Refused, with the reason, when the workflow is paused, when it already has a
 * run going (one at a time), or when its tree needs approving.
 */
export async function requestSkillRun(db: Db, workflow: Workflow, rawArgs: unknown, options: SkillRunRequest = {}): Promise<{ runId: string; ordinal: number }> {
  const now = options.now ?? new Date();
  const trigger = options.trigger ?? "manual";
  const skill = await workflowSkill(db, workflow);
  if (!skill) throw new SkillRunRefused(workflow.slug, "there is no skill behind it");
  if (workflow.pausedAt) throw new SkillRunRefused(workflow.slug, "you paused it");
  const going = await activeRun(db, workflow.id);
  if (going) throw new SkillRunRefused(workflow.slug, `Run ${going.ordinal} is still going, and it runs one at a time`);
  const tree = (await workflowTree(db, workflow))!;
  if (tree.blockers.length) {
    throw new SkillRunRefused(workflow.slug, tree.blockers.join("; "));
  }
  const args = rawArgs && typeof rawArgs === "object" ? rawArgs as Record<string, unknown> : {};
  // What a trigger passes goes over what the workflow has bound.
  const parsed = parseSkillParams(skill, {
    ...workflow.params,
    ...args
  });
  if (!parsed.ok) throw new SkillRunArgsError(workflow.slug, parsed.error);
  const [previous] = await db.select({
    ordinal: s.workflowRuns.ordinal
  }).from(s.workflowRuns).where(eq(s.workflowRuns.workflowId, workflow.id)).orderBy(desc(s.workflowRuns.ordinal)).limit(1);
  const ordinal = (previous?.ordinal ?? 0) + 1;
  const runId = ulid(now.getTime());
  await db.transaction(async t => {
    await t.insert(s.entities).values({
      id: runId,
      kind: "workflow_run",
      createdAt: now,
      updatedAt: now
    });
    await t.insert(s.workflowRuns).values({
      id: runId,
      workflowId: workflow.id,
      versionId: workflow.currentVersionId,
      ordinal,
      trigger,
      triggeredBy: trigger === "manual" ? "user" : "system",
      state: "queued",
      stepIndex: 0,
      stepTotal: 1,
      startedAt: null
    });
    await t.insert(s.agentRuns).values({
      id: runId,
      role: "parent",
      rootId: runId,
      workflowId: workflow.id,
      skill: skill.slug,
      skillRevision: skill.revision,
      key: "parent",
      params: parsed.params,
      items: [],
      state: "queued",
      createdAt: now,
      updatedAt: now
    });
    await t.update(s.workflows).set({
      lastRunId: runId
    }).where(eq(s.workflows.id, workflow.id));
  });
  const by = options.source?.kind === "chat" ? "from chat" : trigger === "schedule" ? "by the schedule" : "by you";
  await writeRunLog(db, runId, "info", `Run ${ordinal} queued ${by}. The worker starts it when the parent slot is free.`, now);
  await writeRunLog(db, runId, "debug", `Parameters: ${safeJson(parsed.params)}`, now);
  if (options.guidance) {
    await writeRunLog(db, runId, "warn", "Guidance for this run was given and not passed on: a skill-run workflow takes parameters only.", now);
  }
  return {
    runId,
    ordinal
  };
}

/** Note on the run that is going that a firing was skipped because of it. */
export async function recordSkippedFiring(db: Db, workflow: Workflow, now: Date = new Date()): Promise<number | undefined> {
  const going = await activeRun(db, workflow.id);
  if (!going) return undefined;
  await writeRunLog(db, going.id, "warn", `A scheduled firing was skipped: Run ${going.ordinal} was still going, and this workflow runs one at a time.`, now);
  return going.ordinal;
}

/** Cancel the run of this workflow that is going, and everything under it. */
export async function cancelActiveRun(runtime: WorkflowRuntime, db: Db, workflow: Workflow): Promise<string | undefined> {
  const going = await activeRun(db, workflow.id);
  if (!going) return undefined;
  await runtime.queue.cancel(going.id, "stopped by you");
  return going.id;
}

/**
 * Before a scheduled firing: if the workflow's run is stopped, waiting on a
 * person to press Continue, end it so the firing can run. A schedule is a
 * standing request to run again, and a stopped run that nobody has looked at
 * would otherwise hold every later firing off for as long as nobody does.
 * A run that is going, or paused on a question, is left alone.
 * Answers the ordinal of the run it ended.
 */
export async function supersedeStoppedRun(runtime: WorkflowRuntime, db: Db, workflow: Workflow, now: Date = new Date()): Promise<number | undefined> {
  const going = await activeRun(db, workflow.id);
  if (!going || (await new DrizzleQueueStore(db).get(going.id))?.state !== "stopped") return undefined;
  await writeRunLog(db, going.id, "warn", "The next scheduled run started while this one was stopped, so this one was ended. What it had not finished is the next run's to do.", now);
  await runtime.queue.cancel(going.id, "ended to let the next scheduled run start");
  return going.ordinal;
}

/** Continue the stopped run of this workflow. */
export async function continueStoppedRun(runtime: WorkflowRuntime, db: Db, workflow: Workflow): Promise<string> {
  const going = await activeRun(db, workflow.id);
  const parent = going ? await new DrizzleQueueStore(db).get(going.id) : undefined;
  if (!going || parent?.state !== "stopped") {
    throw new SkillRunRefused(workflow.slug, "it has no stopped run to continue");
  }
  await runtime.queue.continueRun(going.id);
  return going.id;
}

/** A pressed permission button, if that is what this action is. */
export async function readRunPermission(db: Db, actionId: string): Promise<(RunPermissionEffect & { open: boolean; label: string }) | undefined> {
  const [action] = await db.select().from(s.actions).where(eq(s.actions.id, actionId)).limit(1);
  if (!action || !isRunPermissionEffect(action.effect) || !action.decisionId) return undefined;
  const [decision] = await db.select({
    state: s.decisions.state
  }).from(s.decisions).where(eq(s.decisions.id, action.decisionId)).limit(1);
  return {
    ...action.effect,
    open: decision?.state === "open",
    label: action.label
  };
}

/**
 * Answer a paused write, for every subagent waiting on that capability.
 *
 * The answer is written down first and the runs are released second. A crash
 * between the two leaves an answered question over runs still paused, which
 * the worker then releases (see \`releaseAnsweredPauses\`); the reverse would
 * let writes through under a question that still reads as open.
 */
export async function answerRunPermission(runtime: WorkflowRuntime, db: Db, actionId: string, now: Date = new Date()): Promise<{
  outcome: string;
  released: number;
}> {
  const pressed = await readRunPermission(db, actionId);
  if (!pressed) throw new Error(`Action ${actionId} is not a workflow permission answer`);
  const {
    runId,
    capability,
    choice
  } = pressed;
  const allow = choice !== "deny";
  if (choice === "allow_always") {
    const [row] = await db.select({
      slug: s.workflows.slug
    }).from(s.workflowRuns).innerJoin(s.workflows, eq(s.workflows.id, s.workflowRuns.workflowId)).where(eq(s.workflowRuns.id, runId)).limit(1);
    if (row) await grantWorkflowPermission(db, row.slug, {
      capability,
      mode: "allow",
      by: "user"
    });
  }
  // On the run as well, whichever was chosen: later subagents of it get the
  // same answer without asking, and it is what a release tried again reads.
  await setRunGrant(db, runId, capability, allow ? "allow" : "deny");
  const waiting = (await new DrizzleQueueStore(db).list({
    rootId: runId,
    states: ["paused"]
  })).filter((run: HeadlessRun) => run.pause?.capability === capability).length;
  const outcome = allow ? `You said "${pressed.label}". ${waiting} waiting ${waiting === 1 ? "subagent carries" : "subagents carry"} on from where ${waiting === 1 ? "it" : "they"} stopped.` : `You said "${pressed.label}". ${waiting} waiting ${waiting === 1 ? "subagent" : "subagents"} failed as not approved, and nothing was written.`;
  await settlePermissionQuestion(db, {
    runId,
    capability,
    actionId,
    state: "resolved",
    outcome
  }, now);
  await writeRunLog(db, runId, allow ? "ok" : "warn", `${capability}: ${outcome}`, now);
  try {
    const released = await runtime.queue.answer(runId, capability, allow);
    return {
      outcome,
      released
    };
  } catch (error) {
    // The question already reads as answered, and the runs it was about are
    // still paused. Say so on the run, where a person looking for why nothing
    // moved will find it; the hour's clock fails whatever is left.
    const reason = error instanceof Error ? error.message : String(error);
    await writeRunLog(db, runId, "error", `${capability}: the answer was recorded but the waiting subagents could not be released (${reason}). The worker releases them at its next check.`, now);
    throw error;
  }
}

/**
 * Release subagents still paused on a write the person has already answered.
 *
 * An answer is recorded before the runs are released, so a release that threw,
 * or a server that stopped between the two, leaves runs paused under a
 * question that reads as settled, with no button left to press. The worker
 * calls this on its timer: for each paused run whose capability has an answer
 * for this run, the answer is applied again. A workflow's own standing rule is
 * not read here: a run only pauses when that rule gave no answer.
 */
export async function releaseAnsweredPauses(runtime: WorkflowRuntime, db: Db, now: Date = new Date()): Promise<number> {
  const paused = await new DrizzleQueueStore(db).list({
    states: ["paused"]
  });
  const settled = new Map<string, boolean>();
  for (const run of paused) {
    const capability = run.pause?.capability;
    if (!capability) continue;
    const answer = (await runGrants(db, run.rootId))[capability];
    if (answer) settled.set(`${run.rootId}\u0000${capability}`, answer === "allow");
  }
  let released = 0;
  for (const [key, allow] of settled) {
    const [rootId, capability] = key.split("\u0000") as [string, string];
    const count = await runtime.queue.answer(rootId, capability, allow);
    if (count) await writeRunLog(db, rootId, "info", `${capability}: ${count} waiting ${count === 1 ? "subagent was" : "subagents were"} released on the answer already given.`, now);
    released += count;
  }
  return released;
}
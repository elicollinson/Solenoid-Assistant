// Asking for a workflow run, by slug, and stopping or continuing one.
//
// A workflow's work is a skill, and nothing is run in this process. A request
// writes the run as `queued` and returns; the worker's subagent queue takes it
// from there as a parent agent session that may fan out to subagents (./v2/).
// That holds whoever asks, a person, chat or the clock, so one limit governs
// everything that reaches the model from a workflow, and the browser re-reads
// the surface it was already drawing to watch the run move.
//
// What this file adds to ./v2/runs.ts is the slug and the refusals: the route,
// the chat tool and the scheduler all name a workflow by slug, and each of the
// ways a request can be turned down is a different thing to say on screen.
import { eq } from "drizzle-orm";
import type { Db } from "../db";
import * as s from "../db/schema";
import { workflowCommands } from "./v2/commands";
import { isSkillWorkflow } from "./v2/link";
import {
  SkillRunArgsError,
  SkillRunRefused,
  cancelActiveRun,
  continueStoppedRun,
  requestSkillRun,
  type SkillRunRequest,
} from "./v2/runs";

/** Thrown when the slug names nothing this database knows — HTTP 404. */
export class UnknownWorkflowError extends Error {
  constructor(slug: string) {
    super(`No workflow called ${slug}`);
    this.name = "UnknownWorkflowError";
  }
}

/** Thrown when the slug is real but cannot be started — HTTP 409. */
export class NotRunnableError extends Error {
  constructor(slug: string, why: string) {
    super(`Workflow "${slug}" can't be run: ${why}`);
    this.name = "NotRunnableError";
  }
}

/** Thrown when arguments do not fit the skill's parameters — HTTP 400. */
export class WorkflowArgsError extends Error {
  constructor(slug: string, issue: string) {
    super(`Invalid arguments for workflow "${slug}": ${issue}`);
    this.name = "WorkflowArgsError";
  }
}

/** Thrown when asked to stop or continue a run that is not there — HTTP 409. */
export class NotRunningError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "NotRunningError";
  }
}

export interface RequestedRun {
  runId: string;
  ordinal: number;
}

async function bySlug(db: Db, slug: string) {
  const [workflow] = await db.select().from(s.workflows).where(eq(s.workflows.slug, slug)).limit(1);
  return workflow;
}

/**
 * Open a run of this workflow and leave it queued for the worker.
 *
 * The one entry point, whoever asks: the Run button, chat, or the schedule
 * (which says so in `trigger`; the default is a person). Every refusal happens
 * before any row is written, so a rejected request leaves no trace of an
 * execution that never happened.
 */
export async function requestWorkflowRun(db: Db, slug: string, rawArgs: unknown, options: SkillRunRequest = {}): Promise<RequestedRun> {
  const workflow = await bySlug(db, slug);
  if (!workflow) throw new UnknownWorkflowError(slug);
  if (!(await isSkillWorkflow(db, workflow))) throw new NotRunnableError(slug, "there is no skill behind it");
  try {
    return await requestSkillRun(db, workflow, rawArgs, options);
  } catch (error) {
    if (error instanceof SkillRunRefused) throw new NotRunnableError(slug, error.message.replace(/^.*can't be run: /, ""));
    if (error instanceof SkillRunArgsError) throw new WorkflowArgsError(slug, error.message.replace(/^.*?": /, ""));
    throw error;
  }
}

/**
 * Whether a slug can be started at all, for a caller deciding what to draw or
 * whether a schedule can fire. A workflow is runnable when a skill is behind
 * it; one without is a design fixture, or a workflow this build has retired,
 * with runs on the record and nothing to run.
 */
export async function isRunnable(db: Db, slug: string): Promise<boolean> {
  const workflow = await bySlug(db, slug);
  return Boolean(workflow && await isSkillWorkflow(db, workflow));
}

/**
 * Stop whichever run of this workflow is going.
 *
 * The header's control names a workflow, not a run — "kill run" is pressed
 * while looking at the one going now — so the lookup happens here rather than
 * asking the browser to hold a run id it would have to keep in step. The run is
 * cancelled with everything under it: the parent, every subagent that has not
 * finished, and the question a paused write was asking.
 */
export async function stopWorkflow(db: Db, slug: string): Promise<string> {
  const workflow = await bySlug(db, slug);
  if (!workflow) throw new UnknownWorkflowError(slug);
  // Nothing without a skill can have a run the queue knows about.
  const stopped = await isSkillWorkflow(db, workflow)
    ? await cancelActiveRun(await workflowCommands(db), db, workflow)
    : undefined;
  if (!stopped) throw new NotRunningError(`Workflow "${slug}" has no run going`);
  return stopped;
}

/** Continue a workflow's stopped run: held subagents are released and the parent gets a fresh budget. */
export async function continueWorkflow(db: Db, slug: string): Promise<string> {
  const workflow = await bySlug(db, slug);
  if (!workflow) throw new UnknownWorkflowError(slug);
  try {
    return await continueStoppedRun(await workflowCommands(db), db, workflow);
  } catch (error) {
    if (error instanceof SkillRunRefused) throw new NotRunningError(error.message);
    throw error;
  }
}
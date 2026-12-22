// What a skill-run workflow's run looks like on the Workflows screen.
//
// A run of one is a parent agent and the subagents it queued, kept in
// `agent_runs` rather than as `run_steps`. Everything here reads those rows
// into the shapes the screen already draws: the trace tree, a counts line,
// the references the subagents were given, and the skill tree a person
// approves.
import { countsLine, type HeadlessRun, type RunState } from "@elicollinson/solenoid-engine";
import { asc, inArray, or } from "drizzle-orm";
import type { Db } from "../index";
import * as s from "../schema";
import type {
  WorkflowReference,
  WorkflowSkillTree,
  WorkflowStepState,
  WorkflowSubagentResult,
  WorkflowSubagents,
  WorkflowTraceNode,
} from "../../shared/workflows";
import { writeCapabilityInfo } from "../../workflows/catalog";
import { workflowTree } from "../../workflows/v2/link";
import { toRun } from "../../workflows/v2/store";
import { duration } from "./_format";

/** References listed for one run. A catch-up run has a thousand; the screen shows the first few. */
const REFERENCES_SHOWN = 12;

/** A run's state as the trace tree's five marks can say it. */
function mark(state: RunState): WorkflowStepState {
  switch (state) {
    case "done":
      return "ok";
    case "running":
      return "running";
    case "failed":
    case "dead":
      return "failed";
    case "cancelled":
      return "skipped";
    default:
      // queued, sleeping, paused, stopped: not going, and not finished.
      return "waiting";
  }
}

const took = (run: HeadlessRun): string | null =>
  run.startedAt && run.endedAt ? duration(new Date(run.endedAt).getTime() - new Date(run.startedAt).getTime()) : null;

/** What one subagent came to, in a word: its outcome when it answered with one, else its state. */
function outcomeOf(run: HeadlessRun): string {
  const answered = run.state === "done" ? (run.output as { outcome?: unknown } | null)?.outcome : undefined;
  return typeof answered === "string" ? answered : run.state;
}

/** Why a subagent that is not going is not going, for the amber aside. */
function asideOf(run: HeadlessRun): string | null {
  if (run.state === "paused") return `needs your answer on ${run.pause?.capability ?? "a write"}`;
  if (run.state === "stopped") return "held until the run is continued";
  if (run.state === "failed" || run.state === "dead" || run.state === "cancelled") return run.error ?? null;
  return null;
}

/**
 * The run as a tree: the parent, its batches, and under each batch its
 * subagents folded by how they ended. Subagents that ended the same way are
 * one line with a count, the way the feed folds a repeated message, so a
 * thousand-item run is a handful of lines rather than a thousand.
 */
export function runTrace(parent: HeadlessRun, children: readonly HeadlessRun[]): WorkflowTraceNode[] {
  const batches = new Map<string, HeadlessRun[]>();
  for (const child of children) {
    const batch = child.batchId ?? child.id;
    batches.set(batch, [...(batches.get(batch) ?? []), child]);
  }
  const batchNodes: WorkflowTraceNode[] = [...batches.values()].map((runs, index) => {
    const folded = new Map<string, HeadlessRun[]>();
    for (const run of runs) {
      const key = `${run.state}\u0000${outcomeOf(run)}\u0000${asideOf(run) ?? ""}`;
      folded.set(key, [...(folded.get(key) ?? []), run]);
    }
    const counts: Partial<Record<RunState, number>> = {};
    for (const run of runs) counts[run.state] = (counts[run.state] ?? 0) + 1;
    return {
      name: `batch ${index + 1} · ${runs[0]!.skill}`,
      detail: countsLine(counts),
      note: null,
      duration: null,
      state: runs.some((r) => r.state === "running") ? "running"
        : runs.some((r) => ["queued", "paused", "stopped"].includes(r.state)) ? "waiting"
        : runs.some((r) => r.state === "failed" || r.state === "dead") ? "failed"
        : "ok",
      children: [...folded.values()].map((group): WorkflowTraceNode => ({
        name: group.length === 1 ? group[0]!.key : `${group.length} × ${group[0]!.skill}`,
        detail: outcomeOf(group[0]!),
        note: asideOf(group[0]!),
        duration: group.length === 1 ? took(group[0]!) : null,
        state: mark(group[0]!.state),
        children: [],
      })),
    };
  });
  return [{
    name: parent.skill,
    detail: parent.state === "sleeping" ? "asleep while its subagents run" : parent.state,
    note: asideOf(parent),
    duration: took(parent),
    state: mark(parent.state),
    children: batchNodes,
  }];
}

/** The latest run's subagents, counted. Null for a run that queued none. */
export function subagentCounts(children: readonly HeadlessRun[]): WorkflowSubagents | null {
  if (!children.length) return null;
  const counts: Partial<Record<RunState, number>> = {};
  for (const child of children) counts[child.state] = (counts[child.state] ?? 0) + 1;
  return { line: countsLine(counts), waiting: counts.paused ?? 0 };
}

/** What the run's subagents were given, by reference: the first few of them. */
export function runReferences(children: readonly HeadlessRun[]): WorkflowReference[] {
  const references: WorkflowReference[] = [];
  for (const child of children) {
    for (const item of child.items) {
      if (references.length >= REFERENCES_SHOWN) return references;
      references.push({
        id: `${child.id}:${item.key}`,
        kind: item.ref.kind,
        ref: item.ref.id,
        hash: item.ref.version ?? null,
        skill: child.skill,
        state: outcomeOf(child),
        image: item.ref.kind === "photo" ? `/api/photos/${encodeURIComponent(item.ref.id)}/image` : null,
      });
    }
  }
  return references;
}

const textOf = (value: unknown): string | null => (typeof value === "string" && value.trim() ? value : null);

/**
 * Each subagent and what it came back with, one row apiece.
 *
 * The answer is passed through whole, private or not: the flag means a run is
 * not traced or logged, and this is the owner reading their own run record,
 * which already carries the parent's result.
 */
/** The run page is re-read every two seconds while a run goes, for every run kept: a long answer is cut. */
const MAX_SUBAGENT_OUTPUT_CHARS = 4000;
function shown(output: unknown): unknown {
  if (output === undefined || output === null) return null;
  const text = typeof output === "string" ? output : JSON.stringify(output, null, 2);
  return text.length <= MAX_SUBAGENT_OUTPUT_CHARS ? output : `${text.slice(0, MAX_SUBAGENT_OUTPUT_CHARS)}\n… (cut; ${text.length} characters in all)`;
}

export function runSubagents(children: readonly HeadlessRun[]): WorkflowSubagentResult[] {
  return children.map((child) => {
    const answer = child.output && typeof child.output === "object" && !Array.isArray(child.output)
      ? (child.output as { outcome?: unknown; reason?: unknown })
      : null;
    return {
      id: child.id,
      skill: child.skill,
      state: child.state,
      mark: mark(child.state),
      key: child.items.length === 1 ? child.items[0]!.key : child.key,
      items: child.items.length,
      attempts: child.attempts,
      outcome: textOf(answer?.outcome),
      reason: textOf(answer?.reason),
      error: asideOf(child),
      output: shown(child.output),
      private: Boolean(child.private),
    };
  });
}

/** The parent and children for many runs, in the queue store's normal order. */
export async function agentRunsOfMany(db: Db, runIds: readonly string[]): Promise<Map<string, { parent: HeadlessRun; children: HeadlessRun[] }>> {
  const found = new Map<string, { parent: HeadlessRun; children: HeadlessRun[] }>();
  if (!runIds.length) return found;
  const rows = await db
    .select()
    .from(s.agentRuns)
    .where(or(inArray(s.agentRuns.rootId, [...runIds]), inArray(s.agentRuns.id, [...runIds])))
    .orderBy(asc(s.agentRuns.createdAt), asc(s.agentRuns.id));
  const byRoot = new Map<string, HeadlessRun[]>();
  const byId = new Map<string, HeadlessRun>();
  for (const row of rows) {
    const run = toRun(row);
    byId.set(run.id, run);
    const list = byRoot.get(run.rootId) ?? [];
    list.push(run);
    byRoot.set(run.rootId, list);
  }
  for (const runId of runIds) {
    const parent = byId.get(runId);
    if (parent) found.set(runId, {
      parent,
      children: (byRoot.get(runId) ?? []).filter((run) => run.role === "child"),
    });
  }
  return found;
}

/** The parent and children of a run, when the run is a skill's. */
export async function agentRunsOf(db: Db, runId: string): Promise<{ parent: HeadlessRun; children: HeadlessRun[] } | undefined> {
  return (await agentRunsOfMany(db, [runId])).get(runId);
}

/** The skill tree behind a workflow, as the approval shows it. Null for one with no skill behind it. */
export async function skillTreeOf(db: Db, workflow: typeof s.workflows.$inferSelect): Promise<WorkflowSkillTree | null> {
  const tree = await workflowTree(db, workflow);
  if (!tree) return null;
  return {
    skills: tree.skills.map((skill) => ({
      slug: skill.slug,
      title: skill.title,
      description: skill.description,
      role: skill.role,
      toolGroups: skill.toolGroups,
      capabilities: skill.capabilities.map((item) => ({ ...item, label: writeCapabilityInfo(item.capability).label })),
      changed: skill.approvedRevision !== skill.revision,
    })),
    blockers: tree.blockers,
    approvable: tree.approvable,
  };
}

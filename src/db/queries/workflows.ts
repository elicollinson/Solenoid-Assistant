// The Workflows surface: the table, and everything behind one row.
//
// The design's fixtures store the state, the step and the last-run line as
// display strings on each workflow. All three are properties of the newest run,
// so they are read off it here — a stored "Running since 06:12" is wrong the
// moment the run ends, and a stored state is wrong the moment one starts.
//
// What is not derivable is the agent's prose (the summary, the write-up, the
// standing instruction) and the lifetime tallies, which count runs the database
// keeps no rows for. Those are read as written.
import type { HeadlessRun } from "@elicollinson/solenoid-engine";
import { screeningOfRun } from "./screening";
import { pendingOneOffRuns } from "../mutations/workflows";
import { and, asc, desc, eq, inArray, isNotNull, isNull, sql } from "drizzle-orm";
import type { Db } from "../index";
import { queryInChunks } from "../_batch";
import * as s from "../schema";
import type { WorkflowDetailPayload, WorkflowExecution, WorkflowGate, WorkflowLogLevel, WorkflowLogLine, WorkflowPermissionItem, WorkflowRow, WorkflowRunDetail, WorkflowStat, WorkflowStepState, WorkflowToolCall, WorkflowTraceNode, WorkflowsPayload } from "../../shared/workflows";
import type { HomeState } from "../../shared/home";
import type { Surface } from "../../shared/surface";
import { catalogEntry, writeCapabilityInfo } from "../../workflows/catalog";
import { resolvePermission } from "../../workflows/permissions";
import { hasWorkflowSkills, workflowSkill } from "../../workflows/v2/link";
import type { WorkflowInputField } from "../../shared/workflows";
import { capitalise, clock, duration, logStamp, minutesAgo, shortDay, spell, stamp, stampLong } from "./_format";
import { narrativeBySubject, narrativeFor } from "./_narrative";
import { surfaceNote } from "./_surface";
import { agentRunsOfMany, runReferences, runSubagents, runTrace, skillTreeOf, subagentCounts } from "./workflowRuns";
export type * from "../../shared/workflows";

/** These fail to compile if the schema widens a vocabulary the wire committed to. */
export type StepStateIsCovered = typeof s.STEP_STATE[number] extends WorkflowStepState ? true : never;
export type LogLevelIsCovered = typeof s.LOG_LEVEL[number] extends WorkflowLogLevel ? true : never;
type Run = typeof s.workflowRuns.$inferSelect;
type Workflow = typeof s.workflows.$inferSelect;

/**
 * A run has six states; a status mark has five, and "queued" and "cancelled"
 * both read as nothing happening. The mark is the lossy one on purpose.
 */
function markFor(run: Run | undefined, paused: boolean): HomeState {
  if (paused || !run) return "idle";
  switch (run.state) {
    case "running":
      return "running";
    case "attention":
      return "attention";
    case "failed":
      return "failed";
    case "done":
      return "done";
    default:
      return "idle";
  }
}

/**
 * The word under the workflow's name.
 *
 * Six outcomes where the status mark has five: `cancelled` and `queued` both
 * read as nothing happening to a coloured dot, and "you stopped that run" and
 * "you paused this workflow" are not the same thing to say about it.
 */
function badgeFor(workflow: Workflow | null, run: Run | undefined): string {
  // Null where the subject is a run rather than a workflow: pausing is a
  // property of the workflow, and no run was ever paused.
  if (workflow?.pausedAt) return "paused";
  if (!run) return "never run";
  switch (run.state) {
    case "running":
      return "running";
    case "attention":
      return "needs you";
    case "failed":
      return "halted";
    case "done":
      return "done";
    case "cancelled":
      return "stopped";
    default:
      return "queued";
  }
}

/** The "Last run" column, in the agent's voice rather than a bare timestamp. */
function lastLine(workflow: Workflow, run: Run | undefined, gateOpenedAt: Date | null, now: Date): string {
  if (workflow.pausedAt) return `Paused by you on ${shortDay(workflow.pausedAt)}`;
  if (!run) return "Never run";
  if (run.state === "running" && run.startedAt) return `Running since ${stamp(run.startedAt, now)}`;
  if (run.state === "attention") {
    const since = gateOpenedAt ?? run.startedAt;
    return since ? `Waiting on you since ${stamp(since, now)}` : "Waiting on you";
  }
  const ended = run.endedAt ?? run.startedAt;
  if (!ended) return "Never run";
  const verb = run.state === "failed" ? "Halted" : run.state === "cancelled" ? "Stopped" : "Finished";
  // Anything inside the hour reads better as an interval than as a clock.
  return `${verb} ${minutesAgo(ended, now) ?? stamp(ended, now)}`;
}

/** The newest run per workflow, keyed by workflow id. */
async function latestRuns(db: Db): Promise<Map<string, Run>> {
  const rows = await db
    .selectDistinctOn([s.workflowRuns.workflowId])
    .from(s.workflowRuns)
    .orderBy(s.workflowRuns.workflowId, desc(s.workflowRuns.ordinal));
  return new Map(rows.map((run) => [run.workflowId, run]));
}

/**
 * The gate a run is sitting on.
 *
 * A run does not own its decision — the feed entry about the run does, because
 * that is the row the buttons were authored against. So the join goes through
 * the activity item rather than inventing a second link.
 */
/** The oldest open decision per run, and how many are waiting behind it. */
async function openGates(db: Db, runId?: string): Promise<Map<string, { decision: typeof s.decisions.$inferSelect; total: number }>> {
  const rows = await db
    .selectDistinctOn([s.activityItems.runId], {
      runId: s.activityItems.runId,
      decision: s.decisions,
      total: sql<number>`count(*) over (partition by ${s.activityItems.runId})`,
    })
    .from(s.decisions)
    .innerJoin(s.activityItems, eq(s.activityItems.decisionId, s.decisions.id))
    .where(and(
      eq(s.decisions.state, "open"),
      isNotNull(s.activityItems.runId),
      ...(runId ? [eq(s.activityItems.runId, runId)] : []),
    ))
    .orderBy(s.activityItems.runId, asc(s.decisions.openedAt), asc(s.decisions.id));
  return new Map(rows.map((row) => [row.runId!, {
    decision: row.decision,
    total: Number(row.total),
  }]));
}

/** "Weekdays, 06:00" while the RRULE has no renderer; "On demand" is derived. */
async function cadences(db: Db): Promise<Map<string, string>> {
  const byWorkflow = new Map<string, string>();
  for (const row of await db.select().from(s.workflowSchedules)) {
    if (row.label) byWorkflow.set(row.workflowId, row.label);
  }
  return byWorkflow;
}

/**
 * What needs you, then what is happening, then what broke, then the quiet ones,
 * then what you paused. The design's fixture order is a hand-written list; this
 * is the same idea derived, so a workflow that starts needing you moves up.
 */
const URGENCY: Record<HomeState, number> = {
  attention: 0,
  running: 1,
  failed: 2,
  done: 3,
  idle: 4
};
export async function loadWorkflows(db: Db, now: Date = new Date(), surface: Surface = "desktop"): Promise<WorkflowsPayload> {
  const workflows = await db.select().from(s.workflows);
  const skillPresence = await hasWorkflowSkills(db, workflows);
  // The phone's row is one sentence instead of three columns; the desktop has
  // no such slot written, so this map is empty there and every `lede` is null.
  const ledes = await narrativeBySubject(db, "lede", surface, workflows.map((w) => w.id));
  const runs = await latestRuns(db);
  const gates = await openGates(db);
  const cadence = await cadences(db);
  const scheduled = new Set((await db.select({
    id: s.workflowSchedules.workflowId
  }).from(s.workflowSchedules).where(eq(s.workflowSchedules.enabled, true))).map(r => r.id));
  const recency = (id: string) => runs.get(id)?.startedAt?.getTime() ?? 0;
  const rowsWithRecency = workflows.map(w => {
    const run = runs.get(w.id);
    const gate = run ? gates.get(run.id)?.decision : undefined;
    return {
      slug: w.slug,
      name: w.name,
      state: markFor(run, w.pausedAt != null),
      step: run && run.stepIndex != null && run.stepTotal != null ? `${run.stepIndex}/${run.stepTotal}` : null,
      cadence: cadence.get(w.id) ?? (w.triggerKind === "on_demand" ? "On demand" : "Unscheduled"),
      last: lastLine(w, run, gate?.openedAt ?? null, now),
      paused: w.pausedAt != null,
      scheduled: scheduled.has(w.id),
      lede: ledes.get(w.id) ?? null,
      runnable: skillPresence.get(w.id) ?? false,
      // Kept only for the sort below; not part of the wire shape.
      _at: recency(w.id)
    };
  });
  rowsWithRecency.sort((a, b) => URGENCY[a.state] - URGENCY[b.state] || b._at - a._at);
  const rows: WorkflowRow[] = rowsWithRecency.map(({
    _at,
    ...row
  }) => row);
  return {
    lede: [await surfaceNote(db, "workflows", "line", surface), tally(rows)].filter(Boolean).join(" "),
    restraint: (await surfaceNote(db, "workflows", "restraint", surface)) || null,
    rows
  };
}

/** "One is going now; one is waiting on you." — counted, then said. */
function tally(rows: readonly WorkflowRow[]): string {
  const clauses: string[] = [];
  const running = rows.filter(r => r.state === "running").length;
  const waiting = rows.filter(r => r.state === "attention").length;
  const stopped = rows.filter(r => r.state === "failed").length;
  if (running) clauses.push(`${spell(running)} ${running === 1 ? "is" : "are"} going now`);
  if (stopped) clauses.push(`${spell(stopped)} stopped`);
  if (waiting) clauses.push(`${spell(waiting)} ${waiting === 1 ? "is" : "are"} waiting on you`);
  if (clauses.length === 0) return "Nothing is running and nothing needs you.";
  return `${capitalise(clauses.join("; "))}.`;
}

/** The id behind a slug, or null when there is no such workflow. */
export async function loadWorkflowId(db: Db, slug: string): Promise<string | null> {
  const [workflow] = await db.select({
    id: s.workflows.id
  }).from(s.workflows).where(eq(s.workflows.slug, slug)).limit(1);
  return workflow?.id ?? null;
}
export async function loadWorkflow(db: Db, slug: string, now: Date = new Date(), surface: Surface = "desktop"): Promise<WorkflowDetailPayload | null> {
  const [workflow] = await db.select().from(s.workflows).where(eq(s.workflows.slug, slug)).limit(1);
  if (!workflow) return null;
  const runs = await db.select().from(s.workflowRuns).where(eq(s.workflowRuns.workflowId, workflow.id)).orderBy(desc(s.workflowRuns.ordinal));
  const latest = runs[0];
  const gateEntry = latest ? (await openGates(db, latest.id)).get(latest.id) : undefined;
  const gateRow = gateEntry?.decision;
  const gate: WorkflowGate | null = gateRow ? {
    id: gateRow.id,
    title: gateRow.title,
    body: gateRow.body,
    pendingCount: gateEntry?.total,
    actions: (await db.select().from(s.actions).where(eq(s.actions.decisionId, gateRow.id)).orderBy(asc(s.actions.ordinal))).map(a => ({
      id: a.id,
      label: a.label,
      stance: a.stance,
      effectKind: a.effectKind,
      effect: a.effect,
      decisionId: a.decisionId
    }))
  } : null;

  // The phone's sheet says the same thing in a third of the words, so it is
  // written as its own slot rather than as a shorter `summary` — the desktop
  // would then have lost the long one. Absent on the phone means fall back.
  const sheet = surface === "desktop" ? null : await narrativeFor(db, workflow.id, "sheet", surface);
  const [summary] = await db.select({
    text: s.narratives.text
  }).from(s.narratives).where(and(eq(s.narratives.subjectId, workflow.id), eq(s.narratives.slot, "summary"))).limit(1);
  const [instruction] = await db.select({
    text: s.workflowInstructions.text
  }).from(s.workflowInstructions).where(and(eq(s.workflowInstructions.workflowId, workflow.id), isNull(s.workflowInstructions.retiredAt))).orderBy(desc(s.workflowInstructions.version)).limit(1);
  const changed = latest ? (await db.select({
    text: s.runEffects.text
  }).from(s.runEffects).where(eq(s.runEffects.runId, latest.id)).orderBy(asc(s.runEffects.ordinal))).map(e => e.text) : [];
  const cadence = (await cadences(db)).get(workflow.id) ?? (workflow.triggerKind === "on_demand" ? "On demand" : "Unscheduled");
  // What the workflow is for and what its trigger form draws are the catalog's
  // to say, not the row's — a design fixture has neither, and says so by being
  // absent from the catalog rather than by carrying empty columns.
  const catalogued = catalogEntry(workflow.slug);

  // What the catalog ships with, plus anything a rule has ever been written for.
  // The second is what makes a capability the agent granted itself show up here
  // rather than only the ones the catalog happened to predict.
  const capabilities = new Set([...(catalogued?.permissions?.map(p => p.capability) ?? []), ...(await db.select({
    capability: s.workflowPermissions.capability
  }).from(s.workflowPermissions).where(eq(s.workflowPermissions.workflowId, workflow.id))).map(r => r.capability)]);

  // A workflow whose work is a skill: the tree a person approves, and where
  // the latest run's subagents stand.
  const skill = await skillTreeOf(db, workflow);
  for (const item of skill?.skills ?? []) {
    for (const declared of item.capabilities) capabilities.add(declared.capability);
  }
  const agentDetails = await agentRunsOfMany(db, runs.map((run) => run.id));
  const agents = latest ? agentDetails.get(latest.id) : undefined;
  const permissions: WorkflowPermissionItem[] = await Promise.all([...capabilities].map(async cap => {
    const info = writeCapabilityInfo(cap);
    const resolved = await resolvePermission(db, workflow.id, cap);
    return {
      capability: cap,
      label: info.label,
      description: info.description,
      tools: info.tools,
      mode: resolved.mode,
      scope: resolved.scope
    };
  }));
  const details = await loadRunDetails(db, runs, agentDetails);
  return {
    slug: workflow.slug,
    name: workflow.name,
    description: catalogued?.description ?? skill?.skills[0]?.description ?? null,
    state: markFor(latest, workflow.pausedAt != null),
    badge: badgeFor(workflow, latest),
    step: latest && latest.stepIndex != null && latest.stepTotal != null ? `${latest.stepIndex}/${latest.stepTotal}` : null,
    cadence,
    last: lastLine(workflow, latest, gateRow?.openedAt ?? null, now),
    paused: workflow.pausedAt != null,
    summary: sheet ?? summary?.text ?? null,
    changed,
    stats: await statsFor(db, workflow, latest, gateRow?.openedAt ?? null),
    instructions: instruction?.text ?? null,
    gate,
    permissions,
    runnable: skill != null,
    inputs: catalogued ? [...catalogued.inputs] : await skillInputs(db, workflow),
    progress:
    // A run waiting on you is still part-way through its subagents.
    (latest?.state === "running" || latest?.state === "attention" && agents) && latest.stepIndex != null && latest.stepTotal != null ? {
      value: latest.stepIndex,
      total: latest.stepTotal
    } : null,
    executions: executionDetails(runs, details, now),
    skill,
    subagents: agents ? subagentCounts(agents.children) : null,
    stopped: agents?.parent.state === "stopped" ? agents.parent.error ?? "it stopped" : null,
    screening: await screeningOf(db, runs[0]?.id),
    // What each will run with stays on the server: the screen only needs when.
    oneOffRuns: (await pendingOneOffRuns(db, workflow.id)).map(run => ({
      id: run.id,
      runAt: run.runAt.toISOString()
    }))
  };
}

/**
 * The run form of a workflow a person made, read off its parent skill: one
 * field per plain text or number parameter. Content is never typed into a
 * form, so a reference field has none.
 */
async function skillInputs(db: Db, workflow: typeof s.workflows.$inferSelect): Promise<WorkflowInputField[]> {
  return ((await workflowSkill(db, workflow))?.inputs ?? []).flatMap((input): WorkflowInputField[] => input.kind === "text" || input.kind === "number" ? [{
    name: input.name,
    label: input.label ?? input.name,
    kind: input.kind,
    required: Boolean(input.required),
    placeholder: null,
    default: null,
    help: input.help ?? null
  }] : []);
}

/** How many times screening withheld or stopped something in this run, for the link to the Screening page. */
async function screeningOf(db: Db, runId: string | undefined): Promise<{
  runId: string;
  count: number;
} | null> {
  if (!runId) return null;
  const count = (await screeningOfRun(db, runId)).reduce((sum: number, row: { n: number }) => sum + row.n, 0);
  return count ? {
    runId,
    count
  } : null;
}

/**
 * Runs and clean runs are read as written; the rest is counted or timed.
 *
 * "As written" only covers the design's fixtures, whose 212 runs are history
 * this database holds no rows for. A workflow that has only ever run here has
 * every one of its runs on the record, so its tallies are counted instead —
 * stored ones would be a second answer to a question the rows already settle.
 */
async function statsFor(db: Db, workflow: Workflow, latest: Run | undefined, gateOpenedAt: Date | null): Promise<WorkflowStat[]> {
  const stats: WorkflowStat[] = await db.select({
    label: s.attributes.label,
    value: s.attributes.value
  }).from(s.attributes).where(and(eq(s.attributes.subjectId, workflow.id), eq(s.attributes.groupSlot, "stats"))).orderBy(asc(s.attributes.ordinal));
  if (stats.length === 0) {
    const runs = await db.select({
      id: s.workflowRuns.id,
      state: s.workflowRuns.state
    }).from(s.workflowRuns).where(eq(s.workflowRuns.workflowId, workflow.id));
    // A skill-run is `done` once its parent has heard every subagent, however
    // they ended, so a done run is clean only if no subagent's key was left
    // failed: one that failed and was retried to done still counts.
    const unclean = new Set((await db.select({
      rootId: s.agentRuns.rootId
    }).from(s.agentRuns).where(and(eq(s.agentRuns.workflowId, workflow.id), eq(s.agentRuns.role, "child"), inArray(s.agentRuns.state, ["failed", "dead"]), sql`not exists (select 1 from ${s.agentRuns} b where b.root_id = ${s.agentRuns.rootId} and b.key = ${s.agentRuns.key} and b.role = 'child' and b.state = 'done')`))).map(r => r.rootId));
    stats.push({
      label: "Runs",
      value: String(runs.length)
    });
    stats.push({
      label: "Clean runs",
      value: String(runs.filter(r => r.state === "done" && !unclean.has(r.id)).length)
    });
  }
  const [median] = await db.select({
    ms: s.vWorkflowStats.medianDurationMs
  }).from(s.vWorkflowStats).where(eq(s.vWorkflowStats.workflowId, workflow.id)).limit(1);
  stats.push({
    label: "Median",
    value: duration(median?.ms ?? null) ?? "—"
  });

  // The fourth pair says what the workflow is doing, so it changes with it.
  if (workflow.pausedAt) stats.push({
    label: "Paused",
    value: shortDay(workflow.pausedAt)
  });else if (!latest) stats.push({
    label: "Last run",
    value: "never"
  });else if (latest.state === "running" && latest.startedAt) stats.push({
    label: "Started",
    value: clock(latest.startedAt)
  });else if (latest.state === "attention") stats.push({
    label: "Waiting since",
    value: clock(gateOpenedAt ?? latest.startedAt ?? new Date())
  });else if (latest.endedAt) stats.push({
    label: latest.state === "failed" ? "Halted" : latest.state === "cancelled" ? "Stopped" : "Finished",
    value: clock(latest.endedAt)
  });
  return stats;
}

/** What a run took, or what it is doing instead of having taken anything. */
function ran(run: Run): string {
  // A stopped run has a duration too: how long you let it go before deciding
  // it was not going to end. The word for what happened is on the badge.
  if (run.durationMs != null) return duration(run.durationMs) ?? "—";
  if (run.state === "running") return "running";
  if (run.state === "attention") return "held";
  return "—";
}
type AgentRuns = Map<string, { parent: HeadlessRun; children: HeadlessRun[] }>;
type RunDetails = {
  steps: Map<string, (typeof s.runSteps.$inferSelect)[]>;
  prose: Map<string, string[]>;
  logs: Map<string, WorkflowLogLine[]>;
  transcripts: Map<string, { who: "you" | "agent"; text: string }[]>;
  agents: AgentRuns;
};

/** Load all retained detail for a workflow's runs in bounded batches. */
async function loadRunDetails(db: Db, runs: readonly Run[], agentDetails?: AgentRuns): Promise<RunDetails> {
  const ids = [...new Set(runs.map((run) => run.id))];
  const conversationIds = [...new Set(runs.flatMap((run) => run.transcriptConversationId ? [run.transcriptConversationId] : []))];
  const [stepRows, proseRows, logRows, messageRows, agents] = await Promise.all([
    queryInChunks(ids, (chunk) => db.select().from(s.runSteps).where(inArray(s.runSteps.runId, [...chunk])).orderBy(asc(s.runSteps.runId), asc(s.runSteps.ordinal))),
    queryInChunks(ids, (chunk) => db.select({ subjectId: s.narratives.subjectId, text: s.narratives.text }).from(s.narratives).where(and(inArray(s.narratives.subjectId, [...chunk]), eq(s.narratives.slot, "summary"))).orderBy(asc(s.narratives.subjectId), asc(s.narratives.ordinal))),
    queryInChunks(ids, (chunk) => db.select().from(s.runLogs).where(inArray(s.runLogs.runId, [...chunk])).orderBy(asc(s.runLogs.runId), asc(s.runLogs.seq))),
    queryInChunks(conversationIds, (chunk) => db.select().from(s.messages).where(inArray(s.messages.conversationId, [...chunk])).orderBy(asc(s.messages.conversationId), asc(s.messages.seq))),
    agentDetails ? Promise.resolve(agentDetails) : agentRunsOfMany(db, ids),
  ]);

  const steps = new Map<string, (typeof s.runSteps.$inferSelect)[]>();
  const prose = new Map<string, string[]>();
  const logs = new Map<string, WorkflowLogLine[]>();
  const transcripts = new Map<string, { who: "you" | "agent"; text: string }[]>();
  for (const row of stepRows) {
    const list = steps.get(row.runId) ?? [];
    list.push(row);
    steps.set(row.runId, list);
  }
  for (const row of proseRows) {
    const list = prose.get(row.subjectId) ?? [];
    list.push(row.text);
    prose.set(row.subjectId, list);
  }
  for (const row of logRows) {
    const list = logs.get(row.runId) ?? [];
    list.push(logLine(row));
    logs.set(row.runId, list);
  }
  for (const row of messageRows) {
    const list = transcripts.get(row.conversationId) ?? [];
    list.push({
      who: row.sentBy === "user" ? "you" : "agent",
      text: row.body,
    });
    transcripts.set(row.conversationId, list);
  }
  return { steps, prose, logs, transcripts, agents };
}

function executionDetails(runs: readonly Run[], details: RunDetails, now: Date): WorkflowExecution[] {
  return runs.map((run) => ({
    id: run.id,
    label: `Run ${run.ordinal}`,
    when: run.startedAt ? stampLong(run.startedAt, now) : "not started",
    state: markFor(run, false),
    badge: badgeFor(null, run),
    duration: ran(run),
    error: run.error,
    detail: detailFor(run, details),
  }));
}

function logLine(row: typeof s.runLogs.$inferSelect): WorkflowLogLine {
  return {
    t: logStamp(row.at),
    level: row.level as WorkflowLogLevel,
    text: row.text,
  };
}

/**
 * The write-up, the trace, the log and the transcript.
 *
 * Runs older than the retained record have none of it, and the pane says so
 * rather than drawing four empty tabs.
 */
function detailFor(run: Run, details: RunDetails): WorkflowRunDetail | null {
  const steps = details.steps.get(run.id) ?? [];
  const prose = details.prose.get(run.id) ?? [];
  const logs = details.logs.get(run.id) ?? [];
  const transcript = run.transcriptConversationId ? details.transcripts.get(run.transcriptConversationId) ?? [] : [];

  // A skill's run keeps its parent and subagents as agent runs, not as steps:
  // the tree, the result and the references are read off those.
  const agents = details.agents.get(run.id);
  if (agents) {
    const output = agents.parent.output;
    return {
      prose,
      output: output === undefined || output === null ? null : typeof output === "string" ? output : JSON.stringify(output, null, 2),
      calls: [],
      trace: runTrace(agents.parent, agents.children),
      logs,
      transcript,
      references: runReferences(agents.children),
      subagents: runSubagents(agents.children)
    };
  }
  if (steps.length === 0 && prose.length === 0 && logs.length === 0 && transcript.length === 0) return null;

  // What the workflow handed back. The runner keeps it on the run's top-level
  // tool step rather than in a column of its own, which is also what makes it
  // show up in the trace — one result, read two ways, same as the tool list.
  const returned = steps.find(step => step.parentId == null && step.toolResult != null);

  // The tree and the flat tool list are the same rows read two ways.
  const calls: WorkflowToolCall[] = steps.filter(step => step.isTool).map(step => ({
    name: step.name,
    arg: step.detail,
    duration: duration(step.durationMs)
  }));
  const byParent = new Map<string | null, WorkflowTraceNode[]>();
  const nodeById = new Map<string, WorkflowTraceNode>();
  for (const step of steps) {
    const node: WorkflowTraceNode = {
      name: step.name,
      detail: step.detail,
      note: step.note,
      duration: duration(step.durationMs),
      state: step.state,
      children: []
    };
    nodeById.set(step.id, node);
    const siblings = byParent.get(step.parentId) ?? [];
    siblings.push(node);
    byParent.set(step.parentId, siblings);
  }
  for (const [parentId, children] of byParent) {
    if (parentId != null) {
      const parent = nodeById.get(parentId);
      if (parent) parent.children = children;
    }
  }
  return {
    prose,
    output: returned ? JSON.stringify(returned.toolResult, null, 2) : null,
    calls,
    trace: byParent.get(null) ?? [],
    logs,
    transcript,
    references: [],
    subagents: []
  };
}

/**
 * The runner's own log lines for one run, out of the run record.
 *
 * The thin half of the story on purpose: this is the four-or-five sentences
 * the runner writes down, kept in SQLite so a run's log survives the log store
 * being wiped, off, or not yet started. The fuller version — every line every
 * part of the app emitted under this run's id — comes from VictoriaLogs, and
 * `GET /api/runs/:runId/logs` prefers it and falls back to this.
 */
export async function loadRunLogs(db: Db, runId: string): Promise<WorkflowLogLine[]> {
  return (await db.select().from(s.runLogs).where(eq(s.runLogs.runId, runId)).orderBy(asc(s.runLogs.seq))).map(logLine);
}
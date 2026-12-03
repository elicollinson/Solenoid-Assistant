// Writing down what a workflow run did, as it does it.
//
// The queue acts on `agent_runs`. Everything a person sees still reads
// `workflow_runs`, the feed and the decisions tables, so each change of an
// agent run's state is carried over here: the run row's coarse state and its
// progress, a log line, the write-up when it finishes, and the one question a
// paused write puts to a person.
//
// Called from whichever process made the change (the worker for work, the
// server for a cancel or an answer), and written so that calling it twice
// says the same thing once.
import { batchStatuses, countsLine, type HeadlessRun, type RunState } from "@elicollinson/solenoid-engine";
import { and, desc, eq } from "drizzle-orm";
import { ulid, type Db } from "../../db";
import { workflowSkillSource } from "../../db/skills";
import { clearSlot, narrate, writePairs, type Tx } from "../../db/mutations/_shared";
import * as s from "../../db/schema";
import { log as baseLog } from "../../core/logger";
import { writeCapabilityInfo } from "../catalog";
import { DrizzleQueueStore, setRunGrant } from "./store";

const log = baseLog.child("workflow");

type RunStateV1 = (typeof s.RUN_STATE)[number];

/**
 * How long a paused write waits for an answer before its subagents fail as
 * not approved: an hour. WORKFLOW_PAUSE_MINUTES shortens it, for testing the
 * expiry without waiting one out.
 */
export function pauseTimeoutMs(env: Record<string, string | undefined> = process.env): number {
  const minutes = Number(env.WORKFLOW_PAUSE_MINUTES);
  return (Number.isFinite(minutes) && minutes > 0 ? minutes : 60) * 60_000;
}
export const PAUSE_TIMEOUT_MS = pauseTimeoutMs();

/** The id of the one question a run asks about a capability. */
export const permissionDecisionId = (runId: string, capability: string) => `perm-${runId}-${capability}`;

/** What a permission button does, carried in its action's `effect`. */
export interface RunPermissionEffect {
  kind: "run_permission";
  runId: string;
  capability: string;
  choice: "allow_run" | "allow_always" | "deny";
}

export const isRunPermissionEffect = (effect: unknown): effect is RunPermissionEffect =>
  Boolean(effect) && typeof effect === "object" && (effect as { kind?: unknown }).kind === "run_permission";

/**
 * A parent's state as the Workflows screen's six-state run can say it.
 *
 * `attention` covers both ways a run waits on a person: a write paused for an
 * answer, and a stopped run waiting to be continued or cancelled. A sleeping
 * parent is simply running: its children are doing the work.
 */
function coarseState(parent: HeadlessRun, children: readonly HeadlessRun[]): RunStateV1 {
  switch (parent.state) {
    case "queued":
      // Queued again mid-run (woken, continued, answered) is still the same run going.
      return parent.startedAt ? "running" : "queued";
    case "running":
    case "sleeping":
      return children.some((child) => child.state === "paused") ? "attention" : "running";
    case "paused":
    case "stopped":
      return "attention";
    case "done":
      return "done";
    case "cancelled":
      return "cancelled";
    default:
      return "failed";
  }
}

function nextSeq(db: Db | Tx, runId: string): number {
  const [last] = db
    .select({ seq: s.runLogs.seq })
    .from(s.runLogs)
    .where(eq(s.runLogs.runId, runId))
    .orderBy(desc(s.runLogs.seq))
    .limit(1)
    .all();
  return (last?.seq ?? -1) + 1;
}

/** One line in the run's own log, and the same line in the log store. */
export function writeRunLog(db: Db, runId: string, level: (typeof s.LOG_LEVEL)[number], text: string, at = new Date()): void {
  const seq = nextSeq(db, runId);
  db.insert(s.runLogs).values({ runId, at, seq, level, text }).run();
  const attrs = { run_id: runId, seq };
  if (level === "error") log.error(text, attrs);
  else if (level === "warn") log.warn(text, attrs);
  else if (level === "ok") log.ok(text, attrs);
  else if (level === "debug") log.debug(text, attrs);
  else log.info(text, attrs);
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** "an hour", or "5 minutes" when the wait has been shortened. */
const waitWords = () => (PAUSE_TIMEOUT_MS === 60 * 60_000 ? "an hour" : plural(Math.round(PAUSE_TIMEOUT_MS / 60_000), "minute"));

/**
 * Carry one change of an agent run over to the run record.
 *
 * `previous` is the state it left, or undefined when it is new.
 */
export async function recordRunChange(db: Db, run: HeadlessRun, previous: RunState | undefined): Promise<void> {
  const store = new DrizzleQueueStore(db);
  const parent = run.role === "parent" ? run : store.get(run.rootId);
  if (!parent) return;
  const children = store.list({ rootId: parent.id, role: "child" });
  const now = new Date();

  // The run row: its state, and how far through its children it is.
  const settled = children.filter((child) => ["done", "failed", "cancelled", "dead"].includes(child.state)).length;
  const state = coarseState(parent, children);
  const [row] = db.select().from(s.workflowRuns).where(eq(s.workflowRuns.id, parent.id)).limit(1).all();
  if (!row) return;
  const ended = ["done", "failed", "cancelled"].includes(state);
  const startedAt = row.startedAt ?? (parent.startedAt ? new Date(parent.startedAt) : null);
  db.update(s.workflowRuns)
    .set({
      state,
      stepIndex: children.length ? settled : state === "done" ? 1 : 0,
      stepTotal: children.length || 1,
      startedAt,
      endedAt: ended ? (row.endedAt ?? now) : null,
      durationMs: ended && startedAt ? (row.endedAt ?? now).getTime() - startedAt.getTime() : null,
      error: state === "failed" || parent.state === "stopped" ? (parent.error ?? null) : null,
    })
    .where(eq(s.workflowRuns.id, parent.id))
    .run();

  if (run.role === "parent") await recordParent(db, run, previous, children, row.ordinal, now);
  else recordChild(db, run, previous, parent, children, now);
}

async function recordParent(
  db: Db,
  parent: HeadlessRun,
  previous: RunState | undefined,
  children: readonly HeadlessRun[],
  ordinal: number,
  now: Date,
): Promise<void> {
  if (parent.state === previous) return;
  const live = children.filter((child) => ["queued", "running", "paused", "stopped"].includes(child.state)).length;
  switch (parent.state) {
    case "running":
      if (previous === "queued") {
        const why = parent.resume?.kind === "message" ? "with news of its subagents" : parent.resume ? "from its last checkpoint" : "";
        writeRunLog(db, parent.id, "info", `Run ${ordinal}: the parent's turn started ${why}`.trim() + ".", now);
      }
      return;
    case "sleeping":
      writeRunLog(db, parent.id, "info", `Run ${ordinal}: the parent's turn ended with ${plural(live, "subagent")} still going, so it is asleep until they finish.`, now);
      return;
    case "queued":
      if (previous === "sleeping") writeRunLog(db, parent.id, "info", `Run ${ordinal}: every subagent has come to rest; the parent is queued to hear the summary.`, now);
      else if (previous === "stopped") writeRunLog(db, parent.id, "info", `Run ${ordinal} continued by you. Held subagents are released.`, now);
      else if (previous === "running") writeRunLog(db, parent.id, "warn", `Run ${ordinal}: the model server did not answer. The parent is back in the queue and no attempt is counted.`, now);
      return;
    case "paused":
      writeRunLog(db, parent.id, "warn", `Run ${ordinal}: the parent is paused on ${parent.pause?.tool ?? "a write"}, which needs your answer.`, now);
      openPermissionQuestion(db, parent, children, now);
      return;
    case "stopped":
      writeRunLog(db, parent.id, "warn", `Run ${ordinal} stopped: ${parent.error ?? "no reason given"}. Running subagents stop at their next step and queued ones are held. Continue or cancel it from the workflow.`, now);
      return;
    case "cancelled":
      writeRunLog(db, parent.id, "warn", `Run ${ordinal} cancelled: ${parent.error ?? "cancelled"}.`, now);
      dismissQuestions(db, parent.id, now);
      return;
    case "done":
      await writeUp(db, parent, children, ordinal, now);
      return;
    default:
      writeRunLog(db, parent.id, "error", `Run ${ordinal} failed: ${parent.error ?? "no reason given"}`, now);
  }
}

function recordChild(
  db: Db,
  child: HeadlessRun,
  previous: RunState | undefined,
  parent: HeadlessRun,
  children: readonly HeadlessRun[],
  now: Date,
): void {
  if (child.state === previous) return;
  const label = `${child.skill} · ${child.key}`;
  if (child.state === "paused") {
    writeRunLog(db, parent.id, "warn", `${label} paused on ${child.pause?.tool ?? "a write"} (${child.pause?.capability ?? "a capability"}), which needs your answer.`, now);
    openPermissionQuestion(db, parent, children, now);
  } else if (child.state === "failed" || child.state === "dead") {
    writeRunLog(db, parent.id, "warn", `${label} ${child.state === "dead" ? "failed for the last time it may" : "failed"}: ${child.error ?? "no reason given"}`, now);
  } else if (child.state === "cancelled") {
    writeRunLog(db, parent.id, "info", `${label} cancelled: ${child.error ?? "cancelled"}`, now);
  } else if (child.state === "stopped") {
    writeRunLog(db, parent.id, "info", `${label} stopped at a checkpoint, held until the run is continued.`, now);
  } else if (child.state === "queued" && previous === "running") {
    writeRunLog(db, parent.id, "warn", `${label}: the model server did not answer. Back in the queue; no attempt counted.`, now);
  }
  if (previous === "paused") closeAnsweredQuestions(db, parent, children, child, now);
}

/** The write-up, the changed list and the closing log line of a finished run. */
async function writeUp(db: Db, parent: HeadlessRun, children: readonly HeadlessRun[], ordinal: number, now: Date): Promise<void> {
  const statuses = await batchStatuses(children, workflowSkillSource(db));
  const effects = statuses.flatMap((status) => [
    `${status.skill}: ${countsLine(status.counts)}.`,
    ...Object.entries(status.tally).map(
      ([field, values]) => `${status.skill} ${field}: ${Object.entries(values).map(([value, n]) => `${value} ${n}`).join(", ")}.`,
    ),
  ]);
  const prose = String(parent.output ?? "")
    .split(/\n{2,}/)
    .map((paragraph) => paragraph.trim())
    .filter(Boolean);
  db.transaction((t) => {
    t.delete(s.runEffects).where(eq(s.runEffects.runId, parent.id)).run();
    effects.forEach((text, i) => {
      t.insert(s.runEffects).values({ id: ulid(), runId: parent.id, ordinal: i, text, effectKind: "note" }).run();
    });
    clearSlot(t, parent.id, "summary");
    prose.forEach((text, i) => narrate(t, parent.id, "summary", text, now, i));
  });
  writeRunLog(db, parent.id, "ok", `Run ${ordinal} finished${children.length ? ` with ${plural(children.length, "subagent")}` : ""}.`, now);
}

// ---------------------------------------------------------------------------
// The question a paused write asks
// ---------------------------------------------------------------------------

/** Every run of this parent paused on `capability`, the parent included. */
function pausedOn(parent: HeadlessRun, children: readonly HeadlessRun[], capability: string): HeadlessRun[] {
  return [parent, ...children].filter((run) => run.state === "paused" && run.pause?.capability === capability);
}

/**
 * Put one question per capability per run, and keep its count current.
 *
 * The first paused write opens it; later ones on the same capability only
 * raise the number. Answering it answers all of them. It hangs off a feed
 * entry, because that is the row the Workflows screen and the "needs you"
 * counts read a run's question from.
 */
function openPermissionQuestion(db: Db, parent: HeadlessRun, children: readonly HeadlessRun[], now: Date): void {
  const capabilities = new Set([parent, ...children].filter((run) => run.state === "paused").map((run) => run.pause?.capability));
  for (const capability of capabilities) {
    if (!capability) continue;
    const waiting = pausedOn(parent, children, capability);
    const example = waiting[0]!;
    const id = permissionDecisionId(parent.id, capability);
    const info = writeCapabilityInfo(capability);
    const [workflow] = db.select().from(s.workflows).where(eq(s.workflows.id, parent.scope)).limit(1).all();
    const title = `${workflow?.name ?? "A workflow"} wants to write to ${info.label}: ${waiting.length} waiting`;
    const body = `${plural(waiting.length, "subagent is", "subagents are")} paused at ${example.pause?.tool}. ${info.description}.`;

    db.transaction((t) => {
      const [existing] = t.select().from(s.decisions).where(eq(s.decisions.id, id)).limit(1).all();
      if (existing) {
        t.update(s.decisions)
          .set({ title, body, state: "open", resolvedAt: null, resolvedBy: null, chosenActionId: null, openedAt: existing.state === "open" ? existing.openedAt : now, dueAt: new Date(now.getTime() + PAUSE_TIMEOUT_MS) })
          .where(eq(s.decisions.id, id))
          .run();
        t.update(s.activityItems)
          .set({ state: "attention", title: `${plural(waiting.length, "subagent")} of ${workflow?.name ?? "a workflow"} waiting on ${capability}` })
          .where(eq(s.activityItems.decisionId, id))
          .run();
        if (existing.state !== "open") {
          t.update(s.actions).set({ invokedAt: null, invokedBy: null, invokeState: null }).where(eq(s.actions.decisionId, id)).run();
          clearSlot(t, id, "outcome");
        }
        return;
      }

      t.insert(s.entities).values({ id, kind: "decision", createdAt: now, updatedAt: now }).run();
      t.insert(s.decisions)
        .values({
          id,
          subjectId: parent.id,
          title,
          body,
          state: "open",
          // The subagents are stopped on this: nothing more is written until it is answered.
          blocking: true,
          openedAt: now,
          dueAt: new Date(now.getTime() + PAUSE_TIMEOUT_MS),
        })
        .run();
      writePairs(t, id, "effect", [
        ["Governed by", capability],
        ["Call", example.pause?.tool ?? ""],
        ["First waiting", `${example.skill} · ${example.key}`],
      ]);
      narrate(t, id, "restraint", `Nothing has been written. Each subagent stopped before the call and will carry on from there when you answer. Unanswered for ${waitWords()}, they fail as not approved.`, now);

      const activityId = ulid(now.getTime());
      t.insert(s.entities).values({ id: activityId, kind: "activity_item", createdAt: now, updatedAt: now }).run();
      t.insert(s.activityItems)
        .values({
          id: activityId,
          occurredAt: now,
          state: "attention",
          title: `${plural(waiting.length, "subagent")} of ${workflow?.name ?? "a workflow"} waiting on ${capability}`,
          badge: capability,
          prominence: "prominent",
          framed: true,
          workflowId: parent.scope,
          runId: parent.id,
          decisionId: id,
        })
        .run();

      const button = (ordinal: number, label: string, stance: (typeof s.ACTION_STANCE)[number], choice: RunPermissionEffect["choice"]) =>
        t.insert(s.actions)
          .values({
            id: ulid(now.getTime()),
            subjectId: activityId,
            decisionId: id,
            ordinal,
            label,
            stance,
            effectKind: "set_policy",
            effect: { kind: "run_permission", runId: parent.id, capability, choice } satisfies RunPermissionEffect,
            destructive: false,
            createdAt: now,
          })
          .run();
      button(0, "Allow for this run", "affirm", "allow_run");
      button(1, "Always allow for this workflow", "neutral", "allow_always");
      button(2, "Don't allow", "quiet", "deny");
    });
  }
}

/** The settled half of a question: which button, and what came of it. */
export function settlePermissionQuestion(
  db: Db,
  settlement: { runId: string; capability: string; actionId?: string; state: "resolved" | "expired" | "dismissed"; outcome: string },
  now = new Date(),
): boolean {
  const id = permissionDecisionId(settlement.runId, settlement.capability);
  return db.transaction((t) => {
    const [open] = t.select({ id: s.decisions.id }).from(s.decisions).where(and(eq(s.decisions.id, id), eq(s.decisions.state, "open"))).limit(1).all();
    if (!open) return false;
    t.update(s.decisions)
      .set({
        state: settlement.state,
        resolvedAt: now,
        resolvedBy: settlement.state === "resolved" ? "user" : settlement.state === "expired" ? "timeout" : "system",
        chosenActionId: settlement.actionId ?? null,
      })
      .where(eq(s.decisions.id, id))
      .run();
    if (settlement.actionId) {
      t.update(s.actions).set({ invokedAt: now, invokedBy: "user", invokeState: "ok" }).where(eq(s.actions.id, settlement.actionId)).run();
    }
    clearSlot(t, id, "outcome");
    narrate(t, id, "outcome", settlement.outcome, now);
    t.update(s.activityItems)
      .set({ state: settlement.state === "resolved" ? "done" : "idle" })
      .where(eq(s.activityItems.decisionId, id))
      .run();
    return true;
  });
}

/**
 * A run left `paused`. A question nothing is waiting on any more is closed:
 * as expired when the clock ran out, otherwise as no longer needed. One a
 * person answered was settled before its runs moved, so it is not open here.
 */
function closeAnsweredQuestions(db: Db, parent: HeadlessRun, children: readonly HeadlessRun[], moved: HeadlessRun, now: Date): void {
  const timedOut = /nobody answered/.test(moved.error ?? "");
  for (const question of openPermissionQuestions(db, parent.id)) {
    if (pausedOn(parent, children, question.capability).length) continue;
    // No answer is a no for the rest of this run. Otherwise the parent's retry
    // of what just failed would stop at the same write and ask all over again.
    if (timedOut) setRunGrant(db, parent.id, question.capability, "deny");
    settlePermissionQuestion(db, {
      runId: parent.id,
      capability: question.capability,
      state: timedOut ? "expired" : "dismissed",
      outcome: timedOut
        ? `Nobody answered within ${waitWords()}, so the subagents that were waiting failed as not approved and this run will not ask again. Nothing was written.`
        : "Nothing is waiting on this any more. Nothing was written.",
    }, now);
  }
}

/** A cancelled run asks nothing any more. */
function dismissQuestions(db: Db, runId: string, now: Date): void {
  const open = db
    .select({ id: s.decisions.id })
    .from(s.decisions)
    .where(and(eq(s.decisions.subjectId, runId), eq(s.decisions.state, "open")))
    .all();
  for (const { id } of open) {
    if (!id.startsWith(`perm-${runId}-`)) continue;
    settlePermissionQuestion(db, {
      runId,
      capability: id.slice(`perm-${runId}-`.length),
      state: "dismissed",
      outcome: "The run was cancelled before this was answered. Nothing was written.",
    }, now);
  }
}

/** Open questions of a run that were opened and not yet told to a person's phone. */
export function openPermissionQuestions(db: Db, runId: string): Array<{ id: string; title: string; capability: string }> {
  return db
    .select({ id: s.decisions.id, title: s.decisions.title })
    .from(s.decisions)
    .where(and(eq(s.decisions.subjectId, runId), eq(s.decisions.state, "open")))
    .all()
    .filter((row) => row.id.startsWith(`perm-${runId}-`))
    .map((row) => ({ ...row, capability: row.id.slice(`perm-${runId}-`.length) }));
}

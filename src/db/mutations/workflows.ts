// The Workflows surface, written to.
//
// Everything under ../queries answers "what does this screen draw". This is the
// other half: what can be changed about a workflow that already exists —
// whether it is paused, what standing rule it runs under, what it says about
// itself, when it fires, and what it is allowed to do unaccompanied.
//
// What is deliberately NOT here is the workflow itself. A workflow exists
// because src/workflows/catalog.ts names it and a skill is behind it;
// src/workflows/sync.ts copies that list into the table. There is no
// createWorkflow and no deleteWorkflow, because a row written here with no
// entry behind it would be a list line whose Run control is a lie, and a row
// deleted here would come back on the next sync.
//
// Starting and stopping a run are not here either: those are asked for through
// src/workflows/runner.ts and done by the worker's queue.
//
// Each one answers with nothing and leaves the caller to re-read. The screen is
// already re-reading on a timer while a run is going, and a mutation that
// returns its own idea of the new state is a second answer to a question the
// next read settles anyway.
import { and, asc, desc, eq, isNull } from "drizzle-orm";
import { ulid, type Db } from "../index";
import * as s from "../schema";

/** Thrown when the slug names nothing this database knows — HTTP 404. */
export class NoSuchWorkflowError extends Error {
  constructor(slug: string) {
    super(`No workflow called ${slug}`);
    this.name = "NoSuchWorkflowError";
  }
}

/** Thrown when a capability is revoked that nothing currently grants — HTTP 404.
 *  Distinct from "no such workflow": the workflow is real and the rule is not. */
export class NoSuchWorkflowPermissionError extends Error {
  constructor(slug: string, capability: string) {
    super(`Workflow ${slug} has no live permission for ${capability}`);
    this.name = "NoSuchWorkflowPermissionError";
  }
}

/**
 * Who is making the change.
 *
 * Written down rather than assumed because these columns are read back as
 * provenance: "paused by you" and "paused by me" are different sentences, and
 * only one of them is true. An agent recording its own act as the user's is
 * forging a decision nobody made.
 */
export interface Authorship {
  by?: typeof s.AUTHOR[number];
}
async function require_(db: Db, slug: string): Promise<typeof s.workflows.$inferSelect> {
  const [workflow] = await db.select().from(s.workflows).where(eq(s.workflows.slug, slug)).limit(1);
  if (!workflow) throw new NoSuchWorkflowError(slug);
  return workflow;
}

/** Why it was stopped, on top of who stopped it. */
export interface PauseOptions extends Authorship {
  /** In the pauser's own words: "the finance source has failed four mornings
   *  running". Kept only while it is paused; resuming clears it, because a
   *  reason for a pause that is over is a reason for nothing. */
  reason?: string;
}

/**
 * Pause or resume, and say who did it.
 *
 * Pausing is the product's decision rather than the catalog's, which is why
 * src/workflows/sync.ts never touches these three columns: a restart must not
 * quietly resume something you stopped.
 *
 * Pausing what is already paused is a no-op rather than a re-stamp. The
 * timestamp is the answer to "since when", and answering it again with today's
 * date would lose the only fact it carries.
 */
export async function setWorkflowPaused(db: Db, slug: string, paused: boolean, now: Date = new Date(), options: PauseOptions = {}): Promise<void> {
  const workflow = await require_(db, slug);
  if (workflow.pausedAt != null === paused) return;
  await db.update(s.workflows).set(paused ? {
    pausedAt: now,
    pausedBy: options.by ?? "user",
    pauseReason: options.reason?.trim() || null
  } : {
    pausedAt: null,
    pausedBy: null,
    pauseReason: null
  }).where(eq(s.workflows.id, workflow.id));
}

/**
 * Replace the standing instruction, keeping the one it replaced.
 *
 * A new row rather than an UPDATE: the table is versioned, and a rule you gave
 * a workflow in June is part of why a run in June did what it did. The old one
 * is retired and pointed at from the new one, so the chain reads backwards.
 *
 * Empty text retires the current rule without writing a replacement — "run it
 * the way it was set up" is the absence of an instruction, not an instruction
 * saying so.
 */
export async function setWorkflowInstructions(db: Db, slug: string, text: string, now: Date = new Date(), options: Authorship = {}): Promise<void> {
  const workflow = await require_(db, slug);
  const trimmed = text.trim();
  const [active] = await db.select().from(s.workflowInstructions).where(and(eq(s.workflowInstructions.workflowId, workflow.id), isNull(s.workflowInstructions.retiredAt))).orderBy(desc(s.workflowInstructions.version)).limit(1);
  if (active?.text === trimmed) return;
  await db.transaction(async t => {
    if (active) {
      await t.update(s.workflowInstructions).set({
        retiredAt: now
      }).where(eq(s.workflowInstructions.id, active.id));
    }
    if (!trimmed) return;
    await t.insert(s.workflowInstructions).values({
      id: ulid(now.getTime()),
      workflowId: workflow.id,
      text: trimmed,
      authoredBy: options.by ?? "user",
      version: (active?.version ?? 0) + 1,
      effectiveFrom: now,
      supersedesId: active?.id ?? null
    });
  });
}

/**
 * Rewrite the agent's account of where this workflow stands.
 *
 * Not the same thing as what the workflow is FOR: that is the catalog entry's
 * `description`, which lives in code and is nobody's to edit from here. This is
 * the sentence under the name on the detail pane — what has been happening, in
 * the agent's voice, and therefore true only until the next run changes it.
 *
 * One row per workflow, replaced rather than versioned: unlike an instruction,
 * a superseded summary is not part of why any run did anything. Empty text
 * removes it, and the pane draws nothing rather than a stale line.
 */
export async function setWorkflowSummary(db: Db, slug: string, text: string, now: Date = new Date()): Promise<void> {
  const workflow = await require_(db, slug);
  const trimmed = text.trim();
  await db.transaction(async t => {
    // Delete then insert rather than upsert: `narratives_slot_unique` is on
    // (subject, slot, surface, ordinal), so a row already written for one
    // surface would collide with the "any" copy this writes instead of being
    // replaced by it. Clearing the slot outright is the only way to end up with
    // exactly one summary.
    await t.delete(s.narratives).where(and(eq(s.narratives.subjectId, workflow.id), eq(s.narratives.slot, "summary")));
    if (!trimmed) return;
    await t.insert(s.narratives).values({
      id: ulid(now.getTime()),
      subjectId: workflow.id,
      slot: "summary",
      surface: "any",
      ordinal: 0,
      text: trimmed,
      authoredBy: "agent",
      generatedAt: now
    });
  });
}

/** When a workflow fires, and the words the table shows for it. */
export interface ScheduleChange {
  /** An RRULE, not a prose cadence: "FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR;BYHOUR=6". */
  rrule: string;
  /** What the cadence column reads: "Weekdays, 06:00". Rendered from nothing —
   *  the rule is not turned into English anywhere, so this is written. */
  cadence: string;
  /** IANA zone. Defaults to the app's on a schedule that has none yet. */
  tz?: string;
  /** Seconds of random delay, so a dozen 06:00 schedules do not all fire at
   *  once. Left alone when omitted. */
  jitterSecs?: number;
}

/**
 * Set when a workflow fires, creating its schedule row if it had none.
 *
 * `nextRunAt` is cleared whenever the rule or the zone moves, because it was
 * computed from the old one: a stale next-fire is worse than an absent one,
 * since the Home screen draws it as a promise. The cron worker owns filling it
 * back in, and this file does not guess.
 *
 * There is no unschedule. Dropping the row would make the workflow read
 * "Unscheduled" while the reason it stopped running went unrecorded; the way to
 * stop a workflow is `setWorkflowPaused`, which says who did it and when.
 */
export async function setWorkflowSchedule(db: Db, slug: string, change: ScheduleChange, now: Date = new Date()): Promise<void> {
  const workflow = await require_(db, slug);
  const rrule = change.rrule.trim();
  const cadence = change.cadence.trim();
  if (!rrule) throw new Error("A schedule needs an rrule: pause the workflow rather than emptying its rule");
  if (!cadence) throw new Error("A schedule needs a cadence in words: it is what the table shows instead of the rule");
  const [existing] = await db.select().from(s.workflowSchedules).where(eq(s.workflowSchedules.workflowId, workflow.id)).limit(1);
  if (!existing) {
    await db.insert(s.workflowSchedules).values({
      id: ulid(now.getTime()),
      workflowId: workflow.id,
      rrule,
      label: cadence,
      ...(change.tz ? {
        tz: change.tz
      } : {}),
      ...(change.jitterSecs === undefined ? {} : {
        jitterSecs: change.jitterSecs
      })
    });
    return;
  }
  const moved = existing.rrule !== rrule || change.tz !== undefined && change.tz !== existing.tz;
  await db.update(s.workflowSchedules).set({
    rrule,
    label: cadence,
    ...(change.tz ? {
      tz: change.tz
    } : {}),
    ...(change.jitterSecs === undefined ? {} : {
      jitterSecs: change.jitterSecs
    }),
    ...(moved ? {
      nextRunAt: null
    } : {})
  }).where(eq(s.workflowSchedules.id, existing.id));
}

/** A workflow somebody made: a skill, a name for it, and the parameters every run of it gets. */
export interface NewWorkflow {
  slug: string;
  name: string;
  /** The slug of the skill a run of it is a run of. */
  skill: string;
  params?: Record<string, unknown>;
  createdBy?: typeof s.ACTOR[number];
}

/**
 * Add a workflow whose work is a skill already in the skills table.
 *
 * It arrives able to run only once a person has approved its tree: nothing
 * here approves anything, grants anything or schedules anything.
 */
export async function createWorkflow(db: Db, input: NewWorkflow, now: Date = new Date()): Promise<{
  id: string;
  slug: string;
}> {
  const slug = input.slug.trim().toLowerCase();
  const name = input.name.trim();
  if (!/^[a-z][a-z0-9-]{1,63}$/.test(slug)) throw new Error("A workflow's slug is lowercase letters, digits and hyphens, starting with a letter");
  if (!name) throw new Error("A workflow needs a name: it is what the Workflows table shows");
  const [taken] = await db.select({
    id: s.workflows.id
  }).from(s.workflows).where(eq(s.workflows.slug, slug)).limit(1);
  if (taken) throw new Error(`There is already a workflow called ${slug}`);
  const [skill] = await db.select({
    id: s.skills.id
  }).from(s.skills).where(eq(s.skills.slug, input.skill)).limit(1);
  if (!skill) throw new Error(`There is no skill called ${input.skill}: save the skill first`);
  const id = ulid(now.getTime());
  await db.transaction(async t => {
    await t.insert(s.entities).values({
      id,
      kind: "workflow",
      createdAt: now,
      updatedAt: now
    });
    await t.insert(s.workflows).values({
      id,
      slug,
      name,
      triggerKind: "on_demand",
      enabled: true,
      createdAt: now,
      skillId: skill.id,
      params: input.params ?? {}
    });
    const versionId = ulid(now.getTime());
    await t.insert(s.workflowVersions).values({
      id: versionId,
      workflowId: id,
      version: 1,
      config: {
        cadence: "On demand"
      },
      createdAt: now,
      createdBy: input.createdBy ?? "user"
    });
    await t.update(s.workflows).set({
      currentVersionId: versionId
    }).where(eq(s.workflows.id, id));
  });
  return {
    id,
    slug
  };
}

/** A run to start once, at a time still to come. */
export interface OneOffRunRequest {
  runAt: Date;
  /** What to run it with. Checked against the skill's inputs when the run starts. */
  args?: Record<string, unknown>;
  createdBy?: typeof s.ACTOR[number];
}

/**
 * Ask for one run of a workflow at a later time. The repeating schedule, if
 * there is one, is left as it is: this is one more run, not a change of rule.
 */
export async function scheduleOneOffRun(db: Db, slug: string, request: OneOffRunRequest, now: Date = new Date()): Promise<{
  id: string;
  runAt: Date;
}> {
  const workflow = await require_(db, slug);
  if (Number.isNaN(request.runAt.getTime())) throw new Error("A one-off run needs a real date and time");
  if (request.runAt.getTime() <= now.getTime()) throw new Error("A one-off run needs a time still to come: to run it now, run it");
  const id = ulid(now.getTime());
  await db.insert(s.workflowOneOffRuns).values({
    id,
    workflowId: workflow.id,
    runAt: request.runAt,
    args: request.args ?? {},
    createdAt: now,
    createdBy: request.createdBy ?? "user"
  });
  return {
    id,
    runAt: request.runAt
  };
}

/** Call off a one-off run that has not started. False when there is none by that id still waiting. */
export async function cancelOneOffRun(db: Db, id: string, now: Date = new Date()): Promise<boolean> {
  const changed = await db.update(s.workflowOneOffRuns).set({
    cancelledAt: now
  }).where(and(eq(s.workflowOneOffRuns.id, id), isNull(s.workflowOneOffRuns.firedAt), isNull(s.workflowOneOffRuns.cancelledAt))).returning({
    id: s.workflowOneOffRuns.id
  });
  return changed.length > 0;
}

/** The one-off runs of a workflow still waiting for their time, soonest first. */
export async function pendingOneOffRuns(db: Db, workflowId: string): Promise<Array<{
  id: string;
  runAt: Date;
  args: Record<string, unknown>;
}>> {
  return await db.select({
    id: s.workflowOneOffRuns.id,
    runAt: s.workflowOneOffRuns.runAt,
    args: s.workflowOneOffRuns.args
  }).from(s.workflowOneOffRuns).where(and(eq(s.workflowOneOffRuns.workflowId, workflowId), isNull(s.workflowOneOffRuns.firedAt), isNull(s.workflowOneOffRuns.cancelledAt))).orderBy(asc(s.workflowOneOffRuns.runAt));
}

/** One thing a workflow may do, and how far it may go doing it. */
export interface PermissionGrant extends Authorship {
  /** What it covers, in the vocabulary the rest of the app already uses:
   *  "spend", "calendar.write", "email.send". One live rule per capability. */
  capability: string;
  /** "allow" runs it unaccompanied; "ask" opens a gate the run waits on;
   *  "deny" refuses outright. */
  mode: typeof s.PERMISSION_MODE[number];
  /** The ceiling, in USD cents, where the capability is one with a number on
   *  it. Meaningless on one that has none, and left null there. */
  limitAmountCents?: number;
  /** The rule in memory this came from: "okf:policy/spend-floor". */
  okfPolicyUri?: string;
}

/**
 * Write the live rule for one capability, retiring the rule it replaces.
 *
 * Versioned like the instructions and for the same reason: a run in June ran
 * under June's permissions, and an UPDATE would leave the record saying it ran
 * under today's. `workflow_permissions_active` is a partial unique index over
 * the un-retired rows, so retiring first is not tidiness — an insert alongside
 * a live row for the same capability fails.
 *
 * Per-workflow only. The table's null `workflowId` means a rule that governs
 * everything at once, which is not a thing to reach through a tool pointed at
 * one workflow.
 */
export async function grantWorkflowPermission(db: Db, slug: string, grant: PermissionGrant, now: Date = new Date()): Promise<void> {
  const workflow = await require_(db, slug);
  const capability = grant.capability.trim();
  if (!capability) throw new Error("A permission needs a capability: it is the thing being allowed or refused");
  await db.transaction(async t => {
    await t.update(s.workflowPermissions).set({
      retiredAt: now
    }).where(livePermission(workflow.id, capability));
    await t.insert(s.workflowPermissions).values({
      id: ulid(now.getTime()),
      workflowId: workflow.id,
      capability,
      mode: grant.mode,
      limitAmountCents: grant.limitAmountCents ?? null,
      okfPolicyUri: grant.okfPolicyUri?.trim() || null,
      createdAt: now,
      createdBy: grant.by ?? "user"
    });
  });
}

/**
 * Retire the live rule for one capability without writing a replacement.
 *
 * The workflow then falls back to whatever governs it globally, which is not
 * the same as denying it — a `deny` is a standing answer and this is the
 * absence of one. Use `grantWorkflowPermission` with mode "deny" to refuse
 * something outright.
 */
export async function revokeWorkflowPermission(db: Db, slug: string, capability: string, now: Date = new Date()): Promise<void> {
  const workflow = await require_(db, slug);
  const wanted = capability.trim();
  const [live] = await db.select().from(s.workflowPermissions).where(livePermission(workflow.id, wanted)).limit(1);
  if (!live) throw new NoSuchWorkflowPermissionError(slug, wanted);
  await db.update(s.workflowPermissions).set({
    retiredAt: now
  }).where(eq(s.workflowPermissions.id, live.id));
}

/** The one un-retired rule for a capability, if there is one. */
function livePermission(workflowId: string, capability: string) {
  return and(eq(s.workflowPermissions.workflowId, workflowId), eq(s.workflowPermissions.capability, capability), isNull(s.workflowPermissions.retiredAt));
}
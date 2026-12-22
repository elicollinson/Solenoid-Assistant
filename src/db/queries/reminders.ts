// The Reminders surface: the list, and everything behind one row.
//
// The design's fixtures store the bucket ("Overdue"), the when ("Thu 09:00")
// and the header's count as display strings. All three are properties of the
// due date read against the clock, so all three are computed here — a stored
// "Today" is wrong by morning, and a stored "two are overdue" is wrong the
// moment one of them isn't.
//
// What is not derivable is the agent's writing: the account, the why on each
// piece of evidence, the trail, and the pairs it wrote that count things the
// database holds no rows for. Those are read as written.
import { and, asc, desc, eq, inArray } from "drizzle-orm";
import type { Db } from "../index";
import { queryInChunks } from "../_batch";
import * as s from "../schema";
import type { ReminderDetailPayload, ReminderGate, ReminderGroup, ReminderHistoryLine, ReminderMeta, ReminderRow } from "../../shared/reminders";
import type { HomeState } from "../../shared/home";
import { capitalise, daysAway, dueStamp, spell, stampLong } from "./_format";
import { surfaceNote } from "./_surface";
import { evidenceFor } from "./_evidence";
import { pushoverStatus } from "../../pushover/config";
export type * from "../../shared/reminders";

/** Fails to compile if the schema ever widens what a reminder may be. */
export type ReminderStateIsCovered = typeof s.REMINDER_STATE[number] extends HomeState | "cancelled" ? true : never;

/** The order the list draws them in. */
const GROUPS: readonly ReminderGroup[] = ["Overdue", "Today", "This week", "Later", "Someday", "Closed"];
type Reminder = typeof s.reminders.$inferSelect;

/**
 * Which bucket a reminder falls in.
 *
 * Closed wins over everything: something you finished is not overdue, however
 * long ago it was due. After that it is only ever a comparison against now.
 */
function groupFor(r: Reminder, now: Date): ReminderGroup {
  if (r.state === "done" || r.state === "cancelled" || r.completedAt) return "Closed";
  if (!r.dueAt) return "Someday";
  if (r.dueAt.getTime() < now.getTime()) return "Overdue";
  const away = daysAway(r.dueAt, now);
  if (away === 0) return "Today";
  return away <= 6 ? "This week" : "Later";
}

/** A reminder has five states and a status mark has five, but "cancelled" is
 *  not one of them: something you called off shows as quiet, not as failed. */
function markFor(r: Reminder): HomeState {
  return r.state === "cancelled" ? "idle" : r.state;
}
function rowFor(r: Reminder, note: string, gated: boolean, now: Date): ReminderRow {
  return {
    id: r.id,
    title: r.title,
    note,
    state: markFor(r),
    group: groupFor(r, now),
    when: dueStamp(r.dueAt, now),
    source: r.originLabel ?? "set by me",
    gated
  };
}

/** The one line each row shows, keyed by reminder. */
async function blurbs(db: Db, reminderIds: readonly string[]): Promise<Map<string, string>> {
  const bySubject = new Map<string, string>();
  const ids = [...new Set(reminderIds)];
  if (!ids.length) return bySubject;
  for (const n of await queryInChunks(ids, (chunk) => db.select().from(s.narratives).where(and(eq(s.narratives.slot, "blurb"), inArray(s.narratives.subjectId, [...chunk]))))) {
    bySubject.set(n.subjectId, n.text);
  }
  return bySubject;
}

/** Which reminders have a decision genuinely open on them. */
async function gatedIds(db: Db, reminderIds: readonly string[]): Promise<Set<string>> {
  const ids = [...new Set(reminderIds)];
  if (!ids.length) return new Set();
  return new Set((await queryInChunks(ids, (chunk) => db.select({
    id: s.decisions.subjectId
  }).from(s.decisions).where(and(eq(s.decisions.state, "open"), inArray(s.decisions.subjectId, [...chunk]))))).flatMap(d => d.id ? [d.id] : []));
}
export async function loadReminders(db: Db, now: Date = new Date()): Promise<{ lede: string; rows: ReminderRow[] }> {
  const reminders = await db.select().from(s.reminders);
  const ids = reminders.map((r) => r.id);
  const [note, gated] = await Promise.all([blurbs(db, ids), gatedIds(db, ids)]);
  const rows = reminders.map(r => ({
    row: rowFor(r, note.get(r.id) ?? "", gated.has(r.id), now),
    rank: rankOf(r)
  })).sort((a, b) => GROUPS.indexOf(a.row.group) - GROUPS.indexOf(b.row.group) || a.rank - b.rank).map(r => r.row);
  return {
    lede: [await surfaceNote(db, "reminders"), overdueClause(rows)].filter(Boolean).join(" "),
    rows
  };
}

/**
 * Where a reminder sits inside its bucket.
 *
 * Anything with a date is ordered by when it is coming; anything without one
 * is ordered by when it was last touched, newest first, because "someday" has
 * no order of its own and the freshest thing is the one you remember.
 */
function rankOf(r: Reminder): number {
  if (r.completedAt) return -r.completedAt.getTime();
  if (r.dueAt) return r.dueAt.getTime();
  return -r.setAt.getTime();
}

/** The clause the design writes about how late you are. Counted, then said. */
function overdueClause(rows: readonly ReminderRow[]): string {
  const late = rows.filter(r => r.group === "Overdue").length;
  if (late === 0) return "Nothing is overdue.";
  if (late === 1) return "One of them is past when you asked to hear about it.";
  return `${capitalise(spell(late))} of them are past when you asked to hear about them.`;
}
export async function loadReminder(db: Db, id: string, now: Date = new Date()): Promise<ReminderDetailPayload | null> {
  const [reminder] = await db.select().from(s.reminders).where(eq(s.reminders.id, id)).limit(1);
  if (!reminder) return null;
  const [gateRow] = reminder.decisionId ? await db.select().from(s.decisions).where(and(eq(s.decisions.id, reminder.decisionId), eq(s.decisions.state, "open"))).limit(1) : [];
  const actions = (await db.select().from(s.actions).where(eq(s.actions.subjectId, reminder.id)).orderBy(asc(s.actions.ordinal))).map(a => ({
    id: a.id,
    label: a.label,
    stance: a.stance,
    effectKind: a.effectKind,
    effect: a.effect
  }));
  const gate: ReminderGate | null = gateRow ? {
    id: gateRow.id,
    title: gateRow.title,
    body: gateRow.body,
    actions: actions.filter(a => a.id)
  } : null;
  const [blurb] = await db.select({
    text: s.narratives.text
  }).from(s.narratives).where(and(eq(s.narratives.subjectId, reminder.id), eq(s.narratives.slot, "blurb"))).limit(1);
  const prose = (await db.select({
    text: s.narratives.text
  }).from(s.narratives).where(and(eq(s.narratives.subjectId, reminder.id), eq(s.narratives.slot, "account"))).orderBy(asc(s.narratives.ordinal))).map(n => n.text);
  const [instruction] = reminder.instructionId ? await db.select({
    text: s.workflowInstructions.text
  }).from(s.workflowInstructions).where(eq(s.workflowInstructions.id, reminder.instructionId)).limit(1) : [];
  const history: ReminderHistoryLine[] = (await db.select().from(s.subjectEvents).where(eq(s.subjectEvents.subjectId, reminder.id)).orderBy(asc(s.subjectEvents.at))).map(e => ({
    t: stampLong(e.at, now),
    text: e.text
  }));
  return {
    ...rowFor(reminder, blurb?.text ?? "", gate != null, now),
    prose,
    meta: await metaFor(db, reminder, now),
    history,
    instruction: instruction?.text ?? null,
    gate,
    // A gate's buttons belong to the gate; only a reminder without one offers
    // its actions loose, and then they read as affordances rather than a duty.
    actions: gate ? [] : actions,
    evidence: await evidenceFor(db, reminder.id, now)
  };
}

/**
 * The pairs under "This reminder".
 *
 * Who set it, when it is due or when it closed, what it came from and what it
 * is holding up are all facts the row already carries, so they are derived.
 * Everything after them counts something the database has no rows for — two
 * invoices, two offered slots, £84 — and is read as the agent wrote it.
 */
async function metaFor(db: Db, r: Reminder, now: Date): Promise<ReminderMeta[]> {
  const meta: ReminderMeta[] = [{
    label: "Set by",
    value: `${r.setBy === "agent" ? "me" : "you"} · ${stampLong(r.setAt, now)}`
  }];
  if (r.completedAt) meta.push({
    label: "Closed",
    value: stampLong(r.completedAt, now)
  });else meta.push({
    label: "Due",
    value: r.dueAt ? stampLong(r.dueAt, now) : "No date"
  });
  if (r.originLabel) meta.push({
    label: "Source",
    value: r.originLabel.replace(/^from /, "")
  });
  const pushes = await db.select().from(s.pushDeliveries).where(eq(s.pushDeliveries.reminderId, r.id)).orderBy(desc(s.pushDeliveries.updatedAt));
  const scheduledFor = r.dueAt ? Math.max(r.dueAt.getTime(), r.snoozedUntil?.getTime() ?? r.dueAt.getTime()) : null;
  const push = pushes.find(p => p.state === "pending" && p.scheduledFor.getTime() === scheduledFor) ?? pushes.find(p => p.state !== "cancelled");
  if (push) {
    const value = push.state === "accepted" ? "Accepted by Pushover; device delivery unverified" : push.state === "unknown" || push.state === "submitting" && push.updatedAt.getTime() <= now.getTime() - 60_000 ? "Acceptance unknown; not automatically resent" : push.state === "submitting" ? "Submitting; cannot be recalled" : push.state === "rejected" ? "Not accepted; check setup and reschedule to retry" : !pushoverStatus().remindersReady ? "Pending; Pushover reminder delivery is disabled or unconfigured" : push.errorCode === "quota_exceeded" ? "Pending; waiting for Pushover quota reset" : "Scheduled for the reminder's due time";
    meta.push({
      label: "Push",
      value
    });
  }
  const linked = await db.select({
    rel: s.links.rel,
    name: s.workflows.name
  }).from(s.links).innerJoin(s.workflows, eq(s.workflows.id, s.links.toId)).where(eq(s.links.fromId, r.id)).orderBy(asc(s.links.rel));
  for (const link of linked) meta.push({
    label: link.rel === "blocks" ? "Blocks" : "About",
    value: link.name
  });
  for (const pair of await db.select().from(s.attributes).where(and(eq(s.attributes.subjectId, r.id), eq(s.attributes.groupSlot, "meta"))).orderBy(asc(s.attributes.ordinal))) {
    meta.push({
      label: pair.label,
      value: pair.value
    });
  }
  return meta;
}
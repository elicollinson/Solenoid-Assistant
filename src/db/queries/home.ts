// The shell around every screen, in one small read: header, rail and aside.
//
// The design's fixtures store display strings — "Activity 12", "Two need a word
// from you", "11:00  Marta, 30 min". Almost all of those are derivable, and a
// stored count is wrong by morning, so they are computed here. What is *not*
// derivable is the agent's own prose, and that comes out of `narratives` and
// `surface_notes` exactly as it was written.
import { and, asc, desc, eq, gt, inArray, isNotNull, isNull, ne, notInArray, or, sql } from "drizzle-orm";
import { countActivityEntries } from "./activity";
import type { Db } from "../index";
import { queryInChunks } from "../_batch";
import * as s from "../schema";
import type { HomePayload, HomeAction, HomeFeedItem, HomeStance } from "../../shared/home";
import { capitalise, clock, dayKey, localHour, spell } from "./_format";
import type { Surface } from "../../shared/surface";
import { surfaceDayNote } from "./_surface";
export type * from "../../shared/home";

/**
 * The wire types spell their unions out so the browser can compile against
 * them without Bun. These two lines fail to compile if the schema ever widens
 * a vocabulary the payload has already committed to.
 */
export type StanceIsCovered = typeof s.ACTION_STANCE[number] extends HomeStance ? true : never;
export type StateIsCovered = typeof s.STATE[number] extends HomeFeedItem["state"] ? true : never;
export async function loadHome(db: Db, now: Date = new Date(), surface: Surface = "desktop"): Promise<HomePayload> {
  // The feed is not read here any more: it is GET /api/activity, a page at a
  // time. This read is the rail's counts, the header and the aside, so the
  // shell can draw before a long feed has been looked at.
  // ── what is waiting on you ────────────────────────────────────────────
  // A recommendation is also an open decision, but the design gives it its own
  // place in the aside, so it is filtered out here rather than listed twice.
  const waiting = await db.select({
    id: s.vNeedsYou.decisionId,
    title: s.vNeedsYou.title
  }).from(s.vNeedsYou).where(or(isNull(s.vNeedsYou.subjectKind), ne(s.vNeedsYou.subjectKind, "recommendation")))
  // What blocks me first, then whatever is due soonest. The view does not order its rows.
  .orderBy(desc(s.vNeedsYou.blocking), asc(sql`coalesce(${s.vNeedsYou.dueAt}, ${s.vNeedsYou.openedAt})`), asc(s.vNeedsYou.decisionId));

  // ── next up ───────────────────────────────────────────────────────────
  const upcoming: {
    at: Date;
    what: string;
  }[] = [];
  for (const c of await db.select().from(s.calendarItems).where(gt(s.calendarItems.startsAt, now)).orderBy(asc(s.calendarItems.startsAt)).limit(6)) {
    upcoming.push({
      at: c.startsAt,
      what: c.metaLabel ? `${c.title}, ${c.metaLabel}` : c.title
    });
  }
  // Scheduled runs are not materialised as calendar rows — that would fork the
  // schedule — so the next firing is read straight off the schedule.
  for (const row of await db.select({
    nextRunAt: s.workflowSchedules.nextRunAt,
    name: s.workflows.name
  }).from(s.workflowSchedules).innerJoin(s.workflows, eq(s.workflows.id, s.workflowSchedules.workflowId)).where(and(eq(s.workflowSchedules.enabled, true), gt(s.workflowSchedules.nextRunAt, now))).orderBy(asc(s.workflowSchedules.nextRunAt)).limit(6)) {
    if (row.nextRunAt) upcoming.push({
      at: row.nextRunAt,
      what: `${row.name} runs`
    });
  }
  // And the runs asked for once.
  for (const row of await db.select({
    runAt: s.workflowOneOffRuns.runAt,
    name: s.workflows.name
  }).from(s.workflowOneOffRuns).innerJoin(s.workflows, eq(s.workflows.id, s.workflowOneOffRuns.workflowId)).where(and(isNull(s.workflowOneOffRuns.firedAt), isNull(s.workflowOneOffRuns.cancelledAt), gt(s.workflowOneOffRuns.runAt, now))).orderBy(asc(s.workflowOneOffRuns.runAt)).limit(6)) {
    upcoming.push({
      at: row.runAt,
      what: `${row.name} runs once`
    });
  }
  const nextUp = upcoming.sort((a, b) => a.at.getTime() - b.at.getTime()).slice(0, 3).map(u => ({
    time: clock(u.at),
    what: u.what
  }));

  // ── worth a look ──────────────────────────────────────────────────────
  const [rec] = await db.select({
    id: s.recommendations.id,
    body: s.decisions.body,
    title: s.recommendations.title
  }).from(s.recommendations).leftJoin(s.decisions, eq(s.decisions.id, s.recommendations.decisionId)).where(eq(s.recommendations.status, "proposed")).orderBy(desc(s.recommendations.formedAt)).limit(1);

  // The card's two words hang off the recommendation rather than a feed row.
  // Actions already invoked, or belonging to a settled decision, are omitted.
  const recActionRows = rec ? await db.select().from(s.actions).where(and(isNull(s.actions.invokedAt), eq(s.actions.subjectId, rec.id))).orderBy(asc(s.actions.ordinal)) : [];
  const actionDecisionIds = [...new Set(recActionRows.flatMap((a) => a.decisionId ? [a.decisionId] : []))];
  const openDecisionIds = new Set((await queryInChunks(actionDecisionIds, (chunk) => db.select({
    id: s.decisions.id
  }).from(s.decisions).where(and(inArray(s.decisions.id, [...chunk]), eq(s.decisions.state, "open"))))).map(d => d.id));
  const recActions: HomeAction[] = recActionRows.filter(a => !a.decisionId || openDecisionIds.has(a.decisionId)).map(a => ({
    id: a.id,
    label: a.label,
    stance: a.stance,
    effectKind: a.effectKind,
    effect: a.effect,
    decisionId: a.decisionId
  }));
  const worthALook = rec ? {
    id: rec.id,
    body: rec.body ?? rec.title,
    actions: recActions
  } : null;

  // ── the rail ──────────────────────────────────────────────────────────
  const count = async (query: Promise<{ n: number }[]> | { n: number }[]) => ((await query)[0]?.n ?? 0);

  // Counted as the feed draws it: a run of the same message is one entry.
  const activityCount = await countActivityEntries(db);
  // Overdue or due today, and not closed out. A stored "Today" is wrong by
  // morning, so the bucket is a comparison rather than a column.
  const [remindersDueRow] = await db.select({
    n: sql<number>`count(*)::int`
  }).from(s.reminders).where(and(
    ne(s.reminders.state, "done"),
    ne(s.reminders.state, "cancelled"),
    isNull(s.reminders.completedAt),
    sql`(${s.reminders.dueAt} at time zone ${s.APP_TZ})::date <= ${dayKey(now)}::date`,
  ));
  const remindersDue = Number(remindersDueRow?.n ?? 0);
  const workflowCount = await count(db.select({
    n: sql<number>`count(*)::int`
  }).from(s.workflows));
  const running = await count(await db.select({
    n: sql<number>`count(*)::int`
  }).from(s.workflowRuns).where(eq(s.workflowRuns.state, "running")));

  // Open approvals on user chats — both blocking turn gates and deferred
  // subagent approvals — count toward the Chat rail waiting badge.
  const chatWaiting = await count(db.select({
    n: sql<number>`count(*)::int`
  }).from(s.decisions).innerJoin(s.conversations, eq(s.conversations.id, s.decisions.subjectId)).where(and(eq(s.decisions.state, "open"), eq(s.conversations.channel, "agent_chat"), notInArray(s.conversations.id, db.select({
    id: s.workflowRuns.transcriptConversationId
  }).from(s.workflowRuns).where(isNotNull(s.workflowRuns.transcriptConversationId))))));
  const unsettled = await count(db.select({
    n: sql<number>`count(*)::int`
  }).from(s.okfConflicts).where(sql`${s.okfConflicts.resolvedAt} is null`));
  const unanswered = await count(await db.select({
    n: sql<number>`count(*)::int`
  }).from(s.recommendations).where(eq(s.recommendations.status, "proposed")));
  const rail: HomePayload["rail"] = {
    groups: [{
      label: "Today",
      items: [
      // First, because it is the one destination you go to rather than are
      // sent to. Amber when it has stopped and is waiting on you.
      {
        label: "Chat",
        count: chatWaiting || null,
        dot: chatWaiting ? "amber" : null
      }, {
        label: "Activity",
        count: activityCount || null,
        dot: null
      }, {
        label: "Calendar",
        count: null,
        dot: null
      }, {
        label: "Reminders",
        count: remindersDue || null,
        dot: null
      }]
    }, {
      label: "Memory",
      items: [
      // Not how much I hold — how much of it I couldn't settle. The rail
      // counts what wants you, and 314 memories want nothing.
      {
        label: "Things I know",
        count: unsettled || null,
        dot: unsettled ? "amber" : null
      },
      // Not how many I hold — how many I am still asking about. Something
      // you already answered is not a number the rail should keep showing.
      {
        label: "Recommendations",
        count: unanswered || null,
        dot: null
      }, {
        label: "Collections",
        count: null,
        dot: null
      }]
    }, {
      label: "Automation",
      items: [{
        label: "Workflows",
        count: workflowCount || null,
        dot: running ? "green" : null
      },
      // Coding sessions on the Mac. No count: what is running there is the
      // pi host's to say, and this read is the database's alone.
      {
        label: "Pi",
        count: null,
        dot: null
      },
      // What screening withheld or stopped on, for a person to look over. No count:
      // a row here is a record, not something waiting on an answer.
      {
        label: "Screening",
        count: null,
        dot: null
      }]
    }],
    agent: {
      running,
      line: running === 0 ? "Nothing running" : `Working on ${spell(running)} thing${running === 1 ? "" : "s"}`
    }
  };

  // ── the header ────────────────────────────────────────────────────────
  const [nameRow] = await db.select({
    value: s.settings.value
  }).from(s.settings).where(eq(s.settings.key, "user.displayName"));
  const name = typeof nameRow?.value === "string" ? nameRow.value : null;
  const overnight = await surfaceDayNote(db, "home", dayKey(now), "line", surface);
  const hour = localHour(now);
  const partOfDay = hour < 12 ? "Good morning" : hour < 18 ? "Good afternoon" : "Good evening";
  const needsClause = waiting.length === 0 ? "Nothing needs you right now." : `${capitalise(spell(waiting.length))} need${waiting.length === 1 ? "s" : ""} a word from you before I go further.`;
  return {
    header: {
      greeting: name ? `${partOfDay}, ${name}` : partOfDay,
      lede: [overnight, needsClause].filter(Boolean).join(" ")
    },
    rail,
    aside: {
      waiting,
      nextUp,
      worthALook
    }
  };
}
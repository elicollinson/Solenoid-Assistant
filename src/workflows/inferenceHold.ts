// Lending the inference host to something else.
//
// The model runs on local hardware that is also used for other work — evals
// above all, which want the whole GPU and produce numbers worth nothing if the
// assistant's 3am sweep lands in the middle of them. So another project can
// put a hold on inference before it starts and release it when it is done.
//
// A run is always written as `queued` for the worker's subagent queue, whoever
// asks for it (requestWorkflowRun). While any hold is live that queue claims
// nothing new (./v2/runtime.ts), so the run waits there, and it is claimed once
// the last hold lifts. A hold keeps work waiting; it does not stop it, so an
// agent already mid-call finishes that call. Chat replies themselves are not
// held.
//
// Holds are named and expire. Named, so two overlapping scripts each release
// only their own. Expiring, so a script that dies before its release costs
// hours of queued work rather than a silently paused assistant.
import { and, asc, eq, gt, isNull, lte, sql } from "drizzle-orm";
import { z } from "zod";
import { ulid, type Db } from "../db";
import * as s from "../db/schema";
export const DEFAULT_HOLD_MINUTES = 6 * 60;
export const MAX_HOLD_MINUTES = 24 * 60;
export const holdRequestSchema = z.object({
  holder: z.string().trim().min(1).max(80).regex(/^[\w.:@-]+$/, "letters, digits and . _ : @ - only"),
  reason: z.string().trim().max(200).optional(),
  minutes: z.number().int().min(1).max(MAX_HOLD_MINUTES).default(DEFAULT_HOLD_MINUTES)
});
export const releaseRequestSchema = z.object({
  holder: holdRequestSchema.shape.holder
});
export interface InferenceHoldStatus {
  held: boolean;
  holds: {
    holder: string;
    reason: string | null;
    since: string;
    expiresAt: string;
  }[];
  /** Runs written down and not yet started: during a hold, the ones waiting for it to lift. */
  queued: number;
}

/** A hold a chat turn takes for itself. Told apart from the holds another project takes. */
const CHAT_HOLDER = "chat:";

/** The holds that are still live: not released and not expired. Chat's own are left out. */
async function liveHolds(db: Db, now: Date) {
  return (await db.select().from(s.inferenceHolds).where(and(isNull(s.inferenceHolds.releasedAt), gt(s.inferenceHolds.expiresAt, now))).orderBy(asc(s.inferenceHolds.createdAt))).filter(hold => !hold.holder.startsWith(CHAT_HOLDER));
}

/**
 * How long a chat turn's hold lasts if nothing releases it. A turn that
 * outlives it simply stops holding the queue back; one whose process dies
 * holds it for this long and no longer.
 */
const CHAT_HOLD_MINUTES = 10;

/**
 * Chat goes first.
 *
 * The server marks a conversation as talking for the length of a turn, and the
 * worker's subagent queue claims nothing new while any is. Subagents already
 * mid-call finish that call. This is its own kind of hold, told apart from
 * the ones another project takes: `inferenceHeld` does not see it.
 */
export async function holdForChat(db: Db, conversationId: string, now: Date = new Date()): Promise<void> {
  await holdInference(db, {
    holder: `${CHAT_HOLDER}${conversationId}`,
    reason: "a chat turn is running",
    minutes: CHAT_HOLD_MINUTES
  }, now);
}
export async function releaseForChat(db: Db, conversationId: string, now: Date = new Date()): Promise<void> {
  await releaseInference(db, `${CHAT_HOLDER}${conversationId}`, now);
}

/** Whether any conversation has a turn running. */
export async function chatBusy(db: Db, now: Date = new Date()): Promise<boolean> {
  return (await db.select({
    holder: s.inferenceHolds.holder
  }).from(s.inferenceHolds).where(and(isNull(s.inferenceHolds.releasedAt), gt(s.inferenceHolds.expiresAt, now)))).some(hold => hold.holder.startsWith(CHAT_HOLDER));
}

/** Whether workflow inference should wait. */
export async function inferenceHeld(db: Db, now: Date = new Date()): Promise<boolean> {
  return (await liveHolds(db, now)).length > 0;
}
export async function inferenceStatus(db: Db, now: Date = new Date()): Promise<InferenceHoldStatus> {
  const holds = await liveHolds(db, now);
  const [queued] = await db.select({
    n: sql<number>`count(*)::int`
  }).from(s.workflowRuns).where(eq(s.workflowRuns.state, "queued"));
  return {
    held: holds.length > 0,
    holds: holds.map(hold => ({
      holder: hold.holder,
      reason: hold.reason,
      since: hold.createdAt.toISOString(),
      expiresAt: hold.expiresAt.toISOString()
    })),
    queued: queued?.n ?? 0
  };
}

/**
 * Take a hold, or renew the one this holder already has.
 *
 * Renewing rather than refusing makes the call safe to repeat, so a long eval
 * can simply hold again every few hours to keep its slot.
 */
export async function holdInference(db: Db, request: z.input<typeof holdRequestSchema>, now: Date = new Date()): Promise<InferenceHoldStatus> {
  const {
    holder,
    reason,
    minutes
  } = holdRequestSchema.parse(request);
  const expiresAt = new Date(now.getTime() + minutes * 60_000);
  await db.transaction(async t => {
    // A lapsed hold still occupies the holder's unique slot until it is closed.
    await t.update(s.inferenceHolds).set({
      releasedAt: now
    }).where(and(eq(s.inferenceHolds.holder, holder), isNull(s.inferenceHolds.releasedAt), lte(s.inferenceHolds.expiresAt, now)));
    const [current] = await t.select({
      id: s.inferenceHolds.id
    }).from(s.inferenceHolds).where(and(eq(s.inferenceHolds.holder, holder), isNull(s.inferenceHolds.releasedAt))).limit(1);
    if (current) {
      await t.update(s.inferenceHolds).set({
        expiresAt,
        ...(reason !== undefined ? {
          reason
        } : {})
      }).where(eq(s.inferenceHolds.id, current.id));
    } else {
      await t.insert(s.inferenceHolds).values({
        id: ulid(now.getTime()),
        holder,
        reason: reason ?? null,
        createdAt: now,
        expiresAt
      });
    }
  });
  return inferenceStatus(db, now);
}

/** Release this holder's hold. Releasing one that is not held is not an error. */
export async function releaseInference(db: Db, holder: string, now: Date = new Date()): Promise<InferenceHoldStatus> {
  await db.update(s.inferenceHolds).set({
    releasedAt: now
  }).where(and(eq(s.inferenceHolds.holder, releaseRequestSchema.parse({
    holder
  }).holder), isNull(s.inferenceHolds.releasedAt)));
  return inferenceStatus(db, now);
}
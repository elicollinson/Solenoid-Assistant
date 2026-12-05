// What a finished workflow run leaves behind, and for how long.
//
// One setting, thirty days by default. The clock starts when the parent run
// comes to rest (done, failed, cancelled, or stopped), never when anything
// was created, so a run paused on a question cannot lose its inputs while it
// waits.
//
// Expires: the subagents' rows with their inputs and outputs, the lists and
// scratch text the run made, the kept results of its writes, and the
// checkpoints of its sessions.
// Kept: one small row per finished key (`agent_run_keys`), so a later run can
// still skip what an earlier one finished, and the parent's own row and run
// record, which the Workflows screen reads.
import { and, eq, inArray, isNotNull, lt, or } from "drizzle-orm";
import type { Db } from "../../db";
import * as s from "../../db/schema";

export const DEFAULT_RETENTION_DAYS = 30;

/** WORKFLOW_RETENTION_DAYS, or thirty. */
export function retentionDays(env: Record<string, string | undefined> = process.env): number {
  const days = Number(env.WORKFLOW_RETENTION_DAYS);
  return Number.isFinite(days) && days >= 1 ? Math.floor(days) : DEFAULT_RETENTION_DAYS;
}

/** Parent states a run does not move from without a person, so its clock can start. */
const AT_REST = ["done", "failed", "cancelled", "stopped"] as const;

/** Remove what runs that came to rest more than `days` ago left behind. Answers how many runs it cleared. */
export function sweepExpiredRuns(db: Db, now: Date = new Date(), days: number = retentionDays()): number {
  const cutoff = new Date(now.getTime() - days * 24 * 3600_000);
  const expired = db
    .select({ id: s.agentRuns.id })
    .from(s.agentRuns)
    .where(and(
      eq(s.agentRuns.role, "parent"),
      inArray(s.agentRuns.state, [...AT_REST]),
      // A stopped run has no end time: it rests from its last change.
      or(lt(s.agentRuns.endedAt, cutoff), and(eq(s.agentRuns.state, "stopped"), lt(s.agentRuns.updatedAt, cutoff))),
    ))
    .all()
    .map((row) => row.id);

  let cleared = 0;
  for (const rootId of expired) {
    const children = db
      .select({ id: s.agentRuns.id, sessionId: s.agentRuns.sessionId })
      .from(s.agentRuns)
      .where(and(eq(s.agentRuns.rootId, rootId), eq(s.agentRuns.role, "child")))
      .all();
    const lists = db.select({ id: s.referenceLists.id }).from(s.referenceLists).where(eq(s.referenceLists.rootId, rootId)).limit(1).all();
    const sessions = db.select({ id: s.chatSessions.id }).from(s.chatSessions).where(or(eq(s.chatSessions.id, rootId), eq(s.chatSessions.parentId, rootId))).limit(1).all();
    if (!children.length && !lists.length && !sessions.length) continue;
    db.transaction((t) => {
      // A child's session is filed under its parent's id; the parent's own is the run id.
      t.delete(s.chatSessions).where(or(eq(s.chatSessions.id, rootId), eq(s.chatSessions.parentId, rootId))).run();
      t.delete(s.agentRuns).where(and(eq(s.agentRuns.rootId, rootId), eq(s.agentRuns.role, "child"))).run();
      t.delete(s.referenceLists).where(eq(s.referenceLists.rootId, rootId)).run();
      t.delete(s.scratchContent).where(eq(s.scratchContent.rootId, rootId)).run();
      t.delete(s.toolIdempotency).where(eq(s.toolIdempotency.rootId, rootId)).run();
      t.update(s.agentRuns).set({ stagedState: null }).where(and(eq(s.agentRuns.id, rootId), isNotNull(s.agentRuns.stagedState))).run();
    });
    cleared++;
  }
  return cleared;
}

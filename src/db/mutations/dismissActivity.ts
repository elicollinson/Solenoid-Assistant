// Clearing feed entries you have read, from the feed itself.
//
// Kept apart from ./activity.ts on purpose: that file is what an AGENT may
// write about an entry, and it is append-only. This is what YOU may do, and it
// changes nothing about the record — a dismissed entry still exists and keeps
// its trail; it only stops being drawn.
import type { Db } from "../index";
import * as s from "../schema";
import { repeatRows } from "../queries/activity";

/**
 * Dismiss every entry of one repeat (see loadActivity): the rows between the
 * two cursors, inclusive, that still say what the newest one says. An entry
 * that arrived in between saying something else is left alone. Answers with
 * how many were dismissed.
 */
export async function dismissActivityRepeat(db: Db, from: string, through: string, now: Date = new Date()): Promise<number> {
  const range = await repeatRows(db, from, through);
  if (!range) return 0;
  const rows = await db.update(s.activityItems).set({
    dismissedAt: now
  }).where(range.where).returning({
    id: s.activityItems.id
  });
  return rows.length;
}
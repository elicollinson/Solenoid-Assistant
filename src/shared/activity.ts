// The wire shape of GET /api/activity and its repeats.
//
// Pure types, for the same reason as ./home.ts: the browser compiles against
// this file without Bun. src/db/queries/activity.ts builds it.
import type { HomeFeedItem } from "./home";

/** What the feed's chips ask for. Filtering happens on the server, because a
 *  page holds fifty entries and a filter applied in the browser would only see
 *  the ones already loaded. */
export const ACTIVITY_FILTERS = ["all", "needs-you", "running"] as const;
export type ActivityFilter = (typeof ACTIVITY_FILTERS)[number];

/**
 * The same message, back to back.
 *
 * One workflow failing the same way a thousand times in a row is one thing that
 * happened, not a thousand, so consecutive entries that say the same thing
 * (state, title, badge and workflow) are folded into one. Anything different in
 * between breaks the run. Entries that still carry a button are never folded:
 * each one is its own question.
 */
export interface ActivityRepeat {
  /** How many entries the run holds, the one drawn included. */
  count: number;
  /** "10:02–14:40", or with the days when the run crosses midnight. */
  span: string;
  /** Cursors for the newest and oldest entries in the run, inclusive. */
  from: string;
  through: string;
}

export interface ActivityEntry {
  /** The day heading this entry sits under ("This morning", "Yesterday", …). */
  section: string;
  /** The entry, or the newest member of a repeat. */
  item: HomeFeedItem;
  repeat: ActivityRepeat | null;
}

export interface ActivityPage {
  entries: ActivityEntry[];
  /** Pass as `before` to read the next page; null when there is nothing older. */
  next: string | null;
}

// What a click changes, on either frame.
//
// Nothing writes to the database yet, so settling something settles it in the
// browser: the entry turns done, the aside clears, and the header recounts.
// That is the whole of what a gate button does today, and both shells do it the
// same way — which is why it lives here rather than inside the desktop's.
//
// Only the clause after the first full stop was ever a count, so only the
// clause is rewritten; the agent's own line is left exactly as written.
import { recount, spell } from "./lede";
import type { HomeAction, HomeFeedItem, HomePayload } from "./api";

/**
 * What the given action closes, keyed the way the thing it closes is filtered
 * out again: a feed entry drops out by its decision id, the standing suggestion
 * by its own id.
 *
 * Looked up on the entry rather than read off the action, because the effect
 * a button carries says where to go, not what it settles. An action nothing
 * claims settles nothing, which is the right answer for a button that only
 * navigates.
 */
export function pendingDecisionFor(home: HomePayload | null, actionId: string, item?: HomeFeedItem): string | null {
  // The feed is paged now, so the entry the button sits on travels with the
  // click rather than being searched for in a payload that may not hold it.
  if (item?.decisionId && item.actions.some((a) => a.id === actionId)) return item.decisionId;
  const worth = home?.aside.worthALook;
  if (worth?.actions.some((a) => a.id === actionId)) return worth.id;
  return null;
}

/** The header sentence and the aside both count what is still open, so a
 *  locally resolved decision has to drop out of both. */
export function withoutResolved(data: HomePayload, resolved: ReadonlySet<string>): HomePayload {
  if (resolved.size === 0) return data;
  const waiting = data.aside.waiting.filter((w) => !resolved.has(w.id));
  const worthALook = data.aside.worthALook && resolved.has(data.aside.worthALook.id) ? null : data.aside.worthALook;
  return {
    ...data,
    header: { ...data.header, lede: recount(data.header.lede, needsClause(waiting.length)) },
    aside: { ...data.aside, waiting, worthALook },
  };
}

/** How much is still stopped on you, said the way the server said it. */
export function needsClause(open: number): string {
  if (open === 0) return "Nothing needs you right now.";
  return `${spell(open)} need${open === 1 ? "s" : ""} a word from you before I go further.`;
}

/** Re-exported so a caller settling a gate does not have to know both modules. */
export type { HomeAction };

/**
 * Whether this button belongs to a write a workflow deferred.
 *
 * Both of its buttons have to reach the server — "Write it" to make the call
 * and "Leave it" to close the question — and neither can be settled in the
 * browser like the rest of this surface, because the decision behind them is a
 * real open row that a local settle would leave open forever.
 *
 * Told apart by the PAIR rather than by the button: a deferred write is the
 * only thing in this feed carrying a `tool_call`, so an item that has one is
 * one, and its quiet button is the other half of it.
 */
export function isDeferredWrite(home: HomePayload | null, actionId: string, item?: HomeFeedItem): boolean {
  if (item?.actions.some((a) => a.id === actionId)) return item.actions.some((a) => a.effectKind === "tool_call");
  const worth = home?.aside.worthALook;
  if (worth?.actions.some((a) => a.id === actionId)) {
    return worth.actions.some((a) => a.effectKind === "tool_call");
  }
  return false;
}

/**
 * Whether this button answers a write a workflow's subagents are paused on.
 *
 * Told by what the button carries rather than by its neighbours: each of the
 * three says which run and which capability it answers, and every one of them
 * has to reach the server, since the answer releases those subagents or fails
 * them there.
 */
export function isRunPermission(action: HomeAction): boolean {
  return (action.effect as { kind?: unknown } | null)?.kind === "run_permission";
}

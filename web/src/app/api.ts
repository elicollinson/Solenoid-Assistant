import { useEffect, useRef, useState } from "react";
import type { ActivityEntry, ActivityFilter, ActivityPage, ActivityRepeat } from "../../../src/shared/activity";
import type { CalendarDetailPayload, CalendarPayload } from "../../../src/shared/calendar";
import type { HomePayload, HomeToolCallsPayload } from "../../../src/shared/home";
import type { KnowledgeDetailPayload, KnowledgePayload } from "../../../src/shared/knowledge";
import type { RecommendationDetailPayload, RecommendationsPayload } from "../../../src/shared/recommendations";
import type { ReminderDetailPayload, RemindersPayload } from "../../../src/shared/reminders";
import type { Surface } from "../../../src/shared/surface";
import type {
  WorkflowDetailPayload,
  WorkflowRunAccepted,
  WorkflowRunLaterAccepted,
  WorkflowRunLogsPayload,
  WorkflowsPayload,
} from "../../../src/shared/workflows";

export type * from "../../../src/shared/activity";
export type * from "../../../src/shared/calendar";
export type * from "../../../src/shared/home";
export type * from "../../../src/shared/knowledge";
export type * from "../../../src/shared/recommendations";
export type * from "../../../src/shared/reminders";
export type * from "../../../src/shared/surface";
export type * from "../../../src/shared/workflows";

export type Load<T> = { status: "loading" } | { status: "ready"; data: T } | { status: "error"; message: string };

async function getJson<T>(path: string, signal: AbortSignal): Promise<T> {
  const response = await fetch(path, { signal, headers: { accept: "application/json" } });
  if (!response.ok) throw new Error(`${path} answered ${response.status}`);
  return (await response.json()) as T;
}

/**
 * The shell's read: header, rail counts and aside. Small on purpose — the
 * feed is useActivity, a page at a time — so the rail's numbers land quickly.
 *
 * No refetch-on-focus, no polling: nothing writes yet, so a second read would
 * only redraw the same rows. When actions start firing this is where the
 * invalidation goes.
 */
export function useHome(surface: Surface = "desktop", nonce = 0): Load<HomePayload> {
  return useJson<HomePayload>(on("/api/home", surface), nonce);
}

/** A list read a page at a time, older pages appended as they are asked for. */
export interface Paged {
  status: "loading" | "ready" | "error";
  message: string;
  entries: ActivityEntry[];
  /** True while there are older entries the server has not sent yet. */
  hasMore: boolean;
  loadingMore: boolean;
  /** Ask for the next older page. A second ask while one is in flight is dropped. */
  loadMore(): void;
}

/**
 * The feed, fifty entries at a time. Null asks for nothing — the shell calls
 * this whether or not Activity is open, and only reads when it is.
 *
 * Bumping `nonce` re-reads the first page and drops the older ones, which is
 * what a write to the feed should do: the pages below may have shifted.
 */
export function useActivity(filter: ActivityFilter | null, nonce = 0): Paged {
  return usePaged(filter == null ? null : filter === "all" ? "/api/activity" : `/api/activity?filter=${filter}`, nonce);
}

/** Every entry one repeat folded together, a page at a time. Null asks for nothing. */
export function useActivityRepeat(repeat: ActivityRepeat | null): Paged {
  return usePaged(
    repeat ? `/api/activity/repeat?from=${encodeURIComponent(repeat.from)}&through=${encodeURIComponent(repeat.through)}` : null,
  );
}

/** The tool calls behind one feed entry. Null asks for nothing — the strip
 *  passes its entry's id only once it has been opened. */
export function useActivityToolCalls(itemId: string | null): Load<HomeToolCallsPayload> {
  return useJson<HomeToolCallsPayload>(itemId ? `/api/activity/${encodeURIComponent(itemId)}/tool-calls` : null);
}

/** Dismiss every entry in a repeat. Answers with how many went. */
export async function dismissActivityRepeat(repeat: ActivityRepeat): Promise<number> {
  const { dismissed } = await send<{ dismissed: number }>("/api/activity/repeat/dismiss", "POST", {
    from: repeat.from,
    through: repeat.through,
  });
  return dismissed;
}

function usePaged(path: string | null, nonce = 0): Paged {
  type State = { path: string | null; status: Paged["status"]; message: string; entries: ActivityEntry[]; next: string | null; loadingMore: boolean };
  const [state, setState] = useState<State>({ path, status: "loading", message: "", entries: [], next: null, loadingMore: false });
  // Which read is current, so a page that lands after the path changed is dropped.
  const generation = useRef(0);
  const more = useRef<AbortController | null>(null);

  useEffect(() => {
    if (path == null) return;
    const mine = ++generation.current;
    more.current?.abort();
    more.current = null;
    const controller = new AbortController();
    // A re-read at the same path keeps what is on screen until the answer lands.
    setState((current) =>
      current.path === path ? current : { path, status: "loading", message: "", entries: [], next: null, loadingMore: false },
    );
    getJson<ActivityPage>(path, controller.signal)
      .then((page) => {
        if (generation.current !== mine) return;
        setState({ path, status: "ready", message: "", entries: page.entries, next: page.next, loadingMore: false });
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted || generation.current !== mine) return;
        const message = error instanceof Error ? error.message : String(error);
        setState((current) =>
          current.path === path
            ? { ...current, status: "error", message }
            : { path, status: "error", message, entries: [], next: null, loadingMore: false },
        );
      });
    return () => controller.abort();
  }, [path, nonce]);

  const current = state.path === path ? state : null;
  const next = current?.status === "ready" ? current.next : null;

  const loadMore = () => {
    if (path == null || next == null || more.current) return;
    const mine = generation.current;
    const controller = new AbortController();
    more.current = controller;
    setState((s) => ({ ...s, loadingMore: true }));
    const sep = path.includes("?") ? "&" : "?";
    getJson<ActivityPage>(`${path}${sep}before=${encodeURIComponent(next)}`, controller.signal)
      .then((page) => {
        if (generation.current !== mine) return;
        setState((s) => ({ ...s, entries: [...s.entries, ...page.entries], next: page.next, loadingMore: false }));
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted || generation.current !== mine) return;
        setState((s) => ({ ...s, loadingMore: false, status: "error", message: error instanceof Error ? error.message : String(error) }));
      })
      .finally(() => {
        if (more.current === controller) more.current = null;
      });
  };

  if (!current) return { status: "loading", message: "", entries: [], hasMore: false, loadingMore: false, loadMore };
  return {
    status: current.status,
    message: current.message,
    entries: current.entries,
    hasMore: current.next != null,
    loadingMore: current.loadingMore,
    loadMore,
  };
}

/**
 * Which frame is asking, as a query the server can read.
 *
 * The phone's copy is written separately from the desktop's, so the surface has
 * to travel with the request rather than be decided in the browser. It is also
 * part of the cache key by being part of the path: turning a tablet sideways
 * past the breakpoint re-reads rather than redraws the other frame's sentences.
 */
function on(path: string, surface: Surface): string {
  return surface === "desktop" ? path : `${path}?surface=${surface}`;
}

/**
 * One read per surface, the same as the home screen. `useJson` is the shared
 * body: fetch on mount, abort on unmount, re-fetch when the path changes — or
 * when `nonce` does, which is how a caller says "ask again" without changing
 * what it is asking. Starting a run bumps it once; a run in flight bumps it on
 * a timer, because the server has no way to tell the browser the step moved.
 *
 * The answer is stored with the path it answers. An effect runs after the
 * render that scheduled it, so the first render at a new path still holds the
 * old path's data — and a surface that switches from a list to a detail in that
 * same render would be handed the list payload and read fields off it that are
 * not there. Comparing the two is what makes the change take effect
 * immediately rather than one render late.
 */
function useJson<T>(path: string | null, nonce = 0): Load<T> {
  const [state, setState] = useState<{ path: string | null; load: Load<T> }>({ path, load: { status: "loading" } });

  useEffect(() => {
    if (path == null) return;
    const controller = new AbortController();
    // A re-read at the same path keeps what is on screen rather than blanking
    // it: a workflow polled every two seconds while it runs would otherwise
    // flash "Reading" between every answer.
    setState((current) => (current.path === path ? current : { path, load: { status: "loading" } }));
    getJson<T>(path, controller.signal)
      .then((data) => setState({ path, load: { status: "ready", data } }))
      .catch((error: unknown) => {
        if (controller.signal.aborted) return;
        setState({ path, load: { status: "error", message: error instanceof Error ? error.message : String(error) } });
      });
    return () => controller.abort();
  }, [path, nonce]);

  return state.path === path ? state.load : { status: "loading" };
}

/**
 * The path for one member of a collection, or null when there is no member to
 * ask about.
 *
 * Null rather than an empty id on purpose. `/api/workflows/` is not an empty
 * member of the collection — the router reads the trailing slash off and
 * answers with the collection itself, 200 and all. A detail hook that asked
 * that question would be handed the list, call it ready, and the first render
 * after a row is clicked would read detail fields off a list payload.
 */
export function detailPath(base: string, id: string | null | undefined): string | null {
  return id ? `${base}/${encodeURIComponent(id)}` : null;
}

/** The workflow table. Bump `nonce` to re-read it. */
export function useWorkflows(surface: Surface = "desktop", nonce = 0): Load<WorkflowsPayload> {
  return useJson<WorkflowsPayload>(on("/api/workflows", surface), nonce);
}

/**
 * One workflow, with every execution it has kept. Null asks for nothing:
 * `/api/workflows/` is the collection, not an empty member of it, so a detail
 * hook with no id would quietly be handed the table.
 */
export function useWorkflow(slug: string | null, surface: Surface = "desktop", nonce = 0): Load<WorkflowDetailPayload> {
  const path = detailPath("/api/workflows", slug);
  return useJson<WorkflowDetailPayload>(path && on(path, surface), nonce);
}

/**
 * The log for one run, out of the log store.
 *
 * A read of its own rather than another field on the workflow payload: the
 * store is a second service, it can be off or unreachable, and a slow answer
 * from it must not hold up the summary, the trace and the output that come
 * from the database. The payload says which source answered, so the pane can
 * be honest about it.
 *
 * Bump `nonce` to re-read — the detail pane already does that on a timer while
 * a run is going, which is what makes the log grow on screen as it goes.
 */
export function useRunLogs(runId: string | null, nonce = 0): Load<WorkflowRunLogsPayload> {
  return useJson<WorkflowRunLogsPayload>(runId ? `/api/runs/${encodeURIComponent(runId)}/logs` : null, nonce);
}

/** Everything I'm holding for you. */
export function useReminders(): Load<RemindersPayload> {
  return useJson<RemindersPayload>("/api/reminders");
}

/** One reminder, with the artifacts behind it. Null asks for nothing. */
export function useReminder(id: string | null): Load<ReminderDetailPayload> {
  return useJson<ReminderDetailPayload>(detailPath("/api/reminders", id));
}

/** Every standing suggestion I hold, shelved by whether you have answered it. */
export function useRecommendations(): Load<RecommendationsPayload> {
  return useJson<RecommendationsPayload>("/api/recommendations");
}

/** One suggestion, with what I formed it from. Null asks for nothing. */
export function useRecommendation(id: string | null): Load<RecommendationDetailPayload> {
  return useJson<RecommendationDetailPayload>(detailPath("/api/recommendations", id));
}

/** The week, in one read. Switching between week and day, or from one day to
 *  another, is a filter over what is already here rather than another fetch. */
export function useCalendar(surface: Surface = "desktop"): Load<CalendarPayload> {
  return useJson<CalendarPayload>(on("/api/calendar", surface));
}

/** One thing on the canvas. Null asks for nothing. */
export function useCalendarItem(id: string | null): Load<CalendarDetailPayload> {
  return useJson<CalendarDetailPayload>(detailPath("/api/calendar", id));
}

/** Everything I've written down. */
export function useKnowledge(surface: Surface = "desktop"): Load<KnowledgePayload> {
  return useJson<KnowledgePayload>(on("/api/knowledge", surface));
}

/** One memory, with the facts in it and what links to it. Null asks for nothing. */
export function useKnowledgeObject(id: string | null): Load<KnowledgeDetailPayload> {
  return useJson<KnowledgeDetailPayload>(detailPath("/api/knowledge", id));
}

/**
 * Every write in the app, and the one shape they share.
 *
 * A refusal is thrown carrying what the server said rather than a status code,
 * because every one of them is something to put in front of you: a required
 * field left empty, a workflow you paused, a run that ended while you were
 * reaching for the button. The server writes those sentences; this only
 * carries them.
 */
async function send<T>(path: string, method: "POST" | "PUT" | "PATCH" | "DELETE", body?: unknown): Promise<T> {
  const response = await fetch(path, {
    method,
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify(body ?? {}),
  });
  const answer = (await response.json().catch(() => null)) as { error?: string } | T | null;
  if (!response.ok) {
    const said = answer && typeof answer === "object" && "error" in answer && answer.error
      ? answer.error
      : `the server answered ${response.status}`;
    throw new Error(said);
  }
  return answer as T;
}

/**
 * Start a run, and answer with the run that is now under way.
 *
 * It returns as soon as the run row exists rather than when the work finishes —
 * a screenshot sweep can take twenty minutes — so the caller's job afterwards
 * is to re-read the workflow, not to await a result that was never coming down
 * this connection.
 */
export function runWorkflow(slug: string, args: Record<string, unknown>): Promise<WorkflowRunAccepted> {
  return send<WorkflowRunAccepted>(`/api/workflows/${encodeURIComponent(slug)}/run`, "POST", { args });
}

/**
 * Ask for one run at a later time. `at` is an ISO time; the worker starts the
 * run within about half a minute of it, or when the workflow next can run.
 */
export function runWorkflowLater(slug: string, at: string, args: Record<string, unknown>): Promise<WorkflowRunLaterAccepted> {
  return send<WorkflowRunLaterAccepted>(`/api/workflows/${encodeURIComponent(slug)}/run-at`, "POST", { at, args });
}

/** Call off a one-off run that has not started. */
export function cancelWorkflowLater(slug: string, id: string): Promise<{ cancelled: true }> {
  return send(`/api/workflows/${encodeURIComponent(slug)}/run-at/${encodeURIComponent(id)}`, "DELETE");
}

/**
 * Stop the run this workflow has going.
 *
 * What it can promise is narrow and the server's log line says so: the run is
 * written down as stopped now, and whatever the work returns afterwards is
 * dropped rather than recorded.
 */
export function stopWorkflow(slug: string): Promise<{ runId: string }> {
  return send(`/api/workflows/${encodeURIComponent(slug)}/stop`, "POST");
}

/**
 * Continue the stopped run of a workflow whose work is a skill: subagents held
 * at a checkpoint are released and the parent gets a fresh budget of steps.
 */
export function continueWorkflow(slug: string): Promise<{ runId: string }> {
  return send(`/api/workflows/${encodeURIComponent(slug)}/continue`, "POST");
}

/** Approve the workflow's skill tree as it stands: every skill at its current revision. */
export function approveWorkflow(slug: string): Promise<{ approved: { slug: string; revision: number }[] }> {
  return send(`/api/workflows/${encodeURIComponent(slug)}/approve`, "POST");
}

/** Pause or resume, on the record rather than in this tab. */
export function pauseWorkflow(slug: string, paused: boolean): Promise<{ paused: boolean }> {
  return send(`/api/workflows/${encodeURIComponent(slug)}/pause`, "POST", { paused });
}

/**
 * Adopt or decline a suggestion, on the record rather than in this tab.
 *
 * The screen has already moved the row by the time this lands — an answer that
 * waited for a round trip would leave the button you pressed sitting there
 * looking unpressed. This is what makes it survive the reload, and a refusal
 * here is the screen having to take the answer back.
 */
export function answerRecommendation(id: string, stance: "adopted" | "declined"): Promise<{ status: string }> {
  return send(`/api/recommendations/${encodeURIComponent(id)}/answer`, "POST", { stance });
}

/** Replace the standing instruction. Empty text retires it without a successor. */
export function saveInstructions(slug: string, text: string): Promise<{ text: string | null }> {
  return send(`/api/workflows/${encodeURIComponent(slug)}/instructions`, "PUT", { text });
}

/**
 * Answer the question a paused workflow run is asking about a write.
 *
 * The run stopped at a write its permission says a person decides, and is
 * waiting. The answer is written down on the server and the worker releases
 * the subagents waiting on it, or fails them.
 *
 * Unlike `answerRecommendation` the screen should not move first. The others
 * settle a question, which is true the moment you press them; this one can be
 * refused, because it was already answered or the run is gone. The honest
 * sentence is the one the server sends back.
 */
export function answerDeferredWrite(actionId: string): Promise<{ ran: boolean; outcome: string }> {
  return send("/api/workflows/decisions", "POST", { actionId });
}

/** Set or update the permission mode for a workflow capability. */
export function saveWorkflowPermission(
  slug: string,
  capability: string,
  mode: "allow" | "ask" | "deny",
): Promise<{ ok: boolean }> {
  return send(`/api/workflows/${encodeURIComponent(slug)}/permissions`, "PUT", { capability, mode });
}

export function useCollections(query: string, nonce = 0) {
  return useJson<import("../../../src/shared/collections").CollectionsPayload>(`/api/collections?${query}`, nonce);
}
export async function saveCollectionItem(id: string, patch: { name?: string; description?: string; notes?: string; archived?: boolean }) {
  await send(`/api/collections/${encodeURIComponent(id)}`, "PATCH", patch);
}

export function useScreening(query: string, nonce = 0) {
  return useJson<import("../../../src/shared/screening").ScreeningPayload>(`/api/screening?${query}`, nonce);
}
export function useScreeningEvent(id: string | null) {
  return useJson<import("../../../src/shared/screening").ScreeningDetail>(id ? `/api/screening/${encodeURIComponent(id)}` : null);
}

/**
 * Release a screened text (and ingest if queued), take a release back, retry a
 * failed ingestion scan, or move a stuck log scan past its window. Answers with
 * the event as it now stands; a refusal is thrown carrying the server's own
 * sentence.
 */
export function actOnScreening(id: string, action: "release" | "unrelease" | "retry" | "skip") {
  return send<import("../../../src/shared/screening").ScreeningDetail>(`/api/screening/${encodeURIComponent(id)}/${action}`, "POST");
}

export function useEmailSpamRules(nonce = 0) {
  return useJson<import("../../../src/shared/email").EmailSpamRulesPayload>("/api/email/spam-rules", nonce);
}

export function addEmailSpamRuleApi(input: {
  kind: import("../../../src/shared/email").EmailSpamRuleKindName;
  pattern: string;
  reason?: string | null;
  source?: "user" | "screening" | "agent" | "collector";
}) {
  return send<{ created: boolean; rule: import("../../../src/shared/email").EmailSpamRuleItem }>("/api/email/spam-rules", "POST", input);
}

export function deleteEmailSpamRuleApi(id: string) {
  return send<{ removed: true }>(`/api/email/spam-rules/${encodeURIComponent(id)}`, "DELETE");
}

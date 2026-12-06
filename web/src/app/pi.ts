// The Pi surface's state: projects, their sessions, and one open session with
// its live stream.
//
// The transcript on screen has two sources that must agree. What pi has
// written is read from GET /api/pi/sessions/:id; what is happening now arrives
// on the stream. A finished message can come down both, so turns carry an id
// that is the same either way and are drawn once. When the agent settles the
// file is the whole truth again, and the page re-reads it rather than trust
// what it pieced together from events.
//
// Reconnecting needs no replay for the same reason: every subscribe starts
// with a snapshot of the in-flight turn, and everything before that is in the
// file.
import { useEffect, useRef, useState } from "react";
import type {
  PiCommand,
  PiDialog,
  PiDialogAnswer,
  PiEvent,
  PiProject,
  PiSessionDetail,
  PiSessionState,
  PiSessionSummary,
  PiStatus,
  PiToolBlock,
  PiTurn,
} from "../../../src/shared/pi";
import type { Load } from "./api";

export type * from "../../../src/shared/pi";

/** How often the lists are re-read while the page is open. */
const LIST_TICK_MS = 5_000;

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(path, {
    ...init,
    headers: { accept: "application/json", ...(init?.body ? { "content-type": "application/json" } : {}) },
  });
  if (!response.ok) {
    // The daemon's refusals are sentences meant to be read; a bare status is not.
    const refusal = (await response.json().catch(() => ({}))) as { error?: string };
    throw new Error(refusal.error ?? `${path} answered ${response.status}`);
  }
  // Not caught: a read aborted halfway through its body must fail, not come
  // back as an empty object that looks like an answer.
  return (await response.json()) as T;
}

const post = <T,>(path: string, body: unknown) => request<T>(path, { method: "POST", body: JSON.stringify(body) });

function useRead<T>(path: string | null, nonce: number): Load<T> {
  const [state, setState] = useState<{ path: string | null; load: Load<T> }>({ path, load: { status: "loading" } });
  useEffect(() => {
    if (path == null) return;
    const controller = new AbortController();
    setState((current) => (current.path === path ? current : { path, load: { status: "loading" } }));
    request<T>(path, { signal: controller.signal })
      .then((data) => {
        if (!controller.signal.aborted) setState({ path, load: { status: "ready", data } });
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return;
        // A list that was on screen stays there through one failed poll.
        setState((current) =>
          current.path === path && current.load.status === "ready"
            ? current
            : { path, load: { status: "error", message: error instanceof Error ? error.message : String(error) } },
        );
      });
    return () => controller.abort();
  }, [path, nonce]);
  return state.path === path ? state.load : { status: "loading" };
}

function useTick(ms: number): number {
  const [tick, setTick] = useState(0);
  useEffect(() => {
    const timer = setInterval(() => setTick((n) => n + 1), ms);
    return () => clearInterval(timer);
  }, [ms]);
  return tick;
}

export function usePiStatus(): Load<PiStatus> {
  return useRead<PiStatus>("/api/pi/status", 0);
}

export interface PiLists {
  projects: Load<{ projects: PiProject[] }>;
  sessions: Load<{ sessions: PiSessionSummary[] }>;
  /** Re-read both now: something here just changed them. */
  refresh(): void;
  addProject(path: string): Promise<PiProject>;
  removeProject(id: string): Promise<void>;
}

export function usePiLists(enabled: boolean, projectId: string | null): PiLists {
  const [bump, setBump] = useState(0);
  const nonce = bump + useTick(LIST_TICK_MS);
  const refresh = () => setBump((n) => n + 1);
  return {
    projects: useRead(enabled ? "/api/pi/projects" : null, nonce),
    sessions: useRead(
      enabled && projectId ? `/api/pi/projects/${encodeURIComponent(projectId)}/sessions` : null,
      nonce,
    ),
    refresh,
    async addProject(path) {
      const { project } = await post<{ project: PiProject }>("/api/pi/projects", { path });
      refresh();
      return project;
    },
    async removeProject(id) {
      await request(`/api/pi/projects/${encodeURIComponent(id)}`, { method: "DELETE" });
      refresh();
    },
  };
}

/**
 * What can be run by name in a folder, for the composer's `/` picker.
 *
 * Asked once per folder and not on the tick: the daemon may have to start a pi
 * to find out, and the list changes when a skill is installed, not while you
 * watch. Empty until it arrives and empty if it fails — a picker is a
 * convenience, and typing `/name` works without it.
 */
export function usePiCommands(enabled: boolean, projectId: string | null): PiCommand[] {
  const read = useRead<{ commands: PiCommand[] }>(
    enabled && projectId ? `/api/pi/projects/${encodeURIComponent(projectId)}/commands` : null,
    0,
  );
  return read.status === "ready" ? read.data.commands : [];
}

/** `#/Pi/<folder>/<session>` ⇄ where the Pi page is. Null when the address is not Pi's. */
export function piRouteFromHash(hash: string): { projectId: string | null; sessionId: string | null } | null {
  const [view, projectId, sessionId] = hash.replace(/^#\/?/, "").split("/").map(decodeURIComponent);
  if (view !== "Pi") return null;
  return { projectId: projectId || null, sessionId: sessionId || null };
}

export function piHash(route: { projectId: string | null; sessionId: string | null }): string {
  return ["#", "Pi", route.projectId, route.sessionId].filter((part) => part != null).map((part, i) => (i ? encodeURIComponent(part as string) : part)).join("/");
}

export function startPiSession(projectId: string, message: string): Promise<{ sessionId: string }> {
  return post(`/api/pi/projects/${encodeURIComponent(projectId)}/sessions`, { message });
}

// ------------------------------------------------------------ one session

export interface PiNotice {
  key: number;
  level: "info" | "warning" | "error";
  text: string;
}

/** What the stream has said that the file has not been re-read to confirm. */
export interface PiLive {
  state: PiSessionState;
  /** Finished messages pushed since the last read of the file. */
  pushed: PiTurn[];
  /** The assistant message being written. */
  turn: PiTurn | null;
  /** Latest state of tool calls by id, laid over whichever turn holds the call. */
  tools: Record<string, PiToolBlock>;
  dialogs: PiDialog[];
  notices: PiNotice[];
}

export const EMPTY_LIVE: PiLive = { state: "idle", pushed: [], turn: null, tools: {}, dialogs: [], notices: [] };

let noticeKey = 0;

/** One event applied. Pure, so the stream's behaviour can be tested without one. */
export function applyPiEvent(live: PiLive, event: PiEvent): PiLive {
  switch (event.type) {
    case "snapshot":
      // A (re)connect. Pushed turns are dropped with it: the page re-reads the
      // file on every snapshot, and the file has them.
      return { ...live, state: event.state, turn: event.live, dialogs: event.dialogs, pushed: [] };
    case "state":
      return { ...live, state: event.state };
    case "delta": {
      const turn: PiTurn = live.turn
        ? { ...live.turn, blocks: [...live.turn.blocks] }
        : { id: "live", role: "assistant", blocks: [], at: null };
      while (turn.blocks.length <= event.index) turn.blocks.push({ kind: event.kind, text: "" });
      const block = turn.blocks[event.index]!;
      if (block.kind !== "tool") turn.blocks[event.index] = { kind: event.kind, text: block.text + event.text };
      return { ...live, turn };
    }
    case "tool": {
      const tools = { ...live.tools, [event.block.id]: event.block };
      if (event.index == null || !live.turn) return { ...live, tools };
      const turn = { ...live.turn, blocks: [...live.turn.blocks] };
      while (turn.blocks.length < event.index) turn.blocks.push({ kind: "text", text: "" });
      turn.blocks[event.index] = event.block;
      return { ...live, tools, turn };
    }
    case "turn": {
      const pushed = live.pushed.some((turn) => turn.id === event.turn.id)
        ? live.pushed
        : [...live.pushed, event.turn];
      return { ...live, pushed, turn: event.turn.role === "assistant" ? null : live.turn };
    }
    case "dialog":
      return { ...live, dialogs: [...live.dialogs.filter((d) => d.id !== event.dialog.id), event.dialog] };
    case "dialog_closed":
      return { ...live, dialogs: live.dialogs.filter((d) => d.id !== event.id) };
    case "notice":
      return {
        ...live,
        notices: [...live.notices, { key: ++noticeKey, level: event.level, text: event.text }].slice(-4),
      };
    case "settled": {
      // Nothing is running any more, so a call still marked running was cut
      // short. Closed off here rather than left spinning until the re-read.
      const tools: Record<string, PiToolBlock> = {};
      for (const [id, block] of Object.entries(live.tools)) {
        tools[id] = block.state === "running" ? { ...block, state: "done" } : block;
      }
      return { ...live, turn: null, tools };
    }
    case "exit":
      return {
        ...live,
        state: "idle",
        turn: null,
        dialogs: [],
        notices: event.error
          ? [...live.notices, { key: ++noticeKey, level: "error" as const, text: `pi stopped: ${event.error}` }].slice(-4)
          : live.notices,
      };
  }
}

/**
 * The transcript to draw: the file's turns, then anything pushed since that
 * the file did not have, with the freshest state of every tool call laid over
 * both.
 */
export function mergeTurns(stored: readonly PiTurn[], live: PiLive): PiTurn[] {
  const seen = new Set(stored.map((turn) => turn.id));
  const turns = [...stored, ...live.pushed.filter((turn) => !seen.has(turn.id))];
  if (!Object.keys(live.tools).length) return turns;
  return turns.map((turn) =>
    turn.blocks.some((block) => block.kind === "tool" && live.tools[block.id])
      ? { ...turn, blocks: turn.blocks.map((block) => (block.kind === "tool" ? live.tools[block.id] ?? block : block)) }
      : turn,
  );
}

async function* readEvents(body: ReadableStream<Uint8Array>): AsyncGenerator<PiEvent> {
  const reader = body.getReader();
  // `stream: true` holds a split multi-byte character until the rest arrives.
  const decoder = new TextDecoder();
  let buffer = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, "\n");
      let cut: number;
      while ((cut = buffer.indexOf("\n\n")) !== -1) {
        const record = buffer.slice(0, cut);
        buffer = buffer.slice(cut + 2);
        const data = record
          .split("\n")
          .filter((line) => line.startsWith("data:"))
          .map((line) => line.slice(5).trim())
          .join("\n");
        if (data) yield JSON.parse(data) as PiEvent;
      }
    }
  } finally {
    reader.releaseLock();
  }
}

export interface PiSessionView {
  status: "loading" | "ready" | "error";
  message: string;
  session: PiSessionSummary | null;
  model: string | null;
  turns: PiTurn[];
  /** The assistant message being written right now, if any. */
  writing: PiTurn | null;
  state: PiSessionState;
  dialogs: PiDialog[];
  notices: PiNotice[];
  /** Whether the stream is connected; false while reconnecting. */
  connected: boolean;
  /** Set when the last thing asked of pi was refused. */
  refusal: string | null;
  send(text: string): void;
  stop(): void;
  answer(dialogId: string, answer: PiDialogAnswer): void;
}

export function usePiSession(sessionId: string | null, onChanged: () => void): PiSessionView {
  const [detail, setDetail] = useState<{ id: string; load: Load<PiSessionDetail> } | null>(null);
  const [live, setLive] = useState<{ id: string | null; value: PiLive }>({ id: sessionId, value: EMPTY_LIVE });
  const [connected, setConnected] = useState(false);
  const [refusal, setRefusal] = useState<string | null>(null);
  const [reads, setReads] = useState(0);
  const changed = useRef(onChanged);
  changed.current = onChanged;

  // The file.
  useEffect(() => {
    if (!sessionId) return;
    const controller = new AbortController();
    request<PiSessionDetail>(`/api/pi/sessions/${encodeURIComponent(sessionId)}`, { signal: controller.signal })
      .then((data) => {
        // Pushed turns are left alone here: each is either in this read, and
        // merged away, or newer than it, and still wanted.
        if (!controller.signal.aborted) setDetail({ id: sessionId, load: { status: "ready", data } });
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return;
        setDetail((current) =>
          current?.id === sessionId && current.load.status === "ready"
            ? current
            : { id: sessionId, load: { status: "error", message: error instanceof Error ? error.message : String(error) } },
        );
      });
    return () => controller.abort();
  }, [sessionId, reads]);

  // The stream.
  useEffect(() => {
    if (!sessionId) return;
    const controller = new AbortController();
    setLive({ id: sessionId, value: EMPTY_LIVE });
    setRefusal(null);
    let attempt = 0;
    const run = async () => {
      while (!controller.signal.aborted) {
        try {
          const response = await fetch(`/api/pi/sessions/${encodeURIComponent(sessionId)}/stream`, {
            signal: controller.signal,
            headers: { accept: "text/event-stream" },
          });
          if (!response.ok || !response.body) throw new Error(`stream answered ${response.status}`);
          attempt = 0;
          setConnected(true);
          for await (const event of readEvents(response.body)) {
            if (controller.signal.aborted) return;
            setLive((current) =>
              current.id === sessionId ? { id: sessionId, value: applyPiEvent(current.value, event) } : current,
            );
            // The moments the file is known to have moved on.
            if (event.type === "snapshot" || event.type === "settled" || event.type === "exit") {
              setReads((n) => n + 1);
              changed.current();
            }
          }
        } catch {
          // Fall through to the retry.
        }
        if (controller.signal.aborted) return;
        setConnected(false);
        await new Promise((resolve) => setTimeout(resolve, Math.min(1000 * 2 ** attempt++, 10_000)));
      }
    };
    void run();
    return () => {
      controller.abort();
      setConnected(false);
    };
  }, [sessionId]);

  const mine = sessionId && live.id === sessionId ? live.value : EMPTY_LIVE;
  const load = sessionId && detail?.id === sessionId ? detail.load : null;
  const data = load?.status === "ready" ? load.data : null;

  const act = (work: Promise<unknown>) => {
    setRefusal(null);
    work.catch((error: unknown) => setRefusal(error instanceof Error ? error.message : String(error)));
  };
  const base = sessionId ? `/api/pi/sessions/${encodeURIComponent(sessionId)}` : "";

  return {
    status: !sessionId ? "ready" : !load ? "loading" : load.status,
    message: load?.status === "error" ? load.message : "",
    session: data?.session ?? null,
    model: data?.model ?? null,
    turns: mergeTurns(data?.turns ?? [], mine),
    writing: mine.turn,
    state: mine.state,
    dialogs: mine.dialogs,
    notices: mine.notices,
    connected,
    refusal,
    send: (text) => sessionId && act(post(`${base}/messages`, { message: text })),
    stop: () => sessionId && act(post(`${base}/abort`, {})),
    answer: (dialogId, answer) =>
      sessionId && act(post(`${base}/dialogs/${encodeURIComponent(dialogId)}`, answer)),
  };
}

/** "3m", "2h", "Tue", "4 Dec" — how long ago, at the precision that matters. */
export function ago(iso: string | null, now: Date = new Date()): string {
  if (!iso) return "";
  const then = new Date(iso);
  const minutes = Math.floor((now.getTime() - then.getTime()) / 60_000);
  if (minutes < 1) return "now";
  if (minutes < 60) return `${minutes}m`;
  if (minutes < 24 * 60) return `${Math.floor(minutes / 60)}h`;
  if (minutes < 7 * 24 * 60) return then.toLocaleDateString(undefined, { weekday: "short" });
  return then.toLocaleDateString(undefined, { day: "numeric", month: "short" });
}

export function clock(iso: string | null): string {
  return iso ? new Date(iso).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit", hour12: false }) : "";
}

/** A session's title: its name, else what it was first asked. */
export function sessionTitle(session: Pick<PiSessionSummary, "name" | "firstPrompt"> | null): string | null {
  const title = session?.name ?? session?.firstPrompt ?? null;
  if (!title) return null;
  const line = title.split("\n")[0]!.trim();
  return line.length > 72 ? `${line.slice(0, 71)}…` : line;
}

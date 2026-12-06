// The wire shapes for the Code surface: pi coding-agent sessions running on
// the host.
//
// Three programs compile against this file. The pi host daemon (src/piHost.ts)
// produces these shapes, the server passes them through untouched, and the
// browser draws them. Pure types and one constant — nothing here may import
// from the server, or the web build would drag Bun in with it.

/** A folder on the host that pi sessions are started in. */
export interface PiProject {
  id: string;
  name: string;
  /** Absolute path on the host. */
  path: string;
  createdAt: string;
  sessionCount: number;
  /** When any session in it last changed, or null for a folder never used. */
  lastActiveAt: string | null;
  /** How many of its sessions are working or waiting on an answer right now. */
  liveCount: number;
}

/**
 * - `idle`: nothing is running. There may or may not be a pi process; the next
 *   message starts one if there is not.
 * - `running`: the agent is working.
 * - `waiting`: an extension asked a question and the run is blocked on it.
 */
export type PiSessionState = "idle" | "running" | "waiting";

export interface PiSessionSummary {
  id: string;
  /** The folder the session runs in — the project's path or one beneath it. */
  cwd: string;
  /** A name pi was given, or null: the title then falls back to firstPrompt. */
  name: string | null;
  firstPrompt: string | null;
  createdAt: string;
  updatedAt: string;
  /** User and assistant messages, not tool results or bookkeeping. */
  messageCount: number;
  state: PiSessionState;
}

export type PiBlock =
  | { kind: "text"; text: string }
  | { kind: "thinking"; text: string }
  | PiToolBlock;

export interface PiToolBlock {
  kind: "tool";
  /** pi's tool call id, which is what ties a result back to its call. */
  id: string;
  name: string;
  /** The arguments as JSON text, for display. */
  args: string;
  state: "running" | "done";
  /** Text of the result, clipped by the daemon; absent until there is one. */
  result?: string;
  isError?: boolean;
}

export interface PiTurn {
  /**
   * Stable across the two ways a turn reaches the browser — read from the
   * session file, or pushed live — so a turn that arrives both ways is drawn
   * once.
   */
  id: string;
  role: "user" | "assistant" | "note";
  blocks: PiBlock[];
  at: string | null;
}

export interface PiSessionDetail {
  session: PiSessionSummary;
  turns: PiTurn[];
  /** The model that last answered, or null before any answer. */
  model: string | null;
}

/** A question an extension is blocked on. */
export interface PiDialog {
  id: string;
  method: "select" | "confirm" | "input" | "editor";
  title: string;
  message?: string;
  options?: string[];
  placeholder?: string;
  prefill?: string;
}

/** What the browser answers a dialog with. Exactly one field is meaningful. */
export interface PiDialogAnswer {
  value?: string;
  confirmed?: boolean;
  cancelled?: boolean;
}

/**
 * The live stream for one session.
 *
 * `snapshot` is sent first on every subscribe, so a client that reconnects
 * needs no replay: it re-reads the transcript and takes the in-flight turn
 * from here.
 */
export type PiEvent =
  | { type: "snapshot"; state: PiSessionState; live: PiTurn | null; dialogs: PiDialog[] }
  | { type: "state"; state: PiSessionState }
  /** Text arriving for block `index` of the in-flight assistant turn. */
  | { type: "delta"; index: number; kind: "text" | "thinking"; text: string }
  /** A tool call started, progressed or finished. Upsert by `block.id`. */
  | { type: "tool"; index: number | null; block: PiToolBlock }
  /** A finished message. An assistant one replaces the in-flight turn. */
  | { type: "turn"; turn: PiTurn }
  | { type: "dialog"; dialog: PiDialog }
  | { type: "dialog_closed"; id: string }
  /** Something a person should read that is not part of the transcript. */
  | { type: "notice"; level: "info" | "warning" | "error"; text: string }
  /** The agent will not continue on its own. Re-read the transcript. */
  | { type: "settled" }
  /** The pi process ended. `error` is set when it was not asked to. */
  | { type: "exit"; error: string | null };

export const PI_EVENT_TYPES = [
  "snapshot",
  "state",
  "delta",
  "tool",
  "turn",
  "dialog",
  "dialog_closed",
  "notice",
  "settled",
  "exit",
] as const satisfies readonly PiEvent["type"][];

/** Whether the server has a pi host to talk to, and whether it answers. */
export interface PiStatus {
  configured: boolean;
  reachable: boolean;
  /** Why not, in a sentence, when either is false. */
  detail: string | null;
}

/**
 * Something pi can be told to run by name: an extension's command, a prompt
 * template or a skill. Sent as a message, `/` and the name.
 */
export interface PiCommand {
  name: string;
  description: string;
  source: "extension" | "prompt" | "skill";
}

// The pi sessions that have a process right now.
//
// A session is a file pi owns (see sessionFiles.ts). It is *live* while a
// `pi --mode rpc` process has it open, and this is where those processes are
// kept: started on the first message, fed further messages, watched, and
// closed again once they have sat idle. A session with no process is not
// stopped or lost — it is a file, and the next message opens it again.
//
// The supervisor lives in the daemon rather than in Solenoid's server so that
// a deploy of the server does not kill an agent halfway through a change.
//
// What it holds per session is only what the file does not have yet: whether
// the agent is working, the assistant message still being written, and any
// question an extension is blocked on. Subscribers are sent that as a
// snapshot when they connect, then events as it changes.
import { stat } from "node:fs/promises";
import type {
  PiCommand,
  PiDialog,
  PiDialogAnswer,
  PiEvent,
  PiSessionState,
  PiSessionSummary,
  PiToolBlock,
  PiTurn,
} from "../shared/pi";
import type { ProjectStore } from "./projects";
import type { PiProcess, PiRecord, SpawnPi } from "./rpc";
import type { SessionFile, SessionStore } from "./sessionFiles";
import { clip, resultText, toolBlock, turnFromMessage, type RawMessage } from "./transcript";

/** A refusal with the HTTP status it should travel as. */
export class PiError extends Error {
  constructor(
    readonly status: 400 | 404 | 409 | 429 | 502,
    message: string,
  ) {
    super(message);
  }
}

type Listener = (event: PiEvent) => void;

interface Live {
  id: string;
  cwd: string;
  process: PiProcess;
  running: boolean;
  /** The assistant message being streamed, or null between messages. */
  turn: PiTurn | null;
  /** `run` marks a question asked by the run in progress, which ends with it. */
  dialogs: Map<string, { dialog: PiDialog; expiry?: Timer; run: boolean }>;
  /** Notices nobody was connected to hear, for the next one who connects. */
  unheard: Extract<PiEvent, { type: "notice" }>[];
  /** Tool calls of the current run by call id, so a result can find its call. */
  tools: Map<string, PiToolBlock>;
  toolEmittedAt: Map<string, number>;
  startedAt: string;
  firstPrompt: string | null;
  lastActivity: number;
  closing: boolean;
}

const DIALOG_METHODS = new Set(["select", "confirm", "input", "editor"]);
/** A streaming tool's partial output is pushed at most this often. */
const TOOL_UPDATE_MS = 250;
/** How many notices are kept for a session nobody is watching. */
const UNHEARD_NOTICES = 8;
/** How long a folder's command list is kept before pi is asked again. */
const COMMANDS_TTL_MS = 10 * 60_000;

export interface SupervisorOptions {
  spawn: SpawnPi;
  sessions: SessionStore;
  projects: ProjectStore;
  /** How many pi processes may run at once. */
  maxLive?: number;
  /** How long a process with nothing to do is kept before it is closed. */
  idleMs?: number;
  /** How long pi has to answer its first command before the start is abandoned. */
  startMs?: number;
  now?: () => number;
}

export class PiSupervisor {
  private live = new Map<string, Live>();
  private subscribers = new Map<string, Set<Listener>>();
  private reaper: Timer | undefined;
  private readonly maxLive: number;
  private readonly idleMs: number;
  private readonly startMs: number;
  private readonly now: () => number;
  /** What pi offers by name in each folder, and when that was asked. */
  private commandCache = new Map<string, { at: number; commands: Promise<PiCommand[]> }>();

  constructor(private readonly options: SupervisorOptions) {
    this.maxLive = options.maxLive ?? 4;
    this.idleMs = options.idleMs ?? 10 * 60_000;
    this.startMs = options.startMs ?? 30_000;
    this.now = options.now ?? Date.now;
    this.reaper = setInterval(() => void this.reap(), 60_000);
    this.reaper.unref?.();
  }

  stateOf(sessionId: string): PiSessionState {
    const live = this.live.get(sessionId);
    if (!live) return "idle";
    return live.dialogs.size ? "waiting" : live.running ? "running" : "idle";
  }

  isLive(sessionId: string): boolean {
    return this.live.has(sessionId);
  }

  /** Every session: pi's files, with the state of the ones that are live. */
  async summaries(): Promise<PiSessionSummary[]> {
    const files = await this.options.sessions.list();
    const onDisk = new Set(files.map((file) => file.id));
    const summaries = files.map((file) => this.summarize(file));
    // pi writes a session's file with its first message, so a session that
    // was started a moment ago is known here before it is known on disk.
    for (const live of this.live.values()) {
      if (onDisk.has(live.id)) continue;
      summaries.unshift({
        id: live.id,
        cwd: live.cwd,
        name: null,
        firstPrompt: live.firstPrompt,
        createdAt: live.startedAt,
        updatedAt: live.startedAt,
        messageCount: 0,
        state: this.stateOf(live.id),
      });
    }
    return summaries;
  }

  summarize(file: SessionFile): PiSessionSummary {
    return {
      id: file.id,
      cwd: file.cwd,
      name: file.name,
      firstPrompt: file.firstPrompt,
      createdAt: file.createdAt,
      updatedAt: file.updatedAt,
      messageCount: file.messageCount,
      state: this.stateOf(file.id),
    };
  }

  /** Start a new session in a project's folder with its first message. */
  async start(projectId: string, message: string): Promise<{ sessionId: string }> {
    const project = await this.options.projects.get(projectId);
    if (!project) throw new PiError(404, `No project with id ${projectId}`);
    await this.requireFolder(project.path);
    this.requireRoom();

    const process = this.options.spawn({ cwd: project.path, args: [] });
    let sessionId: string;
    try {
      const state = (await this.hello(process)) as { sessionId?: unknown };
      if (typeof state?.sessionId !== "string") throw new Error("pi did not report a session id");
      sessionId = state.sessionId;
    } catch (error) {
      const exit = await this.giveUp(process);
      throw new PiError(502, `pi did not start: ${exit || (error as Error).message}`);
    }
    const live = this.adopt(sessionId, project.path, process);
    live.firstPrompt = message.slice(0, 200);
    await this.send(live, message, undefined);
    return { sessionId };
  }

  /** Send a message to a session, opening it first if it has no process. */
  async prompt(sessionId: string, message: string, behavior?: "steer" | "followUp"): Promise<void> {
    const live = this.live.get(sessionId) ?? (await this.open(sessionId));
    await this.send(live, message, behavior);
  }

  /** Stop what the agent is doing. The session and its process stay. */
  async abort(sessionId: string): Promise<void> {
    const live = this.live.get(sessionId);
    if (!live) return; // Nothing is running, which is what was asked for.
    // The queue first. pi's `abort` ends the current run and then carries on
    // with whatever was queued behind it (docs/rpc-commands.md, clear_queue),
    // so stopping without this starts the next message instead of stopping.
    const queued = (await live.process.request({ type: "clear_queue" }).catch(() => null)) as {
      steering?: unknown;
      followUp?: unknown;
    } | null;
    await live.process.request({ type: "abort" }).catch((error: Error) => {
      throw new PiError(502, error.message);
    });
    this.closeRunDialogs(live);
    const dropped = [queued?.steering, queued?.followUp].flatMap((list) => (Array.isArray(list) ? list.map(String) : []));
    if (dropped.length) {
      this.notice(live, {
        type: "notice",
        level: "warning",
        text: `Stopped. ${dropped.length === 1 ? "A queued message was" : `${dropped.length} queued messages were`} not sent: ${dropped.map((text) => `"${clip(text, 120)}"`).join(", ")}`,
      });
    }
  }

  answer(sessionId: string, dialogId: string, answer: PiDialogAnswer): void {
    const live = this.live.get(sessionId);
    const pending = live?.dialogs.get(dialogId);
    if (!live || !pending) throw new PiError(409, "That question is no longer waiting for an answer");
    const reply: PiRecord = { type: "extension_ui_response", id: dialogId };
    if (answer.cancelled) reply.cancelled = true;
    else if (pending.dialog.method === "confirm") reply.confirmed = answer.confirmed === true;
    else if (typeof answer.value === "string") reply.value = answer.value;
    else reply.cancelled = true;
    live.process.write(reply);
    this.closeDialog(live, dialogId);
  }

  /** Listen to a session, live or not. The snapshot is delivered before this returns. */
  /**
   * The commands, prompt templates and skills pi has in a project's folder.
   *
   * Only pi knows: they come from its packages, the user's own directories and
   * the project's, so the list is asked of a pi running there. A session
   * already open in the folder is asked; otherwise one is started for the
   * question and closed again. That costs a pi start, so the answer is kept
   * for a while — a skill added meanwhile shows up when it is next asked.
   */
  commands(projectId: string): Promise<PiCommand[]> {
    const cached = this.commandCache.get(projectId);
    if (cached && this.now() - cached.at < COMMANDS_TTL_MS) return cached.commands;
    const commands = this.readCommands(projectId);
    this.commandCache.set(projectId, { at: this.now(), commands });
    // A failure is not an answer worth keeping.
    commands.catch(() => this.commandCache.delete(projectId));
    return commands;
  }

  private async readCommands(projectId: string): Promise<PiCommand[]> {
    const project = await this.options.projects.get(projectId);
    if (!project) throw new PiError(404, `No project with id ${projectId}`);
    await this.requireFolder(project.path);
    const open = [...this.live.values()].find((live) => live.cwd === project.path);
    let answer: unknown;
    if (open) {
      answer = await open.process.request({ type: "get_commands" });
    } else {
      const process = this.options.spawn({ cwd: project.path, args: ["--no-session"] });
      try {
        await this.hello(process);
        answer = await process.request({ type: "get_commands" });
      } catch (error) {
        const exit = await this.giveUp(process);
        throw new PiError(502, `pi could not list its commands: ${exit || (error as Error).message}`);
      }
      void process.close();
    }
    const listed = (answer as { commands?: unknown })?.commands;
    if (!Array.isArray(listed)) return [];
    return listed
      .filter((one): one is { name: string; description?: unknown; source?: unknown } => typeof one?.name === "string")
      .map(
        (one): PiCommand => ({
          name: one.name,
          description: typeof one.description === "string" ? one.description : "",
          source: one.source === "prompt" || one.source === "skill" ? one.source : "extension",
        }),
      )
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  subscribe(sessionId: string, listener: Listener): () => void {
    let listeners = this.subscribers.get(sessionId);
    if (!listeners) this.subscribers.set(sessionId, (listeners = new Set()));
    listeners.add(listener);
    const live = this.live.get(sessionId);
    listener({
      type: "snapshot",
      state: this.stateOf(sessionId),
      live: live?.turn ? structuredClone(live.turn) : null,
      dialogs: live ? [...live.dialogs.values()].map((entry) => entry.dialog) : [],
    });
    // What was said while nobody was connected: a session's start is over
    // before the page that asked for it has subscribed.
    for (const notice of live?.unheard.splice(0) ?? []) listener(notice);
    return () => {
      listeners.delete(listener);
      if (!listeners.size) this.subscribers.delete(sessionId);
    };
  }

  async close(): Promise<void> {
    clearInterval(this.reaper);
    await Promise.all([...this.live.values()].map((live) => this.shut(live)));
  }

  // ---------------------------------------------------------------- internals

  private async open(sessionId: string): Promise<Live> {
    const file = await this.options.sessions.find(sessionId);
    if (!file) throw new PiError(404, `No session with id ${sessionId}`);
    if (!(await this.options.projects.owning(file.cwd))) {
      throw new PiError(409, `${file.cwd} is not in a project. Add the folder as a project to continue this session.`);
    }
    await this.requireFolder(file.cwd);
    this.requireRoom();
    const process = this.options.spawn({ cwd: file.cwd, args: ["--session", file.path] });
    try {
      await this.hello(process);
    } catch (error) {
      const exit = await this.giveUp(process);
      throw new PiError(502, `pi could not open the session: ${exit || (error as Error).message}`);
    }
    // Two messages to a closed session can both get here. The first to finish
    // opening wins and the other process is let go.
    const raced = this.live.get(sessionId);
    if (raced) {
      void process.close();
      return raced;
    }
    return this.adopt(sessionId, file.cwd, process);
  }

  private adopt(sessionId: string, cwd: string, process: PiProcess): Live {
    const live: Live = {
      id: sessionId,
      cwd,
      process,
      running: false,
      turn: null,
      dialogs: new Map(),
      unheard: [],
      tools: new Map(),
      toolEmittedAt: new Map(),
      startedAt: new Date(this.now()).toISOString(),
      firstPrompt: null,
      lastActivity: this.now(),
      closing: false,
    };
    this.live.set(sessionId, live);
    process.onRecord((record) => this.handle(live, record));
    void process.exited.then((exit) => {
      if (this.live.get(sessionId) === live) this.live.delete(sessionId);
      for (const entry of live.dialogs.values()) clearTimeout(entry.expiry);
      const failed = !live.closing && exit.code !== 0;
      this.emit(sessionId, {
        type: "exit",
        error: failed ? exit.stderr || `pi exited with code ${exit.code}` : null,
      });
      this.emit(sessionId, { type: "state", state: "idle" });
    });
    return live;
  }

  private async send(live: Live, message: string, behavior: "steer" | "followUp" | undefined): Promise<void> {
    live.lastActivity = this.now();
    // pi refuses a prompt during a run unless told where it goes. Steering —
    // read after the current tool calls — is what typing into a running agent
    // means unless the caller says otherwise. It is said every time, not only
    // when a run is known to be going: this side hears `agent_start` a moment
    // after pi has begun, and a message sent in that moment was refused. pi
    // ignores it when nothing is running.
    const command: PiRecord = { type: "prompt", message, streamingBehavior: behavior ?? "steer" };
    try {
      // No deadline. A `/command` an extension handles is answered only when
      // the command has finished, which can include waiting on a question it
      // asked; a dead process still rejects this.
      await live.process.request(command, { timeoutMs: null });
    } catch (error) {
      throw new PiError(502, (error as Error).message);
    }
  }

  private handle(live: Live, record: PiRecord): void {
    live.lastActivity = this.now();
    const before = this.stateOf(live.id);
    switch (record.type) {
      case "agent_start":
        live.running = true;
        break;
      case "agent_settled":
        live.running = false;
        live.turn = null;
        live.tools.clear();
        live.toolEmittedAt.clear();
        // Anything the run asked and nobody answered is dead with it.
        this.closeRunDialogs(live);
        this.emit(live.id, { type: "settled" });
        break;
      case "message_start": {
        const message = record.message as RawMessage | undefined;
        if (message?.role === "assistant") live.turn = { id: "live", role: "assistant", blocks: [], at: null };
        break;
      }
      case "message_update":
        this.handleUpdate(live, record.assistantMessageEvent as PiRecord | undefined);
        break;
      case "message_end": {
        const message = record.message as RawMessage | undefined;
        if (!message) break;
        if (message.role === "assistant") live.turn = null;
        const turn = turnFromMessage(message);
        if (!turn) break;
        for (const block of turn.blocks) if (block.kind === "tool") live.tools.set(block.id, block);
        this.emit(live.id, { type: "turn", turn });
        break;
      }
      case "tool_execution_start":
      case "tool_execution_update":
      case "tool_execution_end":
        this.handleTool(live, record);
        break;
      case "compaction_start":
        this.notice(live, { type: "notice", level: "info", text: "Compacting the conversation…" });
        break;
      case "compaction_end":
        if (typeof record.errorMessage === "string" && record.errorMessage) {
          this.notice(live, { type: "notice", level: "error", text: `Compaction failed: ${record.errorMessage}` });
        }
        break;
      // A provider error pi is about to retry. Without this the wait looks
      // like a hang.
      case "auto_retry_start":
        this.notice(live, {
          type: "notice",
          level: "warning",
          text: `The model call failed (${String(record.errorMessage ?? "unknown error")}). Retrying, attempt ${String(record.attempt ?? "?")} of ${String(record.maxAttempts ?? "?")}.`,
        });
        break;
      case "auto_retry_end":
        if (record.success === false) {
          this.notice(live, { type: "notice", level: "error", text: `Gave up retrying: ${String(record.finalError ?? "unknown error")}` });
        }
        break;
      case "extension_error":
        this.notice(live, {
          type: "notice",
          level: "error",
          text: `Extension error: ${String(record.error ?? "unknown")}`,
        });
        break;
      case "extension_ui_request":
        this.handleUi(live, record);
        break;
    }
    const after = this.stateOf(live.id);
    if (after !== before) this.emit(live.id, { type: "state", state: after });
  }

  private handleUpdate(live: Live, event: PiRecord | undefined): void {
    if (!event || !live.turn) return;
    const index = typeof event.contentIndex === "number" ? event.contentIndex : live.turn.blocks.length;
    // Content indexes are positions in pi's message. Blocks are kept at the
    // same positions, padding any gap, so a delta always lands on its block.
    const blockAt = (kind: "text" | "thinking") => {
      while (live.turn!.blocks.length <= index) live.turn!.blocks.push({ kind, text: "" });
      const block = live.turn!.blocks[index]!;
      return block.kind === "tool" ? null : block;
    };
    switch (event.type) {
      case "text_delta":
      case "thinking_delta": {
        const kind = event.type === "text_delta" ? "text" : "thinking";
        const block = blockAt(kind);
        const text = typeof event.delta === "string" ? event.delta : "";
        if (!block || !text) return;
        block.kind = kind;
        block.text += text;
        this.emit(live.id, { type: "delta", index, kind, text });
        return;
      }
      case "toolcall_start":
      case "toolcall_end": {
        const call = (event.toolCall as Record<string, unknown> | undefined) ?? {
          id: event.id,
          name: event.toolName,
          arguments: {},
        };
        const block = toolBlock(call);
        while (live.turn.blocks.length < index) live.turn.blocks.push({ kind: "text", text: "" });
        live.turn.blocks[index] = block;
        live.tools.set(block.id, block);
        this.emit(live.id, { type: "tool", index, block });
        return;
      }
    }
  }

  private handleTool(live: Live, record: PiRecord): void {
    const id = String(record.toolCallId ?? "");
    const block: PiToolBlock = live.tools.get(id) ?? {
      kind: "tool",
      id,
      name: String(record.toolName ?? "tool"),
      args: clip(JSON.stringify(record.args ?? {}, null, 2)),
      state: "running",
    };
    live.tools.set(id, block);
    if (record.type === "tool_execution_update") {
      block.result = resultText(record.partialResult);
      const last = live.toolEmittedAt.get(id) ?? 0;
      if (this.now() - last < TOOL_UPDATE_MS) return;
    } else if (record.type === "tool_execution_end") {
      block.state = "done";
      block.result = resultText(record.result);
      block.isError = record.isError === true;
    }
    live.toolEmittedAt.set(id, this.now());
    this.emit(live.id, { type: "tool", index: null, block: { ...block } });
  }

  private handleUi(live: Live, record: PiRecord): void {
    const method = String(record.method ?? "");
    const id = String(record.id ?? "");
    if (method === "notify") {
      const level = record.notifyType === "warning" || record.notifyType === "error" ? record.notifyType : "info";
      this.notice(live, { type: "notice", level, text: String(record.message ?? "") });
      return;
    }
    // Status lines, widgets and titles are a terminal's furniture; only the
    // methods that block the run on an answer are carried through.
    if (!DIALOG_METHODS.has(method) || !id) return;
    const dialog: PiDialog = {
      id,
      method: method as PiDialog["method"],
      title: String(record.title ?? ""),
      ...(typeof record.message === "string" ? { message: record.message } : {}),
      ...(Array.isArray(record.options) ? { options: record.options.map(String) } : {}),
      ...(typeof record.placeholder === "string" ? { placeholder: record.placeholder } : {}),
      ...(typeof record.prefill === "string" ? { prefill: record.prefill } : {}),
    };
    // pi answers a timed dialog itself when the time runs out. The question
    // is withdrawn here at the same moment, so it does not sit on screen
    // asking for an answer nothing is waiting for.
    const expiry =
      typeof record.timeout === "number" && record.timeout > 0
        ? setTimeout(() => this.closeDialog(live, id), record.timeout)
        : undefined;
    live.dialogs.set(id, { dialog, run: live.running, ...(expiry ? { expiry } : {}) });
    this.emit(live.id, { type: "dialog", dialog });
  }

  private closeDialog(live: Live, dialogId: string): void {
    const entry = live.dialogs.get(dialogId);
    if (!entry) return;
    clearTimeout(entry.expiry);
    live.dialogs.delete(dialogId);
    this.emit(live.id, { type: "dialog_closed", id: dialogId });
    if (!live.dialogs.size) this.emit(live.id, { type: "state", state: this.stateOf(live.id) });
  }

  /**
   * Withdraw the questions the run asked.
   *
   * pi tells nobody when a question dies. An extension passes the run's abort
   * signal with its question, and on Stop pi resolves it on its own side and
   * emits nothing, so the panel stayed up, the session read "waiting on you"
   * for good, and the process — never idle — was never closed. A question
   * asked outside a run, by a command, is not the run's and is left.
   */
  private closeRunDialogs(live: Live): void {
    for (const [id, entry] of [...live.dialogs]) if (entry.run) this.closeDialog(live, id);
  }

  /** Say something to whoever is watching, or keep it for whoever comes. */
  private notice(live: Live, notice: Extract<PiEvent, { type: "notice" }>): void {
    if (this.subscribers.get(live.id)?.size) this.emit(live.id, notice);
    else live.unheard = [...live.unheard, notice].slice(-UNHEARD_NOTICES);
  }

  private emit(sessionId: string, event: PiEvent): void {
    for (const listener of this.subscribers.get(sessionId) ?? []) {
      try {
        listener(event);
      } catch {
        // One broken subscriber must not stop the others hearing.
      }
    }
  }

  private async reap(): Promise<void> {
    const cutoff = this.now() - this.idleMs;
    for (const live of [...this.live.values()]) {
      if (!live.running && !live.dialogs.size && live.lastActivity < cutoff) await this.shut(live);
    }
  }

  private async shut(live: Live): Promise<void> {
    live.closing = true;
    await live.process.close();
  }

  /**
   * pi's first answer, or an error if it never comes.
   *
   * pi starts in about a second. One that says nothing has not started at
   * all, and the case that taught this is macOS: a folder under Documents,
   * Desktop or Downloads is protected, and the first time this daemon runs
   * anything there the system asks for permission in a dialog on the Mac's own
   * screen and holds the process until someone answers. From a phone that was
   * a start that hung for ever with nothing to say why.
   */
  private async hello(process: PiProcess): Promise<unknown> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () =>
          reject(
            new Error(
              `no answer after ${Math.round(this.startMs / 1000)}s. If this folder is under Documents, Desktop or Downloads, macOS may be waiting for permission on the Mac's screen — allow it there, or grant solenoid-pi-host access in System Settings › Privacy & Security › Files and Folders`,
            ),
          ),
        this.startMs,
      );
    });
    try {
      return await Promise.race([process.request({ type: "get_state" }), late]);
    } finally {
      clearTimeout(timer);
    }
  }

  private async giveUp(process: PiProcess): Promise<string> {
    void process.close();
    const exit = await Promise.race([process.exited, new Promise<null>((r) => setTimeout(() => r(null), 3_000))]);
    return exit?.stderr ?? "";
  }

  private requireRoom(): void {
    if (this.live.size >= this.maxLive) {
      throw new PiError(
        429,
        `${this.live.size} pi sessions are already open, which is the limit. Wait for one to go idle, or stop one.`,
      );
    }
  }

  private async requireFolder(path: string): Promise<void> {
    const ok = await stat(path).then((info) => info.isDirectory(), () => false);
    if (!ok) throw new PiError(409, `${path} is no longer a folder on this machine`);
  }
}

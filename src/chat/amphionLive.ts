import {
  DEFAULT_AMPHIONLIVE_MODEL,
  DEFAULT_AMPHIONLIVE_OUTPUT_SAMPLE_RATE,
  DEFAULT_AMPHIONLIVE_VOICE,
  DEFAULT_AMPHIONLIVE_WS_URL,
  loadRuntimeConfig,
  type RuntimeConfig,
} from "../core/config";
import type { Db } from "../db";
import { loadChat } from "../db/queries/chat";
import { today } from "../agents/chat";
import { appendAgentMessage, appendUserMessage, markConversationVoiceInvoked } from "../db/mutations/chat";
import { log, type LogAttributes } from "../core/logger";
import {
  SemanticConventions,
  safeJson,
  withSpanKind,
  withTraceSession,
} from "../core/tracing";
import type { ChatEvent } from "../shared/chat";
import type { SessionCoordinator, TurnOutcome } from "./coordinator";
import { GeminiLiveSession, type GeminiLiveEvent, type GeminiLiveSessionOptions } from "./geminiLive";

/**
 * AmphionLive's native full-duplex clock processes 16 kHz mono PCM16 in 80 ms
 * frames: 16,000 samples/sec * 0.080 sec * 2 bytes/sample = 2,560 bytes.
 */
export const AMPHION_INPUT_SAMPLE_RATE = 16_000;
export const AMPHION_FRAME_MS = 80;
export const AMPHION_FRAME_BYTES = (AMPHION_INPUT_SAMPLE_RATE * AMPHION_FRAME_MS * 2) / 1000; // 2560
/** AmphionLive's `layout.py` enforces `len(instructions) <= 12000`. */
export const AMPHION_MAX_INSTRUCTIONS_CHARS = 12_000;
/**
 * The message on every line of a voice session's journal. Fixed, because the
 * log monitor groups lines by message text: what happened goes in the fields.
 * One session, in order: `voice.journal` with `conversationId`, sorted by `seq`.
 */
export const VOICE_JOURNAL_MESSAGE = "voice.journal";
/** How much of any spoken or sent text a journal line keeps; `textChars` is the full length. */
const JOURNAL_TEXT_CHARS = 300;

/**
 * What a voice client is sent. Beyond Gemini's events, AmphionLive adds the
 * start of a reply and, when the client asked for playback feedback, the true
 * end of a reply's audio: `audio_end` follows the last audio patch, which
 * `audio_turn_complete` (AmphionLive's `reply.done`) does not.
 */
export type LiveVoiceEvent =
  | GeminiLiveEvent
  | (Extract<GeminiLiveEvent, { type: "ready" }> & { playbackFeedback: true })
  | { type: "reply_started" }
  | { type: "audio_end"; id: string }
  /** Something the person should see on screen; the session carries on. */
  | { type: "notice"; message: string };

export interface LiveVoiceSession {
  readonly isClosed: boolean;
  start(): Promise<void>;
  sendAudio(base64Pcm: string): void;
  sendText(text: string): void;
  setExtendedThinking(enabled: boolean): Promise<void>;
  setThinkingLevel(level: "low" | "medium" | "high"): Promise<void>;
  close(): Promise<void>;
}

/** Minimal WebSocket shape used by AmphionLiveSession (enables dependency injection in tests). */
export interface AmphionWebSocketLike {
  readonly readyState: number;
  binaryType: string;
  onopen: ((event: unknown) => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onerror: ((event: unknown) => void) | null;
  onclose: ((event: { code?: number; reason?: string }) => void) | null;
  send(data: string | Uint8Array | ArrayBuffer): void;
  close(code?: number, reason?: string): void;
}

export interface AmphionSessionTool {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  execute: (args: Record<string, unknown>) => Promise<unknown>;
}

const AMPHION_RESERVED_TOOL_NAMES = new Set(["delegate", "memory"]);

export interface AmphionLiveSessionOptions extends GeminiLiveSessionOptions {
  createWebSocket?: (url: string) => AmphionWebSocketLike;
  /** Optional compact local tools (e.g. Home Assistant controls) exposed alongside `delegate`. */
  sessionTools?: AmphionSessionTool[];
  /** Optional override for the voice frontend instruction note. */
  voiceNote?: string;
  onEvent: (event: LiveVoiceEvent) => void;
  /**
   * The client reports when its speaker has played a reply out (see
   * `playbackDrained`). Only for a client that will: AmphionLive holds each
   * `reply.done` for that report, up to 30 seconds.
   */
  playbackFeedback?: boolean;
}

const VOICE_DELEGATION_NOTE =
  "You are the live voice frontend for Solenoid Assistant. Your background agent has full access to " +
  "the user's workflows, calendar, email, iMessages, contacts, finances, reminders, notes, skills, and web search. " +
  "Whenever the user asks to check, look up, list, run, or change anything in Solenoid or on the web, " +
  "ALWAYS call the `delegate` tool with `kind: \"task\"` and the user's request in `text`—never say you lack tools or access. " +
  "Briefly acknowledge while `delegate` runs, tell the user if a `progress` event says an approval is waiting on their screen, " +
  "and speak a concise answer when `result done` arrives. Never claim a change was made until `result done` confirms it. " +
  "Use `kind: \"interrupt\"` if the user corrects or replaces a running request, and `kind: \"cancel\"` if they ask to stop it.";

/** Shown on screen when AmphionLive drops a tool call the voice model was writing. */
const DROPPED_CALL_SCREEN_NOTICE =
  "The voice model tried to hand that off and the request was dropped. Say it again, a little shorter.";
/** Told to the voice model after two drops in a row, in the notice format it was trained on. */
const DROPPED_CALL_VOICE_NOTICE =
  "result failed\nThe hand-off did not go through and nothing is running. " +
  "Tell the user it did not go through, and ask them to say it again in one short sentence.";

const WS_OPEN = 1;

function toUint8Array(data: unknown): Uint8Array | null {
  if (data instanceof Uint8Array) return data;
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (ArrayBuffer.isView(data)) {
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  }
  return null;
}

/**
 * Live voice session backed by the deployed AmphionLive-1.0 MLX full-duplex
 * server (`/ws/amphionlive`) in native `delegation` mode:
 *   - JSON `session.start` (`mode: "delegation"`, built-in `delegate` tool only) -> `session.ready`
 *   - Upstream: raw binary 16 kHz mono PCM16, 80 ms / 2,560-byte frames
 *   - Downstream: JSON events (`reply.started`, `reply.text`, `tool_call`,
 *     `yield`, `reply.done`) + raw binary 48 kHz mono PCM16 (`dots` talker)
 *   - Delegation: `delegate` tool calls run through `SessionCoordinator` on the
 *     standard Solenoid backend model (e.g. Inkling on oMLX), preserving lazy
 *     ToolBelt loading, write approvals, safety screening, and Phoenix traces.
 */
export class AmphionLiveSession implements LiveVoiceSession {
  private readonly db: Db;
  private readonly conversationId: string;
  private readonly config: RuntimeConfig;
  private readonly coordinator?: SessionCoordinator;
  private readonly onEvent: (event: LiveVoiceEvent) => void;
  private readonly createWebSocket: (url: string) => AmphionWebSocketLike;
  private readonly sessionToolsByName = new Map<string, AmphionSessionTool>();
  private readonly sessionToolDeclarations: Array<{
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  }> = [];
  private readonly voiceNote: string;
  private readonly playbackFeedback: boolean;
  private ws?: AmphionWebSocketLike;
  private closed = false;
  private ready = false;
  private working = false;
  private negotiatedOutputSampleRate?: number;
  private pendingInputBytes: Uint8Array = new Uint8Array(0);
  private currentUserText = "";
  private pendingUserText = "";
  private currentTurnText = "";
  private delegatedInTurn = false;
  private yieldedInTurn = false;
  /**
   * What the voice model started and is still owed an answer for, oldest
   * first: backend turns it delegated and session tools it called. `silent`
   * ones were cancelled or replaced and settle without a word to the model.
   */
  private readonly inFlight = new Map<number, { delegate: boolean; silent: boolean }>();
  private rejectedInARow = 0;
  private pendingVoiceWrites: Promise<void> | null = null;
  /** A reply is being spoken: from its reply.started (or first text) to its reply.done. */
  private replyOpen = false;
  /** Numbers the entries of `inFlight`, and ties a delegation's journal lines together. */
  private delegationSeq = 0;
  // Journal bookkeeping only: nothing below decides what the session does.
  private journalSeq = 0;
  private replyAudioChunks = 0;
  private replyAudioBytes = 0;
  private audioOutsideReply = 0;

  constructor(options: AmphionLiveSessionOptions) {
    this.db = options.db;
    this.conversationId = options.conversationId;
    const config = options.config ?? loadRuntimeConfig();
    this.config = {
      ...config,
      amphionlive: { ...config.amphionlive },
      gemini: { ...config.gemini },
    };
    this.coordinator = options.coordinator;
    this.onEvent = options.onEvent;
    this.createWebSocket = options.createWebSocket ?? ((url) => new WebSocket(url) as unknown as AmphionWebSocketLike);
    this.voiceNote = options.voiceNote ?? VOICE_DELEGATION_NOTE;
    this.playbackFeedback = options.playbackFeedback === true;
    for (const tool of options.sessionTools ?? []) {
      if (AMPHION_RESERVED_TOOL_NAMES.has(tool.name) || this.sessionToolsByName.has(tool.name)) continue;
      this.sessionToolsByName.set(tool.name, tool);
      this.sessionToolDeclarations.push({
        name: tool.name,
        description: tool.description,
        parameters: tool.parameters,
      });
    }
  }

  get isClosed(): boolean {
    return this.closed;
  }

  private get modelName(): string {
    return this.config.amphionlive.model || DEFAULT_AMPHIONLIVE_MODEL;
  }

  private get outputSampleRate(): number {
    return this.negotiatedOutputSampleRate ?? (this.config.amphionlive.outputSampleRate || DEFAULT_AMPHIONLIVE_OUTPUT_SAMPLE_RATE);
  }

  /**
   * One line for one thing crossing a boundary of this session: from or to the
   * voice model, to or from the backend agent, or a change of the session's own
   * state. `text` is cut to 300 characters. Never throws into the session.
   */
  private journal(
    dir: "from_voice" | "to_voice" | "backend" | "state",
    event: string,
    fields: LogAttributes = {},
    text?: string,
  ): void {
    try {
      log.info(VOICE_JOURNAL_MESSAGE, {
        conversationId: this.conversationId,
        seq: ++this.journalSeq,
        dir,
        event,
        ...fields,
        ...(text === undefined ? {} : { text: text.slice(0, JOURNAL_TEXT_CHARS), textChars: text.length }),
      });
    } catch {
      // A journal line is never worth a voice session.
    }
  }

  /**
   * Working means a reply is being spoken or something the voice model
   * started is still running. Derived from those two facts and nothing else,
   * and said to the client only when it changes.
   */
  private updateWorking(reason: string): void {
    const next = !this.closed && (this.replyOpen || this.inFlight.size > 0);
    if (next === this.working) return;
    this.journal("state", "working", { working: next, reason });
    this.working = next;
    this.onEvent({ type: "interaction_status", working: next });
  }

  /** The voice model started something it is owed an answer for. */
  private begin(delegate: boolean): number {
    const n = ++this.delegationSeq;
    this.inFlight.set(n, { delegate, silent: false });
    this.updateWorking(delegate ? "delegation" : "tool");
    return n;
  }

  private end(n: number): void {
    this.inFlight.delete(n);
    this.updateWorking("settled");
  }

  /** Delegations still in flight settle without telling the voice model: cancelled or replaced. */
  private silenceDelegations(): number {
    let silenced = 0;
    for (const work of this.inFlight.values()) {
      if (work.delegate && !work.silent) {
        work.silent = true;
        silenced++;
      }
    }
    return silenced;
  }

  /** The delegation whose backend turn is running now: turns run in the order they were sent. */
  private runningDelegation(): number | undefined {
    for (const [n, work] of this.inFlight) {
      if (work.delegate && !work.silent) return n;
    }
    return undefined;
  }

  async start(): Promise<void> {
    if (this.closed) return;
    const wsUrl = this.config.amphionlive.wsUrl || DEFAULT_AMPHIONLIVE_WS_URL;
    const voice = this.config.amphionlive.voice || DEFAULT_AMPHIONLIVE_VOICE;
    const lang = this.config.amphionlive.lang || "en";
    const model = this.modelName;

    const historyLines = (await loadChat(this.db, this.conversationId)).turns
      .slice(-24)
      .map((turn) => {
        const speaker = turn.by === "user" ? "User" : "Assistant";
        const text = [turn.body, turn.toolSummary].filter(Boolean).join("\n").slice(-4000);
        return `${speaker}: ${text}`;
      });

    // Do NOT prepend `chatSystemPrompt()` here: it references ToolBelt names
    // (`open_tool_group`, `workflows_run`, etc.) that belong to the backend
    // Inkling agent and confuse the 4B frontend. Keep `base_prompt: true` so
    // AmphionLive retains its LoRA training prompt for emitting `delegate`.
    const baseInstructions = `${this.voiceNote}\n\n${today()}`;
    const instructions = buildAmphionInstructions(baseInstructions, historyLines);

    await markConversationVoiceInvoked(this.db, this.conversationId, model);

    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const fail = (message: string, err?: unknown) => {
        if (settled) return;
        settled = true;
        log.error("Failed to connect to AmphionLive", { wsUrl, error: message });
        if (!this.closed) this.onEvent({ type: "error", message });
        reject(err instanceof Error ? err : new Error(message));
      };

      let ws: AmphionWebSocketLike;
      try {
        ws = this.createWebSocket(wsUrl);
      } catch (err) {
        fail(err instanceof Error ? err.message : String(err), err);
        return;
      }

      ws.binaryType = "arraybuffer";
      this.ws = ws;

      ws.onopen = () => {
        if (this.closed) {
          ws.close();
          if (!settled) {
            settled = true;
            resolve();
          }
          return;
        }
        log.info("AmphionLive WebSocket opened", {
          conversationId: this.conversationId,
          wsUrl,
          voice,
          instructionsChars: instructions.length,
        });
        try {
          // Use AmphionLive's native `delegation` mode with `base_prompt: true`
          // and its built-in `delegate` tool only (~300 tokens vs ~37k for 124 tools).
          ws.send(
            JSON.stringify({
              type: "session.start",
              mode: "delegation",
              prompt_language: lang,
              voice,
              instructions,
              base_prompt: true,
              ...(this.sessionToolDeclarations.length > 0
                ? { session_tools: this.sessionToolDeclarations }
                : {}),
              show_prompt: true,
              ...(this.playbackFeedback ? { playback_feedback: true } : {}),
            }),
          );
          this.journal("to_voice", "session.start", {
            mode: "delegation",
            voice,
            lang,
            instructionsChars: instructions.length,
            playbackFeedback: this.playbackFeedback,
            sessionTools: this.sessionToolDeclarations.map((tool) => tool.name).join(","),
          });
        } catch (err) {
          fail(err instanceof Error ? err.message : String(err), err);
        }
      };

      ws.onmessage = async (event) => {
        if (this.closed) return;
        const raw = event.data;

        if (typeof raw === "string") {
          let parsed: Record<string, unknown>;
          try {
            parsed = JSON.parse(raw) as Record<string, unknown>;
          } catch {
            log.warn("Ignoring malformed JSON from AmphionLive", { conversationId: this.conversationId });
            return;
          }

          if (parsed.type === "session.ready") {
            this.ready = true;
            if (typeof parsed.output_sample_rate === "number" && parsed.output_sample_rate > 0) {
              this.negotiatedOutputSampleRate = parsed.output_sample_rate;
            }
            const serverModel = typeof parsed.model === "string" && parsed.model ? parsed.model : model;
            const loadedTools = Array.isArray(parsed.tools) ? parsed.tools.length : undefined;
            const serverMode = typeof parsed.mode === "string" ? parsed.mode : "delegation";
            log.info("AmphionLive session ready", {
              conversationId: this.conversationId,
              mode: serverMode,
              model: serverModel,
              outputSampleRate: this.outputSampleRate,
              loadedTools,
            });
            this.journal("from_voice", "session.ready", { model: serverModel, mode: serverMode, loadedTools });
            // Emit a Phoenix span with the exact rendered system_prompt and tools
            // echoed by `show_prompt: true` so the 4B context window is inspectable.
            void withTraceSession(this.conversationId, () =>
              withSpanKind(
                "AGENT",
                "amphionlive.session.start",
                {
                  [SemanticConventions.LLM_MODEL_NAME]: serverModel,
                  [SemanticConventions.LLM_PROVIDER]: "amphionlive",
                  "amphionlive.mode": serverMode,
                  "amphionlive.voice": voice,
                  "amphionlive.output_sample_rate": this.outputSampleRate,
                  ...(loadedTools !== undefined ? { "amphionlive.loaded_tools": loadedTools } : {}),
                  [SemanticConventions.INPUT_VALUE]:
                    typeof parsed.system_prompt === "string" ? parsed.system_prompt : instructions,
                  [SemanticConventions.OUTPUT_VALUE]: safeJson(parsed.tools ?? []),
                  [SemanticConventions.OUTPUT_MIME_TYPE]: "application/json",
                },
                async () => {},
              ),
            );
            this.onEvent({
              type: "ready",
              model: serverModel,
              conversationId: this.conversationId,
              thinking: false,
              thinkingLevel: this.config.gemini.thinkingLevel,
              ...(this.playbackFeedback ? { playbackFeedback: true as const } : {}),
            });
            if (!settled) {
              settled = true;
              resolve();
            }
            return;
          }

          await this.handleJsonEvent(parsed);
          return;
        }

        // Raw binary audio from AmphionLive's native dots talker (48 kHz mono PCM16)
        const bytes = toUint8Array(raw);
        if (bytes && bytes.byteLength > 0) {
          // Counted, never a line each: the totals ride on reply.started / reply.done.
          if (this.replyOpen) {
            this.replyAudioChunks++;
            this.replyAudioBytes += bytes.byteLength;
          } else {
            this.audioOutsideReply++;
          }
          // Audio never sets `working`: a reply's last patch arrives after its
          // reply.done, and would leave the session working with nothing to end it.
          const base64 = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64");
          this.onEvent({
            type: "audio",
            data: base64,
            mimeType: `audio/pcm;rate=${this.outputSampleRate}`,
          });
        }
      };

      ws.onerror = (event) => {
        const message =
          event && typeof event === "object" && "message" in event && typeof (event as { message?: unknown }).message === "string"
            ? (event as { message: string }).message
            : `AmphionLive WebSocket error (${wsUrl})`;
        if (!settled) {
          fail(message);
          return;
        }
        if (this.closed) return;
        log.warn("AmphionLive connection error", { error: message });
        this.onEvent({ type: "error", message });
      };

      ws.onclose = (event) => {
        const reason = event?.reason || undefined;
        if (!settled) {
          fail(reason || `AmphionLive WebSocket closed before session.ready (${wsUrl})`);
          return;
        }
        if (this.closed) return;
        void this.close();
        log.info("AmphionLive connection closed", { reason });
        this.onEvent({ type: "close", ...(reason ? { reason } : {}) });
      };
    });
  }

  private async handleJsonEvent(msg: Record<string, unknown>): Promise<void> {
    if (this.closed) return;
    const type = typeof msg.type === "string" ? msg.type : "";

    if (type === "reply.started") {
      // Audio counted here arrived after the last reply.done and before this reply.
      this.journal("from_voice", "reply.started", {
        forced: msg.forced === true,
        audioOutsideReply: this.audioOutsideReply,
      });
      this.replyOpen = true;
      this.replyAudioChunks = 0;
      this.replyAudioBytes = 0;
      this.audioOutsideReply = 0;
      this.flushUserTranscript();
      this.onEvent({ type: "reply_started" });
      this.updateWorking("reply.started");
      return;
    }

    if (type === "reply.text") {
      const chunk =
        typeof msg.text === "string"
          ? msg.text
          : typeof msg.delta === "string"
            ? msg.delta
            : "";
      if (chunk) {
        if (!this.replyOpen) {
          // Text with no reply.started before it still opens the reply.
          this.replyOpen = true;
          this.updateWorking("reply.text");
        }
        this.currentTurnText += chunk;
        this.onEvent({ type: "text", text: chunk });
      }
      return;
    }

    if (type === "user.text" || type === "user_text" || type === "input.text") {
      const text = typeof msg.text === "string" ? msg.text : "";
      if (text) {
        this.journal("from_voice", "user.text", { final: msg.final !== false }, text);
        this.currentUserText += text;
        if (msg.final !== false) this.flushUserTranscript();
      }
      return;
    }

    if (type === "tool_call") {
      const name = typeof msg.name === "string" ? msg.name : "";
      const args = parseToolArgs(msg.args ?? msg.arguments);
      this.journal(
        "from_voice",
        "tool_call",
        { name, kind: typeof args.kind === "string" ? args.kind : undefined },
        typeof args.text === "string" ? args.text : safeJson(args),
      );
      if (!name) return;
      this.rejectedInARow = 0;
      void this.handleToolCall(name, args);
      return;
    }

    if (type === "yield") {
      this.journal("from_voice", "yield", { prob: typeof msg.prob === "number" ? msg.prob : undefined });
      // User barged in: tell the client to immediately clear queued playback audio.
      this.yieldedInTurn = true;
      this.onEvent({ type: "interrupted" });
      return;
    }

    if (type === "reply.done") {
      this.journal(
        "from_voice",
        "reply.done",
        {
          reason: typeof msg.reason === "string" ? msg.reason : undefined,
          audioChunks: this.replyAudioChunks,
          audioBytes: this.replyAudioBytes,
          inFlight: this.inFlight.size,
        },
        typeof msg.text === "string" ? msg.text : undefined,
      );
      this.replyOpen = false;
      this.onEvent({ type: "audio_turn_complete" });
      this.updateWorking("reply.done");
      if (this.inFlight.size === 0) this.finishInteraction();
      if (this.pendingVoiceWrites) await this.pendingVoiceWrites;
      return;
    }

    if (type === "tool_call.rejected") {
      // AmphionLive dropped a tool call the model was still writing: nothing was
      // handed to us, and the model tends to say it is on it anyway.
      this.rejectedInARow++;
      this.journal("from_voice", "tool_call.rejected", {
        reason: typeof msg.reason === "string" ? msg.reason : undefined,
        tokens: typeof msg.tokens === "number" ? msg.tokens : undefined,
        inARow: this.rejectedInARow,
      });
      this.onEvent({ type: "notice", message: DROPPED_CALL_SCREEN_NOTICE });
      if (this.rejectedInARow >= 2) {
        this.rejectedInARow = 0;
        this.sendToolMessage(DROPPED_CALL_VOICE_NOTICE);
      }
      return;
    }

    if (type === "audio.end") {
      // After the reply's last audio patch. Its reply.done waits for `playbackDrained`.
      const id = typeof msg.id === "string" || typeof msg.id === "number" ? String(msg.id) : "";
      this.journal("from_voice", "audio.end", {
        id,
        audioChunks: this.replyAudioChunks,
        audioBytes: this.replyAudioBytes,
      });
      if (id) this.onEvent({ type: "audio_end", id });
      return;
    }

    if (type === "error") {
      const message = typeof msg.message === "string" ? msg.message : "AmphionLive error";
      this.journal("from_voice", "error", {}, message);
      log.warn("AmphionLive server error event", { conversationId: this.conversationId, message });
      this.onEvent({ type: "error", message });
      return;
    }

    // Anything this session does not act on, so a new server event is seen
    // here rather than dropped. `stats` arrives every two seconds.
    if (type !== "stats") this.journal("from_voice", "unknown", { type }, safeJson(msg));
  }

  private sendToolMessage(text: string): void {
    if (this.closed || !this.ws || this.ws.readyState !== WS_OPEN) {
      this.journal("to_voice", "tool_message", { sent: false }, text);
      return;
    }
    this.journal("to_voice", "tool_message", { sent: true }, text);
    this.ws.send(
      JSON.stringify({
        type: "input.text",
        role: "tool",
        text,
      }),
    );
  }

  private async handleToolCall(name: string, args: Record<string, unknown>): Promise<void> {
    const localTool = this.sessionToolsByName.get(name);
    if (localTool) {
      await this.runLocalSessionTool(localTool, args);
      return;
    }

    if (name !== "delegate") {
      this.journal("backend", "delegation.rejected", { reason: "unsupported_tool", name });
      this.sendToolMessage(`result failed ${name}: unsupported tool — use delegate for all tasks and memory requests.`);
      return;
    }

    if (!this.coordinator) {
      this.journal("backend", "delegation.rejected", { reason: "no_coordinator" });
      this.sendToolMessage("result failed: backend assistant is not connected in this session.");
      return;
    }

    const kind = args.kind === "interrupt" || args.kind === "cancel" ? args.kind : "task";
    const text = typeof args.text === "string" ? args.text.trim() : "";

    if (kind === "cancel") {
      // The turns stopped here are answered by the one notice below, not one each.
      const silenced = this.silenceDelegations();
      this.journal("backend", "delegation.cancel", { silenced, inFlight: this.inFlight.size });
      const stopped = await this.coordinator.cancel(this.conversationId);
      this.sendToolMessage(
        stopped ? "result stopped: cancelled the running request." : "result stopped: nothing was running.",
      );
      return;
    }

    if (!text) {
      this.journal("backend", "delegation.rejected", { reason: "empty_text", kind });
      this.sendToolMessage("result failed: delegate requires a non-empty text request.");
      return;
    }

    if (kind === "interrupt") {
      // Replaced, not reported: the answer the voice model is owed is the new request's.
      const silenced = this.silenceDelegations();
      this.journal("backend", "delegation.interrupt", { silenced, inFlight: this.inFlight.size });
    }
    // In flight before the first await, so a reply.done that lands meanwhile sees it.
    const n = this.begin(true);
    if (kind === "interrupt") {
      try {
        await this.coordinator.cancel(this.conversationId);
      } catch (err) {
        log.warn("Failed to cancel the turn an AmphionLive interrupt replaces", {
          conversationId: this.conversationId,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    await this.runDelegatedTurn(n, text, kind);
  }

  private async runLocalSessionTool(
    tool: AmphionSessionTool,
    args: Record<string, unknown>,
  ): Promise<void> {
    const n = this.begin(false);
    let ok = true;
    let result: unknown;
    try {
      result = await tool.execute(args);
    } catch (err) {
      ok = false;
      result = { error: err instanceof Error ? err.message : String(err) };
    }
    const serialized = typeof result === "string" ? result : JSON.stringify(result);
    const toolText = `${ok ? "result done" : "result failed"} ${tool.name}: ${serialized}`;
    void withTraceSession(this.conversationId, () =>
      withSpanKind(
        "TOOL",
        `amphionlive.tool.${tool.name}`,
        {
          [SemanticConventions.TOOL_NAME]: tool.name,
          [SemanticConventions.INPUT_VALUE]: safeJson(args),
          [SemanticConventions.OUTPUT_VALUE]: toolText,
        },
        async () => {},
      ),
    );
    this.sendToolMessage(toolText);
    this.end(n);
  }

  /**
   * Delegates a request to the standard Solenoid chat agent (e.g. Inkling on oMLX)
   * via `SessionCoordinator.send`, and answers the voice model with that turn's
   * own outcome. Preserves full ToolBelt lazy loading, write approvals, Model
   * Armor screening, and Phoenix OTel traces.
   */
  private async runDelegatedTurn(n: number, text: string, kind: string): Promise<void> {
    const coordinator = this.coordinator;
    const work = this.inFlight.get(n);
    if (!coordinator || !work || this.closed) {
      this.end(n);
      return;
    }

    this.delegatedInTurn = true;
    const startedAt = Date.now();
    let turnId: string | undefined;
    this.journal("backend", "delegation.started", { n, kind, inFlight: this.inFlight.size }, text);

    // The stream is only watched for an approval the running turn is waiting
    // on. How the turn ended comes from the turn itself (`done`), never from
    // the stream: its `message` could be another turn's, or the screen's cue
    // to re-read after a voice turn was saved.
    const unsubscribe = coordinator.subscribe(this.conversationId, (event: ChatEvent) => {
      if (this.closed || this.runningDelegation() !== n) return;
      if (event.type === "approval" || event.type === "deferred_approval") {
        this.sendToolMessage(
          `progress: waiting for the user to approve "${event.title}" on their screen before proceeding.`,
        );
      }
    });

    let outcome: TurnOutcome;
    try {
      const sent = await coordinator.send(this.conversationId, text);
      turnId = sent.turnId;
      this.journal("backend", "delegation.sent", { n, turnId });
      outcome = await sent.done;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      log.warn("Failed to delegate AmphionLive turn to coordinator", {
        conversationId: this.conversationId,
        error: message,
      });
      outcome = { type: "error", message };
    } finally {
      unsubscribe();
    }

    const toolText =
      outcome.type === "message"
        ? `result done: ${outcome.body.trim() || "(Completed)"}`
        : outcome.type === "cancelled"
          ? "result stopped: cancelled"
          : `result failed: ${outcome.message}`;
    this.journal("backend", "delegation.settled", {
      n,
      turnId,
      outcome: outcome.type === "message" ? "done" : outcome.type === "cancelled" ? "stopped" : "failed",
      silent: work.silent,
      resultChars: toolText.length,
      durationMs: Date.now() - startedAt,
      inFlight: this.inFlight.size - 1,
    });
    void withTraceSession(this.conversationId, () =>
      withSpanKind(
        "TOOL",
        "amphionlive.delegate",
        {
          [SemanticConventions.TOOL_NAME]: "delegate",
          [SemanticConventions.INPUT_VALUE]: text,
          [SemanticConventions.OUTPUT_VALUE]: toolText,
        },
        async () => {},
      ),
    );
    if (!this.closed) {
      if (!work.silent) this.sendToolMessage(toolText);
      this.onEvent({ type: "turn_complete", agentText: "", toolSummary: null });
    }
    this.end(n);
  }

  private persist(what: string, write: () => Promise<unknown>): void {
    const next: Promise<void> = (this.pendingVoiceWrites ?? Promise.resolve())
      .then(write)
      .then(
        () => {},
        (err) => {
          log.warn(`Failed to persist AmphionLive ${what}`, {
            conversationId: this.conversationId,
            error: err instanceof Error ? err.message : String(err),
          });
        },
      )
      .finally(() => {
        if (this.pendingVoiceWrites === next) this.pendingVoiceWrites = null;
      });
    this.pendingVoiceWrites = next;
  }

  private flushUserTranscript(): void {
    const text = this.currentUserText.trim();
    if (!text) return;
    if (this.coordinator) {
      this.pendingUserText = this.pendingUserText ? `${this.pendingUserText}\n${text}` : text;
    } else {
      const at = new Date();
      this.persist("user turn", () => appendUserMessage(this.db, this.conversationId, text, at));
    }
    this.currentUserText = "";
    this.onEvent({ type: "user_text", text });
  }

  private finishInteraction(): void {
    this.flushUserTranscript();
    const userText = this.pendingUserText.trim();
    const body = this.currentTurnText.trim();
    const delegated = this.delegatedInTurn;
    const yielded = this.yieldedInTurn;

    this.pendingUserText = "";
    this.currentTurnText = "";
    this.delegatedInTurn = false;
    this.yieldedInTurn = false;

    if (userText || body) {
      const model = this.modelName;
      void withTraceSession(this.conversationId, () =>
        withSpanKind(
          "LLM",
          "amphionlive.turn",
          {
            [SemanticConventions.LLM_MODEL_NAME]: model,
            [SemanticConventions.LLM_PROVIDER]: "amphionlive",
            "amphionlive.delegated": delegated,
            "amphionlive.yielded": yielded,
            [SemanticConventions.INPUT_VALUE]: userText || "(spoken audio)",
            [SemanticConventions.OUTPUT_VALUE]: body || "(audio only)",
            [`${SemanticConventions.LLM_OUTPUT_MESSAGES}.0.${SemanticConventions.MESSAGE_ROLE}`]: "assistant",
            [`${SemanticConventions.LLM_OUTPUT_MESSAGES}.0.${SemanticConventions.MESSAGE_CONTENT}`]: body || "(audio only)",
          },
          async () => {},
        ),
      );
    }

    // When the turn delegated to `coordinator.send`, the backend agent already
    // persisted the user prompt, tool calls, approvals, and full reply into the
    // conversation checkpoint — avoid writing a duplicate voice turn.
    if (delegated) {
      // What was said in this turn is dropped here, not stored.
      this.journal("state", "voice_turn.skip", {
        reason: "delegated",
        userChars: userText.length,
        assistantChars: body.length,
      });
      if (this.coordinator) {
        this.coordinator.endVoiceTurn(this.conversationId);
      }
      return;
    }

    if (this.coordinator) {
      if (!userText && !body) {
        this.coordinator.endVoiceTurn(this.conversationId);
        return;
      }
      this.journal("state", "voice_turn.save", {
        via: "coordinator",
        userChars: userText.length,
        assistantChars: body.length,
      });
      const model = this.modelName;
      const coordinator = this.coordinator;
      const timestamp = new Date().toISOString();
      this.persist("turn via coordinator", () =>
        coordinator.appendVoiceTurn(this.conversationId, {
          ...(userText ? { userText } : {}),
          ...(body ? { assistantText: body } : {}),
          source: "voice",
          model,
          screened: false,
          timestamp,
        }),
      );
      if (body) {
        this.persist("turn event", async () => this.onEvent({ type: "turn_complete", agentText: body, toolSummary: null }));
      }
      return;
    }

    if (!body) return;
    this.journal("state", "voice_turn.save", { via: "db", assistantChars: body.length });
    const at = new Date();
    this.persist("turn", () =>
      appendAgentMessage(this.db, this.conversationId, body, { toolSummary: null, note: null }, at),
    );
    this.onEvent({ type: "turn_complete", agentText: body, toolSummary: null });
  }

  /**
   * Accepts base64-encoded 16 kHz mono PCM16 from the browser client, buffers
   * into exact 80 ms (2,560-byte) frames, and sends raw binary frames to
   * AmphionLive's native WebSocket endpoint.
   */
  sendAudio(base64Pcm: string): void {
    if (this.closed || !this.ready || !this.ws || this.ws.readyState !== WS_OPEN) return;
    try {
      const incoming = Buffer.from(base64Pcm, "base64");
      this.sendAudioBytes(incoming);
    } catch (err) {
      log.warn("Failed to decode base64 audio frame for AmphionLive", {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  /**
   * Accepts raw 16 kHz mono PCM16 bytes (e.g. from `/api/voice/satellite`),
   * buffers into exact 80 ms (2,560-byte) frames, and sends raw binary frames
   * to AmphionLive.
   */
  sendAudioBytes(incoming: Uint8Array): void {
    if (this.closed || !this.ready || !this.ws || this.ws.readyState !== WS_OPEN) return;
    if (incoming.byteLength === 0) return;
    try {
      const merged = new Uint8Array(this.pendingInputBytes.byteLength + incoming.byteLength);
      merged.set(this.pendingInputBytes, 0);
      merged.set(incoming, this.pendingInputBytes.byteLength);

      let offset = 0;
      while (offset + AMPHION_FRAME_BYTES <= merged.byteLength) {
        const frame = merged.slice(offset, offset + AMPHION_FRAME_BYTES);
        this.ws.send(frame);
        offset += AMPHION_FRAME_BYTES;
      }
      this.pendingInputBytes = merged.slice(offset);
    } catch (err) {
      log.warn("Failed to send audio frame to AmphionLive", {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  sendText(text: string): void {
    if (this.closed || !this.ready || !this.ws || this.ws.readyState !== WS_OPEN) return;
    try {
      if (this.coordinator) {
        this.pendingUserText = this.pendingUserText ? `${this.pendingUserText}\n${text}` : text;
      } else {
        const at = new Date();
        this.persist("user turn", () => appendUserMessage(this.db, this.conversationId, text, at));
      }
      this.onEvent({ type: "user_text", text });
      this.ws.send(JSON.stringify({ type: "input.text", role: "user", text }));
      this.journal("to_voice", "input.text", { role: "user" }, text);
    } catch (err) {
      log.warn("Failed to send text to AmphionLive", {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  /** The client's speaker has played out the reply whose `audio_end` carried `id`. */
  playbackDrained(id: string): void {
    if (this.closed || !this.ready || !this.ws || this.ws.readyState !== WS_OPEN) return;
    try {
      this.ws.send(JSON.stringify({ type: "playback.drained", id }));
      this.journal("to_voice", "playback.drained", { id });
    } catch (err) {
      log.warn("Failed to send playback.drained to AmphionLive", {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  async setExtendedThinking(_enabled: boolean): Promise<void> {
    if (this.closed) return;
    this.onEvent({
      type: "mode_change_rejected",
      message: "Extended thinking toggles apply to Gemini Live only.",
    });
  }

  async setThinkingLevel(_level: "low" | "medium" | "high"): Promise<void> {
    if (this.closed) return;
    this.onEvent({
      type: "mode_change_rejected",
      message: "Thinking level controls apply to Gemini Live only.",
    });
  }

  close(): Promise<void> {
    if (!this.closed) this.shutDown();
    return this.pendingVoiceWrites ?? Promise.resolve();
  }

  private shutDown(): void {
    // Before the reset below, so the line says what was still open at the end.
    this.journal("state", "session.closed", {
      working: this.working,
      replyOpen: this.replyOpen,
      audioOutsideReply: this.audioOutsideReply,
      inFlight: this.inFlight.size,
    });
    this.closed = true;
    this.ready = false;
    this.working = false;
    this.replyOpen = false;
    this.pendingInputBytes = new Uint8Array(0);
    this.inFlight.clear();
    this.finishInteraction();
    try {
      if (this.ws && this.ws.readyState === WS_OPEN) {
        this.ws.send(JSON.stringify({ type: "session.end" }));
      }
      this.ws?.close();
    } catch {
      // Ignored during teardown
    }
    this.ws = undefined;
  }
}

/**
 * Combines base instructions with the newest conversation turns while staying
 * within AmphionLive's 12,000-character `instructions` limit.
 */
export function buildAmphionInstructions(
  baseInstructions: string,
  historyLines: string[],
  maxChars: number = AMPHION_MAX_INSTRUCTIONS_CHARS,
): string {
  const base = baseInstructions.trim();
  if (base.length >= maxChars) return base.slice(0, maxChars);
  if (historyLines.length === 0) return base;

  const header = "\n\nRecent conversation transcript:\n";
  const remaining = maxChars - base.length - header.length;
  if (remaining <= 0) return base;

  const kept: string[] = [];
  let used = 0;
  for (let i = historyLines.length - 1; i >= 0; i--) {
    const line = historyLines[i]!;
    const cost = line.length + (kept.length > 0 ? 1 : 0);
    if (used + cost > remaining) break;
    kept.unshift(line);
    used += cost;
  }

  return kept.length > 0 ? `${base}${header}${kept.join("\n")}` : base;
}

function parseToolArgs(raw: unknown): Record<string, unknown> {
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    return raw as Record<string, unknown>;
  }
  if (typeof raw === "string") {
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      // Fall through to empty object
    }
  }
  return {};
}

/**
 * Selects the configured live voice session backend (`gemini` by default,
 * or `amphionlive` when `VOICE_PROVIDER=amphionlive`).
 */
export function createLiveVoiceSession(options: AmphionLiveSessionOptions): LiveVoiceSession {
  const config = options.config ?? loadRuntimeConfig();
  if (config.voiceProvider === "gemini") {
    return new GeminiLiveSession({ ...options, config });
  }
  return new AmphionLiveSession({ ...options, config });
}

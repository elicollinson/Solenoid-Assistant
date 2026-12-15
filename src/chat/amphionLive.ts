import type { ExternalTurnToolCall } from "@elicollinson/solenoid-engine";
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
import { TOOL_GROUP_CATALOG, buildToolGroups, type ToolGroupContext } from "../tools/groups";
import { ToolBelt, loaderName } from "../core/toolGroups";
import { chatSystemPrompt } from "../prompts";
import { today } from "../agents/chat";
import { appendAgentMessage, appendUserMessage, markConversationVoiceInvoked } from "../db/mutations/chat";
import { displayArg, displayDuration, displayName, summarize } from "./turn";
import { log } from "../core/logger";
import type { SessionCoordinator } from "./coordinator";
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
/** Reserved contract tool names in AmphionLive's `frontend_contract.json`. */
const AMPHION_RESERVED_TOOL_NAMES = new Set(["delegate", "memory"]);

export type LiveVoiceEvent = GeminiLiveEvent;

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

export interface AmphionLiveSessionOptions extends GeminiLiveSessionOptions {
  createWebSocket?: (url: string) => AmphionWebSocketLike;
}

interface PendingCall {
  cancelled: boolean;
  abort: AbortController;
}

interface ExecutableTool {
  name: string;
  kind: "read" | "write";
  group?: string;
  isLoader?: boolean;
  description: string;
  execute: (args: unknown) => Promise<unknown>;
}

interface AmphionToolDeclaration {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

const VOICE_APPROVAL_NOTE =
  "This is a spoken conversation. A tool that changes something does not run when you call it: " +
  "the user is shown an approval on their screen and the call returns only once they answer there. " +
  "When you call one, tell them you have asked and that it is waiting on their screen. " +
  "Never say a change was made until the tool has returned without an error; if it was declined or " +
  "nobody answered, say that nothing was changed. For anything on the public web use the tavily tools.";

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
 * server (`/ws/amphionlive`):
 *   - JSON `session.start` -> `session.ready`
 *   - Upstream: raw binary 16 kHz mono PCM16, 80 ms / 2,560-byte frames
 *   - Downstream: JSON events (`reply.started`, `reply.text`, `tool_call`,
 *     `yield`, `reply.done`) + raw binary 48 kHz mono PCM16 (`dots` talker)
 */
export class AmphionLiveSession implements LiveVoiceSession {
  private readonly db: Db;
  private readonly conversationId: string;
  private readonly config: RuntimeConfig;
  private readonly coordinator?: SessionCoordinator;
  private readonly onEvent: (event: LiveVoiceEvent) => void;
  private readonly createWebSocket: (url: string) => AmphionWebSocketLike;
  private ws?: AmphionWebSocketLike;
  private closed = false;
  private ready = false;
  private working = false;
  private negotiatedOutputSampleRate?: number;
  private pendingInputBytes: Uint8Array = new Uint8Array(0);
  private readonly toolsByName = new Map<string, ExecutableTool>();
  private readonly declarations: AmphionToolDeclaration[] = [];
  private currentUserText = "";
  private pendingUserText = "";
  private currentTurnText = "";
  private currentTurnCalls: Array<{ name: string }> = [];
  private currentTurnToolCalls: ExternalTurnToolCall[] = [];
  private openedGroups = new Set<string>();
  private readonly pendingCalls = new Map<string, PendingCall>();
  private pendingVoiceWrites: Promise<void> | null = null;
  private callCounter = 0;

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

    this.initTools();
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

  private initTools(): void {
    const context: ToolGroupContext = { db: this.db };
    const groups = buildToolGroups(context, Object.keys(TOOL_GROUP_CATALOG), { trust: "full" });
    const belt = new ToolBelt(groups);
    const seen = new Set<string>();

    const registerDeclaration = (name: string, description: string, parameters: Record<string, unknown>) => {
      if (AMPHION_RESERVED_TOOL_NAMES.has(name) || seen.has(name)) return;
      seen.add(name);
      this.declarations.push({ name, description, parameters });
    };

    for (const group of groups) {
      const loader = loaderName(group.name);
      this.toolsByName.set(loader, {
        name: loader,
        kind: "read",
        group: group.name,
        isLoader: true,
        description: group.summary,
        execute: async () => belt.briefingFor(group.name),
      });

      registerDeclaration(
        loader,
        `Load schema, tools and instructions for the ${group.name} group: ${group.summary}`,
        { type: "object", properties: {} },
      );

      for (const tool of group.tools) {
        const func = tool.definition.function;
        this.toolsByName.set(func.name, {
          name: func.name,
          kind: tool.kind,
          group: group.name,
          description: func.description ?? func.name,
          execute: async (args: unknown) => tool.execute(args as never),
        });

        registerDeclaration(
          func.name,
          func.description ?? func.name,
          (func.parameters as Record<string, unknown> | undefined) ?? { type: "object", properties: {} },
        );
      }
    }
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

    const baseInstructions = `${chatSystemPrompt()}\n\n${VOICE_APPROVAL_NOTE}\n\n${today()}`;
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
          toolCount: this.declarations.length,
          instructionsChars: instructions.length,
        });
        try {
          // `server.py` requires `mode: "delegation"` to render a tools block,
          // `instructions` (<= 12,000 chars), `prompt_language`, and `session_tools`.
          // `without_tools` removes AmphionLive's built-in `delegate`/`memory` tools.
          ws.send(
            JSON.stringify({
              type: "session.start",
              mode: "delegation",
              prompt_language: lang,
              voice,
              instructions,
              base_prompt: false,
              session_tools: this.declarations,
              without_tools: ["delegate", "memory"],
              show_prompt: true,
            }),
          );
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
            log.info("AmphionLive session ready", {
              conversationId: this.conversationId,
              mode: typeof parsed.mode === "string" ? parsed.mode : "delegation",
              model: serverModel,
              outputSampleRate: this.outputSampleRate,
              loadedTools,
            });
            this.onEvent({
              type: "ready",
              model: serverModel,
              conversationId: this.conversationId,
              thinking: false,
              thinkingLevel: this.config.gemini.thinkingLevel,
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
          if (!this.working) {
            this.working = true;
            this.onEvent({ type: "interaction_status", working: true });
          }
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
      this.flushUserTranscript();
      this.working = true;
      this.onEvent({ type: "interaction_status", working: true });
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
        if (!this.working) {
          this.working = true;
          this.onEvent({ type: "interaction_status", working: true });
        }
        this.currentTurnText += chunk;
        this.onEvent({ type: "text", text: chunk });
      }
      return;
    }

    if (type === "user.text" || type === "user_text" || type === "input.text") {
      const text = typeof msg.text === "string" ? msg.text : "";
      if (text) {
        this.currentUserText += text;
        if (msg.final !== false) this.flushUserTranscript();
      }
      return;
    }

    if (type === "tool_call") {
      const name = typeof msg.name === "string" ? msg.name : "";
      if (!name) return;
      const id =
        typeof msg.id === "string" && msg.id
          ? msg.id
          : typeof msg.call_id === "string" && msg.call_id
            ? msg.call_id
            : `amphion_call_${++this.callCounter}`;
      if (this.pendingCalls.has(id)) return;
      const args = parseToolArgs(msg.args ?? msg.arguments);
      const pending: PendingCall = { cancelled: false, abort: new AbortController() };
      this.pendingCalls.set(id, pending);
      this.working = true;
      this.onEvent({ type: "interaction_status", working: true });
      void this.executeCall(id, name, args, pending);
      return;
    }

    if (type === "yield") {
      // User barged in: tell the client to immediately clear queued playback audio.
      this.onEvent({ type: "interrupted" });
      return;
    }

    if (type === "reply.done") {
      this.onEvent({ type: "audio_turn_complete" });
      if (this.pendingCalls.size === 0) {
        this.working = false;
        this.onEvent({ type: "interaction_status", working: false });
        this.finishInteraction();
      }
      if (this.pendingVoiceWrites) await this.pendingVoiceWrites;
      return;
    }

    if (type === "error") {
      const message = typeof msg.message === "string" ? msg.message : "AmphionLive error";
      log.warn("AmphionLive server error event", { conversationId: this.conversationId, message });
      this.onEvent({ type: "error", message });
    }
  }

  private async executeCall(
    id: string,
    name: string,
    args: unknown,
    pending: PendingCall,
  ): Promise<void> {
    const tool = this.toolsByName.get(name);
    const kind = tool?.kind ?? "read";
    const shown = !tool?.isLoader;
    let ranAt = performance.now();
    let result: unknown;
    let ok = true;

    try {
      if (tool?.isLoader && tool.group) {
        this.openedGroups.add(tool.group);
        this.onEvent({ type: "opened", group: tool.group });
        this.coordinator?.voiceOpened(this.conversationId, tool.group);
      }
      if (shown) this.coordinator?.voiceToolStart(this.conversationId, { id, name, kind, args });

      try {
        if (!tool) {
          result = { error: `Tool "${name}" is not registered` };
          ok = false;
        } else if (tool.kind === "write") {
          const run = await this.runWrite(tool, id, args, pending);
          ({ result, ok, ranAt } = run);
        } else {
          ranAt = performance.now();
          result = await this.inChat(() => tool.execute(args));
        }
      } catch (err) {
        ok = false;
        result = { error: err instanceof Error ? err.message : String(err) };
      }

      const durationMs = Math.round(performance.now() - ranAt);
      const record: ExternalTurnToolCall | null = shown
        ? {
            id,
            name,
            args,
            output: typeof result === "string" ? result : JSON.stringify(result),
            ok,
            durationMs,
            kind,
          }
        : null;

      if (record) {
        this.coordinator?.voiceToolEnd(this.conversationId, {
          id,
          name,
          kind,
          args,
          duration: displayDuration(durationMs),
          ok,
        });
      }

      if (this.closed) {
        if (record) this.appendLateCall(record);
        return;
      }

      if (record) {
        this.currentTurnCalls.push({ name });
        if (this.coordinator) this.currentTurnToolCalls.push(record);
        this.onEvent({
          type: "tool",
          name: displayName(name),
          kind,
          arg: displayArg(args),
          duration: displayDuration(durationMs),
          ok,
        });
      }

      if (pending.cancelled) return;
      if (this.ws && this.ws.readyState === WS_OPEN) {
        // `server.py` ingests tool responses via `input.text` with `role: "tool"`.
        // Prefixing with "result done" / "result failed" triggers `thinker.py`'s
        // immediate spoken reply wake-up (`result_wait_frames = 0`).
        const serialized = typeof result === "string" ? result : JSON.stringify(result);
        const prefix = ok ? "result done" : "result failed";
        this.ws.send(
          JSON.stringify({
            type: "input.text",
            role: "tool",
            text: `${prefix} ${name}: ${serialized}`,
          }),
        );
      }
    } catch (err) {
      log.warn("Failed to send tool result to AmphionLive", {
        tool: name,
        error: err instanceof Error ? err.message : String(err),
      });
      if (!this.closed) this.onEvent({ type: "error", message: `Failed to return tool result: ${name}` });
    } finally {
      if (this.pendingCalls.get(id) === pending) this.pendingCalls.delete(id);
    }
  }

  private inChat<T>(fn: () => Promise<T>): Promise<T> {
    return this.coordinator ? this.coordinator.runInVoiceTurn(this.conversationId, fn) : fn();
  }

  private async runWrite(
    tool: ExecutableTool,
    id: string,
    args: unknown,
    pending: PendingCall,
  ): Promise<{ result: unknown; ok: boolean; ranAt: number }> {
    const refused = (error: string) => ({ result: { error }, ok: false, ranAt: performance.now() });
    if (!this.coordinator) {
      return refused("This change needs an approval on screen, which this voice session cannot ask for. Nothing was written.");
    }
    const asked = await this.coordinator.requestVoiceApproval(this.conversationId, {
      toolCallId: id,
      tool: tool.name,
      args,
      description: tool.description,
      ...(tool.group ? { group: tool.group } : {}),
      signal: pending.abort.signal,
    });
    if (asked.outcome === "declined") return refused("The user declined this on their screen. Nothing was written.");
    if (asked.outcome !== "approved") return refused("Nobody approved this on screen. Nothing was written.");

    const ranAt = performance.now();
    const settle = async (ok: boolean, error?: string) => {
      if (!asked.decisionId) return;
      await this.coordinator!.recordVoiceExecution(asked.decisionId, tool.name, {
        ok,
        ...(error ? { error } : {}),
        durationMs: Math.round(performance.now() - ranAt),
      });
    };
    try {
      const result = await this.inChat(() => tool.execute(args));
      await settle(true);
      return { result, ok: true, ranAt };
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      await settle(false, error);
      return { result: { error }, ok: false, ranAt };
    }
  }

  private appendLateCall(record: ExternalTurnToolCall): void {
    if (!this.coordinator) return;
    void this.coordinator
      .appendVoiceTurn(this.conversationId, {
        toolCalls: [record],
        source: "voice",
        model: this.modelName,
        screened: false,
        timestamp: new Date().toISOString(),
      })
      .catch((err) => {
        log.warn("Failed to persist an AmphionLive tool call that finished after the session closed", {
          conversationId: this.conversationId,
          error: err instanceof Error ? err.message : String(err),
        });
      });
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
    const toolSummary = summarize(this.currentTurnCalls);
    const note = this.openedGroups.size ? `opened ${[...this.openedGroups].join(", ")}` : null;
    const hasAssistantContent = Boolean(body || this.currentTurnCalls.length || this.openedGroups.size);

    if (this.coordinator) {
      if (!userText && !hasAssistantContent) {
        this.coordinator.endVoiceTurn(this.conversationId);
        return;
      }
      const toolCalls = this.currentTurnToolCalls.length ? [...this.currentTurnToolCalls] : undefined;
      const model = this.modelName;
      const assistantText = hasAssistantContent ? body || "(Voice response)" : undefined;
      const coordinator = this.coordinator;
      const timestamp = new Date().toISOString();
      this.persist("turn via coordinator", () =>
        coordinator.appendVoiceTurn(this.conversationId, {
          ...(userText ? { userText } : {}),
          ...(assistantText ? { assistantText } : {}),
          ...(toolCalls ? { toolCalls } : {}),
          source: "voice",
          model,
          screened: false,
          timestamp,
        }),
      );
      if (hasAssistantContent) {
        this.persist("turn event", async () => this.onEvent({ type: "turn_complete", agentText: body, toolSummary }));
      }
      this.pendingUserText = "";
      this.currentTurnText = "";
      this.currentTurnCalls = [];
      this.currentTurnToolCalls = [];
      this.openedGroups.clear();
      return;
    }

    if (!hasAssistantContent) return;
    const at = new Date();
    this.persist("turn", () =>
      appendAgentMessage(this.db, this.conversationId, body || "(Voice response)", { toolSummary, note }, at),
    );
    this.onEvent({ type: "turn_complete", agentText: body, toolSummary });
    this.currentTurnText = "";
    this.currentTurnCalls = [];
    this.openedGroups.clear();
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
      if (incoming.byteLength === 0) return;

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
    } catch (err) {
      log.warn("Failed to send text to AmphionLive", {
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
    this.closed = true;
    this.ready = false;
    this.working = false;
    this.pendingInputBytes = new Uint8Array(0);
    for (const pending of this.pendingCalls.values()) {
      pending.cancelled = true;
      pending.abort.abort();
    }
    this.pendingCalls.clear();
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
 * Selects the configured live voice session backend (`amphionlive` by default,
 * or `gemini` when `VOICE_PROVIDER=gemini`).
 */
export function createLiveVoiceSession(options: AmphionLiveSessionOptions): LiveVoiceSession {
  const config = options.config ?? loadRuntimeConfig();
  if (config.voiceProvider === "gemini") {
    return new GeminiLiveSession({ ...options, config });
  }
  return new AmphionLiveSession({ ...options, config });
}

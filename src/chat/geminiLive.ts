import {
  GoogleGenAI,
  Modality,
  MediaResolution,
  Behavior,
  InteractionStatus,
  ThinkingLevel,
  type FunctionCall,
  type LiveConnectConfig,
  type FunctionDeclaration,
  type LiveServerMessage,
  type Session,
} from "@google/genai";
import type { ExternalTurnToolCall } from "@elicollinson/solenoid-engine";
import { DEFAULT_LIVE_MODEL, loadRuntimeConfig, type RuntimeConfig } from "../core/config";
import type { Db } from "../db";
import { loadChat } from "../db/queries/chat";
import { TOOL_GROUP_CATALOG, buildToolGroups, type ToolGroupContext } from "../tools/groups";
import { ToolBelt, loaderName } from "../core/toolGroups";
import { chatSystemPrompt } from "../prompts";
import { today } from "../agents/chat";
import { appendAgentMessage, appendUserMessage, markConversationVoiceInvoked } from "../db/mutations/chat";
import { displayArg, displayDuration, displayName, summarize } from "./turn";
import { log, type LogAttributes } from "../core/logger";
import type { SessionCoordinator } from "./coordinator";

export interface WavConversionOptions {
  numChannels: number;
  sampleRate: number;
  bitsPerSample: number;
}

export function parseMimeType(mimeType: string): WavConversionOptions {
  const [fileType, ...params] = mimeType.split(";").map((s) => s.trim());
  const [, format] = (fileType ?? "").split("/");

  const options: WavConversionOptions = {
    numChannels: 1,
    sampleRate: 24000,
    bitsPerSample: 16,
  };

  if (format && format.startsWith("L")) {
    const bits = parseInt(format.slice(1), 10);
    if (!isNaN(bits)) {
      options.bitsPerSample = bits;
    }
  }

  for (const param of params) {
    const [key, value] = param.split("=").map((s) => s.trim());
    if (key === "rate" && value) {
      const rate = parseInt(value, 10);
      if (!isNaN(rate)) {
        options.sampleRate = rate;
      }
    }
  }

  return options;
}

export function createWavHeader(dataLength: number, options: WavConversionOptions): Buffer {
  const { numChannels, sampleRate, bitsPerSample } = options;
  const byteRate = (sampleRate * numChannels * bitsPerSample) / 8;
  const blockAlign = (numChannels * bitsPerSample) / 8;
  const buffer = Buffer.alloc(44);

  buffer.write("RIFF", 0);
  buffer.writeUInt32LE(36 + dataLength, 4);
  buffer.write("WAVE", 8);
  buffer.write("fmt ", 12);
  buffer.writeUInt32LE(16, 16);
  buffer.writeUInt16LE(1, 20); // PCM
  buffer.writeUInt16LE(numChannels, 22);
  buffer.writeUInt32LE(sampleRate, 24);
  buffer.writeUInt32LE(byteRate, 28);
  buffer.writeUInt16LE(blockAlign, 32);
  buffer.writeUInt16LE(bitsPerSample, 34);
  buffer.write("data", 36);
  buffer.writeUInt32LE(dataLength, 40);

  return buffer;
}

export function convertToWav(rawData: string[], mimeType: string): Buffer {
  const options = parseMimeType(mimeType);
  const buffers = rawData.map((data) => Buffer.from(data, "base64"));
  const totalLength = buffers.reduce((acc, b) => acc + b.length, 0);
  const header = createWavHeader(totalLength, options);
  return Buffer.concat([header, ...buffers]);
}

/**
 * The message on every line of a voice session's journal. Fixed, because the
 * log monitor groups lines by message text: what happened goes in the fields.
 * One session, in order: `voice.journal` with `conversationId`, sorted by `seq`.
 */
export const VOICE_JOURNAL_MESSAGE = "voice.journal";
/** How much of any spoken or sent text a journal line keeps; `textChars` is the full length. */
export const JOURNAL_TEXT_CHARS = 300;

export type GeminiLiveEvent =
  | { type: "ready"; model: string; conversationId: string; thinking: boolean; thinkingLevel: "low" | "medium" | "high" }
  | { type: "reconnecting" }
  | { type: "mode_change_rejected"; message: string }
  | { type: "audio"; data: string; mimeType: string }
  | { type: "text"; text: string }
  | { type: "user_text"; text: string }
  | {
      type: "tool";
      name: string;
      kind: "read" | "write";
      arg: string | null;
      duration: string;
      ok: boolean;
    }
  | { type: "opened"; group: string }
  | { type: "interrupted" }
  | { type: "audio_turn_complete" }
  | { type: "interaction_status"; working: boolean }
  | { type: "turn_complete"; agentText: string; toolSummary: string | null }
  | { type: "error"; message: string }
  | { type: "close"; reason?: string };

/**
 * A tool one voice session offers on top of the catalog: a smart speaker's
 * `end_conversation`, Home Assistant controls. It runs without an approval.
 */
export interface VoiceSessionTool {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  execute: (args: Record<string, unknown>) => Promise<unknown>;
}

export interface GeminiLiveSessionOptions {
  db: Db;
  conversationId: string;
  config?: RuntimeConfig;
  coordinator?: SessionCoordinator;
  onEvent: (event: GeminiLiveEvent) => void;
  /** Tools for this session only, beside the catalog's. */
  sessionTools?: VoiceSessionTool[];
  /** Said to the voice model only, after the standard prompt: where it is speaking, how a session ends. */
  voiceNote?: string;
}

/** A call Gemini is waiting on. `abort` releases an approval it is held at. */
interface PendingCall {
  cancelled: boolean;
  abort: AbortController;
}

/**
 * Said to the voice model only. A write stops at a bubble on the screen, and a
 * model that does not know that either goes quiet or says the thing is done.
 */
const VOICE_APPROVAL_NOTE =
  "This is a spoken conversation. A tool that changes something does not run when you call it: " +
  "the user is shown an approval on their screen and the call returns only once they answer there. " +
  "When you call one, tell them you have asked and that it is waiting on their screen. " +
  "Never say a change was made until the tool has returned without an error; if it was declined or " +
  "nobody answered, say that nothing was changed. For anything on the public web use the tavily tools.";

interface ExecutableTool {
  name: string;
  kind: "read" | "write";
  group?: string;
  isLoader?: boolean;
  /** What the tool says it does: the approval bubble is written from it. */
  description: string;
  execute: (args: unknown) => Promise<unknown>;
}

const ALLOWED_GEMINI_SCHEMA_KEYS = new Set([
  "default",
  "description",
  "enum",
  "example",
  "format",
  "items",
  "maxItems",
  "maxLength",
  "maxProperties",
  "maximum",
  "minItems",
  "minLength",
  "minProperties",
  "minimum",
  "nullable",
  "pattern",
  "properties",
  "propertyOrdering",
  "required",
  "title",
  "type",
]);

/**
 * Strips unsupported JSON Schema keywords (e.g. $schema, additionalProperties, exclusiveMinimum),
 * flattens anyOf unions, and normalizes schemas into the Gemini FunctionDeclaration Schema format.
 */
export function sanitizeGeminiSchema(schema: unknown): unknown {
  if (!schema || typeof schema !== "object") return schema;
  if (Array.isArray(schema)) {
    return schema.map(sanitizeGeminiSchema);
  }

  const raw = schema as Record<string, unknown>;

  // 1. Flatten anyOf into a single schema
  if (Array.isArray(raw.anyOf)) {
    let isNullable = raw.nullable === true;
    const nonNullBranches: Array<Record<string, unknown>> = [];

    for (const branch of raw.anyOf) {
      if (branch && typeof branch === "object") {
        const b = branch as Record<string, unknown>;
        if (b.type === "null") {
          isNullable = true;
        } else {
          nonNullBranches.push(b);
        }
      }
    }

    if (nonNullBranches.length > 0) {
      const primary = nonNullBranches[0]!;
      const merged = { ...raw, ...primary };
      delete merged.anyOf;
      if (isNullable) merged.nullable = true;
      return sanitizeGeminiSchema(merged);
    }
  }

  const clean: Record<string, unknown> = {};

  // Convert exclusiveMinimum / exclusiveMaximum to standard minimum / maximum
  let minimum = typeof raw.minimum === "number" ? raw.minimum : undefined;
  if (typeof raw.exclusiveMinimum === "number") {
    if (raw.type === "integer" || raw.type === "INTEGER") {
      minimum = raw.exclusiveMinimum + 1;
    } else {
      minimum = raw.exclusiveMinimum;
    }
  }

  let maximum = typeof raw.maximum === "number" ? raw.maximum : undefined;
  if (typeof raw.exclusiveMaximum === "number") {
    if (raw.type === "integer" || raw.type === "INTEGER") {
      maximum = raw.exclusiveMaximum - 1;
    } else {
      maximum = raw.exclusiveMaximum;
    }
  }

  // Convert const: "val" to enum: ["val"] (only if non-empty string)
  let enumVals = Array.isArray(raw.enum) ? raw.enum : undefined;
  if (raw.const !== undefined && raw.const !== "" && raw.const !== null && !enumVals) {
    enumVals = [String(raw.const)];
  }

  // Filter out empty strings, whitespace-only strings, and nulls from enum
  if (enumVals) {
    enumVals = enumVals.map(String).filter((v) => v.trim().length > 0);
    if (enumVals.length === 0) enumVals = undefined;
  }

  for (const [key, value] of Object.entries(raw)) {
    if (
      key === "$schema" ||
      key === "additionalProperties" ||
      key === "exclusiveMinimum" ||
      key === "exclusiveMaximum" ||
      key === "const" ||
      key === "anyOf"
    ) {
      continue;
    }

    if (!ALLOWED_GEMINI_SCHEMA_KEYS.has(key)) {
      continue;
    }

    if (key === "properties" && value && typeof value === "object" && !Array.isArray(value)) {
      const cleanProps: Record<string, unknown> = {};
      for (const [propName, propSchema] of Object.entries(value as Record<string, unknown>)) {
        cleanProps[propName] = sanitizeGeminiSchema(propSchema);
      }
      clean.properties = cleanProps;
    } else if (key === "items") {
      clean.items = sanitizeGeminiSchema(value);
    } else {
      clean[key] = value;
    }
  }

  if (minimum !== undefined) clean.minimum = minimum;
  if (maximum !== undefined) clean.maximum = maximum;
  if (enumVals !== undefined) clean.enum = enumVals;

  if (typeof clean.type === "string") {
    clean.type = clean.type.toUpperCase();
  }

  // If format is date-time, remove lengthy ECMAScript regex patterns
  if (clean.format === "date-time") {
    delete clean.pattern;
  }

  return clean;
}

export class GeminiLiveSession {
  private readonly db: Db;
  private readonly conversationId: string;
  private readonly config: RuntimeConfig;
  private readonly coordinator?: SessionCoordinator;
  private readonly onEvent: (event: GeminiLiveEvent) => void;
  private readonly sessionTools: VoiceSessionTool[];
  private readonly voiceNote?: string;
  private session?: Session;
  private closed = false;
  private connectionGeneration = 0;
  private connecting = false;
  private currentUserText = "";
  private pendingUserText = "";
  private readonly toolsByName = new Map<string, ExecutableTool>();
  private readonly declarations: FunctionDeclaration[] = [];
  private currentTurnText = "";
  private currentTurnCalls: Array<{ name: string }> = [];
  private currentTurnToolCalls: ExternalTurnToolCall[] = [];
  private openedGroups = new Set<string>();
  private readonly pendingCalls = new Map<string, PendingCall>();
  private journalSeq = 0;
  private serverStatus = InteractionStatus.IDLE;
  private pendingVoiceWrites: Promise<void> | null = null;
  /** Thinking mode: gemini-4-live is a single endpoint, so thinking is session
   *  state (thinkingConfig + NON_BLOCKING tools) rather than a model variant. */
  private extendedThinking: boolean;

  constructor(options: GeminiLiveSessionOptions) {
    this.db = options.db;
    this.conversationId = options.conversationId;
    const config = options.config ?? loadRuntimeConfig();
    this.config = { ...config, gemini: { ...config.gemini } };
    this.coordinator = options.coordinator;
    this.onEvent = (event) => {
      this.journalEvent(event);
      options.onEvent(event);
    };
    this.sessionTools = options.sessionTools ?? [];
    this.voiceNote = options.voiceNote;
    // A legacy standard-3.8 override predates thinking on a single model: that
    // endpoint rejects thinkingConfig, so keep the old thinking-off + BLOCKING
    // semantics for it instead of failing every connect.
    this.extendedThinking = !this.config.gemini.liveModel.endsWith("gemini-3.8-live");

    this.initTools();
  }

  private initTools(): void {
    const context: ToolGroupContext = { db: this.db };
    const groups = buildToolGroups(context, Object.keys(TOOL_GROUP_CATALOG), { trust: "full" });
    const belt = new ToolBelt(groups);

    // 1. Group loaders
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

      this.declarations.push({
        name: loader,
        behavior: this.extendedThinking ? Behavior.NON_BLOCKING : Behavior.BLOCKING,
        description: `Load schema, tools and instructions for the ${group.name} group: ${group.summary}`,
        parameters: {
          type: "OBJECT",
          properties: {},
        } as unknown as FunctionDeclaration["parameters"],
      });

      // 2. Member tools in this group
      for (const tool of group.tools) {
        const func = tool.definition.function;
        this.toolsByName.set(func.name, {
          name: func.name,
          kind: tool.kind,
          group: group.name,
          description: func.description ?? func.name,
          execute: async (args: unknown) => tool.execute(args as never),
        });

        this.declarations.push({
          name: func.name,
          behavior: this.extendedThinking ? Behavior.NON_BLOCKING : Behavior.BLOCKING,
          description: func.description,
          parameters: sanitizeGeminiSchema(func.parameters) as unknown as FunctionDeclaration["parameters"],
        });
      }
    }

    // 3. This session's own tools. A catalog tool keeps its name.
    for (const tool of this.sessionTools) {
      if (this.toolsByName.has(tool.name)) continue;
      this.toolsByName.set(tool.name, {
        name: tool.name,
        kind: "read",
        description: tool.description,
        execute: async (args: unknown) =>
          tool.execute(args && typeof args === "object" ? (args as Record<string, unknown>) : {}),
      });
      this.declarations.push({
        name: tool.name,
        behavior: this.extendedThinking ? Behavior.NON_BLOCKING : Behavior.BLOCKING,
        description: tool.description,
        parameters: sanitizeGeminiSchema(tool.parameters) as unknown as FunctionDeclaration["parameters"],
      });
    }
  }

  async start(): Promise<void> {
    if (this.closed) return;
    this.connecting = true;
    const generation = ++this.connectionGeneration;
    const current = () => !this.closed && generation === this.connectionGeneration;
    const apiKey = this.config.gemini.apiKey ?? process.env.GEMINI_API_KEY;
    if (!apiKey) {
      throw new Error("GEMINI_API_KEY is not set in environment or config");
    }

    const baseUrl = this.config.gemini.baseUrl;
    const ai = new GoogleGenAI({ apiKey, ...(baseUrl ? { httpOptions: { baseUrl } } : {}) });
    const model = this.config.gemini.liveModel || DEFAULT_LIVE_MODEL;

    const datedPrompt = [chatSystemPrompt(), VOICE_APPROVAL_NOTE, this.voiceNote, today()]
      .filter(Boolean)
      .join("\n\n");

    // Mark conversation as voice-invoked in the DB
    await markConversationVoiceInvoked(this.db, this.conversationId, model);

    const liveConfig: LiveConnectConfig = {
      responseModalities: [Modality.AUDIO],
      mediaResolution: MediaResolution.MEDIA_RESOLUTION_MEDIUM,
      // Fast default mode omits thinkingConfig; thinking mode requires low/medium/high.
      ...(this.extendedThinking ? {
        thinkingConfig: { thinkingLevel: ThinkingLevel[this.config.gemini.thinkingLevel.toUpperCase() as "LOW" | "MEDIUM" | "HIGH"] },
      } : {}),
      inputAudioTranscription: {},
      outputAudioTranscription: {},
      speechConfig: {
        voiceConfig: {
          prebuiltVoiceConfig: {
            voiceName: this.config.gemini.voice || "Sulafat",
          },
        },
      },
      contextWindowCompression: {
        triggerTokens: "104857",
        slidingWindow: { targetTokens: "52428" },
      },
      systemInstruction: {
        parts: [{ text: datedPrompt }],
      },
      // Thinking mode only accepts NON_BLOCKING tools and no scheduling options.
      // No built-in googleSearch: it runs inside Google and never comes back as
      // a call, so a search was invisible on screen and in the transcript. Web
      // search is the tavily group, like typed chat.
      tools: [{ functionDeclarations: this.declarations }],
    };

    // A replacement model receives the recent transcript before the mic resumes.
    const history = (await loadChat(this.db, this.conversationId)).turns.slice(-24).map((turn) => ({
      role: turn.by === "user" ? "user" : "model",
      parts: [{ text: [turn.body, turn.toolSummary].filter(Boolean).join("\n").slice(-4000) }],
    }));
    let setupAccepted = false;
    let connected: Session | undefined;
    let initialized = false;
    const ready = () => {
      if (!current() || !setupAccepted || !connected || initialized) return;
      initialized = true;
      if (history.length) connected.sendClientContent({ turns: history, turnComplete: false });
      this.connecting = false;
      this.emitReady(model);
    };
    try {
      connected = await ai.live.connect({
        model,
        callbacks: {
          onopen: () => {
            if (current()) log.info("Gemini Live connection opened", { conversationId: this.conversationId });
          },
          onmessage: async (message: LiveServerMessage) => {
            if (!current()) return;
            if (message.setupComplete) {
              setupAccepted = true;
              ready();
            }
            await this.handleMessage(message);
          },
          onerror: (e: ErrorEvent) => {
            if (!current()) return;
            log.warn("Gemini Live connection error", { error: e.message });
            this.onEvent({ type: "error", message: e.message });
          },
          onclose: (e: CloseEvent) => {
            if (!current()) return;
            void this.close();
            log.info("Gemini Live connection closed", { reason: e.reason });
            this.onEvent({ type: "close", reason: e.reason });
          },
        },
        config: liveConfig,
      });
      if (!current()) { connected.close(); return; }
      this.session = connected;
      ready();
    } catch (err) {
      if (!current()) return;
      this.connecting = false;
      const msg = err instanceof Error ? err.message : String(err);
      log.error("Failed to connect to Gemini Live", { error: msg });
      this.onEvent({ type: "error", message: msg });
      throw err;
    }
  }

  async setExtendedThinking(enabled: boolean): Promise<void> {
    if (this.closed) return;
    if (this.busyForModeChange()) {
      this.onEvent({ type: "mode_change_rejected", message: "Wait for the current response to finish before changing thinking mode." });
      return;
    }
    if (enabled === this.extendedThinking) {
      this.emitReady();
      return;
    }
    this.extendedThinking = enabled;
    await this.reconnectForModeChange();
  }

  /** Picks the thinking depth and turns thinking on at that level. */
  async setThinkingLevel(level: "low" | "medium" | "high"): Promise<void> {
    if (this.closed) return;
    if (this.busyForModeChange()) {
      this.onEvent({ type: "mode_change_rejected", message: "Wait for the current response to finish before changing thinking mode." });
      return;
    }
    if (this.extendedThinking && level === this.config.gemini.thinkingLevel) {
      this.emitReady();
      return;
    }
    this.config.gemini.thinkingLevel = level;
    this.extendedThinking = true;
    await this.reconnectForModeChange();
  }

  private busyForModeChange(): boolean {
    return this.connecting || this.pendingCalls.size > 0 || this.serverStatus !== InteractionStatus.IDLE || this.currentUserText !== "";
  }

  private emitReady(model?: string): void {
    this.onEvent({
      type: "ready",
      model: model ?? this.config.gemini.liveModel ?? DEFAULT_LIVE_MODEL,
      conversationId: this.conversationId,
      thinking: this.extendedThinking,
      thinkingLevel: this.config.gemini.thinkingLevel,
    });
  }

  private async reconnectForModeChange(): Promise<void> {
    this.onEvent({ type: "reconnecting" });
    this.connectionGeneration++; // Ignore close/audio events from the old session.
    const previous = this.session;
    this.session = undefined;
    this.finishInteraction();
    previous?.close();
    if (this.pendingVoiceWrites) await this.pendingVoiceWrites;
    this.toolsByName.clear();
    this.declarations.length = 0;
    this.initTools();
    await this.start();
  }

  /**
   * Queue a transcript write behind the ones before it. The callers are
   * synchronous (a socket callback, close()), the database is not, and a
   * user's words must land before the answer to them. A failed write is
   * logged and never rejects the queue.
   */
  private persist(what: string, write: () => Promise<unknown>): void {
    const next: Promise<void> = (this.pendingVoiceWrites ?? Promise.resolve())
      .then(write)
      .then(
        () => {},
        (err) => {
          log.warn(`Failed to persist Gemini Live ${what}`, {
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

  private async handleMessage(message: LiveServerMessage): Promise<void> {
    if (this.closed) return;
    for (const id of message.toolCallCancellation?.ids ?? []) {
      const pending = this.pendingCalls.get(id);
      if (pending) {
        pending.cancelled = true;
        pending.abort.abort();
        this.pendingCalls.delete(id);
      }
    }
    // Start tools independently so this message's audio and future server events
    // are processed immediately, even while an external request is pending.
    for (const call of message.toolCall?.functionCalls ?? []) {
      if (!call.id || !call.name || !this.session || this.pendingCalls.has(call.id)) continue;
      const pending: PendingCall = { cancelled: false, abort: new AbortController() };
      this.pendingCalls.set(call.id, pending);
      this.serverStatus = InteractionStatus.IN_PROGRESS;
      this.onEvent({ type: "interaction_status", working: true });
      void this.executeCall(call, pending);
    }

    if (message.serverContent?.modelTurn || message.serverContent?.outputTranscription) {
      this.serverStatus = InteractionStatus.IN_PROGRESS;
      this.onEvent({ type: "interaction_status", working: true });
    }

    const input = message.serverContent?.inputTranscription;
    if (input?.text) this.currentUserText += input.text;
    if (input?.finished) this.flushUserTranscript();

    // 2. Server content / Audio / Text
    if (message.serverContent?.modelTurn?.parts) {
      for (const part of message.serverContent.modelTurn.parts) {
        if (part.inlineData?.data) {
          this.onEvent({
            type: "audio",
            data: part.inlineData.data,
            mimeType: part.inlineData.mimeType ?? "audio/pcm;rate=24000",
          });
        }
        // AUDIO sessions use outputTranscription below. modelTurn text can
        // contain thoughts and must not be persisted as the spoken answer.
      }
    }

    const transcript = message.serverContent?.outputTranscription?.text;
    if (transcript) {
      this.currentTurnText += transcript;
      this.onEvent({ type: "text", text: transcript });
    }

    // 3. User interruption signal
    if (message.serverContent?.interrupted) {
      this.onEvent({ type: "interrupted" });
    }

    // A spoken turn can end while the model is still reasoning or awaiting tools.
    // Only IDLE finishes an Extended Thinking interaction. Keep listening after
    // turnComplete, and retain text/tool summaries across intermediate speech.
    const content = message.serverContent;
    if (content?.turnComplete) this.onEvent({ type: "audio_turn_complete" });
    if (content?.interactionStatus) this.serverStatus = content.interactionStatus;
    else if (!this.extendedThinking && content?.turnComplete) this.serverStatus = InteractionStatus.IDLE;

    const idle = this.serverStatus === InteractionStatus.IDLE && this.pendingCalls.size === 0;
    if (content?.interactionStatus || content?.turnComplete || message.toolCallCancellation) {
      this.onEvent({ type: "interaction_status", working: !idle });
      if (idle && (!this.extendedThinking || content?.interactionStatus === InteractionStatus.IDLE)) this.finishInteraction();
      else if (content?.turnComplete && this.currentTurnText && !this.currentTurnText.endsWith("\n")) {
        this.currentTurnText += "\n";
      }
    }
    // What this message finished is on disk before the next one is handled.
    if (this.pendingVoiceWrites) await this.pendingVoiceWrites;
  }

  /**
   * One line for one thing this session did or was told, `seq` in order. Never
   * throws into the session. `text` is cut to 300 characters.
   */
  private journal(event: string, fields: LogAttributes = {}, text?: string): void {
    try {
      log.info(VOICE_JOURNAL_MESSAGE, {
        conversationId: this.conversationId,
        seq: ++this.journalSeq,
        event,
        ...fields,
        ...(text === undefined ? {} : { text: text.slice(0, JOURNAL_TEXT_CHARS), textChars: text.length }),
      });
    } catch {
      // A journal line is never worth a voice session.
    }
  }

  /**
   * Every event the session reports is journaled, sound and partial reply text
   * aside: what the user was heard to say, each finished tool call and reply,
   * each change of state. What a session did can then be read back in order.
   */
  private journalEvent(event: GeminiLiveEvent): void {
    if (event.type === "audio" || event.type === "text") return;
    if (event.type === "user_text") return this.journal("user_text", {}, event.text);
    if (event.type === "turn_complete") {
      return this.journal("turn_complete", { toolSummary: event.toolSummary }, event.agentText);
    }
    const { type, ...fields } = event;
    this.journal(type, fields as LogAttributes);
  }

  private async executeCall(call: FunctionCall, pending: PendingCall): Promise<void> {
    const id = call.id!;
    const name = call.name!;
    const tool = this.toolsByName.get(name);
    const kind = tool?.kind ?? "read";
    const args = call.args ?? {};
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
      // A call that never returns reports no `tool` event: its start is the only trace of it.
      this.journal("tool_start", { name, kind, arg: displayArg(args) });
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
          result = await this.inChat(() => tool.execute(call.args));
        }
      } catch (err) {
        ok = false;
        result = { error: err instanceof Error ? err.message : String(err) };
      }
      const durationMs = Math.round(performance.now() - ranAt);
      const record: ExternalTurnToolCall | null = shown
        ? { id, name, args, output: typeof result === "string" ? result : JSON.stringify(result), ok, durationMs, kind }
        : null;
      if (record) {
        this.coordinator?.voiceToolEnd(this.conversationId, {
          id, name, kind, args, duration: displayDuration(durationMs), ok,
        });
      }
      // The session ended while this ran. Its transcript is already written,
      // so what the call did is appended on its own: a write that happened
      // must not be missing from the record because nobody was listening.
      if (this.closed) {
        if (record) this.appendLateCall(record);
        return;
      }
      // Recorded whether or not Gemini still wants the answer: cancelling a
      // call cannot undo what it did.
      if (record) {
        this.currentTurnCalls.push({ name });
        if (this.coordinator) this.currentTurnToolCalls.push(record);
        this.onEvent({ type: "tool", name: displayName(name), kind,
          arg: displayArg(call.args), duration: displayDuration(durationMs), ok });
      }
      // A stale result must not revive a cancelled interaction.
      if (pending.cancelled) return;
      this.serverStatus = InteractionStatus.IN_PROGRESS;
      this.session?.sendToolResponse({ functionResponses: [{ id, name,
        response: typeof result === "object" && result !== null ? result as Record<string, unknown> : { output: String(result) },
      }] });
    } catch (err) {
      log.warn("Failed to send tool response to Gemini Live", { tool: name, error: err instanceof Error ? err.message : String(err) });
      if (!this.closed) this.onEvent({ type: "error", message: `Failed to return tool result: ${name}` });
    } finally {
      if (this.pendingCalls.get(id) === pending) this.pendingCalls.delete(id);
    }
  }

  /** Run a tool as part of this chat, so tools that require a person on the other end see one. */
  private inChat<T>(fn: () => Promise<T>): Promise<T> {
    return this.coordinator ? this.coordinator.runInVoiceTurn(this.conversationId, fn) : fn();
  }

  /**
   * A write never runs on Gemini's say-so. It waits at an approval bubble in
   * the open chat and runs only on "Go ahead"; anything else is returned to the
   * model as an error that says nothing was written.
   */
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
        ok, ...(error ? { error } : {}), durationMs: Math.round(performance.now() - ranAt),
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
        model: this.config.gemini.liveModel || "models/gemini-3.8-live-extended-thinking",
        screened: false,
        timestamp: new Date().toISOString(),
      })
      .catch((err) => {
        log.warn("Failed to persist a voice tool call that finished after the session closed", {
          conversationId: this.conversationId,
          error: err instanceof Error ? err.message : String(err),
        });
      });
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
      const model = this.config.gemini.liveModel || DEFAULT_LIVE_MODEL;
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
      // Queued behind the write: the screen re-reads the transcript on this event.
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

  sendAudio(base64Pcm: string): void {
    if (this.closed || this.connecting || !this.session) return;
    try {
      this.session.sendRealtimeInput({
        audio: {
          mimeType: "audio/pcm;rate=16000",
          data: base64Pcm,
        },
      });
    } catch (err) {
      log.warn("Failed to send audio chunk to Gemini Live", { error: err instanceof Error ? err.message : String(err) });
    }
  }

  sendText(text: string): void {
    if (this.closed || this.connecting || !this.session) return;
    try {
      if (this.coordinator) {
        this.pendingUserText = this.pendingUserText ? `${this.pendingUserText}\n${text}` : text;
      } else {
        const at = new Date();
        this.persist("user turn", () => appendUserMessage(this.db, this.conversationId, text, at));
      }
      this.onEvent({ type: "user_text", text });
      this.session.sendClientContent({
        turns: [
          {
            role: "user",
            parts: [{ text }],
          },
        ],
        turnComplete: true,
      });
    } catch (err) {
      log.warn("Failed to send text to Gemini Live", { error: err instanceof Error ? err.message : String(err) });
    }
  }

  /**
   * Stop the session. Closing is immediate; the promise resolves once what was
   * already said has been written, and never rejects.
   */
  close(): Promise<void> {
    if (!this.closed) this.shutDown();
    return this.pendingVoiceWrites ?? Promise.resolve();
  }

  private shutDown(): void {
    this.closed = true;
    this.connectionGeneration++;
    for (const pending of this.pendingCalls.values()) {
      pending.cancelled = true;
      pending.abort.abort();
    }
    this.pendingCalls.clear();
    // Stopping voice or losing the socket can happen between spoken turns and
    // IDLE. Preserve what was already said and completed before closing.
    this.finishInteraction();
    try {
      this.session?.close();
    } catch {
      // Ignored
    }
  }

  get isClosed(): boolean {
    return this.closed;
  }
}

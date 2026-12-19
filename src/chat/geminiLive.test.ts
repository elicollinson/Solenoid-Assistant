import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { Behavior, InteractionStatus, ThinkingLevel, Live, LiveServerMessage, type LiveServerContent, type LiveConnectParameters, type Session } from "@google/genai";
import { loadRuntimeConfig } from "../core/config";
import { createTestDb } from "../db/test";
import {
  GeminiLiveSession,
  convertToWav,
  createWavHeader,
  parseMimeType,
  sanitizeGeminiSchema,
  VOICE_JOURNAL_MESSAGE,
  type GeminiLiveEvent,
} from "./geminiLive";
import { log } from "../core/logger";
import type { Db } from "../db";
import { loadChat } from "../db/queries/chat";
import { markConversationVoiceInvoked, startConversation } from "../db/mutations/chat";

let db: Db;
let teardown: () => Promise<void>;
let conversationId: string;

beforeEach(async () => {
  const t = await createTestDb("gemini-live");
  db = t.db;
  teardown = t.teardown;
  conversationId = await startConversation(db);
});

describe("Gemini 4 Live protocol", () => {
  test("connects with high thinking and persists spoken transcripts without model thoughts", async () => {
    let connection!: LiveConnectParameters;
    const events: GeminiLiveEvent[] = [];
    const connect = spyOn(Live.prototype, "connect").mockImplementation(async (params) => {
      connection = params;
      return { close() {} } as Session;
    });
    const session = new GeminiLiveSession({
      db,
      conversationId,
      config: loadRuntimeConfig({ GEMINI_API_KEY: "test-only" }),
      onEvent: (event) => events.push(event),
    });
    try {
      await session.start();
      const receive = (serverContent: LiveServerContent) =>
        connection.callbacks.onmessage(Object.assign(new LiveServerMessage(), { serverContent }));
      expect(connection.model).toBe("models/gemini-4-live");
      expect(connection.config?.thinkingConfig).toEqual({ thinkingLevel: ThinkingLevel.HIGH });
      expect(connection.config?.outputAudioTranscription).toEqual({});
      const tools = connection.config?.tools as Array<{ functionDeclarations?: Array<{ behavior?: Behavior }> }>;
      const declarations = tools.flatMap((tool) => tool.functionDeclarations ?? []);
      expect(declarations.length).toBeGreaterThan(50);
      expect(declarations.every((tool) => tool.behavior === Behavior.NON_BLOCKING)).toBe(true);
      expect((await loadChat(db, conversationId)).model).toBe(connection.model);

      await receive({
        modelTurn: { parts: [
          { text: "Internal reasoning", thought: true },
          { text: "Duplicate model text" },
          { inlineData: { data: "AAAA", mimeType: "audio/pcm;rate=24000" } },
        ] },
        outputTranscription: { text: "Your next " },
      });
      await receive({
        outputTranscription: { text: "meeting is at noon.", finished: true },
        turnComplete: true,
        interactionStatus: InteractionStatus.IDLE,
      });
      expect((await loadChat(db, conversationId)).turns.map((turn) => turn.body)).toEqual([
        "Your next meeting is at noon.",
      ]);
      expect(events).toContainEqual({ type: "audio", data: "AAAA", mimeType: "audio/pcm;rate=24000" });

      // An interrupted turn is saved once and cannot bleed into the next answer.
      await receive({
        outputTranscription: { text: "I can also" },
        interrupted: true,
        turnComplete: true,
        interactionStatus: InteractionStatus.IDLE,
      });
      await receive({
        outputTranscription: { text: "Okay, stopping." },
        turnComplete: true,
        interactionStatus: InteractionStatus.IDLE,
      });
      expect(events).toContainEqual({ type: "interrupted" });
      expect((await loadChat(db, conversationId)).turns.map((turn) => turn.body)).toEqual([
        "Your next meeting is at noon.", "I can also", "Okay, stopping.",
      ]);
    } finally {
      await session.close();
      connect.mockRestore();
    }
  });
});

afterEach(async () => {
  await teardown();
});

async function withLiveHarness(
  run: (h: {
    session: GeminiLiveSession;
    connection: LiveConnectParameters;
    events: GeminiLiveEvent[];
    responses: unknown[];
    connections: LiveConnectParameters[];
    clientContents: unknown[];
    receive: (message: Partial<LiveServerMessage>) => Promise<void>;
    addTool: (execute: () => Promise<unknown>) => void;
  }) => Promise<void>,
  env: Record<string, string> = {},
) {
  let connection!: LiveConnectParameters;
  const events: GeminiLiveEvent[] = [];
  const responses: unknown[] = [];
  const connections: LiveConnectParameters[] = [];
  const clientContents: unknown[] = [];
  const connect = spyOn(Live.prototype, "connect").mockImplementation(async (params) => {
    connection = params;
    connections.push(params);
    return { close() {}, sendToolResponse: (response: unknown) => responses.push(response),
      sendClientContent: (content: unknown) => clientContents.push(content) } as unknown as Session;
  });
  const session = new GeminiLiveSession({ db, conversationId,
    config: loadRuntimeConfig({ GEMINI_API_KEY: "test-only", ...env }), onEvent: (event) => events.push(event) });
  try {
    await session.start();
    await connection.callbacks.onmessage(Object.assign(new LiveServerMessage(), { setupComplete: {} }));
    await run({ session, connection, events, responses, connections, clientContents,
      receive: async (message) => { await connection.callbacks.onmessage(Object.assign(new LiveServerMessage(), message)); },
      addTool: (execute) => {
        const tools = (session as unknown as { toolsByName: Map<string, unknown> }).toolsByName;
        tools.set("test_lookup", { name: "test_lookup", kind: "read", execute });
      },
    });
  } finally {
    await session.close();
    connect.mockRestore();
  }
}

test("switches thinking modes in the same chat, restoring both sides of the transcript", async () => {
  await withLiveHarness(async ({ session, receive, connections, clientContents, events }) => {
    await receive({ serverContent: { inputTranscription: { text: "My code is violet-731.", finished: true } } });
    await receive({ serverContent: { outputTranscription: { text: "Got it." }, interactionStatus: InteractionStatus.IDLE } });
    const oldConnection = connections[0]!;
    await session.setExtendedThinking(false);
    expect(events).toContainEqual({ type: "reconnecting" });
    expect(connections[1]!.model).toBe("models/gemini-4-live");
    expect(connections[1]!.config).not.toHaveProperty("thinkingConfig");
    await receive({ setupComplete: {} });
    expect(clientContents).toEqual([{ turns: [
      { role: "user", parts: [{ text: "My code is violet-731." }] },
      { role: "model", parts: [{ text: "Got it." }] },
    ], turnComplete: false }]);
    // A late close from the replaced model must not close its replacement.
    oldConnection.callbacks.onclose?.({ reason: "old connection closed" } as CloseEvent);
    expect(session.isClosed).toBe(false);
    await session.setExtendedThinking(true);
    expect(connections[2]!.model).toBe("models/gemini-4-live");
    expect(connections[2]!.config?.thinkingConfig?.thinkingLevel).toBe(ThinkingLevel.HIGH);
    await receive({ setupComplete: {} });
    expect((await loadChat(db, conversationId)).turns).toHaveLength(2);
  });
});

test("does not replace a model during background work", async () => {
  await withLiveHarness(async ({ session, receive, connections, events }) => {
    await receive({ serverContent: { interactionStatus: InteractionStatus.IN_PROGRESS } });
    await session.setExtendedThinking(false);
    expect(connections).toHaveLength(1);
    expect(events.at(-1)?.type).toBe("mode_change_rejected");
    expect(session.isClosed).toBe(false);
  });
});

test("ending voice while a replacement connects closes the late session", async () => {
  const connections: LiveConnectParameters[] = [];
  const events: GeminiLiveEvent[] = [];
  let resolveReplacement!: (session: Session) => void;
  let closed = 0;
  const fake = () => ({ close() { closed++; } }) as Session;
  const connect = spyOn(Live.prototype, "connect").mockImplementation(async (params) => {
    connections.push(params);
    if (connections.length === 1) return fake();
    return new Promise<Session>((resolve) => { resolveReplacement = resolve; });
  });
  const session = new GeminiLiveSession({ db, conversationId,
    config: loadRuntimeConfig({ GEMINI_API_KEY: "test-only" }), onEvent: (event) => events.push(event) });
  try {
    await session.start();
    await connections[0]!.callbacks.onmessage(Object.assign(new LiveServerMessage(), { setupComplete: {} }));
    const replacement = session.setExtendedThinking(false);
    // start() reads the chat before it dials: wait until the replacement is connecting.
    for (let i = 0; i < 200 && connections.length < 2; i++) await new Promise((r) => setTimeout(r, 5));
    expect(connections).toHaveLength(2);
    await session.close();
    resolveReplacement(fake());
    await replacement;
    await connections[1]!.callbacks.onmessage(Object.assign(new LiveServerMessage(), { setupComplete: {} }));
    expect(closed).toBe(2);
    expect(session.isClosed).toBe(true);
    expect(events.filter((event) => event.type === "ready")).toHaveLength(1);
  } finally {
    await session.close();
    connect.mockRestore();
  }
});

test("keeps audio responsive while tools run and completes only at server IDLE", async () => {
  await withLiveHarness(async ({ session, receive, addTool, responses, events }) => {
    let resolveTool!: (value: unknown) => void;
    addTool(() => new Promise((resolve) => { resolveTool = resolve; }));
    await receive({ toolCall: { functionCalls: [{ id: "lookup-1", name: "test_lookup", args: {} }] },
      serverContent: { modelTurn: { parts: [{ inlineData: { data: "AAAA" } }] },
        outputTranscription: { text: "Checking that." }, turnComplete: true,
        interactionStatus: InteractionStatus.IN_PROGRESS } });
    expect(events.some((event) => event.type === "audio")).toBe(true);
    expect(events).toContainEqual({ type: "audio_turn_complete" });
    expect(events).toContainEqual({ type: "interaction_status", working: true });
    expect((await loadChat(db, conversationId)).turns).toHaveLength(0);
    expect(responses).toHaveLength(0);
    // Even an early IDLE must not finalize while a local tool is unfinished.
    await receive({ serverContent: { interactionStatus: InteractionStatus.IDLE } });
    expect((await loadChat(db, conversationId)).turns).toHaveLength(0);
    resolveTool({ answer: "noon" });
    await Promise.resolve();
    expect(responses).toEqual([{ functionResponses: [{ id: "lookup-1", name: "test_lookup", response: { answer: "noon" } }] }]);
    await receive({ serverContent: { outputTranscription: { text: "It is at noon." }, turnComplete: true,
      interactionStatus: InteractionStatus.IN_PROGRESS } });
    expect((await loadChat(db, conversationId)).turns).toHaveLength(0);
    await receive({ serverContent: { interactionStatus: InteractionStatus.IDLE } });
    await receive({ serverContent: { interactionStatus: InteractionStatus.IDLE } });
    await session.close(); // Closing an already-persisted interaction must not duplicate it.
    const turns = (await loadChat(db, conversationId)).turns;
    expect(turns).toHaveLength(1);
    expect(turns[0]!.body).toBe("Checking that.\nIt is at noon.");
    expect(turns[0]!.toolSummary).toContain("lookup");
    expect(events.filter((event) => event.type === "turn_complete")).toHaveLength(1);
  });
});

for (const closeVia of ["stop", "disconnect"] as const) {
  test(`preserves partial speech and completed tool summaries on ${closeVia}`, async () => {
    await withLiveHarness(async ({ session, connection, receive, addTool, responses, events }) => {
      addTool(async () => ({ answer: "noon" }));
      await receive({ toolCall: { functionCalls: [{ id: "completed", name: "test_lookup" }] } });
      await Promise.resolve();
      expect(responses).toHaveLength(1);

      let resolvePending!: (value: unknown) => void;
      addTool(() => new Promise((resolve) => { resolvePending = resolve; }));
      await receive({ toolCall: { functionCalls: [{ id: "pending", name: "test_lookup" }] },
        serverContent: { outputTranscription: { text: "Your meeting is at noon. Checking the location." },
          turnComplete: true, interactionStatus: InteractionStatus.IN_PROGRESS } });
      expect((await loadChat(db, conversationId)).turns).toHaveLength(0);

      if (closeVia === "stop") await session.close();
      else connection.callbacks.onclose?.({ reason: "Connection lost" } as CloseEvent);
      await session.close(); // A later socket callback/cleanup must be harmless.
      resolvePending({ answer: "late result" });
      await Promise.resolve();
      await receive({ serverContent: { outputTranscription: { text: "Late speech" }, interactionStatus: InteractionStatus.IDLE } });

      const turns = (await loadChat(db, conversationId)).turns;
      expect(turns).toHaveLength(1);
      expect(turns[0]!.body).toBe("Your meeting is at noon. Checking the location.");
      expect(turns[0]!.toolSummary).toBe("1 tool call · test.lookup");
      expect(responses).toHaveLength(1);
      expect(events.filter((event) => event.type === "turn_complete")).toHaveLength(1);
    });
  });
}

test("closing an empty voice session does not create a transcript", async () => {
  await withLiveHarness(async ({ session, events }) => {
    await session.close();
    expect((await loadChat(db, conversationId)).turns).toHaveLength(0);
    expect(events.filter((event) => event.type === "turn_complete")).toHaveLength(0);
  });
});

for (const stop of ["cancel", "close"] as const) {
  test(`does not deliver stale tool results after ${stop}`, async () => {
    await withLiveHarness(async ({ session, receive, addTool, responses, events }) => {
      let resolveTool!: (value: unknown) => void;
      addTool(() => new Promise((resolve) => { resolveTool = resolve; }));
      await receive({ toolCall: { functionCalls: [{ id: "lookup-1", name: "test_lookup" }] } });
      if (stop === "close") await session.close();
      else await receive({ toolCallCancellation: { ids: ["lookup-1"] } });
      resolveTool({ answer: "obsolete" });
      await Promise.resolve();
      expect(responses).toHaveLength(0);
      // A cancelled call still ran, so it stays on the record; Gemini just
      // never hears the answer. A closed session has nobody left to tell.
      expect(events.filter((event) => event.type === "tool")).toHaveLength(stop === "cancel" ? 1 : 0);
    });
  });
}

test("a write is refused, not run, when there is no screen to approve it on", async () => {
  await withLiveHarness(async ({ session, receive, responses }) => {
    let ran = false;
    const tools = (session as unknown as { toolsByName: Map<string, unknown> }).toolsByName;
    tools.set("test_change", { name: "test_change", kind: "write", description: "Change a thing.",
      execute: async () => { ran = true; return { ok: true }; } });
    await receive({ toolCall: { functionCalls: [{ id: "w-1", name: "test_change" }] } });
    await Promise.resolve();
    await Promise.resolve();
    expect(ran).toBe(false);
    expect(JSON.stringify(responses[0])).toContain("Nothing was written");
  });
});

test("a session's own tools and note: declared beside the catalog, said in the prompt, run without an approval", async () => {
  let connection!: LiveConnectParameters;
  const responses: unknown[] = [];
  const connect = spyOn(Live.prototype, "connect").mockImplementation(async (params) => {
    connection = params;
    return { close() {}, sendToolResponse: (response: unknown) => responses.push(response),
      sendClientContent() {} } as unknown as Session;
  });
  const ended: Array<Record<string, unknown>> = [];
  const session = new GeminiLiveSession({
    db,
    conversationId,
    config: loadRuntimeConfig({ GEMINI_API_KEY: "test-only" }),
    onEvent: () => {},
    voiceNote: "You are speaking through the kitchen smart speaker.",
    sessionTools: [
      {
        name: "end_conversation",
        description: "End the live voice conversation.",
        parameters: { type: "object", properties: { reason: { type: "string" } } },
        execute: async (args) => {
          ended.push(args);
          return { ending: true };
        },
      },
      // A catalog tool keeps its name: this one must not replace it.
      { name: "reminders_list", description: "Shadow.", parameters: { type: "object", properties: {} },
        execute: async () => { throw new Error("shadowed a catalog tool"); } },
    ],
  });
  try {
    await session.start();
    await connection.callbacks.onmessage(Object.assign(new LiveServerMessage(), { setupComplete: {} }));
    const config = connection.config!;
    const prompt = (config.systemInstruction as { parts: Array<{ text: string }> }).parts[0]!.text;
    expect(prompt).toContain("You are speaking through the kitchen smart speaker.");
    // The note follows the standard prompt and the approval note; the date stays last.
    expect(prompt.indexOf("This is a spoken conversation.")).toBeLessThan(prompt.indexOf("kitchen smart speaker"));

    const declarations = (config.tools as Array<{ functionDeclarations?: Array<{ name?: string; description?: string }> }>)
      .flatMap((tool) => tool.functionDeclarations ?? []);
    expect(declarations.filter((d) => d.name === "end_conversation")).toHaveLength(1);
    const reminders = declarations.filter((d) => d.name === "reminders_list");
    expect(reminders).toHaveLength(1);
    expect(reminders[0]!.description).not.toBe("Shadow.");

    await connection.callbacks.onmessage(Object.assign(new LiveServerMessage(), {
      toolCall: { functionCalls: [{ id: "end-1", name: "end_conversation", args: { reason: "goodbye" } }] },
    }));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(ended).toEqual([{ reason: "goodbye" }]);
    expect(responses).toEqual([
      { functionResponses: [{ id: "end-1", name: "end_conversation", response: { ending: true } }] },
    ]);
  } finally {
    await session.close();
    connect.mockRestore();
  }
});

test("journals what the user was heard to say and each tool call from its start, in order", async () => {
  let connection!: LiveConnectParameters;
  const info = spyOn(log, "info");
  const connect = spyOn(Live.prototype, "connect").mockImplementation(async (params) => {
    connection = params;
    return { close() {}, sendToolResponse() {}, sendClientContent() {} } as unknown as Session;
  });
  const session = new GeminiLiveSession({
    db,
    conversationId,
    config: loadRuntimeConfig({ GEMINI_API_KEY: "test-only" }),
    onEvent: () => {},
    sessionTools: [{ name: "end_conversation", description: "End.", parameters: { type: "object", properties: {} },
      execute: async () => ({ ending: true }) }],
  });
  try {
    await session.start();
    const receive = (message: Partial<LiveServerMessage>) =>
      connection.callbacks.onmessage(Object.assign(new LiveServerMessage(), message));
    await receive({ serverContent: {
      modelTurn: { parts: [{ inlineData: { data: "AAAA", mimeType: "audio/pcm;rate=24000" } }] },
      inputTranscription: { text: "Goodbye for now.", finished: true },
    } });
    await receive({ toolCall: { functionCalls: [{ id: "end-1", name: "end_conversation", args: {} }] } });
    await new Promise((resolve) => setTimeout(resolve, 0));

    const lines = info.mock.calls
      .filter(([message]) => message === VOICE_JOURNAL_MESSAGE)
      .map(([, fields]) => fields as Record<string, unknown>);
    expect(lines.every((line) => line.conversationId === conversationId)).toBe(true);
    expect(lines.map((line) => line.seq)).toEqual(lines.map((_, i) => i + 1));
    const events = lines.map((line) => line.event);
    expect(lines[events.indexOf("user_text")]).toMatchObject({ text: "Goodbye for now.", textChars: 16 });
    // A call is on record from the moment it starts: one that never returns still shows.
    expect(lines[events.indexOf("tool_start")]).toMatchObject({ name: "end_conversation" });
    expect(events.indexOf("tool_start")).toBeGreaterThan(events.indexOf("user_text"));
    expect(events.indexOf("tool")).toBeGreaterThan(events.indexOf("tool_start"));
    expect(lines[events.indexOf("tool")]).toMatchObject({ ok: true });
    expect(events).not.toContain("audio");
  } finally {
    await session.close();
    connect.mockRestore();
    info.mockRestore();
  }
});

test("offers no built-in Google search: web search must be a visible tool call", async () => {
  await withLiveHarness(async ({ connection }) => {
    const tools = (connection.config?.tools ?? []) as Array<Record<string, unknown>>;
    expect(tools.some((tool) => "googleSearch" in tool)).toBe(false);
    const names = tools.flatMap((tool) =>
      ((tool.functionDeclarations ?? []) as Array<{ name?: string }>).map((d) => d.name));
    expect(names).toContain("tavily_search");
  });
});

test("turning thinking off omits thinking config and retains blocking tool behavior", async () => {
  await withLiveHarness(async ({ session, receive, connections }) => {
    await session.setExtendedThinking(false);
    await receive({ setupComplete: {} });
    const standard = connections[1]!;
    expect(standard.model).toBe("models/gemini-4-live");
    expect(standard.config).not.toHaveProperty("thinkingConfig");
    const tools = standard.config?.tools as Array<{ functionDeclarations?: Array<{ behavior?: Behavior }> }>;
    expect(tools.flatMap((tool) => tool.functionDeclarations ?? []).every((tool) => tool.behavior === Behavior.BLOCKING)).toBe(true);
    await receive({ serverContent: { outputTranscription: { text: "Hello." }, turnComplete: true } });
    expect((await loadChat(db, conversationId)).turns[0]!.body).toBe("Hello.");
  });
});

test("a legacy standard-3.8 override keeps thinking off with blocking tool behavior", async () => {
  await withLiveHarness(async ({ connection, receive }) => {
    expect(connection.model).toBe("models/gemini-3.8-live");
    expect(connection.config).not.toHaveProperty("thinkingConfig");
    const tools = connection.config?.tools as Array<{ functionDeclarations?: Array<{ behavior?: Behavior }> }>;
    expect(tools.flatMap((tool) => tool.functionDeclarations ?? []).every((tool) => tool.behavior === Behavior.BLOCKING)).toBe(true);
    await receive({ serverContent: { outputTranscription: { text: "Hello." }, turnComplete: true } });
    expect((await loadChat(db, conversationId)).turns[0]!.body).toBe("Hello.");
  }, { GEMINI_LIVE_MODEL: "models/gemini-3.8-live" });
});

test("selecting a thinking level reconnects at that level and turns thinking on", async () => {
  await withLiveHarness(async ({ session, receive, connections, events }) => {
    await session.setExtendedThinking(false);
    await receive({ setupComplete: {} });
    await session.setThinkingLevel("low");
    expect(events).toContainEqual({ type: "reconnecting" });
    const thinking = connections[2]!;
    expect(thinking.model).toBe("models/gemini-4-live");
    expect(thinking.config?.thinkingConfig).toEqual({ thinkingLevel: ThinkingLevel.LOW });
    const tools = thinking.config?.tools as Array<{ functionDeclarations?: Array<{ behavior?: Behavior }> }>;
    expect(tools.flatMap((tool) => tool.functionDeclarations ?? []).every((tool) => tool.behavior === Behavior.NON_BLOCKING)).toBe(true);
    await receive({ setupComplete: {} });
    // The ready event reports the active level to the client.
    expect(events.filter((event) => event.type === "ready").at(-1)).toMatchObject({ thinking: true, thinkingLevel: "low" });
  });
});

test("setting the already-active thinking level does not reconnect", async () => {
  await withLiveHarness(async ({ session, connections, events }) => {
    await session.setThinkingLevel("high");
    expect(connections).toHaveLength(1);
    expect(events.filter((event) => event.type === "ready").at(-1)).toMatchObject({ thinking: true, thinkingLevel: "high" });
  });
});

describe("WAV & MIME helpers", () => {
  test("parseMimeType parses standard Gemini Live audio formats", () => {
    const parsed16k = parseMimeType("audio/pcm;rate=16000");
    expect(parsed16k).toEqual({
      numChannels: 1,
      sampleRate: 16000,
      bitsPerSample: 16,
    });

    const parsed24k = parseMimeType("audio/pcm;rate=24000");
    expect(parsed24k).toEqual({
      numChannels: 1,
      sampleRate: 24000,
      bitsPerSample: 16,
    });

    const parsedL16 = parseMimeType("audio/L16;rate=8000");
    expect(parsedL16).toEqual({
      numChannels: 1,
      sampleRate: 8000,
      bitsPerSample: 16,
    });
  });

  test("createWavHeader produces valid 44-byte RIFF/WAVE header", () => {
    const options = { numChannels: 1, sampleRate: 24000, bitsPerSample: 16 };
    const dataLength = 4800; // 100ms of 24kHz 16-bit mono
    const header = createWavHeader(dataLength, options);

    expect(header.length).toBe(44);
    expect(header.subarray(0, 4).toString("ascii")).toBe("RIFF");
    expect(header.readUInt32LE(4)).toBe(36 + dataLength);
    expect(header.subarray(8, 12).toString("ascii")).toBe("WAVE");
    expect(header.subarray(12, 16).toString("ascii")).toBe("fmt ");
    expect(header.readUInt16LE(20)).toBe(1); // PCM
    expect(header.readUInt16LE(22)).toBe(1); // 1 channel
    expect(header.readUInt32LE(24)).toBe(24000); // 24kHz
    expect(header.subarray(36, 40).toString("ascii")).toBe("data");
    expect(header.readUInt32LE(40)).toBe(dataLength);
  });

  test("convertToWav merges PCM base64 chunks with header", () => {
    // 4 bytes of dummy PCM data in base64: [0x00, 0x01, 0x02, 0x03]
    const chunk = Buffer.from([0x00, 0x01, 0x02, 0x03]).toString("base64");
    const wav = convertToWav([chunk, chunk], "audio/pcm;rate=24000");

    expect(wav.length).toBe(44 + 8);
    expect(wav.subarray(0, 4).toString("ascii")).toBe("RIFF");
    expect(wav.readUInt32LE(40)).toBe(8);
  });
});

describe("sanitizeGeminiSchema", () => {
  test("strips unsupported keywords and normalizes types and ranges", () => {
    const input = {
      $schema: "http://json-schema.org/draft-07/schema#",
      type: "object",
      additionalProperties: false,
      properties: {
        limit: {
          type: "integer",
          exclusiveMinimum: 0,
          maximum: 100,
        },
        action: {
          type: "string",
          const: "publish",
        },
      },
      required: ["action"],
    };

    const sanitized = sanitizeGeminiSchema(input) as Record<string, unknown>;

    expect(sanitized).not.toHaveProperty("$schema");
    expect(sanitized).not.toHaveProperty("additionalProperties");
    expect(sanitized.type).toBe("OBJECT");

    const props = sanitized.properties as Record<string, Record<string, unknown>>;
    expect(props.limit).not.toHaveProperty("exclusiveMinimum");
    expect(props.limit!.minimum).toBe(1);
    expect(props.limit!.maximum).toBe(100);
    expect(props.limit!.type).toBe("INTEGER");

    expect(props.action).not.toHaveProperty("const");
    expect(props.action!.enum).toEqual(["publish"]);
  });

  test("flattens anyOf unions and prevents empty string enums (such as clearable dueAt)", () => {
    const input = {
      type: "object",
      properties: {
        dueAt: {
          anyOf: [
            {
              type: "string",
              format: "date-time",
              pattern: "^\\d{4}-\\d{2}-\\d{2}$",
              description: "An ISO 8601 instant",
            },
            {
              type: "string",
              const: "",
            },
          ],
        },
        staleAfter: {
          anyOf: [
            { type: "string" },
            { type: "null" },
          ],
        },
      },
    };

    const sanitized = sanitizeGeminiSchema(input) as Record<string, unknown>;
    const props = sanitized.properties as Record<string, Record<string, unknown>>;

    expect(props.dueAt).not.toHaveProperty("anyOf");
    expect(props.dueAt!.type).toBe("STRING");
    expect(props.dueAt!.format).toBe("date-time");
    expect(props.dueAt).not.toHaveProperty("pattern");
    expect(props.dueAt).not.toHaveProperty("enum");

    expect(props.staleAfter).not.toHaveProperty("anyOf");
    expect(props.staleAfter!.type).toBe("STRING");
    expect(props.staleAfter!.nullable).toBe(true);
  });
});

describe("GeminiLiveSession tool initialization", () => {
  test("registers all tools and strips incompatible keywords from all schemas", () => {
    const session = new GeminiLiveSession({
      db,
      conversationId,
      onEvent: () => {},
    });

    // Access private declarations for testing
    const decls = (session as unknown as { declarations: Array<{ name: string; parameters?: Record<string, unknown> }> }).declarations;
    expect(decls.length).toBeGreaterThan(50);

    // Verify loaders are present
    const loaders = decls.filter((d) => d.name.startsWith("get_") && d.name.endsWith("_tools"));
    expect(loaders.length).toBeGreaterThanOrEqual(10);

    // Recursively check all parameters for forbidden keys
    function assertNoForbiddenKeys(obj: unknown) {
      if (!obj || typeof obj !== "object" || Array.isArray(obj)) return;
      const rec = obj as Record<string, unknown>;
      expect(rec).not.toHaveProperty("$schema");
      expect(rec).not.toHaveProperty("additionalProperties");
      expect(rec).not.toHaveProperty("exclusiveMinimum");
      expect(rec).not.toHaveProperty("exclusiveMaximum");
      expect(rec).not.toHaveProperty("anyOf");

      if (Array.isArray(rec.enum)) {
        for (const item of rec.enum) {
          expect(typeof item).toBe("string");
          expect(item.trim().length).toBeGreaterThan(0);
        }
      }

      if (rec.properties && typeof rec.properties === "object") {
        for (const child of Object.values(rec.properties)) {
          assertNoForbiddenKeys(child);
        }
      }
      if (rec.items && typeof rec.items === "object") {
        assertNoForbiddenKeys(rec.items);
      }
    }

    for (const decl of decls) {
      if (decl.parameters) {
        assertNoForbiddenKeys(decl.parameters);
      }
    }
  });

  test("tracks conversation voice invocation in database", async () => {
    await markConversationVoiceInvoked(db, conversationId, "models/gemini-4-live");

    const chat = await loadChat(db, conversationId);
    expect(chat.voiceInvoked).toBe(true);
    expect(chat.model).toBe("models/gemini-4-live");
  });
});

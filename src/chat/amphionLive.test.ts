import { describe, expect, test } from "bun:test";
import { loadRuntimeConfig } from "../core/config";
import type { Db } from "../db";
import type { ChatEvent } from "../shared/chat";
import type { SessionCoordinator } from "./coordinator";
import {
  AMPHION_FRAME_BYTES,
  AMPHION_MAX_INSTRUCTIONS_CHARS,
  AmphionLiveSession,
  buildAmphionInstructions,
  createLiveVoiceSession,
  type AmphionWebSocketLike,
  type LiveVoiceEvent,
} from "./amphionLive";
import { GeminiLiveSession } from "./geminiLive";

class FakeWebSocket implements AmphionWebSocketLike {
  readyState = 1;
  binaryType = "arraybuffer";
  onopen: ((event: unknown) => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  onclose: ((event: { code?: number; reason?: string }) => void) | null = null;
  readonly sentText: string[] = [];
  readonly sentBinary: Uint8Array[] = [];
  closed = false;

  send(data: string | Uint8Array | ArrayBuffer): void {
    if (typeof data === "string") {
      this.sentText.push(data);
    } else if (data instanceof Uint8Array) {
      this.sentBinary.push(data);
    } else {
      this.sentBinary.push(new Uint8Array(data));
    }
  }

  close(): void {
    this.closed = true;
    this.readyState = 3;
  }
}

describe("AmphionLiveSession", () => {
  test("createLiveVoiceSession defaults to AmphionLive and falls back to Gemini when configured", () => {
    const fakeDb = {} as Db;
    const amphion = createLiveVoiceSession({
      db: fakeDb,
      conversationId: "conv-1",
      config: loadRuntimeConfig({}),
      onEvent: () => {},
    });
    expect(amphion).toBeInstanceOf(AmphionLiveSession);

    const gemini = createLiveVoiceSession({
      db: fakeDb,
      conversationId: "conv-1",
      config: loadRuntimeConfig({ VOICE_PROVIDER: "gemini" }),
      onEvent: () => {},
    });
    expect(gemini).toBeInstanceOf(GeminiLiveSession);
  });

  test("buffers 16 kHz PCM into 80 ms binary frames, handles yield, and delegates tasks to SessionCoordinator", async () => {
    const socket = new FakeWebSocket();
    const events: LiveVoiceEvent[] = [];
    const sentToCoordinator: string[] = [];
    let cancelCount = 0;
    let activeListener: ((event: ChatEvent) => void) | null = null;

    const fakeCoordinator = {
      subscribe: (_id: string, listener: (event: ChatEvent) => void) => {
        activeListener = listener;
        return () => {
          if (activeListener === listener) activeListener = null;
        };
      },
      send: async (_id: string, text: string) => {
        sentToCoordinator.push(text);
        return { turnId: "turn-1" };
      },
      cancel: async () => {
        cancelCount++;
        return true;
      },
      appendVoiceTurn: async () => {},
      endVoiceTurn: () => {},
    } as unknown as SessionCoordinator;

    const session = new AmphionLiveSession({
      db: {} as Db,
      conversationId: "conv-test",
      coordinator: fakeCoordinator,
      config: loadRuntimeConfig({
        AMPHIONLIVE_WS_URL: "wss://elis-mac-studio.tailde1d78.ts.net:8443/ws/amphionlive",
        AMPHIONLIVE_VOICE: "ryan",
      }),
      onEvent: (event) => events.push(event),
      createWebSocket: () => socket,
    });

    const internal = session as unknown as {
      ws: AmphionWebSocketLike;
      ready: boolean;
      handleJsonEvent: (msg: Record<string, unknown>) => Promise<void>;
    };
    internal.ws = socket;
    internal.ready = true;

    // 1. 80 ms binary framing (3,000 + 2,120 = 2 exact 2,560-byte frames)
    session.sendAudio(Buffer.from(new Uint8Array(3000).fill(7)).toString("base64"));
    expect(socket.sentBinary).toHaveLength(1);
    expect(socket.sentBinary[0]!.byteLength).toBe(AMPHION_FRAME_BYTES);

    session.sendAudio(Buffer.from(new Uint8Array(2120).fill(9)).toString("base64"));
    expect(socket.sentBinary).toHaveLength(2);
    expect(socket.sentBinary[1]![0]).toBe(7);
    expect(socket.sentBinary[1]![440]).toBe(9);

    // 2. Server reply + yield barge-in
    await internal.handleJsonEvent({ type: "reply.started" });
    await internal.handleJsonEvent({ type: "reply.text", delta: "Checking your calendar." });
    await internal.handleJsonEvent({ type: "yield" });
    expect(events).toContainEqual({ type: "interaction_status", working: true });
    expect(events).toContainEqual({ type: "text", text: "Checking your calendar." });
    expect(events).toContainEqual({ type: "interrupted" });

    // 3. Delegate task -> progress approval -> result done
    await internal.handleJsonEvent({
      type: "tool_call",
      name: "delegate",
      arguments: { kind: "task", text: "What is on my calendar today?" },
    });
    await new Promise((r) => setTimeout(r, 10));
    expect(sentToCoordinator).toEqual(["What is on my calendar today?"]);
    expect(activeListener).not.toBeNull();

    // Emit approval progress event from coordinator
    activeListener!({
      type: "approval",
      decisionId: "dec-1",
      ref: "ap/1",
      title: "Send email to Alex",
      why: null,
      hold: null,
      tool: "email.send",
      facts: [],
      actions: [],
    });

    // Emit final assistant message from coordinator (Inkling)
    activeListener!({
      type: "message",
      messageId: "msg-1",
      body: "You have a 2 PM design sync.",
      note: null,
      toolSummary: "1 tool call",
    });

    const toolMsgs = socket.sentText
      .map((s) => JSON.parse(s) as { type: string; role?: string; text?: string })
      .filter((m) => m.type === "input.text" && m.role === "tool");

    expect(toolMsgs.some((m) => m.text?.includes('progress: waiting for the user to approve "Send email to Alex"'))).toBe(true);
    expect(toolMsgs.some((m) => m.text === "result done: You have a 2 PM design sync.")).toBe(true);

    // 4. Delegate cancel
    await internal.handleJsonEvent({
      type: "tool_call",
      name: "delegate",
      arguments: { kind: "cancel", text: "never mind" },
    });
    await new Promise((r) => setTimeout(r, 10));
    expect(cancelCount).toBe(1);
    expect(
      socket.sentText
        .map((s) => JSON.parse(s) as { type: string; role?: string; text?: string })
        .some((m) => m.type === "input.text" && m.role === "tool" && m.text?.startsWith("result stopped")),
    ).toBe(true);

    // 5. User text & close
    session.sendText("Hello there");
    expect(socket.sentText.map((s) => JSON.parse(s))).toContainEqual({
      type: "input.text",
      role: "user",
      text: "Hello there",
    });

    await session.close();
    expect(socket.closed).toBe(true);
    expect(socket.sentText.map((s) => JSON.parse(s))).toContainEqual({ type: "session.end" });
  });

  test("executes local sessionTools directly alongside delegate", async () => {
    const socket = new FakeWebSocket();
    const haCalls: Array<Record<string, unknown>> = [];
    const session = new AmphionLiveSession({
      db: {} as Db,
      conversationId: "conv-sat",
      config: loadRuntimeConfig({}),
      onEvent: () => {},
      createWebSocket: () => socket,
      sessionTools: [
        {
          name: "ha_control_device",
          description: "Control a light",
          parameters: { type: "object", properties: { entity_id: { type: "string" } } },
          execute: async (args) => {
            haCalls.push(args);
            return { entity_id: args.entity_id, action: "turn_on" };
          },
        },
      ],
    });

    const internal = session as unknown as {
      ws: AmphionWebSocketLike;
      ready: boolean;
      handleJsonEvent: (msg: Record<string, unknown>) => Promise<void>;
    };
    internal.ws = socket;
    internal.ready = true;

    await internal.handleJsonEvent({
      type: "tool_call",
      name: "ha_control_device",
      arguments: { entity_id: "light.office", action: "turn_on" },
    });
    await new Promise((r) => setTimeout(r, 10));

    expect(haCalls).toEqual([{ entity_id: "light.office", action: "turn_on" }]);
    expect(
      socket.sentText
        .map((s) => JSON.parse(s) as { type: string; role?: string; text?: string })
        .some((m) => m.type === "input.text" && m.role === "tool" && m.text?.includes("result done ha_control_device:")),
    ).toBe(true);

    await session.close();
  });

  test("buildAmphionInstructions keeps newest turns within AmphionLive's 12,000-char limit", () => {
    const base = "System prompt";
    const lines = ["User: oldest", "Assistant: middle", "User: newest"];
    const full = buildAmphionInstructions(base, lines, AMPHION_MAX_INSTRUCTIONS_CHARS);
    expect(full).toContain("User: oldest");
    expect(full).toContain("User: newest");
    expect(full.length).toBeLessThanOrEqual(AMPHION_MAX_INSTRUCTIONS_CHARS);

    const tight = buildAmphionInstructions(base, lines, 70);
    expect(tight.length).toBeLessThanOrEqual(70);
    expect(tight).toContain("User: newest");
    expect(tight).not.toContain("User: oldest");
  });
});

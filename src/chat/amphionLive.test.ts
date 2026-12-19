import { describe, expect, spyOn, test } from "bun:test";
import { loadRuntimeConfig } from "../core/config";
import { log } from "../core/logger";
import type { Db } from "../db";
import * as chatMutations from "../db/mutations/chat";
import * as chatQueries from "../db/queries/chat";
import type { ChatEvent } from "../shared/chat";
import type { SessionCoordinator, TurnOutcome } from "./coordinator";
import {
  AMPHION_FRAME_BYTES,
  AMPHION_MAX_INSTRUCTIONS_CHARS,
  AmphionLiveSession,
  VOICE_JOURNAL_MESSAGE,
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
  test("createLiveVoiceSession defaults to Gemini Live and uses AmphionLive when configured", () => {
    const fakeDb = {} as Db;
    const gemini = createLiveVoiceSession({
      db: fakeDb,
      conversationId: "conv-1",
      config: loadRuntimeConfig({}),
      onEvent: () => {},
    });
    expect(gemini).toBeInstanceOf(GeminiLiveSession);

    const amphion = createLiveVoiceSession({
      db: fakeDb,
      conversationId: "conv-1",
      config: loadRuntimeConfig({ VOICE_PROVIDER: "amphionlive" }),
      onEvent: () => {},
    });
    expect(amphion).toBeInstanceOf(AmphionLiveSession);
  });

  test("buffers 16 kHz PCM into 80 ms binary frames, handles yield, and delegates tasks to SessionCoordinator", async () => {
    const socket = new FakeWebSocket();
    const events: LiveVoiceEvent[] = [];
    const sentToCoordinator: string[] = [];
    let cancelCount = 0;
    let activeListener: ((event: ChatEvent) => void) | null = null;
    let settleTurn: (outcome: TurnOutcome) => void = () => {};

    const fakeCoordinator = {
      subscribe: (_id: string, listener: (event: ChatEvent) => void) => {
        activeListener = listener;
        return () => {
          if (activeListener === listener) activeListener = null;
        };
      },
      send: async (_id: string, text: string) => {
        sentToCoordinator.push(text);
        return { turnId: "turn-1", done: new Promise<TurnOutcome>((resolve) => (settleTurn = resolve)) };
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

    // The turn itself reports how it ended (Inkling's answer)
    settleTurn({ type: "message", body: "You have a 2 PM design sync." });
    await new Promise((r) => setTimeout(r, 10));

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

  test("journals what crosses each boundary of a session, in order, under one fixed message", async () => {
    const socket = new FakeWebSocket();
    const info = spyOn(log, "info");
    // start() reads the transcript and marks the conversation; neither is under test.
    const loadChat = spyOn(chatQueries, "loadChat").mockImplementation(async () => ({ turns: [] }) as never);
    const markVoice = spyOn(chatMutations, "markConversationVoiceInvoked").mockImplementation(async () => {});
    try {
      let settleTurn: (outcome: TurnOutcome) => void = () => {};
      const coordinator = {
        subscribe: () => () => {},
        send: async () => ({
          turnId: "turn-9",
          done: new Promise<TurnOutcome>((resolve) => (settleTurn = resolve)),
        }),
        cancel: async () => true,
        appendVoiceTurn: async () => {},
        endVoiceTurn: () => {},
      } as unknown as SessionCoordinator;
      const session = new AmphionLiveSession({
        db: {} as Db,
        conversationId: "conv-journal",
        coordinator,
        config: loadRuntimeConfig({}),
        onEvent: () => {},
        createWebSocket: () => socket,
      });
      const tick = () => new Promise((r) => setTimeout(r, 0));
      const fromVoice = async (data: unknown) => {
        await socket.onmessage!({ data });
        await tick();
      };
      const json = (msg: object) => fromVoice(JSON.stringify(msg));

      const started = session.start();
      await tick();
      socket.onopen!({});
      await json({ type: "session.ready", mode: "delegation", model: "m", tools: [{}, {}] });
      await started;

      const request = "x".repeat(400);
      await json({ type: "reply.started", forced: true });
      await json({ type: "reply.text", delta: "On it." });
      await fromVoice(new Uint8Array(320));
      await json({ type: "tool_call", name: "delegate", arguments: { kind: "task", text: request } });
      await json({ type: "reply.done", reason: "eos", text: "On it." });
      // AmphionLive sends a reply's last audio patch after its reply.done.
      await fromVoice(new Uint8Array(320));
      await json({ type: "tool_call.rejected", reason: "control_boundary", tokens: 67 });
      await json({ type: "input.read", role: "user", frame: 30 });
      await json({ type: "stats", frame: 25 });
      settleTurn({ type: "message", body: "Done." });
      await tick();
      await session.close();

      const lines = info.mock.calls
        .filter(([message]) => message === VOICE_JOURNAL_MESSAGE)
        .map(([, attrs]) => attrs as Record<string, unknown>);

      expect(lines.map((line) => line.event)).toEqual([
        "session.start",
        "session.ready",
        "reply.started",
        "working",
        "tool_call",
        "delegation.started",
        "delegation.sent",
        "reply.done",
        "tool_call.rejected",
        "unknown",
        "delegation.settled",
        "tool_message",
        "working",
        "session.closed",
        "voice_turn.skip",
      ]);
      expect(lines.map((line) => line.seq)).toEqual(lines.map((_, index) => index + 1));
      expect(lines.every((line) => line.conversationId === "conv-journal")).toBe(true);

      const at = (event: string) => lines.find((line) => line.event === event)!;
      expect(at("reply.started")).toMatchObject({ dir: "from_voice", forced: true });
      // Words, cut to 300 characters, with the real length beside them.
      expect(at("tool_call")).toMatchObject({ name: "delegate", kind: "task", text: "x".repeat(300), textChars: 400 });
      expect(at("delegation.sent")).toMatchObject({ dir: "backend", n: 1, turnId: "turn-9" });
      expect(at("reply.done")).toMatchObject({ reason: "eos", text: "On it.", audioChunks: 1, audioBytes: 320, inFlight: 1 });
      expect(at("tool_call.rejected")).toMatchObject({ reason: "control_boundary", tokens: 67, inARow: 1 });
      // An event this session does not act on is still seen.
      expect(at("unknown")).toMatchObject({ type: "input.read" });
      expect(String(at("unknown").text)).toContain('"frame":30');
      expect(at("delegation.settled")).toMatchObject({ n: 1, turnId: "turn-9", outcome: "done", silent: false, inFlight: 0 });
      // Working follows the reply and the hand-off, and ends with the later of the two.
      expect(lines.filter((line) => line.event === "working").map((line) => [line.working, line.reason])).toEqual([
        [true, "reply.started"],
        [false, "settled"],
      ]);
      expect(at("tool_message")).toMatchObject({ dir: "to_voice", sent: true, text: "result done: Done." });
      // The patch after reply.done is counted as outside a reply, not as a line.
      expect(at("session.closed")).toMatchObject({ audioOutsideReply: 1, working: false });
      expect(at("voice_turn.skip")).toMatchObject({ reason: "delegated", assistantChars: 6 });
    } finally {
      info.mockRestore();
      loadChat.mockRestore();
      markVoice.mockRestore();
    }
  });

  test("playback feedback: relays the end of a reply's audio and the client's drained report; audio alone never means working", async () => {
    const loadChat = spyOn(chatQueries, "loadChat").mockImplementation(async () => ({ turns: [] }) as never);
    const markVoice = spyOn(chatMutations, "markConversationVoiceInvoked").mockImplementation(async () => {});
    try {
      const run = async (playbackFeedback: boolean) => {
        const socket = new FakeWebSocket();
        const events: LiveVoiceEvent[] = [];
        const session = new AmphionLiveSession({
          db: {} as Db,
          conversationId: "conv-playback",
          config: loadRuntimeConfig({}),
          onEvent: (event) => events.push(event),
          createWebSocket: () => socket,
          playbackFeedback,
        });
        const tick = () => new Promise((r) => setTimeout(r, 0));
        const fromVoice = async (data: unknown) => {
          await socket.onmessage!({ data });
          await tick();
        };
        const json = (msg: object) => fromVoice(JSON.stringify(msg));
        const started = session.start();
        await tick();
        socket.onopen!({});
        await json({ type: "session.ready", mode: "delegation", model: "m", tools: [] });
        await started;
        return { socket, events, session, json, fromVoice };
      };

      // Asked for: session.start says so, `ready` confirms it, both ends of the reply are relayed.
      const on = await run(true);
      expect(JSON.parse(on.socket.sentText[0]!)).toMatchObject({ type: "session.start", playback_feedback: true });
      expect(on.events.find((e) => e.type === "ready")).toMatchObject({ playbackFeedback: true });
      await on.json({ type: "reply.started" });
      await on.fromVoice(new Uint8Array(320));
      await on.json({ type: "audio.end", id: "7", samples: 160 });
      expect(on.events.map((e) => e.type).filter((t) => t !== "ready")).toEqual([
        "reply_started",
        "interaction_status",
        "audio",
        "audio_end",
      ]);
      expect(on.events.at(-1)).toEqual({ type: "audio_end", id: "7" });
      on.session.playbackDrained("7");
      expect(JSON.parse(on.socket.sentText.at(-1)!)).toEqual({ type: "playback.drained", id: "7" });
      await on.session.close();

      // Not asked for: nothing new is sent to AmphionLive, and the patch that
      // follows reply.done does not put the session back to working.
      const off = await run(false);
      expect(JSON.parse(off.socket.sentText[0]!)).not.toHaveProperty("playback_feedback");
      expect(off.events.find((e) => e.type === "ready")).not.toHaveProperty("playbackFeedback");
      await off.json({ type: "reply.started" });
      await off.fromVoice(new Uint8Array(320));
      await off.json({ type: "reply.done", reason: "eos", text: "Hi." });
      await off.fromVoice(new Uint8Array(320));
      const status = off.events.filter((e) => e.type === "interaction_status");
      expect(status).toEqual([
        { type: "interaction_status", working: true },
        { type: "interaction_status", working: false },
      ]);
      await off.session.close();
    } finally {
      loadChat.mockRestore();
      markVoice.mockRestore();
    }
  });

  test("each hand-off is answered by its own turn; cancel, interrupt and dropped calls leave nothing in flight", async () => {
    const loadChat = spyOn(chatQueries, "loadChat").mockImplementation(async () => ({ turns: [] }) as never);
    const markVoice = spyOn(chatMutations, "markConversationVoiceInvoked").mockImplementation(async () => {});
    try {
      const socket = new FakeWebSocket();
      const events: LiveVoiceEvent[] = [];
      const listeners = new Set<(event: ChatEvent) => void>();
      const turns: Array<{ text: string; settle: (outcome: TurnOutcome) => void }> = [];
      let cancels = 0;
      const coordinator = {
        subscribe: (_id: string, listener: (event: ChatEvent) => void) => {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
        send: async (_id: string, text: string) => {
          let settle: (outcome: TurnOutcome) => void = () => {};
          const done = new Promise<TurnOutcome>((resolve) => (settle = resolve));
          turns.push({ text, settle });
          return { turnId: `turn-${turns.length}`, done };
        },
        // Like the real one: every turn in flight ends cancelled.
        cancel: async () => {
          cancels++;
          for (const turn of turns) turn.settle({ type: "cancelled" });
          return true;
        },
        appendVoiceTurn: async () => {},
        endVoiceTurn: () => {},
      } as unknown as SessionCoordinator;
      const session = new AmphionLiveSession({
        db: {} as Db,
        conversationId: "conv-handoff",
        coordinator,
        config: loadRuntimeConfig({}),
        onEvent: (event) => events.push(event),
        createWebSocket: () => socket,
      });
      const tick = () => new Promise((r) => setTimeout(r, 0));
      const json = async (msg: object) => {
        await socket.onmessage!({ data: JSON.stringify(msg) });
        await tick();
      };
      const delegate = (kind: string, text: string) =>
        json({ type: "tool_call", name: "delegate", arguments: { kind, text } });
      const toVoice = () =>
        socket.sentText
          .map((s) => JSON.parse(s) as { type: string; role?: string; text?: string })
          .filter((m) => m.type === "input.text" && m.role === "tool")
          .map((m) => m.text);
      const working = () => events.filter((e) => e.type === "interaction_status").at(-1);

      const started = session.start();
      await tick();
      socket.onopen!({});
      await json({ type: "session.ready", mode: "delegation", model: "m", tools: [] });
      await started;

      // 1. Another turn's message, and the screen's cue to re-read, are not this hand-off's answer.
      await delegate("task", "what is on my calendar");
      for (const listener of listeners) {
        listener({ type: "message", messageId: "cue", body: "", note: null, toolSummary: null });
        listener({ type: "message", messageId: "other", body: "Someone else's answer.", note: null, toolSummary: null });
      }
      await tick();
      expect(toVoice()).toEqual([]);
      expect(working()).toEqual({ type: "interaction_status", working: true });
      turns[0]!.settle({ type: "message", body: "A design sync at 2." });
      await tick();
      expect(toVoice()).toEqual(["result done: A design sync at 2."]);
      // No reply was being spoken, so with the answer in, nothing is working.
      expect(working()).toEqual({ type: "interaction_status", working: false });
      expect(listeners.size).toBe(0);

      // 2. Cancel: the stopped turn settles itself, and the model hears of it once.
      await delegate("task", "draft the email");
      await delegate("cancel", "never mind");
      expect(cancels).toBe(1);
      expect(toVoice().slice(1)).toEqual(["result stopped: cancelled the running request."]);
      expect(working()).toEqual({ type: "interaction_status", working: false });

      // 3. Interrupt: the replaced turn says nothing; the new request's answer is the one delivered.
      await delegate("task", "book a table for two");
      await delegate("interrupt", "book a table for four");
      expect(cancels).toBe(2);
      expect(turns.map((turn) => turn.text)).toEqual([
        "what is on my calendar",
        "draft the email",
        "book a table for two",
        "book a table for four",
      ]);
      expect(working()).toEqual({ type: "interaction_status", working: true });
      turns[3]!.settle({ type: "message", body: "Booked for four." });
      await tick();
      expect(toVoice().slice(2)).toEqual(["result done: Booked for four."]);
      expect(working()).toEqual({ type: "interaction_status", working: false });

      // 4. Two dropped tool calls in a row: shown on screen each time, said to the model once.
      await json({ type: "tool_call.rejected", reason: "control_boundary", tokens: 67 });
      expect(toVoice()).toHaveLength(3);
      await json({ type: "tool_call.rejected", reason: "control_boundary", tokens: 67 });
      expect(events.filter((e) => e.type === "notice")).toHaveLength(2);
      expect(toVoice()).toHaveLength(4);
      expect(toVoice().at(-1)).toStartWith("result failed\nThe hand-off did not go through");

      await session.close();
    } finally {
      loadChat.mockRestore();
      markVoice.mockRestore();
    }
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

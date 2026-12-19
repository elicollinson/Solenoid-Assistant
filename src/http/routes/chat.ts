// The Chat surface's routes: list conversations, read one, subscribe to its
// persistent event stream, enqueue turns, cancel in-flight work, answer gates,
// and connect live voice (AmphionLive by default, Gemini Live fallback).
//
// `:id` accepts the literal "latest", which is what a client with nowhere
// particular to be asks for — the phone opening Chat cold. It starts one if
// there is none, so the screen always has something to draw.
//
// Everything is injected — the database, agent, model, and coordinator — so
// route tests stay 100% deterministic and offline without live LLM calls.
import { timingSafeEqual } from "node:crypto";
import { Elysia, t } from "elysia";
import { and, eq } from "drizzle-orm";
import { AlreadySettledError, ApprovalNotFoundError } from "@elicollinson/solenoid-security";
import * as schema from "../../db/schema";
import { isSurface, type Surface } from "../../shared/surface";
import { getDb, type Db } from "../../db";
import { log } from "../../core/logger";
import { loadRuntimeConfig } from "../../core/config";
import { createChatAgent, type ChatAgent } from "../../agents/chat";
import { loadChat, loadConversations } from "../../db/queries/chat";
import { DrizzleSkillStore } from "../../db/skills";
import {
  NoSuchDecisionError,
  blankConversation,
  latestConversation,
} from "../../db/mutations/chat";
import { NotWaitingError, answerApproval, runChatTurn } from "../../chat/session";
import { getDefaultCoordinator, type SessionCoordinator } from "../../chat/coordinator";
import type { ChatEvent } from "../../chat/turn";
import {
  AmphionLiveSession,
  createLiveVoiceSession,
  type LiveVoiceEvent,
  type LiveVoiceSession,
} from "../../chat/amphionLive";
import { GeminiLiveSession, createWavHeader } from "../../chat/geminiLive";
import { newPcmCarry, upsamplePcm16 } from "../../chat/pcm";
import { buildHomeAssistantVoiceTools } from "../../chat/homeAssistantVoiceTools";
import { TOOL_GROUP_CATALOG, buildToolGroups } from "../../tools/groups";

/** What a satellite's speaker stream runs at (EchoMuse's `em_wire.SPEAKER_RATE`). */
const SATELLITE_SPEAKER_RATE = 48_000;
/**
 * How long after `end_conversation` a satellite session ends if no reply
 * finishes first: a model that says goodbye and then calls the tool has no
 * later end of reply to close on.
 */
const END_AFTER_GOODBYE_MS = 8_000;

/** A satellite's mic stream: mono PCM16 at this rate (EchoMuse's 80 ms `em_wire.CHUNK_BYTES` frames). */
const SATELLITE_MIC_RATE = 16_000;
/** EchoMuse ends a session at ten minutes; a capture holds no more than that. */
const CAPTURE_MAX_BYTES = SATELLITE_MIC_RATE * 2 * 600;

/**
 * Debug capture of a satellite's mic audio as it was handed to the voice
 * model: the latest session's, and only while switched on. A request the model
 * mis-heard can then be measured and replayed instead of spoken again.
 */
// ponytail: one session, in memory, off again after a restart. A file store if a capture has to outlive a deploy.
export const satelliteCapture = {
  on: false,
  conversationId: "",
  chunks: [] as Buffer[],
  bytes: 0,
  /** Start over for a new session; with nothing to name, just discard. */
  begin(conversationId = ""): void {
    this.conversationId = conversationId;
    this.chunks = [];
    this.bytes = 0;
  },
  add(pcm: Uint8Array): void {
    if (!this.on || this.bytes + pcm.byteLength > CAPTURE_MAX_BYTES) return;
    this.chunks.push(Buffer.from(pcm)); // a copy: the socket's buffer is not ours to keep
    this.bytes += pcm.byteLength;
  },
  wav(): Buffer | null {
    if (!this.bytes) return null;
    const header = createWavHeader(this.bytes, { numChannels: 1, sampleRate: SATELLITE_MIC_RATE, bitsPerSample: 16 });
    return Buffer.concat([header, ...this.chunks]);
  },
};

// ponytail: a fixed English phrase list on short utterances. If it misfires or misses, classify the utterance instead.
const END_REQUEST = /\b(good ?bye|bye bye|stop listening|end (the |this |our )?(conversation|session|chat|call))\b/i;

/**
 * Whether what the user was heard to say asks to end a satellite session.
 * Recognised here as well as by the model: a model that is in the middle of a
 * turn, or that does not call `end_conversation`, cannot keep a smart
 * speaker's session open against the person talking to it.
 */
export function isEndRequest(heard: string): boolean {
  return heard.trim().split(/\s+/).length <= 8 && END_REQUEST.test(heard);
}

/** Read or write, by wire name, for every tool in the catalog. Built once. */
let kindByTool: Map<string, "read" | "write"> | undefined;
function toolKinds(db: Db): (toolName: string) => "read" | "write" {
  if (!kindByTool) {
    kindByTool = new Map();
    for (const group of buildToolGroups({ db }, Object.keys(TOOL_GROUP_CATALOG), { trust: "full" })) {
      for (const tool of group.tools) {
        kindByTool.set(tool.definition.function.name, tool.kind === "write" ? "write" : "read");
      }
    }
  }
  const kinds = kindByTool;
  return (toolName) => kinds.get(toolName) ?? "read";
}

/**
 * Legacy agent, built lazily only when a caller explicitly uses the legacy path.
 */
function lazyAgent(resolveDb: () => Db): () => ChatAgent {
  let agent: ChatAgent | undefined;
  return () => (agent ??= createChatAgent({ db: resolveDb() }));
}

/**
 * The model that answers typed chat: the first route in the chain. Read per
 * request, like the agent's own config, and null rather than a throw when the
 * config does not parse, so the header goes blank instead of the transcript.
 */
function configuredChatModel(): string | null {
  try {
    return loadRuntimeConfig().model;
  } catch {
    return null;
  }
}

/** Whether an id names a chat at all — a 404 rather than an empty transcript. */
async function exists(db: Db, id: string): Promise<boolean> {
  const [row] = await db
    .select({ id: schema.conversations.id })
    .from(schema.conversations)
    .where(and(eq(schema.conversations.id, id), eq(schema.conversations.channel, "agent_chat")))
    .limit(1);
  return Boolean(row);
}

/** One SSE frame. Named so a client can switch on the name before parsing. */
function frame(event: ChatEvent): string {
  return `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;
}

export function createChatRoutes(
  resolveDb: () => Db = getDb,
  resolveAgent?: () => ChatAgent,
  resolveModel: () => string | null = configuredChatModel,
  resolveCoordinator?: () => SessionCoordinator,
) {
  const useCoordinator = Boolean(resolveCoordinator) || !resolveAgent;
  const coordinatorFor = resolveCoordinator ?? (() => getDefaultCoordinator(resolveDb));
  const agentFor = resolveAgent ?? lazyAgent(resolveDb);

  const asked = (query: { surface?: string }): Surface =>
    isSurface(query.surface) ? query.surface : "desktop";
  const surfaceQuery = t.Object({
    surface: t.Optional(t.Union([t.Literal("desktop"), t.Literal("phone")])),
  });

  return new Elysia({ name: "routes.chat" })
    .get(
      "/api/chat",
      ({ query }) => loadConversations(resolveDb(), new Date(), asked(query)),
      {
        query: surfaceQuery,
        detail: { summary: "Every conversation with the agent, newest first" },
      },
    )
    .post(
      "/api/chat",
      async ({ set }) => {
        set.status = 201;
        return { conversationId: await blankConversation(resolveDb()) };
      },
      {
        detail: { summary: "Start a conversation. It names itself from the first thing you say." },
        response: { 201: t.Object({ conversationId: t.String() }) },
      },
    )
    .get(
      "/api/chat/skills",
      async () => ({
        skills: await new DrizzleSkillStore(resolveDb()).listSlashCommands(),
      }),
      {
        detail: { summary: "Enabled reusable skills invocable as /<slug> commands in chat" },
      },
    )
    .get(
      "/api/chat/:id",
      async ({ params, query, set }) => {
        const db = resolveDb();
        const id = params.id === "latest" ? await latestConversation(db) : params.id;
        const chat = await loadChat(db, id, new Date(), asked(query), toolKinds(db));
        if (!chat.turns.length && !await exists(db, id)) {
          set.status = 404;
          return { error: `No conversation with id ${id}` };
        }
        return { ...chat, model: chat.model ?? resolveModel() };
      },
      {
        params: t.Object({ id: t.String() }),
        query: surfaceQuery,
        detail: { summary: "One conversation, and what in it is still waiting on you" },
      },
    )
    .get(
      "/api/chat/:id/stream",
      async ({ params, request, set }) => {
        const db = resolveDb();
        const conversationId = params.id === "latest" ? await latestConversation(db) : params.id;
        if (!await exists(db, conversationId)) {
          set.status = 404;
          return { error: `No conversation with id ${conversationId}` };
        }

        const coordinator = coordinatorFor();
        const encoder = new TextEncoder();
        let unsubscribe: (() => void) | undefined;
        let heartbeat: ReturnType<typeof setInterval> | undefined;
        let closed = false;

        const cleanup = () => {
          if (closed) return;
          closed = true;
          if (heartbeat) {
            clearInterval(heartbeat);
            heartbeat = undefined;
          }
          unsubscribe?.();
          unsubscribe = undefined;
        };

        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            const push = (event: ChatEvent) => {
              if (closed) return;
              try {
                controller.enqueue(encoder.encode(frame(event)));
              } catch {
                cleanup();
              }
            };

            unsubscribe = coordinator.subscribe(conversationId, push);

            heartbeat = setInterval(() => {
              if (closed) return;
              try {
                controller.enqueue(encoder.encode(": keepalive\n\n"));
              } catch {
                cleanup();
              }
            }, 25_000);
            heartbeat.unref?.();

            const onAbort = () => {
              cleanup();
              try {
                controller.close();
              } catch {
                // Already closed.
              }
            };
            if (request.signal.aborted) {
              onAbort();
            } else {
              request.signal.addEventListener("abort", onAbort, { once: true });
            }
          },
          cancel() {
            cleanup();
          },
        });

        return new Response(stream, {
          status: 200,
          headers: {
            "content-type": "text/event-stream",
            "cache-control": "no-store",
            connection: "keep-alive",
            "x-accel-buffering": "no",
          },
        });
      },
      {
        params: t.Object({ id: t.String() }),
        detail: {
          summary:
            "Subscribe to the persistent SSE stream for a conversation. Immediately pushes a " +
            "snapshot frame and fans out live turns, approvals, and async subagent completions.",
        },
      },
    )
    .post(
      "/api/chat/:id/messages",
      async ({ params, body, set }) => {
        const db = resolveDb();
        const conversationId = params.id === "latest" ? await latestConversation(db) : params.id;
        if (!await exists(db, conversationId)) {
          set.status = 404;
          return { error: `No conversation with id ${conversationId}` };
        }

        if (useCoordinator) {
          const { turnId } = await coordinatorFor().send(conversationId, body.text);
          set.status = 202;
          return { turnId };
        }

        // Legacy fallback when an explicit `resolveAgent` was injected without a coordinator.
        const events = runChatTurn(db, agentFor(), conversationId, body.text);
        const stream = new ReadableStream<Uint8Array>({
          async start(controller) {
            const encoder = new TextEncoder();
            try {
              for await (const event of events) {
                controller.enqueue(encoder.encode(frame(event)));
              }
            } catch (error) {
              log.warn("chat stream ended early", {
                conversationId,
                error: error instanceof Error ? error.message : String(error),
              });
            } finally {
              controller.close();
            }
          },
        });

        return new Response(stream, {
          headers: {
            "content-type": "text/event-stream",
            "cache-control": "no-store",
            connection: "keep-alive",
            "x-accel-buffering": "no",
          },
        });
      },
      {
        params: t.Object({ id: t.String() }),
        body: t.Object({ text: t.String({ minLength: 1 }) }),
        detail: {
          summary:
            "Enqueue a message into the conversation's serialized session queue (202 Accepted).",
        },
      },
    )
    .post(
      "/api/chat/:id/cancel",
      async ({ params, set }) => {
        const db = resolveDb();
        const conversationId = params.id === "latest" ? await latestConversation(db) : params.id;
        if (!await exists(db, conversationId)) {
          set.status = 404;
          return { error: `No conversation with id ${conversationId}` };
        }
        const cancelled = await coordinatorFor().cancel(conversationId);
        return { cancelled };
      },
      {
        params: t.Object({ id: t.String() }),
        detail: { summary: "Cancel the currently running turn for a conversation, if any" },
      },
    )
    .post(
      "/api/chat/decisions",
      async ({ body, set }) => {
        try {
          if (useCoordinator) {
            return await coordinatorFor().answerDecision(body.actionId);
          }
          return await answerApproval(resolveDb(), body.actionId);
        } catch (error) {
          if (
            error instanceof NoSuchDecisionError ||
            error instanceof ApprovalNotFoundError ||
            error instanceof AlreadySettledError
          ) {
            set.status = 409;
            return { error: error.message };
          }
          if (error instanceof NotWaitingError) {
            set.status = 410;
            return { error: error.message };
          }
          throw error;
        }
      },
      {
        body: t.Object({
          actionId: t.String({
            minLength: 1,
            description:
              "The id of the button that was pressed. Never a boolean: a client that " +
              "could post its own verdict could record the wrong one against your name.",
          }),
        }),
        detail: { summary: "Answer an approval the agent is waiting on" },
        response: {
          200: t.Object({
            decisionId: t.String(),
            outcome: t.Union([
              t.Literal("approved"),
              t.Literal("declined"),
              t.Literal("expired"),
            ]),
            resumed: t.Optional(t.Boolean()),
            deferred: t.Optional(t.Boolean()),
          }),
          409: t.Object({ error: t.String() }),
          410: t.Object({ error: t.String() }),
        },
      },
    )
    .ws("/api/chat/:id/voice", {
      params: t.Object({ id: t.String() }),
      async open(ws) {
        const db = resolveDb();
        const conversationId =
          ws.data.params.id === "latest" ? await latestConversation(db) : ws.data.params.id;
        if (!await exists(db, conversationId)) {
          ws.send(
            JSON.stringify({ type: "error", message: `No conversation with id ${conversationId}` }),
          );
          ws.close();
          return;
        }

        const liveSession = createLiveVoiceSession({
          db,
          conversationId,
          ...(useCoordinator ? { coordinator: coordinatorFor() } : {}),
          onEvent: (event) => {
            try {
              ws.send(JSON.stringify(event));
            } catch (err) {
              log.warn("Failed to send event to voice client WS", {
                conversationId,
                error: err instanceof Error ? err.message : String(err),
              });
            }
          },
        });

        (ws.data as unknown as { liveSession?: LiveVoiceSession }).liveSession = liveSession;

        try {
          await liveSession.start();
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          log.error("Voice session startup failed", { conversationId, error: message });
          ws.send(JSON.stringify({ type: "error", message }));
          ws.close();
        }
      },
      async message(ws, msg: unknown) {
        const liveSession = (ws.data as unknown as { liveSession?: LiveVoiceSession }).liveSession;
        if (!liveSession || liveSession.isClosed) return;

        try {
          const payload = typeof msg === "string" ? JSON.parse(msg) : msg;
          if (payload && typeof payload === "object") {
            const data = payload as {
              type?: string;
              data?: string;
              text?: string;
              enabled?: boolean;
              level?: string;
            };
            if (data.type === "audio" && typeof data.data === "string") {
              liveSession.sendAudio(data.data);
            } else if (data.type === "text" && typeof data.text === "string") {
              liveSession.sendText(data.text);
            } else if (data.type === "set_extended_thinking" && typeof data.enabled === "boolean") {
              await liveSession.setExtendedThinking(data.enabled);
            } else if (
              data.type === "set_thinking_level" &&
              (data.level === "low" || data.level === "medium" || data.level === "high")
            ) {
              await liveSession.setThinkingLevel(data.level);
            } else if (data.type === "stop") {
              // Saved before the socket closes: the screen re-reads the transcript then.
              await liveSession.close();
              ws.close();
            }
          }
        } catch (err) {
          log.warn("Invalid message from voice client WS", {
            error: err instanceof Error ? err.message : String(err),
          });
        }
      },
      close(ws) {
        const liveSession = (ws.data as unknown as { liveSession?: LiveVoiceSession }).liveSession;
        void liveSession?.close();
      },
    })
    .post(
      "/api/voice/satellite/capture",
      ({ body }) => {
        satelliteCapture.on = body.on;
        if (!body.on) satelliteCapture.begin();
        return { on: satelliteCapture.on };
      },
      {
        body: t.Object({ on: t.Boolean() }),
        detail: { summary: "Switch the debug capture of satellite mic audio on or off; off discards it" },
      },
    )
    .get(
      "/api/voice/satellite/capture",
      ({ set }) => {
        const wav = satelliteCapture.wav();
        if (!wav) {
          set.status = 404;
          return { error: "No satellite audio has been captured", on: satelliteCapture.on };
        }
        return new Response(new Uint8Array(wav), {
          headers: { "content-type": "audio/wav", "x-conversation-id": satelliteCapture.conversationId },
        });
      },
      { detail: { summary: "The latest captured satellite session's mic audio, as a WAV file" } },
    )
    /**
     * Home Assistant / EchoMuse voice satellite WebSocket endpoint, on the
     * configured voice provider. Gemini Live uses Solenoid's tools itself and
     * its 24 kHz speech is raised to the speaker's 48 kHz here; AmphionLive
     * hands work to the backend agent through its `delegate` tool. Either way
     * the session also gets `end_conversation` and any Home Assistant controls.
     *
     * Query params:
     *   - `room`: optional room name for context (e.g. `office`, `kitchen`)
     *   - `conversationId`: optional existing conversation ID (defaults to a fresh conversation)
     *   - `audio`: `binary` (default, raw 48 kHz mono PCM16 out) or `base64` (JSON audio events)
     *   - `playback_feedback`: `1` when the client answers each `audio_end` with
     *     `{"type":"playback_drained","id"}` once its speaker has played the reply out
     */
    .ws("/api/voice/satellite", {
      query: t.Object({
        room: t.Optional(t.String()),
        conversationId: t.Optional(t.String()),
        audio: t.Optional(t.String()),
        playback_feedback: t.Optional(t.String()),
      }),
      beforeHandle({ headers, set }) {
        const expectedToken = loadRuntimeConfig().voiceSatellite.token;
        if (!expectedToken) {
          set.status = 503;
          return { error: "Voice satellite is disabled (VOICE_SATELLITE_TOKEN is not set)" };
        }
        const authHeader = headers.authorization ?? "";
        const provided = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
        const a = Buffer.from(provided);
        const b = Buffer.from(expectedToken);
        if (a.length !== b.length || !timingSafeEqual(a, b)) {
          set.status = 401;
          return { error: "Unauthorized satellite token" };
        }
      },
      async open(ws) {
        const runtime = loadRuntimeConfig();
        const expectedToken = runtime.voiceSatellite.token;
        if (!expectedToken) {
          ws.send(JSON.stringify({ type: "error", message: "Voice satellite is disabled (VOICE_SATELLITE_TOKEN is not set)" }));
          ws.close();
          return;
        }
        const authHeader = ws.data.headers?.authorization ?? "";
        const provided = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
        const a = Buffer.from(provided);
        const b = Buffer.from(expectedToken);
        if (a.length !== b.length || !timingSafeEqual(a, b)) {
          ws.send(JSON.stringify({ type: "error", message: "Unauthorized satellite token" }));
          ws.close();
          return;
        }

        const db = resolveDb();
        const requestedId = ws.data.query.conversationId;
        const conversationId =
          requestedId && (await exists(db, requestedId))
            ? requestedId
            : await blankConversation(db);
        const room = ws.data.query.room?.trim();
        if (satelliteCapture.on) satelliteCapture.begin(conversationId);
        const binaryAudioOut = ws.data.query.audio !== "base64";
        const haTools = buildHomeAssistantVoiceTools(runtime.homeAssistant);
        const gemini = runtime.voiceProvider === "gemini";
        let endingSession = false;
        let endTimer: ReturnType<typeof setTimeout> | undefined;
        const endSession = () => {
          if (!endingSession) return;
          endingSession = false;
          if (endTimer) clearTimeout(endTimer);
          try {
            ws.send(JSON.stringify({ type: "session_ended" }));
          } catch {
            // The satellite has already gone.
          }
          void liveSession.close().finally(() => {
            try {
              ws.close();
            } catch {
              // Ignored
            }
          });
        };
        /** The session ends once the reply in progress has been spoken, or after END_AFTER_GOODBYE_MS without one. */
        const beginEnding = (reason: string) => {
          if (!endingSession) log.info("Voice satellite session ending", { conversationId, reason });
          endingSession = true;
          if (endTimer) clearTimeout(endTimer);
          endTimer = setTimeout(endSession, END_AFTER_GOODBYE_MS);
        };
        const endConversationTool = {
          name: "end_conversation",
          description:
            "End the live voice conversation and return the smart speaker to passive wake-word listening when the user says goodbye, stop listening, or we are done.",
          parameters: {
            type: "object",
            properties: {
              reason: { type: "string", description: "Optional brief reason (e.g. user said goodbye)" },
            },
          },
          execute: async () => {
            beginEnding("end_conversation");
            return { ending: true };
          },
        };
        const sessionTools = [...haTools, endConversationTool];
        const roomPrefix = room ? `You are speaking through the ${room} smart speaker. ` : "";
        const haNote = haTools.length
          ? "Use your ha_* tools directly for instant smart-home device control, state checks, media playback, and timers. "
          : "";
        const voiceNote = gemini
          ? `${roomPrefix}You are speaking aloud through a smart speaker that has no screen. ` +
            `Keep replies short and natural, with no lists or formatting. ${haNote}` +
            "A change that needs approval is shown in the Solenoid app on the user's phone: tell them to approve it there. " +
            "When the user says goodbye, stop listening, or that you are done, say a brief goodbye and call `end_conversation`."
          : `${roomPrefix}You are the live voice frontend for Solenoid Assistant. ${haNote}` +
            "When the user says goodbye, stop listening, or asks to end the conversation, say a brief goodbye and call `end_conversation`. " +
            "For anything else—calendar, email, messages, reminders, workflows, notes, finances, or web search—" +
            'ALWAYS call the `delegate` tool with `kind: "task"` and the user\'s request in `text`. ' +
            "If a `progress` update says an approval is waiting on the user's screen, let them know to approve it on their phone or Solenoid UI. " +
            "Keep spoken replies brief and natural.";

        const carry = newPcmCarry();
        // Gemini Live does not say when a reply starts. The satellite needs to
        // know: after a barge-in it discards audio until the next reply begins.
        let replyOpen = false;
        const onEvent = (event: LiveVoiceEvent) => {
          try {
            if (gemini && event.type === "audio" && !replyOpen) {
              replyOpen = true;
              ws.send(JSON.stringify({ type: "reply_started" }));
            }
            if (binaryAudioOut && event.type === "audio") {
              const pcm = Buffer.from(event.data, "base64");
              const rate = Number(/rate=(\d+)/.exec(event.mimeType)?.[1]) || SATELLITE_SPEAKER_RATE;
              const factor = SATELLITE_SPEAKER_RATE / rate;
              ws.send(Number.isInteger(factor) && factor > 1 ? upsamplePcm16(pcm, factor, carry) : pcm);
              return;
            }
            if (event.type === "interrupted" || event.type === "audio_turn_complete") {
              // The next reply does not continue this one's waveform.
              replyOpen = false;
              carry.last = null;
              carry.odd = null;
            }
            if (event.type === "user_text" && isEndRequest(event.text)) beginEnding("user asked");
            ws.send(JSON.stringify(event));
            if (event.type === "audio_turn_complete") endSession();
          } catch (err) {
            log.warn("Failed to send event to voice satellite WS", {
              conversationId,
              error: err instanceof Error ? err.message : String(err),
            });
          }
        };
        const options = {
          db,
          conversationId,
          config: runtime,
          ...(useCoordinator ? { coordinator: coordinatorFor() } : {}),
          sessionTools,
          voiceNote,
          onEvent,
        };
        const liveSession: LiveVoiceSession = gemini
          ? new GeminiLiveSession(options)
          : new AmphionLiveSession({ ...options, playbackFeedback: ws.data.query.playback_feedback === "1" });
        log.info("Voice satellite session starting", { conversationId, room, provider: runtime.voiceProvider });

        const held = ws.data as unknown as SatelliteSocketData;
        held.liveSession = liveSession;
        held.stopEndTimer = () => {
          if (endTimer) clearTimeout(endTimer);
        };

        try {
          await liveSession.start();
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          log.error("Voice satellite session startup failed", { conversationId, room, error: message });
          ws.send(JSON.stringify({ type: "error", message }));
          ws.close();
        }
      },
      async message(ws, msg: unknown) {
        const liveSession = (ws.data as unknown as SatelliteSocketData).liveSession;
        if (!liveSession || liveSession.isClosed) return;

        // Raw binary 16 kHz mono PCM16 from EchoMuse / voice satellite. Both
        // providers take that rate; AmphionLive wants it in exact 80 ms frames.
        const feed = (bytes: Uint8Array) => {
          satelliteCapture.add(bytes);
          if (liveSession instanceof AmphionLiveSession) liveSession.sendAudioBytes(bytes);
          else liveSession.sendAudio(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64"));
        };
        if (msg instanceof Uint8Array) {
          feed(msg);
          return;
        }
        if (msg instanceof ArrayBuffer) {
          feed(new Uint8Array(msg));
          return;
        }

        try {
          const payload = typeof msg === "string" ? JSON.parse(msg) : msg;
          if (payload && typeof payload === "object") {
            const data = payload as { type?: string; data?: string; text?: string; id?: string };
            if (data.type === "audio" && typeof data.data === "string") {
              satelliteCapture.add(Buffer.from(data.data, "base64"));
              liveSession.sendAudio(data.data);
            } else if (data.type === "text" && typeof data.text === "string") {
              liveSession.sendText(data.text);
            } else if (data.type === "playback_drained" && typeof data.id === "string") {
              if (liveSession instanceof AmphionLiveSession) liveSession.playbackDrained(data.id);
            } else if (data.type === "stop") {
              await liveSession.close();
              ws.close();
            }
          }
        } catch (err) {
          log.warn("Invalid message from voice satellite WS", {
            error: err instanceof Error ? err.message : String(err),
          });
        }
      },
      close(ws) {
        const held = ws.data as unknown as SatelliteSocketData;
        held.stopEndTimer?.();
        void held.liveSession?.close();
      },
    });
}

/** What a satellite socket keeps between its handlers. */
interface SatelliteSocketData {
  liveSession?: LiveVoiceSession;
  stopEndTimer?: () => void;
}

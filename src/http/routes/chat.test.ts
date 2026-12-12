// Which model the chat header names. A conversation only records a model once
// voice pins one; before that the header should name whatever typed chat is
// routed to now, not a name baked into the screen.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { type Db } from "../../db";
import { createTestDb } from "../../db/test";
import { appendUserMessage, markConversationVoiceInvoked, startConversation } from "../../db/mutations/chat";
import { chatSessions } from "../../db/schema";
import type { ChatAgent } from "../../agents/chat";
import { createChatRoutes } from "./chat";

let db: Db;
let teardown: () => Promise<void>;

beforeEach(async () => {
  const ctx = await createTestDb("chat-routes");
  db = ctx.db;
  teardown = ctx.teardown;
});

afterEach(async () => {
  await teardown();
});

const noAgent = (): ChatAgent => {
  throw new Error("no turn is taken here");
};

const modelOf = async (id: string, configured: string | null) => {
  const routes = createChatRoutes(() => db, noAgent, () => configured);
  const response = await routes.handle(new Request(`http://localhost/api/chat/${id}`));
  return ((await response.json()) as { model: string | null }).model;
};

describe("the chat header's model", () => {
  test("is the configured chat model while the conversation has none of its own", async () => {
    const id = await startConversation(db);
    expect(await modelOf(id, "google/gemma-4-26b-a4b-qat")).toBe("google/gemma-4-26b-a4b-qat");
  });

  test("stays the one voice pinned, whatever chat is routed to", async () => {
    const id = await startConversation(db);
    await markConversationVoiceInvoked(db, id, "models/gemini-live");
    expect(await modelOf(id, "google/gemma-4-26b-a4b-qat")).toBe("models/gemini-live");
  });
});

describe("starting a conversation", () => {
  const start = async () => {
    const routes = createChatRoutes(() => db, noAgent, () => null);
    const response = await routes.handle(new Request("http://localhost/api/chat", { method: "POST" }));
    return ((await response.json()) as { conversationId: string }).conversationId;
  };

  test("reuses the untouched one rather than leaving a blank row per page load", async () => {
    const first = await start();
    expect(await start()).toBe(first);
    await appendUserMessage(db, first, "hello");
    const second = await start();
    expect(second).not.toBe(first);
    await markConversationVoiceInvoked(db, second, "models/gemini-live");
    const third = await start();
    expect(third).not.toBe(second);
    // An engine session without relational messages yet is NOT treated as blank.
    const now = new Date().toISOString();
    await db.insert(chatSessions).values({
      id: third,
      title: "Checkpoint thread",
      status: "idle",
      originDeviceId: "dev-1",
      originDeviceName: "Mac",
      lastDeviceId: "dev-1",
      lastDeviceName: "Mac",
      lastSeq: 1,
      createdAt: now,
      updatedAt: now,
    });
    expect(await start()).not.toBe(third);
  });
});

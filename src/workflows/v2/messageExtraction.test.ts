// iMessage extraction as skills, end to end: the real queue, tools and
// resolvers over canned messages, with a scripted model.
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import * as s from "../../db/schema";
import type { ReadMessages } from "../../tools/conversations";
import type { TrustedMessageView } from "../../tools/imessage";
import { requestSkillRun } from "./runs";
import { NOW, call, say, testWorld, type ScriptedTurn, type TestWorld } from "./testing";

const at = (minutesAgo: number) => new Date(NOW.getTime() - minutesAgo * 60_000).toISOString();
const message = (conversationId: string, minutesAgo: number, body: string, fromMe = false): TrustedMessageView => ({
  sender: fromMe ? "me" : "+15550001111",
  senderName: fromMe ? null : "Sam",
  body,
  conversationId,
  isFromMe: fromMe,
  service: "iMessage",
  timestamp: at(minutesAgo),
  hasAttachments: false,
});

function reader(messages: TrustedMessageView[]): ReadMessages {
  return async ({ start, end }) => {
    const inWindow = messages
      .filter((m) => (!start || m.timestamp >= start.toISOString()) && (!end || m.timestamp <= end.toISOString()))
      .sort((a, b) => a.timestamp.localeCompare(b.timestamp));
    return { returned: inWindow.length, totalTrustedInWindow: inWindow.length, totalInWindow: inWindow.length + 2, droppedUntrusted: 2, messages: inWindow };
  };
}

const parent: ScriptedTurn = ({ step, last, said, messages, opening }) => {
  if (said.startsWith("Your subagents have finished")) {
    const digested = messages.some((m) => m.role === "assistant" && m.toolCalls?.some((c) => (c.arguments as { skill?: string }).skill === "digest-conversations"));
    const results = /results: (\{"kind":"list"[^}]*\})/.exec(said)?.[1];
    if (!digested && results) return call("subagents_queue", { skill: "digest-conversations", items: JSON.parse(results), group: 20 });
    return say("Read the window. The digest has the action items.");
  }
  if (step === 0) {
    const start = /- start: "([^"]+)"/.exec(opening.content)?.[1];
    const end = /- end: "([^"]+)"/.exec(opening.content)?.[1];
    return call("conversations_fetch", { ...(start ? { start } : {}), ...(end ? { end } : {}) });
  }
  if (step === 1) {
    const list = (last as { list: { count: number } }).list;
    return list.count === 0 ? say("No messages from known contacts.") : call("subagents_queue", { skill: "extract-conversation", items: list });
  }
  return say("Queued.");
};

let w: TestWorld;
let dir: string;
async function world(messages: TrustedMessageView[]): Promise<void> {
  dir = mkdtempSync(join(tmpdir(), "solenoid-msg-"));
  w = await testWorld({ messages: reader(messages), okf: { root: join(dir, "okf"), actor: "test" } });
  w.model.scripts.set("message-extraction", parent);
}
const workflow = async () => (await w.db.select().from(s.workflows).where(eq(s.workflows.slug, "message-extraction")))[0]!;
async function run(): Promise<string> {
  const { runId } = await requestSkillRun(w.db, await workflow(), { start: new Date(NOW.getTime() - 24 * 3600_000).toISOString(), end: NOW.toISOString() }, { now: NOW });
  await w.runtime.queue.idle();
  return runId;
}
const children = async (runId: string, skill: string) =>
  (await w.db.select().from(s.agentRuns).where(eq(s.agentRuns.rootId, runId))).filter((r) => r.skill === skill);

afterEach(async () => {
  await w.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("iMessage extraction as skills", () => {
  test("one subagent per conversation reads its own messages only, writes memory, and a digest merges the answers", async () => {
    await world([
      message("chat-a", 30, "Dinner at Luca's on Friday at 7?"),
      message("chat-a", 29, "Yes, booking it", true),
      message("chat-b", 20, "My new address is 4 Elm Street"),
    ]);
    const seen: string[] = [];
    w.model.scripts.set("extract-conversation", ({ step, opening }) => {
      if (step === 0) {
        seen.push(opening.content);
        if (opening.content.includes("Elm Street")) {
          return call("okf_create", { id: "people/sam", type: "Person", title: "Sam", body: "Sam lives at 4 Elm Street.", sources: [{ resource: "iMessage conversation with Sam, 30 November 2026" }] });
        }
        return call("submit_result", { memory: "nothing", actionItems: "Dinner at Luca's with Sam, Friday 7pm", summary: "Planned dinner." });
      }
      return call("submit_result", { memory: "written", summary: "Sam shared a new address." });
    });
    let digestInput = "";
    w.model.scripts.set("digest-conversations", ({ opening }) => {
      digestInput = opening.content;
      return call("submit_result", { actionItems: "Dinner at Luca's with Sam, Friday 7pm", summary: "Dinner planned; Sam moved." });
    });

    const runId = await run();
    expect((await w.runRow(runId)).state).toBe("done");

    // Each subagent was given one conversation and not the other.
    expect(seen).toHaveLength(2);
    expect(seen.filter((text) => text.includes("Luca's") && !text.includes("Elm Street"))).toHaveLength(1);
    expect(seen.filter((text) => text.includes("Elm Street") && !text.includes("Luca's"))).toHaveLength(1);
    expect(seen.find((text) => text.includes("Luca's"))).toContain("Me: Yes, booking it");

    // The memory was written by the subagent that held the conversation.
    expect(await Bun.file(join(dir, "okf", "people", "sam.md")).text()).toContain("4 Elm Street");

    // One digest, given both answers.
    expect(await children(runId, "digest-conversations")).toHaveLength(1);
    expect(digestInput).toContain("Planned dinner.");
    expect(digestInput).toContain("Sam shared a new address.");

    // The parent never saw a message, and everything holding message text is private.
    const parentText = JSON.stringify(w.model.calls.filter((c) => c.skill === "message-extraction").flatMap((c) => c.messages));
    expect(parentText).not.toContain("Luca's");
    expect(parentText).not.toContain("Elm Street");
    expect((await children(runId, "extract-conversation")).every((r) => r.private)).toBe(true);
    expect((await children(runId, "digest-conversations")).every((r) => r.private)).toBe(true);
  });

  test("an empty window queues nothing", async () => {
    await world([]);
    const runId = await run();
    expect((await w.runRow(runId)).state).toBe("done");
    expect(await w.db.select().from(s.agentRuns).where(eq(s.agentRuns.rootId, runId))).toHaveLength(1);
  });

  test("a long conversation is split into ranges of at most fifty messages, none lost", async () => {
    await world(Array.from({ length: 120 }, (_, i) => message("chat-long", 500 - i, `message ${i}`)));
    const counts: number[] = [];
    w.model.scripts.set("extract-conversation", ({ opening }) => {
      counts.push((opening.content.match(/Sam \(\+15550001111\): message \d+/g) ?? []).length);
      return call("submit_result", { memory: "nothing", summary: "Chatter." });
    });
    w.model.scripts.set("digest-conversations", () => call("submit_result", { summary: "Chatter." }));
    const runId = await run();
    expect((await w.runRow(runId)).state).toBe("done");
    expect(counts.sort((a, b) => a - b)).toEqual([20, 50, 50]);
  });

  test("messages sharing a timestamp at a cut go to one subagent, not two", async () => {
    // Messages 48 to 52 arrive in the same instant, across where the fiftieth-message cut would fall.
    const burst = Array.from({ length: 80 }, (_, i) => message("chat-burst", i >= 48 && i <= 52 ? 452 : 500 - i, `message ${i}.`));
    await world(burst);
    const read: string[] = [];
    w.model.scripts.set("extract-conversation", ({ opening }) => {
      read.push(...(opening.content.match(/message \d+\./g) ?? []));
      return call("submit_result", { memory: "nothing", summary: "Chatter." });
    });
    w.model.scripts.set("digest-conversations", () => call("submit_result", { summary: "Chatter." }));
    const runId = await run();
    expect((await w.runRow(runId)).state).toBe("done");
    expect(read).toHaveLength(80);
    expect(new Set(read).size).toBe(80);
  });

  test("a failed subagent is not run again, and the rest are still digested", async () => {
    await world([message("chat-a", 30, "First"), message("chat-b", 20, "Second")]);
    w.model.scripts.set("extract-conversation", ({ opening }) => {
      if (opening.content.includes("Second")) throw new Error("model fell over");
      return call("submit_result", { memory: "nothing", summary: "First thing." });
    });
    w.model.scripts.set("digest-conversations", () => call("submit_result", { summary: "First thing." }));
    const runId = await run();
    expect((await w.runRow(runId)).state).toBe("done");
    const extracted = await children(runId, "extract-conversation");
    expect(new Set(extracted.map((r) => r.key)).size).toBe(extracted.length);
    expect(extracted.filter((r) => r.state === "done")).toHaveLength(1);
    expect(await children(runId, "digest-conversations")).toHaveLength(1);
  });
});

// The `conversations` tool group: the iMessage window as a list of
// conversations to hand to subagents, without one message body.
//
// The parent of the message-extraction workflow holds this and nothing else.
// It is not the `imessage` group, whose tools put message text in front of
// whoever calls them: a parent that queues work must not also be reading a
// stranger's words. Each item is a `message_range` reference, resolved for the
// subagent that takes it (../workflows/v2/references.ts).
import { createHash } from "node:crypto";
import { z } from "zod";
import { defineTool } from "../core/tools";
import { defineToolGroup } from "../core/toolGroups";
import { assertCollected } from "../sources/store";
import type { ToolGroupContext } from "./groups";
import { readAllTrustedMessageWindow, type ReadWindow, type TrustedMessageView, type TrustedMessageWindowResult } from "./imessage";

export const MESSAGE_RANGE_KIND = "message_range";
/** The usual most messages one subagent is given. A longer conversation becomes several ranges. */
export const MAX_MESSAGES_PER_RANGE = 50;

/** Reads the trusted messages in a window. A test's stand-in for the collected store. */
export type ReadMessages = (window: ReadWindow) => Promise<TrustedMessageWindowResult>;

export interface MessageRange {
  conversationId: string;
  /** Timestamps of the first and last message, both inclusive. */
  from: string;
  to: string;
}

export const rangeId = (range: MessageRange): string =>
  Buffer.from(JSON.stringify([range.conversationId, range.from, range.to])).toString("base64url");

export function parseRangeId(id: string): MessageRange | undefined {
  try {
    const [conversationId, from, to] = z
      .tuple([z.string().min(1), z.string().datetime(), z.string().datetime()])
      .parse(JSON.parse(Buffer.from(id, "base64url").toString("utf8")));
    return { conversationId, from, to };
  } catch {
    return undefined;
  }
}

/** The messages a range names, as the store has them now. The fetch tool and the resolver both read through here. */
export async function rangeMessages(read: ReadMessages, range: MessageRange): Promise<TrustedMessageView[]> {
  const window = await read({ start: new Date(range.from), end: new Date(range.to) });
  return window.messages.filter(
    (message) => message.conversationId === range.conversationId && message.timestamp >= range.from && message.timestamp <= range.to,
  );
}

export const rangeHash = (messages: readonly TrustedMessageView[]): string =>
  createHash("sha256")
    .update(JSON.stringify(messages.map((m) => [m.timestamp, m.sender, m.isFromMe, m.body])))
    .digest("hex");

/** A range as the subagent reads it. */
export function renderRange(range: MessageRange, messages: readonly TrustedMessageView[]): string {
  const lines = messages.map((m) => {
    const who = m.isFromMe ? "Me" : `${m.senderName ?? "Unknown"} (${m.sender})`;
    return `[${m.timestamp}] ${who}: ${m.body}${m.hasAttachments ? " [attachment]" : ""}`;
  });
  return `One iMessage conversation, ${messages.length} message(s), ${range.from} to ${range.to}.\n\n${lines.join("\n")}`;
}

export function conversationsGroup(context: ToolGroupContext) {
  const lists = context.lists;
  // A list can only be handed on inside a workflow run, which is where one is kept.
  const held = () => {
    if (!lists) throw new Error("This only works inside a workflow run");
    return lists;
  };
  const read = context.messages ?? readAllTrustedMessageWindow;
  return defineToolGroup({
    name: "conversations",
    title: "Conversations",
    summary: "The iMessage conversations in a time window, as a list to hand to subagents. No message text.",
    purpose:
      "A conversation is the messages exchanged with one known contact or group in the window. Messages from senders the address book cannot name are left out before anything is listed. A long conversation is split into ranges of at most fifty messages, each its own item.",
    guidance:
      "Fetch the window once and hand the list on exactly as it is returned. You are never shown a message and have no tool that reads one.",
    shape: { singular: "conversation range", spine: [] },
    tools: [
      defineTool({
        name: "conversations_fetch",
        kind: "read",
        description:
          "Fetch the iMessage conversations in a time window as a list reference to hand to subagents_queue. Answers with the list, the window, and how many conversations and messages are in it. No message text is returned.",
        schema: z.strictObject({
          start: z.string().optional().describe("Start of the window as an ISO 8601 date-time. Defaults to 24 hours before the end."),
          end: z.string().optional().describe("End of the window as an ISO 8601 date-time. Defaults to now."),
        }),
        execute: async ({ start, end }) => {
          const windowEnd = end ? new Date(end) : new Date();
          const windowStart = start ? new Date(start) : new Date(windowEnd.getTime() - 24 * 3600_000);
          if (Number.isNaN(windowEnd.getTime()) || Number.isNaN(windowStart.getTime())) {
            throw new Error("start and end must be ISO 8601 date-times, such as 2026-11-30T09:00:00-05:00");
          }
          if (windowStart > windowEnd) throw new Error("start is after end");
          if (!context.messages) {
            await assertCollected("messages", context.db);
            await assertCollected("contacts", context.db);
          }
          const window = await read({ start: windowStart, end: windowEnd });
          // Oldest first, whatever order the store answers in: ranges are cut along this order.
          window.messages.sort((x, y) => x.timestamp.localeCompare(y.timestamp));
          const byConversation = new Map<string, TrustedMessageView[]>();
          let withoutConversation = 0;
          for (const message of window.messages) {
            const id: unknown = message.conversationId;
            // A message with no chat identifier cannot be grouped with anything; it is counted and left out.
            if (typeof id !== "string" || !id.trim()) {
              withoutConversation++;
              continue;
            }
            byConversation.set(id, [...(byConversation.get(id) ?? []), message]);
          }
          const items = [];
          for (const [conversationId, messages] of byConversation) {
            for (let offset = 0; offset < messages.length; ) {
              // A range is read back by its timestamps, both inclusive, so a cut between two messages
              // sharing a timestamp would hand them to both sides. The cut moves past them instead;
              // a burst at one instant makes a range a little over the usual size.
              let size = Math.min(MAX_MESSAGES_PER_RANGE, messages.length - offset);
              while (offset + size < messages.length && messages[offset + size]!.timestamp === messages[offset + size - 1]!.timestamp) size++;
              const chunk = messages.slice(offset, offset + size);
              offset += size;
              const range = { conversationId, from: chunk[0]!.timestamp, to: chunk.at(-1)!.timestamp };
              // Hashed the way the resolver will read it.
              const version = rangeHash(await rangeMessages(read, range));
              items.push({ key: `${conversationId}@${range.from}`, ref: { kind: MESSAGE_RANGE_KIND, id: rangeId(range), version } });
            }
          }
          const list = await held().create({ items, private: true, ...(context.runId ? { rootId: context.runId } : {}) });
          return {
            list,
            window: { start: windowStart.toISOString(), end: windowEnd.toISOString() },
            conversations: byConversation.size,
            messages: window.messages.length - withoutConversation,
            leftOutUnknownSenders: window.droppedUntrusted,
            leftOutWithoutConversation: withoutConversation,
          };
        },
      }),
    ],
  });
}

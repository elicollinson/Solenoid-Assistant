// pi messages → the turns the Code surface draws.
//
// One converter for both sources of a message: an entry read back from a
// session file, and a `message_end` pushed by a running pi process. They are
// the same object in both places, which is what lets `turnId` agree and the
// browser draw a turn once however it arrived.
//
// pi's own message types are not imported. The daemon does not depend on the
// pi package — it runs whatever `pi` is installed — so messages are read
// defensively, as data from another program.
import type { PiBlock, PiToolBlock, PiTurn } from "../shared/pi";

/** Tool output can be megabytes. The browser gets the head of it. */
export const RESULT_CLIP = 8_000;

export type RawMessage = Record<string, unknown>;

export function clip(text: string, limit = RESULT_CLIP): string {
  return text.length > limit ? `${text.slice(0, limit)}\n… ${text.length - limit} more characters` : text;
}

/** The text of a `string | (TextContent | ImageContent)[]` content field. */
export function contentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => {
      if (!part || typeof part !== "object") return "";
      const block = part as Record<string, unknown>;
      if (block.type === "text" && typeof block.text === "string") return block.text;
      if (block.type === "image") return "[image]";
      return "";
    })
    .filter(Boolean)
    .join("\n");
}

function iso(timestamp: unknown): string | null {
  return typeof timestamp === "number" && Number.isFinite(timestamp)
    ? new Date(timestamp).toISOString()
    : null;
}

export function turnId(message: RawMessage): string {
  return `${String(message.role)}:${String(message.timestamp ?? "")}`;
}

export function toolBlock(call: Record<string, unknown>): PiToolBlock {
  return {
    kind: "tool",
    id: String(call.id ?? ""),
    name: String(call.name ?? "tool"),
    args: clip(JSON.stringify(call.arguments ?? {}, null, 2)),
    state: "running",
  };
}

function assistantBlocks(content: unknown): PiBlock[] {
  if (!Array.isArray(content)) return [];
  const blocks: PiBlock[] = [];
  for (const part of content) {
    if (!part || typeof part !== "object") continue;
    const block = part as Record<string, unknown>;
    if (block.type === "text" && typeof block.text === "string") {
      blocks.push({ kind: "text", text: block.text });
    } else if (block.type === "thinking" && typeof block.thinking === "string") {
      blocks.push({ kind: "thinking", text: block.thinking });
    } else if (block.type === "toolCall") {
      blocks.push(toolBlock(block));
    }
  }
  return blocks;
}

/**
 * The turn a message is drawn as, or null for one that is not drawn: system
 * prompts, tool results (folded into their call by `applyToolResult`), and
 * hidden extension messages.
 */
export function turnFromMessage(message: RawMessage): PiTurn | null {
  const at = iso(message.timestamp);
  const id = turnId(message);
  switch (message.role) {
    case "user": {
      const text = contentText(message.content);
      return text ? { id, role: "user", blocks: [{ kind: "text", text }], at } : null;
    }
    case "assistant": {
      const blocks = assistantBlocks(message.content);
      // A reply you stopped is not an error, though pi records it with one
      // ("This operation was aborted").
      if (message.stopReason === "aborted") {
        blocks.push({ kind: "text", text: "Stopped." });
      } else if (typeof message.errorMessage === "string" && message.errorMessage) {
        blocks.push({ kind: "text", text: `Error: ${message.errorMessage}` });
      }
      return blocks.length ? { id, role: "assistant", blocks, at } : null;
    }
    case "bashExecution": {
      const text = `$ ${String(message.command ?? "")}\n${clip(String(message.output ?? ""))}`;
      return { id, role: "note", blocks: [{ kind: "text", text }], at };
    }
    case "compactionSummary":
    case "branchSummary": {
      const text = clip(String(message.summary ?? ""));
      return text ? { id, role: "note", blocks: [{ kind: "text", text }], at } : null;
    }
    case "custom": {
      if (message.display === false) return null;
      const text = clip(contentText(message.content));
      return text ? { id, role: "note", blocks: [{ kind: "text", text }], at } : null;
    }
    default:
      return null;
  }
}

export function resultText(result: unknown): string {
  if (!result || typeof result !== "object") return "";
  return clip(contentText((result as Record<string, unknown>).content));
}

/** Fold a toolResult message into the call it answers, newest turn first. */
export function applyToolResult(turns: PiTurn[], message: RawMessage): void {
  const callId = String(message.toolCallId ?? "");
  for (let t = turns.length - 1; t >= 0; t--) {
    for (const block of turns[t]!.blocks) {
      if (block.kind === "tool" && block.id === callId) {
        block.state = "done";
        block.result = clip(contentText(message.content));
        block.isError = message.isError === true;
        return;
      }
    }
  }
}

/**
 * A whole transcript from messages in order.
 *
 * `settled` says nothing is running, so a call with no result was interrupted
 * rather than still going, and is closed off instead of spinning forever.
 */
export function turnsFromMessages(messages: RawMessage[], settled: boolean): PiTurn[] {
  const turns: PiTurn[] = [];
  for (const message of messages) {
    if (message.role === "toolResult") {
      applyToolResult(turns, message);
      continue;
    }
    const turn = turnFromMessage(message);
    if (turn) turns.push(turn);
  }
  if (settled) {
    for (const turn of turns) {
      for (const block of turn.blocks) {
        if (block.kind === "tool" && block.state === "running") block.state = "done";
      }
    }
  }
  return turns;
}

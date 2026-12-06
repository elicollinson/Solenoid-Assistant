// What a stored turn keeps of what the agent said around an approval.
import { describe, expect, test } from "bun:test";
import type { Message } from "@ag-ui/core";
import type { ChatApproval } from "../shared/chat";
import { hydrateTurnsFromThread } from "./translator";

const NOW = new Date("2026-11-24T16:00:00Z");
const approval = (title: string): ChatApproval => ({
  decisionId: "dec-1",
  ref: "ap/1124-1",
  title,
  why: "Save a skill.",
  hold: "Nothing has been written.",
  facts: [],
  choices: [],
  state: "resolved",
  chosenId: null,
  settled: 'You said "Go ahead", 16:00.',
});
const thread = (before: string): Message[] => [
  { id: "u1", role: "user", content: "Make me a workflow." },
  {
    id: "a1",
    role: "assistant",
    content: before,
    toolCalls: [{ id: "tc-1", type: "function", function: { name: "skills_create", arguments: "{}" } }],
  },
  { id: "t1", role: "tool", toolCallId: "tc-1", content: "{}" },
  { id: "a2", role: "assistant", content: "Saved. Next, the schedule." },
];
const agentBody = (before: string, title: string) =>
  hydrateTurnsFromThread(thread(before), {
    now: NOW,
    approvalsByToolCallId: new Map([["tc-1", approval(title)]]),
  })[1]?.body;

describe("a stored turn that stopped on an approval", () => {
  test("keeps what was said before the approval when the bubble's title is a shortened copy", () => {
    const draft = `Here is the draft.\n\n${"- a step of the workflow\n".repeat(20)}`;
    const title = `${draft.trim().slice(0, 239)}…`;
    expect(agentBody(draft, title)).toBe(`${draft}\n\nSaved. Next, the schedule.`);
  });

  test("leaves a sentence the bubble carries whole to the bubble", () => {
    const ask = "I'll save the skill now.";
    expect(agentBody(ask, ask)).toBe("Saved. Next, the schedule.");
  });
});

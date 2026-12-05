// The stream reducer and the merge with the file — the two places a pi
// transcript could draw a turn twice, lose one, or leave a tool spinning.
import { describe, expect, test } from "bun:test";
import { EMPTY_LIVE, applyPiEvent, mergeTurns, sessionTitle, type PiEvent, type PiTurn } from "./pi";

const play = (events: PiEvent[]) => events.reduce(applyPiEvent, EMPTY_LIVE);
const user: PiTurn = { id: "user:1", role: "user", blocks: [{ kind: "text", text: "go" }], at: null };
const tool = { kind: "tool", id: "c1", name: "bash", args: "{}", state: "running" } as const;
const answer: PiTurn = { id: "assistant:2", role: "assistant", blocks: [{ kind: "text", text: "Hi" }, tool], at: null };

describe("the pi stream", () => {
  test("deltas build the turn being written, at pi's own block positions", () => {
    const live = play([
      { type: "snapshot", state: "running", live: null, dialogs: [] },
      { type: "delta", index: 0, kind: "thinking", text: "hm" },
      { type: "delta", index: 1, kind: "text", text: "Hel" },
      { type: "delta", index: 1, kind: "text", text: "lo" },
      { type: "tool", index: 2, block: tool },
    ]);
    expect(live.turn?.blocks).toEqual([{ kind: "thinking", text: "hm" }, { kind: "text", text: "Hello" }, tool]);
  });

  test("a finished assistant message replaces the one being written", () => {
    const live = play([
      { type: "delta", index: 0, kind: "text", text: "Hi" },
      { type: "turn", turn: answer },
      { type: "turn", turn: answer },
    ]);
    expect(live.turn).toBeNull();
    expect(live.pushed).toEqual([answer]);
  });

  test("a turn that arrived both ways is drawn once, with the newest tool state", () => {
    const live = play([
      { type: "turn", turn: user },
      { type: "turn", turn: answer },
      { type: "tool", index: null, block: { ...tool, state: "done", result: "a.txt" } },
    ]);
    // The file has caught up with the user turn but not the answer.
    const turns = mergeTurns([user], live);
    expect(turns.map((turn) => turn.id)).toEqual(["user:1", "assistant:2"]);
    expect(turns[1]!.blocks[1]).toMatchObject({ state: "done", result: "a.txt" });
  });

  test("settling closes a tool that never reported back", () => {
    const live = play([{ type: "turn", turn: answer }, { type: "tool", index: null, block: tool }, { type: "settled" }]);
    expect(mergeTurns([], live)[0]!.blocks[1]).toMatchObject({ state: "done" });
  });

  test("a reconnect drops what was pushed, because the file is re-read with it", () => {
    const live = play([{ type: "turn", turn: answer }, { type: "snapshot", state: "idle", live: null, dialogs: [] }]);
    expect(live.pushed).toEqual([]);
  });

  test("a process that died is idle, and says why", () => {
    const live = play([{ type: "state", state: "running" }, { type: "exit", error: "model unreachable" }]);
    expect(live.state).toBe("idle");
    expect(live.notices[0]).toMatchObject({ level: "error", text: "pi stopped: model unreachable" });
  });
});

test("a session is titled by its name, else the first line of its first prompt", () => {
  expect(sessionTitle({ name: "Refactor", firstPrompt: "x" })).toBe("Refactor");
  expect(sessionTitle({ name: null, firstPrompt: "Fix the bug\nand more" })).toBe("Fix the bug");
  expect(sessionTitle({ name: null, firstPrompt: null })).toBeNull();
});

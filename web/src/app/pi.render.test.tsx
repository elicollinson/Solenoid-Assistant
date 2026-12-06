// The pi transcript, drawn: on both frames, with every kind of thing it can
// hold — a prompt, an answer in steps, a tool with output, a question, a
// refusal. Server-rendered to markup, like the other render tests.
import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { PiTranscript } from "./PiBlocks";
import type { PiSessionView } from "./pi";

const view: PiSessionView = {
  status: "ready",
  message: "",
  session: null,
  model: "m-1",
  turns: [
    { id: "user:1", role: "user", blocks: [{ kind: "text", text: "List the files" }], at: "2026-12-01T10:00:00.000Z" },
    {
      id: "assistant:2",
      role: "assistant",
      at: "2026-12-01T10:00:01.000Z",
      blocks: [
        { kind: "thinking", text: "use ls" },
        { kind: "tool", id: "c1", name: "bash", args: '{"command":"ls -la"}', state: "done", result: "a.txt" },
      ],
    },
    { id: "assistant:3", role: "assistant", at: "2026-12-01T10:00:02.000Z", blocks: [{ kind: "text", text: "One file." }] },
  ],
  writing: { id: "live", role: "assistant", at: null, blocks: [{ kind: "text", text: "And now" }] },
  state: "waiting",
  dialogs: [{ id: "q1", method: "select", title: "Allow rm?", options: ["Allow", "Block"] }],
  notices: [{ key: 1, level: "warning", text: "Command blocked" }],
  connected: true,
  refusal: "pi is not running",
  send: () => {},
  stop: () => {},
  answer: () => {},
};

describe("the pi transcript", () => {
  for (const touch of [false, true]) {
    const html = renderToStaticMarkup(<PiTranscript view={view} touch={touch} />);

    test(`${touch ? "phone" : "desktop"}: draws the prompt, the steps and the tool`, () => {
      expect(html).toContain("List the files");
      expect(html).toContain("One file.");
      expect(html).toContain("And now");
      expect(html).toContain("bash");
      expect(html).toContain("ls -la");
    });

    test(`${touch ? "phone" : "desktop"}: one answer in three steps is signed once`, () => {
      expect(html.split(">Pi<").length - 1).toBe(1);
      expect(html).not.toContain("Solenoid");
    });

    test(`${touch ? "phone" : "desktop"}: the question offers pi's own options, and failures are said`, () => {
      expect(html).toContain("Allow rm?");
      expect(html).toContain(">Allow<");
      expect(html).toContain(">Block<");
      expect(html).toContain("Command blocked");
      expect(html).toContain("pi is not running");
    });
  }
});

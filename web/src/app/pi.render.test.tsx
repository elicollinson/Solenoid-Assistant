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

  test("pi's prose is drawn as markdown; your own words are left as typed", () => {
    const md = "## Plan\n\n- edit `a.ts`\n- **run** tests\n\n```sh\nbun test\n```\n\n| file | ok |\n|---|---|\n| a.ts | yes |\n\n<script>alert(1)</script>\n\nsee [x](javascript:alert(1)) and [docs](https://example.com/a)";
    const html = renderToStaticMarkup(
      <PiTranscript
        view={{
          ...view,
          writing: null,
          dialogs: [],
          notices: [],
          refusal: null,
          turns: [
            { id: "user:1", role: "user", blocks: [{ kind: "text", text: "use **this** exactly" }], at: null },
            { id: "assistant:2", role: "assistant", blocks: [{ kind: "text", text: md }], at: null },
          ],
        }}
        touch={false}
      />,
    );
    expect(html).toContain("use **this** exactly");
    expect(html).toMatch(/<h4[^>]*>Plan<\/h4>/);
    expect(html).toMatch(/<li[^>]*>edit <code[^>]*>a\.ts<\/code><\/li>/);
    expect(html).toMatch(/<strong[^>]*>run<\/strong>/);
    expect(html).toMatch(/<pre[^>]*><code[^>]*>bun test\n<\/code><\/pre>/);
    expect(html).toMatch(/<td[^>]*>a\.ts<\/td>/);
    // Another model's text: no element is made from its HTML, no script link.
    expect(html).not.toContain("<script>");
    expect(html).not.toContain('href="javascript:');
    expect(html).toContain('href="https://example.com/a"');
  });
});

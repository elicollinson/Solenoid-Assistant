// The Screening page's actions, in a real DOM: what each event offers, that
// release and skip take a second press, and that what the server answers —
// the updated event, or a refusal in its own words — is what ends up on screen.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import type { EmailSpamRuleItem } from "../../../src/shared/email";
import type { IngestionOverviewView, ScreeningDetail, ScreeningEvent } from "../../../src/shared/screening";
import { EmailSpamListPanel, IngestionQueuePanel, ScreeningActions, ScreeningRow, emailSenderFromSummary } from "./ScreeningView";

const EVENT: ScreeningEvent = {
  id: "event-1",
  at: "2026-12-05T10:00:00.000Z",
  outcome: "quarantined",
  boundary: "tool_output",
  origin: "external",
  label: "MALICIOUS",
  score: 0.91,
  filters: ["pi_and_jailbreak"],
  provider: "test",
  error: null,
  tool: "web_search",
  toolArgs: null,
  service: null,
  runId: "run-1",
  workflow: "screenshot-ingestion",
  sessionId: null,
  sourceKind: null,
  ingestionItemId: null,
  sourceSummary: null,
  contentChars: 42,
  repeats: 0,
  resolution: null,
  resolvedAt: null,
  resolutionNote: null,
  textReleased: false,
};
const STUCK: ScreeningEvent = { ...EVENT, id: "event-2", outcome: "blocked", workflow: "log-monitoring" };
const detailOf = (event: ScreeningEvent): ScreeningDetail => ({ ...event, content: "a film review that mentions instructions", cut: false });
const noop = () => {};

describe("what an event offers", () => {
  const drawn = (event: ScreeningEvent) => renderToStaticMarkup(<ScreeningActions event={event} act={async () => detailOf(event)} />);

  test("withheld, stopped and unanswered text can be released, with what that means said beside it", () => {
    for (const outcome of ["quarantined", "blocked", "error"] as const) {
      const html = drawn({ ...EVENT, outcome });
      expect(html).toMatch(/<button[^>]*>Release this text<\/button>/);
      expect(html).toContain("This exact text will be let through from now on, in any run, without being screened again.");
      expect(html).not.toContain("Skip this scan window");
    }
  });

  test("text that was let through anyway has nothing to release", () => {
    expect(drawn({ ...EVENT, outcome: "observed" })).toBe("");
  });

  test("a released text says when, and offers to undo it", () => {
    const html = drawn({ ...EVENT, textReleased: true, resolution: "released", resolvedAt: "2026-12-05T11:00:00.000Z" });
    expect(html).toContain("Released ");
    expect(html).toMatch(/<button[^>]*>Undo release<\/button>/);
    expect(html).not.toContain("Release this text");
    expect(html).not.toContain("another event");
  });

  test("a text released from another event says so, without a time of its own", () => {
    const html = drawn({ ...EVENT, textReleased: true });
    expect(html).toContain(">Released<");
    expect(html).toContain("It was released from another event that holds the same text.");
    expect(html).toMatch(/<button[^>]*>Undo release<\/button>/);
  });

  test("only a stopped or unanswered log scan offers to skip its window", () => {
    const html = drawn(STUCK);
    expect(html).toMatch(/<button[^>]*>Skip this scan window<\/button>/);
    expect(html).toContain("The logs in that window will not be reviewed.");
    expect(drawn({ ...STUCK, outcome: "error" })).toContain("Skip this scan window");
    expect(drawn({ ...STUCK, outcome: "quarantined" })).not.toContain("Skip this scan window");
    expect(drawn({ ...STUCK, workflow: "screenshot-ingestion" })).not.toContain("Skip this scan window");
  });

  test("a skipped window shows what was skipped and does not offer it again", () => {
    const note = "Skipped the logs from 2026-12-05T10:00:00.000Z to 2026-12-05T11:00:00.000Z without review.";
    const html = drawn({ ...STUCK, resolution: "skipped", resolvedAt: "2026-12-05T12:00:00.000Z", resolutionNote: note });
    expect(html).toContain(note);
    expect(html).not.toContain("Skip this scan window");
  });
});

describe("the row in the list", () => {
  const row = (event: ScreeningEvent) => renderToStaticMarkup(<ScreeningRow event={event} open={false} onOpen={noop} />);

  test("carries a marker once its text is released or its window skipped", () => {
    expect(row(EVENT)).not.toMatch(/>released<|>skipped</);
    expect(row({ ...EVENT, textReleased: true })).toContain(">released<");
    expect(row({ ...STUCK, resolution: "skipped" })).toContain(">skipped<");
  });

  test("renders source badge and summary for ingestion queue items", () => {
    const html = row({
      ...EVENT,
      workflow: null,
      tool: null,
      boundary: "ingestion",
      sourceKind: "imessage",
      ingestionItemId: "ing-1",
      sourceSummary: "iMessage from Alice (+15551234567)",
    });
    expect(html).toContain(">iMessage<");
    expect(html).toContain("iMessage from Alice (+15551234567)");
    expect(html).toContain("ingestion · iMessage");
  });
});

describe("ingestion queue panel and actions", () => {
  const OVERVIEW: IngestionOverviewView = {
    window: "30d",
    gate: {
      paused: true,
      reason: "chat_cooldown",
      resumeAt: "2026-12-05T10:05:00.000Z",
      detail: "Paused after recent chat activity; resumes in ~4m.",
    },
    totals: {
      pending: 3,
      scanning: 0,
      flagged: 1,
      failed: 0,
      scanned: 20,
      flaggedEvents: 2,
      released: 1,
      errors: 0,
      positiveRate: 0.1,
      confirmedPositiveRate: 0.05,
    },
    bySource: [
      {
        sourceKind: "imessage",
        label: "iMessage",
        mode: "active",
        notes: "Active",
        queue: { pending: 3, scanning: 0, flagged: 1, failed: 0, clean: 18, released: 1, exempt: 5 },
        window: { scanned: 20, clean: 18, flagged: 2, released: 1, errors: 0, positiveRate: 0.1, confirmedPositiveRate: 0.05 },
      },
      {
        sourceKind: "screenshot",
        label: "Screenshots",
        mode: "stub",
        notes: "TODO",
        queue: { pending: 0, scanning: 0, flagged: 0, failed: 0, clean: 0, released: 0, exempt: 0 },
        window: { scanned: 0, clean: 0, flagged: 0, released: 0, errors: 0, positiveRate: null, confirmedPositiveRate: null },
      },
    ],
  };

  test("shows pause gate reason, positive rates, and TODO stubs", () => {
    const html = renderToStaticMarkup(
      <IngestionQueuePanel ingestion={OVERVIEW} window="30d" onWindowChange={noop} />,
    );
    expect(html).toContain("Paused · chat idle cooldown");
    expect(html).toContain("3 queued");
    expect(html).toContain("10.0%");
    expect(html).toContain("5.0%");
    expect(html).toContain(">TODO<");
  });

  test("failed ingestion event offers Retry scan and ingestion-specific release copy", () => {
    const failedIngestion: ScreeningEvent = {
      ...EVENT,
      outcome: "error",
      workflow: null,
      tool: null,
      sourceKind: "imessage",
      ingestionItemId: "ing-fail-1",
      sourceSummary: "iMessage from +15550001111",
    };
    const html = renderToStaticMarkup(
      <ScreeningActions event={failedIngestion} act={async () => detailOf(failedIngestion)} />,
    );
    expect(html).toMatch(/<button[^>]*>Retry scan<\/button>/);
    expect(html).toContain("This item will be ingested into iMessage");
  });
});

describe("acting on an event", () => {
  let browser: Window;
  let root: Root;
  let container: HTMLDivElement;
  let restore: (() => void)[];

  beforeEach(() => {
    restore = [];
    browser = new Window({ url: "http://localhost:3000" });
    for (const [key, value] of Object.entries({
      window: browser, document: browser.document, navigator: browser.navigator,
      HTMLElement: browser.HTMLElement, IS_REACT_ACT_ENVIRONMENT: true,
    })) {
      const prior = Object.getOwnPropertyDescriptor(globalThis, key);
      Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
      restore.push(() => { if (prior) Object.defineProperty(globalThis, key, prior); else Reflect.deleteProperty(globalThis, key); });
    }
    container = browser.document.createElement("div") as unknown as HTMLDivElement;
    browser.document.body.append(container as never);
    root = createRoot(container);
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    await browser.happyDOM.close();
    for (const undo of restore.reverse()) undo();
  });

  const buttons = () => [...container.querySelectorAll("button")].map((node) => node.textContent?.trim());
  const click = (text: string) => act(async () => {
    const found = [...container.querySelectorAll("button")].find((node) => node.textContent?.trim() === text);
    if (!found) throw new Error(`Missing button ${text}: ${container.textContent}`);
    found.click();
  });

  test("release takes a second press, then shows the text as released with a way back", async () => {
    const asked: string[] = [];
    let changed = 0;
    const answer = async (id: string, action: string) => {
      asked.push(`${id} ${action}`);
      return detailOf(action === "release"
        ? { ...EVENT, textReleased: true, resolution: "released", resolvedAt: "2026-12-05T11:00:00.000Z" }
        : EVENT);
    };
    await act(async () => root.render(<ScreeningActions event={EVENT} act={answer} onActed={() => { changed += 1; }} />));

    await click("Release this text");
    expect(asked).toEqual([]);
    expect(buttons()).toEqual(["Yes, release it", "Cancel"]);
    await click("Cancel");
    expect(asked).toEqual([]);
    expect(buttons()).toEqual(["Release this text"]);

    await click("Release this text");
    await click("Yes, release it");
    expect(asked).toEqual(["event-1 release"]);
    expect(changed).toBe(1);
    expect(container.textContent).toContain("Released ");
    expect(buttons()).toEqual(["Undo release"]);

    await click("Undo release");
    expect(asked).toEqual(["event-1 release", "event-1 unrelease"]);
    expect(buttons()).toEqual(["Release this text"]);
  });

  test("skip takes a second press, then shows what was skipped", async () => {
    const note = "Skipped the logs from 2026-12-05T10:00:00.000Z to 2026-12-05T11:00:00.000Z without review.";
    const asked: string[] = [];
    const answer = async (_id: string, action: string) => {
      asked.push(action);
      return detailOf({ ...STUCK, resolution: "skipped", resolvedAt: "2026-12-05T12:00:00.000Z", resolutionNote: note });
    };
    await act(async () => root.render(<ScreeningActions event={STUCK} act={answer} />));

    await click("Skip this scan window");
    expect(asked).toEqual([]);
    await click("Yes, skip it");
    expect(asked).toEqual(["skip"]);
    expect(container.textContent).toContain(note);
    expect(buttons()).toEqual(["Release this text"]);
  });

  test("a refusal is shown as the server wrote it, and nothing changes", async () => {
    const refuse = async (): Promise<ScreeningDetail> => {
      throw new Error("A log scan is running. Wait for it to finish, then skip.");
    };
    await act(async () => root.render(<ScreeningActions event={STUCK} act={refuse} />));
    await click("Skip this scan window");
    await click("Yes, skip it");
    expect(container.querySelector('[role="alert"]')?.textContent).toBe("A log scan is running. Wait for it to finish, then skip.");
    expect(buttons()).toEqual(["Release this text", "Skip this scan window"]);
  });

  test("email screening event offers one-click Block sender and Block domain actions", async () => {
    const emailEvent: ScreeningEvent = {
      ...EVENT,
      workflow: null,
      tool: null,
      boundary: "ingestion",
      sourceKind: "email",
      ingestionItemId: "ing-email-1",
      sourceSummary: "[icloud] Email from promo@phishy.example.com — Urgent account check",
    };
    expect(emailSenderFromSummary(emailEvent.sourceSummary)).toEqual({
      address: "promo@phishy.example.com",
      domain: "phishy.example.com",
    });

    const added: Array<{ kind: string; pattern: string }> = [];
    const fakeBlock = async (input: { kind: "address" | "domain" | "subject"; pattern: string }) => {
      added.push({ kind: input.kind, pattern: input.pattern });
      return {
        created: true,
        rule: {
          id: "r1",
          kind: input.kind,
          pattern: input.pattern,
          reason: null,
          source: "screening" as const,
          matchCount: 0,
          lastMatchedAt: null,
          createdAt: "2026-12-12T18:00:00.000Z",
        },
      };
    };

    await act(async () =>
      root.render(<ScreeningActions event={emailEvent} act={async () => detailOf(emailEvent)} blockSpam={fakeBlock} />),
    );
    await click("Block domain (phishy.example.com)");
    expect(added).toEqual([{ kind: "domain", pattern: "phishy.example.com" }]);
    expect(container.textContent).toContain("Added phishy.example.com to the email spam list");
  });

  test("EmailSpamListPanel renders rules, blocked counts, and allows removing a rule", async () => {
    const rules: EmailSpamRuleItem[] = [
      {
        id: "rule-1",
        kind: "domain",
        pattern: "noisy.example.com",
        reason: "Promo blasts",
        source: "user",
        matchCount: 14,
        lastMatchedAt: "2026-12-12T17:00:00.000Z",
        createdAt: "2026-12-10T10:00:00.000Z",
      },
    ];
    const removed: string[] = [];
    await act(async () =>
      root.render(
        <EmailSpamListPanel
          rules={rules}
          onRemove={async (id) => {
            removed.push(id);
            return { removed: true };
          }}
        />,
      ),
    );
    expect(container.textContent).toContain("1 rule");
    expect(container.textContent).toContain("14 blocked pre-scan");
    await click("Manage spam list");
    expect(container.textContent).toContain("noisy.example.com");
    await click("Remove");
    expect(removed).toEqual(["rule-1"]);
  });
});

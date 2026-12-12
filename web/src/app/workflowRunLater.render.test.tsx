// Running a workflow once at a later time, on the Workflows screen: the real
// payload of a real workflow with a run waiting, through the components that
// draw it, and the form in a real DOM so the time typed is the time sent.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { scheduleOneOffRun } from "../../../src/db/mutations/workflows";
import { loadWorkflow, loadWorkflows, type WorkflowDetailPayload } from "../../../src/db/queries/workflows";
import { NOW, testWorld, type TestWorld } from "../../../src/workflows/v2/testing";
import { WorkflowDetail, type WorkflowEdits, type WorkflowTrigger } from "./WorkflowDetail";
import { localToIso, type WorkflowLater } from "./WorkflowRunLater";
import { WorkflowsPhone } from "./phone/WorkflowsPhone";

let w: TestWorld;
afterEach(async () => {
  await w?.close();
});

const noop = () => {};
const IDLE: WorkflowTrigger = { pending: false, error: null, started: null, onRun: noop, onClear: noop };
const SETTLED: WorkflowEdits = { busy: false, error: null, onStop: noop, onInstructions: noop, onPermission: noop, onContinue: noop, onApprove: noop };
const LATER: WorkflowLater = { pending: false, error: null, onSchedule: async () => true, onCancel: noop, onClear: noop };
const SLUG = "screenshot-ingestion";
const TOMORROW = new Date(NOW.getTime() + 86_400_000);

const payload = async (): Promise<WorkflowDetailPayload> => (await loadWorkflow(w.db, SLUG, NOW))!;
const detail = (workflow: WorkflowDetailPayload, later: WorkflowLater | undefined, paused = false) => (
  <WorkflowDetail workflow={workflow} tab="Summary" onTab={noop} paused={paused} onTogglePause={noop} onBack={noop} onInvoke={noop} trigger={IDLE} later={later} edits={SETTLED} />
);
const summary = (...args: Parameters<typeof detail>) => renderToStaticMarkup(detail(...args));

describe("Run later on the summary", () => {
  test("is offered beside Run on a workflow that can run, paused or not", async () => {
    w = await testWorld();
    expect(summary(await payload(), LATER)).toMatch(/<button[^>]*>Run later<\/button>/);
    const paused = summary(await payload(), LATER, true);
    expect(paused).toMatch(/<button[^>]*disabled[^>]*>Run<\/button>/);
    expect(paused).not.toMatch(/<button[^>]*disabled[^>]*>Run later<\/button>/);
    expect(paused).toMatch(/<button[^>]*>Run later<\/button>/);
  });

  test("is absent where the workflow cannot run, and where nothing can schedule one", async () => {
    w = await testWorld();
    expect(summary({ ...(await payload()), runnable: false }, LATER)).not.toContain("Run later");
    expect(summary(await payload(), undefined)).not.toContain("Run later");
  });

  test("a waiting run is a line with its time and a Cancel, and its arguments are not sent", async () => {
    w = await testWorld();
    expect(summary(await payload(), LATER)).not.toContain("Runs once at");

    await scheduleOneOffRun(w.db, SLUG, { runAt: TOMORROW, args: { start: "a private value" } }, NOW);
    const workflow = await payload();
    expect(workflow.oneOffRuns).toEqual([{ id: expect.any(String), runAt: TOMORROW.toISOString() }]);
    expect(JSON.stringify(workflow)).not.toContain("a private value");

    const html = summary(workflow, LATER);
    expect(html).toContain("Scheduled once");
    expect(html).toContain(`Runs once at ${TOMORROW.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" })}`);
    expect(html).toMatch(/<button[^>]*>Cancel<\/button>/);
  });

  test("a refused cancel is said under the list", async () => {
    w = await testWorld();
    const html = summary(await payload(), { ...LATER, error: "No one-off run by that id is waiting for this workflow" });
    expect(html).toContain('role="alert"');
    expect(html).toContain("No one-off run by that id is waiting for this workflow");
  });

  test("the phone sheet offers it too, and lists what is waiting", async () => {
    w = await testWorld();
    await scheduleOneOffRun(w.db, SLUG, { runAt: TOMORROW }, NOW);
    const html = renderToStaticMarkup(
      <WorkflowsPhone
        workflows={await loadWorkflows(w.db, NOW, "phone")}
        detail={{ status: "ready", data: (await loadWorkflow(w.db, SLUG, NOW, "phone"))! }}
        openSlug={SLUG}
        onOpen={noop}
        onTogglePause={noop}
        onInvoke={noop}
        trigger={IDLE}
        later={LATER}
        edits={SETTLED}
      />,
    );
    expect(html).toMatch(/<button[^>]*>Run later<\/button>/);
    expect(html).toContain("Runs once at ");
    expect(html).toMatch(/<button[^>]*>Cancel<\/button>/);
  });
});

describe("a time typed in the browser", () => {
  test("is read as local time and sent as UTC", () => {
    expect(localToIso("2030-01-02T09:30")).toBe(new Date(2030, 0, 2, 9, 30).toISOString());
    expect(localToIso("2030-01-02T09:30")).toMatch(/Z$/);
  });

  test("is nothing until it is a time", () => {
    expect(localToIso("")).toBeNull();
    expect(localToIso("soon")).toBeNull();
  });
});

describe("the Run later form", () => {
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

  const button = (text: string) => {
    const found = [...container.querySelectorAll("button")].find((node) => node.textContent?.trim() === text);
    if (!found) throw new Error(`Missing button ${text}: ${container.textContent}`);
    return found;
  };
  const click = (text: string) => act(async () => button(text).click());
  /** Give a controlled input a value by handing its change handler one.
   *  React is loaded before this file makes a window, so it does not listen
   *  for input events here, and a dispatched one never reaches the handler. */
  const type = (input: Element, value: string) => act(async () => {
    const key = Object.keys(input).find((name) => name.startsWith("__reactProps$"));
    if (!key) throw new Error("React has not rendered this input");
    (input as unknown as Record<string, { onChange(event: { target: { value: string } }): void }>)[key]!.onChange({ target: { value } });
  });
  const whenField = () => container.querySelector('input[type="datetime-local"]')!;

  test("asks when, sends that time with the workflow's own inputs, and closes once the run is waiting", async () => {
    w = await testWorld();
    const sent: Array<{ at: string; args: Record<string, string> }> = [];
    const later: WorkflowLater = { ...LATER, onSchedule: async (at, args) => { sent.push({ at, args }); return true; } };
    const workflow = await payload();
    await act(async () => root.render(detail(workflow, later)));

    await click("Run later");
    expect(container.textContent).toContain("Run this later");
    expect(container.textContent).not.toContain("Run this now");
    // The workflow's own inputs are the same fields Run asks for.
    for (const input of workflow.inputs) expect(container.textContent).toContain(input.label);
    // No time yet, so nothing to schedule.
    expect(button("Schedule it").disabled).toBe(true);

    await type(whenField(), "2030-01-02T09:30");
    expect(button("Schedule it").disabled).toBe(false);
    await click("Schedule it");
    expect(sent).toHaveLength(1);
    expect(sent[0]!.at).toBe(new Date(2030, 0, 2, 9, 30).toISOString());
    expect(Object.keys(sent[0]!.args).sort()).toEqual(workflow.inputs.map((input) => input.name).sort());
    expect(container.textContent).not.toContain("Run this later");
  });

  test("stays open on a refusal, with the server's message and the time still in it", async () => {
    w = await testWorld();
    const refusing: WorkflowLater = { ...LATER, onSchedule: async () => false };
    await act(async () => root.render(detail(await payload(), refusing)));
    await click("Run later");
    await type(whenField(), "2030-01-02T09:30");
    await click("Schedule it");
    await act(async () => root.render(detail(await payload(), { ...refusing, error: "A one-off run needs a time still to come: to run it now, run it" })));

    expect(container.textContent).toContain("Run this later");
    expect(container.textContent).toContain("A one-off run needs a time still to come");
    expect((whenField() as unknown as HTMLInputElement).value).toBe("2030-01-02T09:30");
    // Said once, in the form, not a second time under the list.
    expect(container.querySelectorAll('[role="alert"]')).toHaveLength(0);
  });
});

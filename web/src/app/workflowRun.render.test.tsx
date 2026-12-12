// A skill-run workflow on the Workflows screen: the real payload of a real
// run, through the components that draw it. A run is made in a temporary
// database with a scripted model, so what is rendered is what the server
// would send.
import { afterEach, describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { and, eq, isNull } from "drizzle-orm";
import * as s from "../../../src/db/schema";
import { updateSkill } from "../../../src/db/skills";
import { loadWorkflow, type WorkflowDetailPayload } from "../../../src/db/queries/workflows";
import { requestSkillRun } from "../../../src/workflows/v2/runs";
import { NOW, call, childScript, parentScript, say, testWorld, type TestWorld } from "../../../src/workflows/v2/testing";
import { TracePane, WorkflowDetail, runGoing, type WorkflowEdits, type WorkflowTrigger } from "./WorkflowDetail";
import { WorkflowSkillTree } from "./WorkflowSkillTree";
import { SubagentResults } from "./WorkflowSubagents";
import type { WorkflowSubagentResult } from "./api";

let w: TestWorld;
afterEach(async () => {
  await w?.close();
});

const noop = () => {};
const IDLE: WorkflowTrigger = { pending: false, error: null, started: null, onRun: noop, onClear: noop };
const SETTLED: WorkflowEdits = { busy: false, error: null, onStop: noop, onInstructions: noop, onPermission: noop, onContinue: noop, onApprove: noop };
const WINDOW = { start: new Date(NOW.getTime() - 24 * 3600_000).toISOString(), end: NOW.toISOString() };

async function world(): Promise<void> {
  w = await testWorld();
  w.model.scripts.set("screenshot-ingestion", parentScript);
  w.model.scripts.set("ingest-screenshot", childScript);
}
const payload = async (): Promise<WorkflowDetailPayload> => (await loadWorkflow(w.db, "screenshot-ingestion", NOW))!;
const summary = (workflow: WorkflowDetailPayload) =>
  renderToStaticMarkup(
    <WorkflowDetail workflow={workflow} tab="Summary" onTab={noop} paused={false} onTogglePause={noop} onBack={noop} onInvoke={noop} trigger={IDLE} edits={SETTLED} />,
  );
const revoke = async () =>
  await w.db.update(s.workflowPermissions).set({ retiredAt: NOW })
    .where(and(eq(s.workflowPermissions.capability, "collections.write"), isNull(s.workflowPermissions.retiredAt)));

describe("the summary of a skill-run workflow", () => {
  test("at rest: the skills it runs, with their groups and their writes", async () => {
    await world();
    const html = summary(await payload());
    expect(html).toContain("Skills it runs");
    expect(html).toContain("Ingest one screenshot");
    expect(html).toContain("ingest-screenshot · subagent");
    expect(html).toContain("collections.write · allowed");
    expect(html).toContain(">tavily<");
    // Nothing to approve, so nothing asks.
    expect(html).not.toContain("Approve these skills");
  });

  test("waiting on an answer: the meter, the counts line and the three buttons", async () => {
    await world();
    await w.addScreenshot("shot-1");
    await w.addScreenshot("shot-2");
    await requestSkillRun(w.db, await w.workflow(), WINDOW, { now: NOW });
    await revoke();
    await w.runtime.queue.idle();

    const workflow = await payload();
    expect(runGoing(workflow)).toBe(true);
    const html = summary(workflow);
    expect(html).toContain("paused 2");
    expect(html).toContain("2 waiting");
    expect(html).toContain("Allow for this run");
    expect(html).toContain("Always allow for this workflow");
    expect(html).toContain("Don&#x27;t allow");
    expect(html).toContain("Kill run");
    // The write lost its answer, so the tree says it cannot run and offers no Approve.
    expect(html).toContain("It can&#x27;t run yet.");
    expect(html).toContain("collections.write · unanswered");
    expect(html).not.toContain("Approve these skills");
  });

  test("stopped: why, and Continue beside Run", async () => {
    await world();
    await updateSkill(w.db, "screenshot-ingestion", { maxSteps: 2 });
    await w.db.update(s.workflows).set({ approvedTree: { "screenshot-ingestion": 2, "ingest-screenshot": 1 } });
    w.model.scripts.set("screenshot-ingestion", (turn) =>
      turn.messages.at(-1)!.content.startsWith("This is your last turn") ? say("Out of steps.") : call("photos_fetch_screenshots", {}));
    await requestSkillRun(w.db, await w.workflow(), WINDOW, { now: NOW });
    await w.runtime.queue.idle();

    const html = summary(await payload());
    expect(html).toContain("This run stopped: it ran out of steps before finishing.");
    expect(html.match(/>Continue</g)).toHaveLength(2);
    expect(html).toContain("Kill run");
  });
});

describe("the skill tree", () => {
  test("an edited skill asks for approval, and offers it once every write has an answer", async () => {
    await world();
    await updateSkill(w.db, "ingest-screenshot", { instructions: "Look twice, then save it." });
    const tree = (await payload()).skill!;
    const html = renderToStaticMarkup(<WorkflowSkillTree tree={tree} busy={false} onApprove={noop} />);
    expect(html).toContain("These skills need your approval before it runs.");
    expect(html).toContain("The skill ingest-screenshot has changed since it was approved.");
    expect(html).toContain(">changed<");
    expect(html).toContain("Approve these skills");
  });
});

describe("the trace of a skill-run workflow", () => {
  test("the parent, its batch, the folded subagents, and what they were given", async () => {
    await world();
    await w.addScreenshot("shot-1", 2);
    await w.addScreenshot("shot-2", 1);
    await requestSkillRun(w.db, await w.workflow(), WINDOW, { now: NOW });
    await w.runtime.queue.idle();

    const workflow = await payload();
    const html = renderToStaticMarkup(<TracePane workflow={workflow} run={workflow.executions[0]!} />);
    expect(html).toContain("screenshot-ingestion");
    expect(html).toContain("batch 1 · ingest-screenshot");
    expect(html).toContain("2 × ingest-screenshot");
    expect(html).toContain("What its subagents were given");
    // The reference, never the content: kind, id and hash in mono.
    expect(html).toMatch(/photo · shot-1 · sha256 [a-f0-9]{12}/);
    expect(html).toContain("given to ingest-screenshot");
  });
});

describe("what each subagent came back with", () => {
  const result = (over: Partial<WorkflowSubagentResult>): WorkflowSubagentResult => ({
    id: over.key ?? "run", skill: "ingest-screenshot", state: "done", mark: "ok", key: "shot-1", items: 1, attempts: 1,
    outcome: "saved", reason: null, error: null, output: { outcome: "saved" }, private: false, ...over,
  });

  test("a real run: each subagent's key, outcome and reason, on the trace", async () => {
    await world();
    await w.addScreenshot("shot-1", 2);
    await w.addScreenshot("shot-2", 1);
    w.model.scripts.set("ingest-screenshot", (turn) =>
      /uuid: shot-2/.test(turn.opening.content) ? call("submit_result", { outcome: "rejected", reason: "a settings screen" }) : childScript(turn));
    await requestSkillRun(w.db, await w.workflow(), WINDOW, { now: NOW });
    await w.runtime.queue.idle();

    const workflow = await payload();
    const html = renderToStaticMarkup(<TracePane workflow={workflow} run={workflow.executions[0]!} />);
    expect(html).toContain("What each subagent came back with");
    expect(html).toContain("saved 1 · rejected 1");
    // The rejected one leads, with its reason in the open.
    expect(html).toMatch(/shot-2.*rejected.*a settings screen.*shot-1/s);
    // The saved one answered with more than an outcome, so its answer can be opened.
    expect(html.match(/Read its answer/g)).toHaveLength(1);
  });

  test("a failed one shows its error, a kept-separate one its reason, without opening anything", () => {
    const html = renderToStaticMarkup(
      <SubagentResults
        subagents={[
          result({ key: "shot-1" }),
          result({ key: "shot-2", outcome: "kept_separate", reason: "not the same film", output: { outcome: "kept_separate", reason: "not the same film" } }),
          result({ key: "shot-3", state: "dead", mark: "failed", outcome: null, error: "the image could not be read", output: null, attempts: 3 }),
        ]}
      />,
    );
    expect(html).toMatch(/shot-3.*dead.*3 attempts.*the image could not be read.*shot-2.*kept_separate.*not the same film.*shot-1/s);
    expect(html).toContain("saved 1 · kept_separate 1 · dead 1");
    // An answer that is only an outcome and a reason has nothing more to open.
    expect(html).not.toContain("Read its answer");
  });

  test("a reducer's answer arrives open and is drawn to be read, not as JSON", () => {
    const html = renderToStaticMarkup(
      <SubagentResults
        subagents={[
          result({ key: "shot-1" }),
          result({
            id: "digest", skill: "digest-conversations", key: "batch-1", items: 2, private: true, outcome: null,
            output: { summary: "Two invented conversations.", action_items: [{ what: "Reply about the picnic", due_by: "Friday" }], openQuestions: [] },
          }),
        ]}
      />,
    );
    expect(html).toContain("digest-conversations");
    expect(html).toContain("private source · not traced");
    expect(html).toContain("2 items");
    expect(html).toContain("Two invented conversations.");
    expect(html).toContain(">action items<");
    expect(html).toContain(">due by<");
    expect(html).toContain("Reply about the picnic");
    expect(html).toContain(">open questions<");
    expect(html).not.toContain("&quot;summary&quot;");
  });

  test("a long list shows the first ten, attention first, and offers the rest", () => {
    const many = Array.from({ length: 14 }, (_, i) => result({ id: `r${i}`, key: `shot-${i + 1}` }));
    many[13] = result({ id: "r13", key: "shot-14", outcome: "rejected", reason: "a blank page" });
    const html = renderToStaticMarkup(<SubagentResults subagents={many} />);
    expect(html).toContain("Show all 14");
    expect(html).toContain("a blank page");
    expect(html).not.toContain(">shot-13<");
  });

  test("a run with no subagents draws nothing", () => {
    expect(renderToStaticMarkup(<SubagentResults subagents={[]} />)).toBe("");
  });
});

describe("the permission question's buttons", () => {
  test("wrap rather than run past the card", async () => {
    await world();
    await w.addScreenshot("shot-1");
    await requestSkillRun(w.db, await w.workflow(), WINDOW, { now: NOW });
    await revoke();
    await w.runtime.queue.idle();
    const html = summary(await payload());
    expect(html).toMatch(/<div style="display:flex;flex-wrap:wrap;[^"]*"><button[^>]*>Allow for this run<\/button>/);
  });
});

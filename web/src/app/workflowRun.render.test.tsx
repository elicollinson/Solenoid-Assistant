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
const payload = (): WorkflowDetailPayload => loadWorkflow(w.db, "screenshot-ingestion", NOW)!;
const summary = (workflow: WorkflowDetailPayload) =>
  renderToStaticMarkup(
    <WorkflowDetail workflow={workflow} tab="Summary" onTab={noop} paused={false} onTogglePause={noop} onBack={noop} onInvoke={noop} trigger={IDLE} edits={SETTLED} />,
  );
const revoke = () =>
  w.db.update(s.workflowPermissions).set({ retiredAt: NOW })
    .where(and(eq(s.workflowPermissions.capability, "collections.write"), isNull(s.workflowPermissions.retiredAt))).run();

describe("the summary of a skill-run workflow", () => {
  test("at rest: the skills it runs, with their groups and their writes", async () => {
    await world();
    const html = summary(payload());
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
    w.addScreenshot("shot-1");
    w.addScreenshot("shot-2");
    requestSkillRun(w.db, w.workflow, WINDOW, { now: NOW });
    revoke();
    await w.runtime.queue.idle();

    const workflow = payload();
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
    updateSkill(w.db, "screenshot-ingestion", { maxSteps: 2 });
    w.db.update(s.workflows).set({ approvedTree: { "screenshot-ingestion": 2, "ingest-screenshot": 1 } }).run();
    w.model.scripts.set("screenshot-ingestion", (turn) =>
      turn.messages.at(-1)!.content.startsWith("This is your last turn") ? say("Out of steps.") : call("photos_fetch_screenshots", {}));
    requestSkillRun(w.db, w.workflow, WINDOW, { now: NOW });
    await w.runtime.queue.idle();

    const html = summary(payload());
    expect(html).toContain("This run stopped: it ran out of steps before finishing.");
    expect(html.match(/>Continue</g)).toHaveLength(2);
    expect(html).toContain("Kill run");
  });
});

describe("the skill tree", () => {
  test("an edited skill asks for approval, and offers it once every write has an answer", async () => {
    await world();
    updateSkill(w.db, "ingest-screenshot", { instructions: "Look twice, then save it." });
    const tree = payload().skill!;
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
    w.addScreenshot("shot-1", 2);
    w.addScreenshot("shot-2", 1);
    requestSkillRun(w.db, w.workflow, WINDOW, { now: NOW });
    await w.runtime.queue.idle();

    const workflow = payload();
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

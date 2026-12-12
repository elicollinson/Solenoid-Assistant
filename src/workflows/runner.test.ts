// Asking for a workflow run by slug, minus the worker.
//
// The catalog goes into the database, its workflows are linked to their
// skills, and a run is asked for. What is worth guarding here is the request:
// what the surface is told can run, the row a request leaves, and each way one
// is refused. What a run does once the worker claims it is ./v2/'s to test.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { type Db } from "../db";
import { createTestDb } from "../db/test";
import * as s from "../db/schema";
import { loadWorkflow, loadWorkflows } from "../db/queries/workflows";
import { ensureBuiltinSkills } from "../db/skills";
import { eq } from "drizzle-orm";
import { WORKFLOW_CATALOG } from "./catalog";
import {
  NotRunningError,
  NotRunnableError,
  UnknownWorkflowError,
  WorkflowArgsError,
  isRunnable,
  requestWorkflowRun,
  stopWorkflow,
} from "./runner";
import { syncWorkflowCatalog } from "./sync";
import { linkCatalogSkills } from "./v2/link";

let db: Db;
let teardown: () => Promise<void>;

/** The catalog on the surface, each workflow linked to the skill behind it. */
async function seed(): Promise<void> {
  await syncWorkflowCatalog(db);
  await ensureBuiltinSkills(db);
  await linkCatalogSkills(db);
}

beforeEach(async () => {
  const t = await createTestDb("workflows-runner");
  db = t.db; teardown = t.teardown;
});

afterEach(async () => {
  await teardown();
});

describe("putting the catalog on the surface", () => {
  test("adds every catalogued workflow once, however often it runs", async () => {
    const first = await syncWorkflowCatalog(db);
    expect(first.added).toBe(WORKFLOW_CATALOG.length);

    const again = await syncWorkflowCatalog(db);
    expect(again.added).toBe(0);
    expect(again.updated).toBe(0);

    const rows = await db.select().from(s.workflows);
    expect(rows.length).toBe(WORKFLOW_CATALOG.length);
  });

  test("gives the table a cadence to draw and marks the rows runnable", async () => {
    await seed();
    const list = await loadWorkflows(db);

    expect(list.rows.every((row) => row.runnable)).toBe(true);
    expect(list.rows.find((row) => row.slug === "log-monitoring")?.cadence).toBe("Hourly");
    expect(list.rows.find((row) => row.slug === "message-extraction")?.cadence).toBe("On demand");
    expect(list.rows.find((row) => row.slug === "message-extraction")?.last).toBe("Never run");
  });

  test("says what it is doing in a word, before it has ever run", async () => {
    await seed();
    expect((await loadWorkflow(db, "log-monitoring"))?.badge).toBe("never run");
  });

  test("hands the detail pane what the workflow is and what it takes", async () => {
    await seed();
    const detail = await loadWorkflow(db, "message-extraction");

    expect(detail?.runnable).toBe(true);
    expect(detail?.description).toContain("injected instructions");
    expect(detail?.inputs.map((input) => input.name)).toEqual(["start", "end"]);
    expect(detail?.inputs[0]?.kind).toBe("datetime");
  });

  test("a row with no skill behind it is on the list and cannot be run", async () => {
    await seed();
    const now = new Date();
    await db.insert(s.entities).values({ id: "retired", kind: "workflow", createdAt: now, updatedAt: now });
    await db.insert(s.workflows)
      .values({ id: "retired", slug: "weather-briefing", name: "Weather briefing", triggerKind: "schedule", createdAt: now })
      ;

    expect((await loadWorkflows(db)).rows.find((row) => row.slug === "weather-briefing")?.runnable).toBe(false);
    expect((await loadWorkflow(db, "weather-briefing"))?.runnable).toBe(false);
    expect(await isRunnable(db, "weather-briefing")).toBe(false);
    expect(await isRunnable(db, "log-monitoring")).toBe(true);
    expect(await isRunnable(db, "nonsense")).toBe(false);
    await expect(requestWorkflowRun(db, "weather-briefing", { city: "Lisbon" })).rejects.toThrow(NotRunnableError);
    expect((await db.select().from(s.workflowRuns)).length).toBe(0);
  });
});

describe("asking for a run", () => {
  test("leaves it queued for the worker, numbered after the last one", async () => {
    await seed();
    const first = await requestWorkflowRun(db, "log-monitoring", { dryRun: "true" });
    expect(first.ordinal).toBe(1);

    const [run] = await db.select().from(s.workflowRuns).where(eq(s.workflowRuns.id, first.runId));
    expect(run).toMatchObject({ state: "queued", trigger: "manual", triggeredBy: "user", startedAt: null });
    expect((await loadWorkflow(db, "log-monitoring"))?.executions[0]?.label).toBe("Run 1");

    await db.update(s.workflowRuns).set({ state: "done" }).where(eq(s.workflowRuns.id, first.runId));
    const second = await requestWorkflowRun(db, "log-monitoring", {}, { trigger: "schedule" });
    expect(second.ordinal).toBe(2);
    const [next] = await db.select().from(s.workflowRuns).where(eq(s.workflowRuns.id, second.runId));
    expect(next).toMatchObject({ state: "queued", trigger: "schedule", triggeredBy: "system" });
  });
});

describe("what will not start", () => {
  test("a slug this database has never heard of", async () => {
    await seed();
    await expect(requestWorkflowRun(db, "nonsense", {})).rejects.toThrow(UnknownWorkflowError);
  });

  test("one you paused", async () => {
    await seed();
    await db.update(s.workflows)
      .set({ pausedAt: new Date(), pausedBy: "user" })
      .where(eq(s.workflows.slug, "log-monitoring"))
      ;

    await expect(requestWorkflowRun(db, "log-monitoring", {})).rejects.toThrow(/you paused it/);
  });

  test("one that already has a run going, whoever asks", async () => {
    await seed();
    await requestWorkflowRun(db, "log-monitoring", {});
    await expect(requestWorkflowRun(db, "log-monitoring", {}, { trigger: "schedule" })).rejects.toThrow(NotRunnableError);
    expect((await db.select().from(s.workflowRuns)).length).toBe(1);
  });

  test("arguments the workflow won't take — and no run row is left behind", async () => {
    await seed();
    await expect(requestWorkflowRun(db, "log-monitoring", { city: "Lisbon" })).rejects.toThrow(WorkflowArgsError);
    expect((await db.select().from(s.workflowRuns)).length).toBe(0);
  });
});

describe("stopping one", () => {
  test("refuses when there is nothing going", async () => {
    await seed();
    await expect(stopWorkflow(db, "nonsense")).rejects.toThrow(UnknownWorkflowError);
    const now = new Date();
    await db.insert(s.entities).values({ id: "retired", kind: "workflow", createdAt: now, updatedAt: now });
    await db.insert(s.workflows)
      .values({ id: "retired", slug: "weather-briefing", name: "Weather briefing", triggerKind: "schedule", createdAt: now })
      ;
    await expect(stopWorkflow(db, "weather-briefing")).rejects.toThrow(NotRunningError);
  });
});

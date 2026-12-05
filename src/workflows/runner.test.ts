// Asking for a workflow run by slug, minus the worker.
//
// The catalog goes into the database, its workflows are linked to their
// skills, and a run is asked for. What is worth guarding here is the request:
// what the surface is told can run, the row a request leaves, and each way one
// is refused. What a run does once the worker claims it is ./v2/'s to test.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDb, runMigrations, type Db } from "../db";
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

let dir: string;
let db: Db;

/** The catalog on the surface, each workflow linked to the skill behind it. */
function seed(): void {
  syncWorkflowCatalog(db);
  ensureBuiltinSkills(db);
  linkCatalogSkills(db);
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "solenoid-runner-"));
  db = createDb(join(dir, "test.db"));
  runMigrations(db);
});

afterEach(() => {
  db.$client.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("putting the catalog on the surface", () => {
  test("adds every catalogued workflow once, however often it runs", () => {
    const first = syncWorkflowCatalog(db);
    expect(first.added).toBe(WORKFLOW_CATALOG.length);

    const again = syncWorkflowCatalog(db);
    expect(again.added).toBe(0);
    expect(again.updated).toBe(0);

    const rows = db.select().from(s.workflows).all();
    expect(rows.length).toBe(WORKFLOW_CATALOG.length);
  });

  test("gives the table a cadence to draw and marks the rows runnable", () => {
    seed();
    const list = loadWorkflows(db);

    expect(list.rows.every((row) => row.runnable)).toBe(true);
    expect(list.rows.find((row) => row.slug === "log-monitoring")?.cadence).toBe("Hourly");
    expect(list.rows.find((row) => row.slug === "message-extraction")?.cadence).toBe("On demand");
    expect(list.rows.find((row) => row.slug === "message-extraction")?.last).toBe("Never run");
  });

  test("says what it is doing in a word, before it has ever run", () => {
    seed();
    expect(loadWorkflow(db, "log-monitoring")?.badge).toBe("never run");
  });

  test("hands the detail pane what the workflow is and what it takes", () => {
    seed();
    const detail = loadWorkflow(db, "message-extraction");

    expect(detail?.runnable).toBe(true);
    expect(detail?.description).toContain("injected instructions");
    expect(detail?.inputs.map((input) => input.name)).toEqual(["start", "end"]);
    expect(detail?.inputs[0]?.kind).toBe("datetime");
  });

  test("a row with no skill behind it is on the list and cannot be run", () => {
    seed();
    const now = new Date();
    db.insert(s.entities).values({ id: "retired", kind: "workflow", createdAt: now, updatedAt: now }).run();
    db.insert(s.workflows)
      .values({ id: "retired", slug: "weather-briefing", name: "Weather briefing", triggerKind: "schedule", createdAt: now })
      .run();

    expect(loadWorkflows(db).rows.find((row) => row.slug === "weather-briefing")?.runnable).toBe(false);
    expect(loadWorkflow(db, "weather-briefing")?.runnable).toBe(false);
    expect(isRunnable(db, "weather-briefing")).toBe(false);
    expect(isRunnable(db, "log-monitoring")).toBe(true);
    expect(isRunnable(db, "nonsense")).toBe(false);
    expect(() => requestWorkflowRun(db, "weather-briefing", { city: "Lisbon" })).toThrow(NotRunnableError);
    expect(db.select().from(s.workflowRuns).all().length).toBe(0);
  });
});

describe("asking for a run", () => {
  test("leaves it queued for the worker, numbered after the last one", () => {
    seed();
    const first = requestWorkflowRun(db, "log-monitoring", { dryRun: "true" });
    expect(first.ordinal).toBe(1);

    const [run] = db.select().from(s.workflowRuns).where(eq(s.workflowRuns.id, first.runId)).all();
    expect(run).toMatchObject({ state: "queued", trigger: "manual", triggeredBy: "user", startedAt: null });
    expect(loadWorkflow(db, "log-monitoring")?.executions[0]?.label).toBe("Run 1");

    db.update(s.workflowRuns).set({ state: "done" }).where(eq(s.workflowRuns.id, first.runId)).run();
    const second = requestWorkflowRun(db, "log-monitoring", {}, { trigger: "schedule" });
    expect(second.ordinal).toBe(2);
    const [next] = db.select().from(s.workflowRuns).where(eq(s.workflowRuns.id, second.runId)).all();
    expect(next).toMatchObject({ state: "queued", trigger: "schedule", triggeredBy: "system" });
  });
});

describe("what will not start", () => {
  test("a slug this database has never heard of", () => {
    seed();
    expect(() => requestWorkflowRun(db, "nonsense", {})).toThrow(UnknownWorkflowError);
  });

  test("one you paused", () => {
    seed();
    db.update(s.workflows)
      .set({ pausedAt: new Date(), pausedBy: "user" })
      .where(eq(s.workflows.slug, "log-monitoring"))
      .run();

    expect(() => requestWorkflowRun(db, "log-monitoring", {})).toThrow(/you paused it/);
  });

  test("one that already has a run going, whoever asks", () => {
    seed();
    requestWorkflowRun(db, "log-monitoring", {});
    expect(() => requestWorkflowRun(db, "log-monitoring", {}, { trigger: "schedule" })).toThrow(NotRunnableError);
    expect(db.select().from(s.workflowRuns).all().length).toBe(1);
  });

  test("arguments the workflow won't take — and no run row is left behind", () => {
    seed();
    expect(() => requestWorkflowRun(db, "log-monitoring", { city: "Lisbon" })).toThrow(WorkflowArgsError);
    expect(db.select().from(s.workflowRuns).all().length).toBe(0);
  });
});

describe("stopping one", () => {
  test("refuses when there is nothing going", async () => {
    seed();
    await expect(stopWorkflow(db, "nonsense")).rejects.toThrow(UnknownWorkflowError);
    const now = new Date();
    db.insert(s.entities).values({ id: "retired", kind: "workflow", createdAt: now, updatedAt: now }).run();
    db.insert(s.workflows)
      .values({ id: "retired", slug: "weather-briefing", name: "Weather briefing", triggerKind: "schedule", createdAt: now })
      .run();
    await expect(stopWorkflow(db, "weather-briefing")).rejects.toThrow(NotRunningError);
  });
});

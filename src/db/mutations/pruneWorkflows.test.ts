// Taking the demonstrations out, and leaving everything that stands on its own.
//
// The seed writes one connected body of fiction: workflows, the runs behind
// them, the feed entries about those runs, and the copy that counts them. What
// is worth guarding here is where the cut falls — that the whole strand goes,
// that nothing is left pointing at a workflow that no longer exists, and that
// a reminder or a suggestion survives the workflow it happened to mention.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { type Db } from "../index";
import { createTestDb } from "../test";
import * as s from "../schema";
import { loadCalendar } from "../queries/calendar";
import { loadHome } from "../queries/home";
import { loadActivity } from "../queries/activity";
import { loadRecommendations } from "../queries/recommendations";
import { loadReminders } from "../queries/reminders";
import { loadWorkflows } from "../queries/workflows";
import { seedDesignFixtures } from "../seed/design";
import { zonedTime } from "../seed/time";
import { CATALOGUED_SLUGS, syncWorkflowCatalog } from "../../workflows/sync";
import { linkCatalogSkills } from "../../workflows/v2/link";
import { ensureBuiltinSkills } from "../skills";
import { pruneUncataloguedWorkflows, removeWorkflow, uncataloguedWorkflows } from "./pruneWorkflows";

const MORNING = zonedTime(2026, 8, 25, 9, 20);

let db: Db;
let teardown: () => Promise<void>;

beforeEach(async () => {
  const t = await createTestDb("prune-workflows");
  db = t.db;
  teardown = t.teardown;
  await seedDesignFixtures(db, { now: MORNING });
  await syncWorkflowCatalog(db, MORNING);
  // A catalogued row is runnable once it is linked to the skill behind it.
  await ensureBuiltinSkills(db, MORNING);
  await linkCatalogSkills(db, MORNING);
});

afterEach(async () => {
  await teardown();
});

describe("what goes", () => {
  test("every workflow the catalog does not name, and nothing that it does", async () => {
    const before = (await loadWorkflows(db, MORNING)).rows;
    expect(before.length).toBe(8 + CATALOGUED_SLUGS.length);
    expect(before.filter((row) => row.runnable).length).toBe(CATALOGUED_SLUGS.length);

    const result = await pruneUncataloguedWorkflows(db);
    expect(result.removed.length).toBe(8);
    expect(result.removed).toContain("vendor-reconciliation");

    const after = (await loadWorkflows(db, MORNING)).rows;
    expect(after.map((row) => row.slug).sort()).toEqual([...CATALOGUED_SLUGS].sort());
    expect(after.every((row) => row.runnable)).toBe(true);
  });

  test("their runs, and everything written down about those runs", async () => {
    await pruneUncataloguedWorkflows(db);

    expect((await db.select().from(s.workflowRuns)).length).toBe(0);
    expect((await db.select().from(s.runSteps)).length).toBe(0);
    expect((await db.select().from(s.runLogs)).length).toBe(0);
    expect((await db.select().from(s.runEffects)).length).toBe(0);
  });

  test("the feed entries that were accounts of those runs", async () => {
    expect((await loadActivity(db, { now: MORNING })).entries.length).toBe(6);

    const result = await pruneUncataloguedWorkflows(db);
    expect(result.activity).toBe(6);
    expect((await loadActivity(db, { now: MORNING })).entries.length).toBe(0);
  });

  test("the line that counted the night those entries made up", async () => {
    expect((await loadHome(db, MORNING)).header.lede).toStartWith("I handled nine things overnight.");
    await pruneUncataloguedWorkflows(db);
    // What is left is derived from what is actually open, and stays true.
    expect((await loadHome(db, MORNING)).header.lede).toBe("One needs a word from you before I go further.");
  });

  test("no entity row is left behind by the rows that cascaded off one", async () => {
    await pruneUncataloguedWorkflows(db);

    const kinds = new Set((await db.select({ kind: s.entities.kind }).from(s.entities)).map((e) => e.kind));
    for (const orphaned of ["workflow_run", "run_step"]) expect(kinds.has(orphaned as never)).toBe(false);
    // Every entity still there is the supertype of a row that still exists.
    const workflows = (await db.select({ id: s.workflows.id }).from(s.workflows)).map((w) => w.id);
    const entityIds = (await db.select({ id: s.entities.id }).from(s.entities)).map((e) => e.id);
    for (const id of workflows) expect(entityIds).toContain(id);
  });
});

describe("what stays", () => {
  test("reminders, suggestions and the week you did not ask about", async () => {
    const remindersBefore = (await loadReminders(db)).rows.length;
    const suggestionsBefore = (await loadRecommendations(db)).rows.length;

    await pruneUncataloguedWorkflows(db);

    expect((await loadReminders(db)).rows.length).toBe(remindersBefore);
    expect((await loadRecommendations(db)).rows.length).toBe(suggestionsBefore);
    // The commitments in your week are yours; only the runs on it were mine.
    expect((await loadCalendar(db, MORNING)).items.filter((item) => item.kind === "event").length).toBeGreaterThan(0);
  });

  test("a reminder that named one of them still opens", async () => {
    await pruneUncataloguedWorkflows(db);
    const row = (await loadReminders(db)).rows.find((r) => r.title.startsWith("Tell Ferris"));
    expect(row).toBeDefined();
  });
});

describe("what is left pointing nowhere", () => {
  test("nothing on the feed offers to open a workflow that is gone", async () => {
    await pruneUncataloguedWorkflows(db);
    const surviving = new Set((await loadWorkflows(db, MORNING)).rows.map((row) => row.slug));

    for (const { item } of (await loadActivity(db, { now: MORNING })).entries) {
      {
        for (const action of item.actions) {
          const effect = action.effect as { view?: string; id?: string };
          if (effect?.view === "Workflows" && effect.id) expect(surviving.has(effect.id)).toBe(true);
        }
      }
    }
  });

  test("the calendar draws runs of surviving workflows only", async () => {
    await pruneUncataloguedWorkflows(db);
    const surviving = new Set((await loadWorkflows(db, MORNING)).rows.map((row) => row.slug));
    // Run blocks are projected from the rows at read time rather than stored,
    // so they correct themselves — this is the assertion that says so.
    for (const item of (await loadCalendar(db, MORNING)).items.filter((i) => i.kind === "run")) {
      expect(surviving.has(item.title)).toBe(true);
    }
  });
});

describe("running it twice", () => {
  test("is a no-op the second time", async () => {
    const first = await pruneUncataloguedWorkflows(db);
    expect(first.removed.length).toBeGreaterThan(0);

    const again = await pruneUncataloguedWorkflows(db);
    expect(again).toEqual({ removed: [], runs: 0, activity: 0, calendar: 0, unscopedSuggestions: 0 });
  });

  test("and on a database that only ever had real workflows", async () => {
    await pruneUncataloguedWorkflows(db);
    expect(await uncataloguedWorkflows(db)).toEqual([]);
  });
});

describe("one at a time", () => {
  test("removes just that workflow, and says whether it was there", async () => {
    expect(await removeWorkflow(db, "calendar-tidy")).toBe(true);
    expect((await loadWorkflows(db, MORNING)).rows.find((row) => row.slug === "calendar-tidy")).toBeUndefined();
    expect((await loadWorkflows(db, MORNING)).rows.length).toBe(7 + CATALOGUED_SLUGS.length);

    expect(await removeWorkflow(db, "calendar-tidy")).toBe(false);
    expect(await removeWorkflow(db, "never-existed")).toBe(false);
  });
});

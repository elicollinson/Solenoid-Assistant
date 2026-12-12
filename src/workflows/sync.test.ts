// The catalog seeds; it does not synchronise.
//
// This file exists because of one incident and guards against its return. The
// agent was asked to run iMessage extraction daily at 3am. It wrote
// `FREQ=DAILY;BYHOUR=3;BYMINUTE=0` into `workflow_schedules`, the Workflows
// screen drew it, the calendar laid it out, and the next server boot DELETED
// the row — because the catalog entry says `rrule: null` and boot called a
// function that read null as "there must be no schedule".
//
// Nothing was logged. The only trace was that 3am came and went.
//
// So the property under test is not "sync works". It is: A RESTART CHANGES
// NOTHING. Everything below is a way of saying that.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { type Db } from "../db";
import { createTestDb } from "../db/test";
import * as s from "../db/schema";
import { loadWorkflow } from "../db/queries/workflows";
import { describeDrift, syncWorkflowCatalog } from "./sync";

let db: Db;
let teardown: () => Promise<void>;

beforeEach(async () => {
  const t = await createTestDb("workflow-sync");
  db = t.db;
  teardown = t.teardown;
});

afterEach(async () => {
  await teardown();
});

const scheduleFor = async (slug: string) => {
  const [row] = await db
    .select({ rrule: s.workflowSchedules.rrule, label: s.workflowSchedules.label })
    .from(s.workflowSchedules)
    .innerJoin(s.workflows, eq(s.workflows.id, s.workflowSchedules.workflowId))
    .where(eq(s.workflows.slug, slug));
  return row;
};

const idOf = async (slug: string) => {
  const [row] = await db.select({ id: s.workflows.id }).from(s.workflows).where(eq(s.workflows.slug, slug));
  return row!.id;
};

describe("seeding", () => {
  test("puts the catalog in, and says nothing changed the second time", async () => {
    const first = await syncWorkflowCatalog(db);
    expect(first.added).toBeGreaterThan(0);
    expect(await syncWorkflowCatalog(db)).toEqual({ added: 0, updated: 0 });
  });

  test("gives a workflow the catalog's schedule when it has none", async () => {
    await syncWorkflowCatalog(db);
    // The catalog ships this one hourly.
    expect((await scheduleFor("log-monitoring"))?.rrule).toBe("FREQ=HOURLY;BYMINUTE=0");
  });

  test("ships message-extraction unscheduled, and does not invent one", async () => {
    await syncWorkflowCatalog(db);
    expect(await scheduleFor("message-extraction")).toBeUndefined();
  });
});

describe("what a restart must not do", () => {
  // The incident, exactly.
  test("a schedule the agent added to an unscheduled workflow survives", async () => {
    await syncWorkflowCatalog(db);
    await db.insert(s.workflowSchedules)
      .values({
        id: "sched-agent-1",
        workflowId: await idOf("message-extraction"),
        rrule: "FREQ=DAILY;BYHOUR=3;BYMINUTE=0",
        label: "Daily, 03:00",
        enabled: true,
      });

    await syncWorkflowCatalog(db);

    expect(await scheduleFor("message-extraction")).toEqual({
      rrule: "FREQ=DAILY;BYHOUR=3;BYMINUTE=0",
      label: "Daily, 03:00",
    });
  });

  // The other half of the same mistake: where the catalog HAS an opinion, it
  // used to win. A schedule moved through the screen is a decision, and the
  // catalog is a default — defaults do not overrule decisions.
  test("a schedule moved away from the catalog's time stays moved", async () => {
    await syncWorkflowCatalog(db);
    await db.update(s.workflowSchedules)
      .set({ rrule: "FREQ=DAILY;BYHOUR=5;BYMINUTE=30", label: "Daily, 05:30" })
      .where(eq(s.workflowSchedules.workflowId, await idOf("log-monitoring")));

    await syncWorkflowCatalog(db);

    expect(await scheduleFor("log-monitoring")).toEqual({
      rrule: "FREQ=DAILY;BYHOUR=5;BYMINUTE=30",
      label: "Daily, 05:30",
    });
  });

  test("nor does it un-pause, re-enable, or forget the arguments", async () => {
    await syncWorkflowCatalog(db);
    const id = await idOf("log-monitoring");
    await db.update(s.workflows).set({ pausedAt: new Date() }).where(eq(s.workflows.id, id));
    await db.update(s.workflowSchedules)
      .set({ enabled: false, args: { dryRun: true } })
      .where(eq(s.workflowSchedules.workflowId, id));

    await syncWorkflowCatalog(db);

    const [after] = await db.select().from(s.workflowSchedules).where(eq(s.workflowSchedules.workflowId, id));
    expect(after?.enabled).toBe(false);
    expect(after?.args).toEqual({ dryRun: true });
    const [paused] = await db.select().from(s.workflows).where(eq(s.workflows.id, id));
    expect(paused?.pausedAt).not.toBeNull();
  });
});

// `tavily.write` shipped as a seeded allow on screenshot-ingestion until web
// search became a read. Databases seeded before that still hold the rows, and
// a sync that never deletes has to be at peace with a rule the catalog no
// longer mentions.
describe("a permission the catalog used to ship", () => {
  const rules = async () =>
    await db
      .select({ capability: s.workflowPermissions.capability, mode: s.workflowPermissions.mode, retiredAt: s.workflowPermissions.retiredAt })
      .from(s.workflowPermissions)
      .where(eq(s.workflowPermissions.workflowId, await idOf("screenshot-ingestion")));

  test("is no longer seeded", async () => {
    await syncWorkflowCatalog(db);
    expect((await rules()).map((r) => r.capability)).toEqual(["collections.write"]);
  });

  test("is left exactly as it was when it is already there, live or retired", async () => {
    await syncWorkflowCatalog(db);
    const workflowId = await idOf("screenshot-ingestion");
    const retiredAt = new Date("2026-11-01T00:00:00Z");
    await db.insert(s.workflowPermissions)
      .values([
        { id: "old-tavily-retired", workflowId, capability: "tavily.write", mode: "ask", createdAt: retiredAt, createdBy: "user", retiredAt },
        { id: "old-tavily-live", workflowId, capability: "tavily.write", mode: "allow", createdAt: retiredAt, createdBy: "agent" },
      ]);
    const before = await rules();

    expect(await syncWorkflowCatalog(db)).toEqual({ added: 0, updated: 0 });
    expect(await rules()).toEqual(before);

    // And the screen still draws it, as a rule nothing in this build checks.
    const drawn = (await loadWorkflow(db, "screenshot-ingestion"))!.permissions.find((p) => p.capability === "tavily.write");
    expect(drawn).toMatchObject({ label: "Tavily Write", tools: [], mode: "allow", scope: "workflow" });
  });
});

describe("describeDrift", () => {
  test("names what has never been seeded, so boot can say so", async () => {
    const drift = await describeDrift(db, () => true);
    expect(drift.unseeded).toContain("message-extraction");
    expect(drift.unrunnable).toEqual([]);
  });

  test("names a live schedule with no skill behind it — the silent kind of broken", async () => {
    await syncWorkflowCatalog(db);
    expect((await describeDrift(db, () => false)).unrunnable).toContain("log-monitoring");
    expect((await describeDrift(db, () => true)).unrunnable).toEqual([]);
  });

  test("looks and does not touch", async () => {
    await syncWorkflowCatalog(db);
    const before = await db.select().from(s.workflowSchedules);
    await describeDrift(db, () => false);
    expect(await db.select().from(s.workflowSchedules)).toEqual(before);
  });
});

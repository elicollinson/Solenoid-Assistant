// Everything the record can be told about a workflow, and what the surface
// reads back.
//
// Each test writes through the mutation and then asks the same query the screen
// asks, because the pair is the contract: a pause that the table still draws as
// running, or a rule that the pane still shows the old text for, is the bug
// worth catching here. The versioned writes — the standing instruction and the
// permissions — are also checked for what they KEPT, since a run in June has to
// stay readable against June's rules.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { and, desc, eq, isNull } from "drizzle-orm";
import { type Db } from "../index";
import { createTestDb } from "../test";
import * as s from "../schema";
import { loadWorkflow, loadWorkflows } from "../queries/workflows";
import { syncWorkflowCatalog } from "../../workflows/sync";
import { addPlainWorkflow } from "../../workflows/v2/testing";
import {
  NoSuchWorkflowError,
  NoSuchWorkflowPermissionError,
  grantWorkflowPermission,
  revokeWorkflowPermission,
  setWorkflowInstructions,
  setWorkflowPaused,
  setWorkflowSchedule,
  setWorkflowSummary,
} from "./workflows";

let db: Db;
let teardown: () => Promise<void>;

const rules = async () =>
  await db
    .select()
    .from(s.workflowInstructions)
    .orderBy(desc(s.workflowInstructions.version));

beforeEach(async () => {
  ({ db, teardown } = await createTestDb("workflows-mutations"));
  await syncWorkflowCatalog(db);
  await addPlainWorkflow(db, "weather-briefing");
});

afterEach(async () => {
  await teardown();
});

describe("pausing", () => {
  test("reads through the table and the detail, and names who did it", async () => {
    await setWorkflowPaused(db, "weather-briefing", true);

    const row = (await loadWorkflows(db)).rows.find((r) => r.slug === "weather-briefing");
    expect(row?.paused).toBe(true);
    expect(row?.state).toBe("idle");
    expect(row?.last).toStartWith("Paused by you on");
    expect((await loadWorkflow(db, "weather-briefing"))?.paused).toBe(true);

    const [stored] = await db.select().from(s.workflows).where(eq(s.workflows.slug, "weather-briefing"));
    expect(stored?.pausedBy).toBe("user");
  });

  test("resuming clears it rather than leaving who paused it behind", async () => {
    await setWorkflowPaused(db, "weather-briefing", true);
    await setWorkflowPaused(db, "weather-briefing", false);

    const [stored] = await db.select().from(s.workflows).where(eq(s.workflows.slug, "weather-briefing"));
    expect(stored?.pausedAt).toBeNull();
    expect(stored?.pausedBy).toBeNull();
    expect((await loadWorkflow(db, "weather-briefing"))?.paused).toBe(false);
  });

  test("pausing what is already paused does not move the timestamp", async () => {
    await setWorkflowPaused(db, "weather-briefing", true, new Date("2026-08-01T09:00:00Z"));
    await setWorkflowPaused(db, "weather-briefing", true, new Date("2026-08-20T09:00:00Z"));

    const [stored] = await db.select().from(s.workflows).where(eq(s.workflows.slug, "weather-briefing"));
    expect(stored?.pausedAt?.toISOString()).toBe("2026-08-01T09:00:00.000Z");
  });

  test("a slug this database has never heard of", async () => {
    await expect(setWorkflowPaused(db, "nonsense", true)).rejects.toThrow(NoSuchWorkflowError);
  });
});

describe("the standing instruction", () => {
  test("is what the detail pane reads back", async () => {
    await setWorkflowInstructions(db, "weather-briefing", "  Never wake me before seven.  ");
    expect((await loadWorkflow(db, "weather-briefing"))?.instructions).toBe("Never wake me before seven.");
  });

  test("replacing one keeps the rule it replaced, pointed at from the new one", async () => {
    await setWorkflowInstructions(db, "weather-briefing", "First rule.");
    await setWorkflowInstructions(db, "weather-briefing", "Second rule.");

    const all = await rules();
    expect(all.length).toBe(2);
    expect(all[0]?.text).toBe("Second rule.");
    expect(all[0]?.version).toBe(2);
    expect(all[0]?.supersedesId).toBe(all[1]?.id ?? null);
    expect(all[1]?.retiredAt).not.toBeNull();
    // Only the live one reaches the screen.
    expect((await loadWorkflow(db, "weather-briefing"))?.instructions).toBe("Second rule.");
  });

  test("clearing it retires the rule without writing an empty successor", async () => {
    await setWorkflowInstructions(db, "weather-briefing", "First rule.");
    await setWorkflowInstructions(db, "weather-briefing", "   ");

    expect((await rules()).length).toBe(1);
    expect((await rules())[0]?.retiredAt).not.toBeNull();
    expect((await loadWorkflow(db, "weather-briefing"))?.instructions).toBeNull();
  });

  test("saving the same words again writes no new version", async () => {
    await setWorkflowInstructions(db, "weather-briefing", "First rule.");
    await setWorkflowInstructions(db, "weather-briefing", "First rule.");
    expect((await rules()).length).toBe(1);
  });

  test("a slug this database has never heard of", async () => {
    await expect(setWorkflowInstructions(db, "nonsense", "anything")).rejects.toThrow(NoSuchWorkflowError);
  });
});

describe("who made the change", () => {
  test("a pause the agent decided on is recorded as the agent's, with its reason", async () => {
    await setWorkflowPaused(db, "weather-briefing", true, new Date(), {
      by: "agent",
      reason: "  the forecast source has failed four mornings running  ",
    });

    const [stored] = await db.select().from(s.workflows).where(eq(s.workflows.slug, "weather-briefing"));
    expect(stored?.pausedBy).toBe("agent");
    expect(stored?.pauseReason).toBe("the forecast source has failed four mornings running");
  });

  test("resuming clears the reason as well as the date", async () => {
    await setWorkflowPaused(db, "weather-briefing", true, new Date(), { by: "agent", reason: "the source is down" });
    await setWorkflowPaused(db, "weather-briefing", false);

    const [stored] = await db.select().from(s.workflows).where(eq(s.workflows.slug, "weather-briefing"));
    expect(stored?.pauseReason).toBeNull();
  });

  test("a rule the agent wrote for itself is not signed as the user's", async () => {
    await setWorkflowInstructions(db, "weather-briefing", "Skip the wind when it is under 5mph.", new Date(), {
      by: "agent",
    });
    expect((await rules())[0]?.authoredBy).toBe("agent");
  });
});

describe("the summary", () => {
  test("is what the detail pane reads back", async () => {
    await setWorkflowSummary(db, "weather-briefing", "  It has run clean every morning this week.  ");
    expect((await loadWorkflow(db, "weather-briefing"))?.summary).toBe("It has run clean every morning this week.");
  });

  test("replaces rather than accumulating, so there is only ever one", async () => {
    await setWorkflowSummary(db, "weather-briefing", "First account.");
    await setWorkflowSummary(db, "weather-briefing", "Second account.");

    const written = await db.select().from(s.narratives).where(eq(s.narratives.slot, "summary"));
    expect(written.length).toBe(1);
    expect((await loadWorkflow(db, "weather-briefing"))?.summary).toBe("Second account.");
  });

  test("empty text removes it rather than writing a blank line", async () => {
    await setWorkflowSummary(db, "weather-briefing", "Something.");
    await setWorkflowSummary(db, "weather-briefing", "   ");

    expect((await db.select().from(s.narratives).where(eq(s.narratives.slot, "summary"))).length).toBe(0);
    expect((await loadWorkflow(db, "weather-briefing"))?.summary).toBeNull();
  });

  test("a slug this database has never heard of", async () => {
    await expect(setWorkflowSummary(db, "nonsense", "anything")).rejects.toThrow(NoSuchWorkflowError);
  });
});

describe("the schedule", () => {
  const schedule = async (slug: string) =>
    (await db
      .select({ row: s.workflowSchedules })
      .from(s.workflowSchedules)
      .innerJoin(s.workflows, eq(s.workflows.id, s.workflowSchedules.workflowId))
      .where(eq(s.workflows.slug, slug)))
      .map((r) => r.row);

  test("the cadence is what the table shows, not the rule", async () => {
    await setWorkflowSchedule(db, "weather-briefing", {
      rrule: "FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR;BYHOUR=6;BYMINUTE=0",
      cadence: "Weekdays, 06:00",
    });

    expect((await loadWorkflows(db)).rows.find((r) => r.slug === "weather-briefing")?.cadence).toBe("Weekdays, 06:00");
    expect((await schedule("weather-briefing"))[0]?.rrule).toBe("FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR;BYHOUR=6;BYMINUTE=0");
  });

  test("a workflow that waited to be asked gets a schedule row it did not have", async () => {
    expect((await schedule("message-extraction")).length).toBe(0);

    await setWorkflowSchedule(db, "message-extraction", { rrule: "FREQ=DAILY;BYHOUR=21", cadence: "Daily, 21:00" });

    expect((await schedule("message-extraction")).length).toBe(1);
    expect((await loadWorkflows(db)).rows.find((r) => r.slug === "message-extraction")?.scheduled).toBe(true);
  });

  test("moving the rule drops the next fire, which was computed from the old one", async () => {
    const [existing] = await schedule("weather-briefing");
    await db.update(s.workflowSchedules)
      .set({ nextRunAt: new Date("2026-09-01T07:00:00Z") })
      .where(eq(s.workflowSchedules.id, existing!.id));

    await setWorkflowSchedule(db, "weather-briefing", { rrule: "FREQ=DAILY;BYHOUR=9", cadence: "Daily, 09:00" });
    expect((await schedule("weather-briefing"))[0]?.nextRunAt).toBeNull();
  });

  test("renaming the cadence alone leaves the next fire alone", async () => {
    const [existing] = await schedule("weather-briefing");
    const due = new Date("2026-09-01T07:00:00Z");
    await db.update(s.workflowSchedules).set({ nextRunAt: due }).where(eq(s.workflowSchedules.id, existing!.id));

    await setWorkflowSchedule(db, "weather-briefing", { rrule: existing!.rrule, cadence: "Every morning at seven" });
    expect((await schedule("weather-briefing"))[0]?.nextRunAt?.toISOString()).toBe(due.toISOString());
  });

  test("there is no unschedule: an empty rule is refused rather than dropping the row", async () => {
    await expect(setWorkflowSchedule(db, "weather-briefing", { rrule: "   ", cadence: "Daily" })).rejects.toThrow(
      /pause the workflow/,
    );
    await expect(setWorkflowSchedule(db, "weather-briefing", { rrule: "FREQ=DAILY", cadence: " " })).rejects.toThrow(
      /cadence/,
    );
  });

  test("a slug this database has never heard of", async () => {
    await expect(setWorkflowSchedule(db, "nonsense", { rrule: "FREQ=DAILY", cadence: "Daily" })).rejects.toThrow(
      NoSuchWorkflowError,
    );
  });
});

describe("permissions", () => {
  // Scoped to the workflow under test rather than counting the table, because
  // the catalog now seeds the rules its own workflows ship with — see
  // `seedPermissions` in ../../workflows/sync.ts. A count across every workflow
  // was only ever right while nothing else had any.
  const mine = async () => {
    const [row] = await db
      .select({ id: s.workflows.id })
      .from(s.workflows)
      .where(eq(s.workflows.slug, "weather-briefing"))
      .limit(1);
    return row!.id;
  };
  const live = async () =>
    await db
      .select()
      .from(s.workflowPermissions)
      .where(and(eq(s.workflowPermissions.workflowId, await mine()), isNull(s.workflowPermissions.retiredAt)));
  const all = async () =>
    await db.select().from(s.workflowPermissions).where(eq(s.workflowPermissions.workflowId, await mine()));

  test("a grant is the one live rule for its capability", async () => {
    await grantWorkflowPermission(db, "weather-briefing", { capability: "spend", mode: "ask", limitAmountCents: 5000 });

    expect((await live()).length).toBe(1);
    expect((await live())[0]?.mode).toBe("ask");
    expect((await live())[0]?.limitAmountCents).toBe(5000);
    expect((await live())[0]?.createdBy).toBe("user");
  });

  test("replacing one retires the rule it replaced rather than overwriting it", async () => {
    await grantWorkflowPermission(db, "weather-briefing", { capability: "spend", mode: "ask" });
    await grantWorkflowPermission(db, "weather-briefing", { capability: "spend", mode: "allow", by: "agent" });

    expect((await all()).length).toBe(2);
    expect((await live()).length).toBe(1);
    expect((await live())[0]?.mode).toBe("allow");
    expect((await live())[0]?.createdBy).toBe("agent");
    expect((await all()).filter((p) => p.retiredAt != null).length).toBe(1);
  });

  test("two capabilities on one workflow do not collide", async () => {
    await grantWorkflowPermission(db, "weather-briefing", { capability: "spend", mode: "ask" });
    await grantWorkflowPermission(db, "weather-briefing", { capability: "calendar.write", mode: "deny" });
    expect((await live()).length).toBe(2);
  });

  test("revoking retires the rule and keeps it", async () => {
    await grantWorkflowPermission(db, "weather-briefing", { capability: "spend", mode: "allow" });
    await revokeWorkflowPermission(db, "weather-briefing", "spend");

    expect((await live()).length).toBe(0);
    expect((await all()).length).toBe(1);
  });

  test("revoking what nothing grants says so rather than passing quietly", async () => {
    await expect(revokeWorkflowPermission(db, "weather-briefing", "spend")).rejects.toThrow(
      NoSuchWorkflowPermissionError,
    );
  });

  test("a capability with nothing in it is refused", async () => {
    await expect(grantWorkflowPermission(db, "weather-briefing", { capability: "  ", mode: "allow" })).rejects.toThrow(
      /capability/,
    );
  });

  test("a slug this database has never heard of", async () => {
    await expect(grantWorkflowPermission(db, "nonsense", { capability: "spend", mode: "allow" })).rejects.toThrow(
      NoSuchWorkflowError,
    );
  });
});

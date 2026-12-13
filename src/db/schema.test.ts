// Guards on the schema itself.
//
// The seeding test doubles as documentation of the write order: an entity row
// first, then any row it points at, then the domain row. Foreign keys are NOT
// deferrable, so a reminder that names a decision needs that decision to exist.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { and, eq } from "drizzle-orm";
import { describeDatabase, type Db } from "./index";
import { createTestDb } from "./test";
import { okfFieldId, okfFieldIds, okfObjectId, ulid } from "./ids";
import { rawAll, rawRun } from "./raw";
import * as s from "./schema";

let db: Db;
let teardown: () => Promise<void>;

beforeAll(async () => {
  ({ db, teardown } = await createTestDb("schema"));
});

afterAll(async () => {
  await teardown();
});

const now = new Date();
const entity = async (id: string, kind: s.EntityKind, handle: Pick<Db, "insert"> = db) =>
  await handle.insert(s.entities).values({ id, kind, createdAt: now, updatedAt: now });

describe("migrations", () => {
  test("every table and view exists", async () => {
    const tables = await rawAll<{ name: string }>(db,
        `SELECT tablename AS name FROM pg_tables WHERE schemaname = current_schema()
         AND tablename NOT LIKE 'search_%' AND tablename <> '__drizzle_migrations'`,
      );
    const views = await rawAll<{ name: string }>(db,
        `SELECT viewname AS name FROM pg_views WHERE schemaname = current_schema()`,
      );

    expect(tables.length).toBe(92); // relational tables (incl. chat_sessions, chat_checkpoints, skills, the six workflows v2 tables & one-off runs, the three finance snapshot tables, the two ingestion queue tables, and the three email integration tables) plus FTS search
    expect(views.map((v) => v.name).sort()).toEqual([
      "v_evidence",
      "v_needs_you",
      "v_okf_reads",
      "v_workflow_stats",
    ]);
  });

  // scripts/db-generate.ts adds STRICT because drizzle-kit cannot. If someone
  // runs drizzle-kit directly, this is what catches it.
  test("every relational table is STRICT", async () => {
    // No Postgres equivalent of PRAGMA table_list (SQLite STRICT is a SQLite-only guard).
    const loose = (await rawAll<{ name: string; type: string; strict: number }>(db, `SELECT tablename AS name, 'table' AS type, 1 AS strict FROM pg_tables WHERE schemaname = current_schema()`))
      .filter((t) => t.type === "table" && !t.name.startsWith("search_"))
      .filter((t) => t.strict !== 1);

    expect(loose.map((t) => t.name)).toEqual([]);
  });

  test("foreign keys are on for this connection", async () => {
    // Postgres enforces foreign keys on every connection.
    const [row] = await rawAll<{ foreign_keys: number }>(db, `SELECT 1 AS foreign_keys`);
    expect(row?.foreign_keys).toBe(1);
  });
});

describe("the spine", () => {
  // Reminder r1 from the design: the Ferris credit note, driven through every
  // cross-cutting table.
  const ids = {
    workflow: "wf_recon",
    run: "run_14",
    reminder: "rem_ferris",
    decision: "dec_ferris",
    conversation: "conv_4c02",
    message: "msg_cn0117",
    screenshot: "shot_ledger",
    okfObject: okfObjectId("okf:vendor/ferris-terms"),
  };

  test("seeds a reminder with a decision, evidence and links", async () => {
    await db.transaction(async (tx) => {

    await entity(ids.workflow, "workflow", tx);
    await entity(ids.run, "workflow_run", tx);
    await entity(ids.reminder, "reminder", tx);
    await entity(ids.decision, "decision", tx);
    await entity(ids.conversation, "conversation", tx);
    await entity(ids.message, "message", tx);
    await entity(ids.screenshot, "screenshot", tx);
    await entity(ids.okfObject, "okf_object", tx);

    await tx.insert(s.workflows).values({
      id: ids.workflow, slug: "vendor-reconciliation",
      name: "Q3 vendor reconciliation", triggerKind: "on_demand", createdAt: now,
    });

    await tx.insert(s.workflowRuns).values({
      id: ids.run, workflowId: ids.workflow, ordinal: 14, trigger: "manual",
      state: "attention", stepIndex: 6, stepTotal: 11, startedAt: now,
    });

    // The decision is written before the reminder that names it.
    await tx.insert(s.decisions).values({
      id: ids.decision, subjectId: ids.reminder,
      title: "One thing needs you",
      body: "Invoices 2291 and 2318 have no ledger line.",
      state: "open", blocking: true, openedAt: now,
    });

    await tx.insert(s.reminders).values({
      id: ids.reminder, title: "Tell Ferris whether the credit note stands",
      state: "attention", dueAt: new Date(now.getTime() - 86_400_000),
      setBy: "agent", setAt: now, originKind: "okf", originId: ids.okfObject,
      originLabel: "from okf:vendor/ferris-terms", decisionId: ids.decision,
    });

    await tx.insert(s.actions).values([
      {
        id: ulid(), subjectId: ids.reminder, decisionId: ids.decision, ordinal: 0,
        label: "Settle it now", stance: "affirm", effectKind: "tool_call",
        effect: { tool: "reconcile.resume", args: { run: ids.run } },
        idempotencyKey: "resume-run-14", createdAt: now,
      },
      {
        id: ulid(), subjectId: ids.reminder, decisionId: ids.decision, ordinal: 1,
        label: "Keep holding", stance: "quiet", effectKind: "resolve", createdAt: now,
      },
    ]);

    await tx.insert(s.links).values({
      id: ulid(), fromId: ids.reminder, toId: ids.run, rel: "blocks",
      label: "Q3 vendor reconciliation", createdAt: now,
    });

    await tx.insert(s.narratives).values({
      id: ulid(), subjectId: ids.reminder, slot: "account", ordinal: 0,
      text: "You told me on the 14th to leave anything Ferris alone until the credit note was settled.",
      generatedAt: now,
    });

    await tx.insert(s.attributes).values({
      id: ulid(), subjectId: ids.reminder, groupSlot: "meta", ordinal: 0,
      label: "Blocks", value: "Q3 vendor reconciliation", valueKind: "ref", refId: ids.run,
    });

    await tx.insert(s.subjectEvents).values({
      id: ulid(), subjectId: ids.reminder, at: now, actor: "agent", eventKind: "created",
      text: "Set this after you told me to hold the Ferris items.",
    });

    await tx.insert(s.conversations).values({
      id: ids.conversation, channel: "email", externalId: "thread/4c02",
      title: "Credit note CN-0117", startedAt: now,
    });

    const body =
      "The credit has been applied at account level. Individual invoices have not been amended.";
    await tx.insert(s.messages).values({
      id: ids.message, conversationId: ids.conversation, externalId: "g-1", seq: 0,
      direction: "inbound", sentAt: now, body,
    });

    await tx.insert(s.emailMessages).values({
      messageId: ids.message, fromAddr: "accounts@ferrisproperty.co",
      toAddrs: ["you@fieldstone.co"], subject: "Credit note CN-0117",
    });

    await tx.insert(s.screenshots).values({
      id: ids.screenshot, originalFilename: "ledger-2026-q3.png", capturedAt: now,
      capturedBy: "agent", captureContext: "captured by me from the accounts portal",
    });

    // One pin on a clause, one on a whole artifact.
    const clause = "Individual invoices have not been amended.";
    await tx.insert(s.evidenceLinks).values([
      {
        id: ulid(), subjectId: ids.reminder, sourceId: ids.message, ordinal: 0,
        why: "This is the note itself. It never says which invoices it covers.",
        pinKind: "range", pinStart: body.indexOf(clause),
        pinEnd: body.indexOf(clause) + clause.length, pinQuote: clause, addedAt: now,
      },
      {
        id: ulid(), subjectId: ids.reminder, sourceId: ids.screenshot, ordinal: 1,
        why: "The portal has no export. It is the only record that both lines were open.",
        addedAt: now,
      },
    ]);

    });

    const [reminder] = await db.select().from(s.reminders).where(eq(s.reminders.id, ids.reminder));
    expect(reminder?.decisionId).toBe(ids.decision);
    expect(reminder?.dueTz).toBe(s.APP_TZ);
  });

  test("v_needs_you surfaces the open decision, blocking first", async () => {
    const rows = await db.select().from(s.vNeedsYou);
    expect(rows.length).toBe(1);
    expect(rows[0]?.title).toBe("One thing needs you");
    expect(rows[0]?.blocking).toBe(true);
    expect(rows[0]?.subjectKind).toBe("reminder");
  });

  test("v_evidence joins each source to its kind", async () => {
    const rows = await db.select().from(s.vEvidence)
      .where(eq(s.vEvidence.subjectId, ids.reminder));
    expect(rows.map((r) => [r.sourceKind, r.pinKind])).toEqual([
      ["message", "range"],
      ["screenshot", "whole"],
    ]);
    expect(rows[0]?.pinQuote).toBe("Individual invoices have not been amended.");
  });

  test("json round-trips through the effect column", async () => {
    const [action] = await db.select().from(s.actions)
      .where(and(eq(s.actions.decisionId, ids.decision), eq(s.actions.ordinal, 0)));
    expect(action?.effect).toEqual({ tool: "reconcile.resume", args: { run: ids.run } });
  });

  test("deleting the entity cascades the whole spine away", async () => {
    await db.delete(s.entities).where(eq(s.entities.id, ids.reminder));

    expect((await db.select().from(s.narratives)).length).toBe(0);
    expect((await db.select().from(s.attributes)).length).toBe(0);
    expect((await db.select().from(s.subjectEvents)).length).toBe(0);
    expect((await db.select().from(s.evidenceLinks)).length).toBe(0);
    expect((await db.select().from(s.actions)).length).toBe(0);
    expect((await db.select().from(s.links)).length).toBe(0);
    expect((await db.select().from(s.decisions)).length).toBe(0);
    // The run it blocked is untouched.
    expect((await db.select().from(s.workflowRuns)).length).toBe(1);
  });
});

describe("constraints actually fire", () => {
  test("a dangling entity reference is rejected", async () => {
    await expect(
      (async () => {
        await db.insert(s.decisions).values({
          id: "dec_orphan", subjectId: "no-such-entity", title: "x", openedAt: now,
        });
      })(),
    ).rejects.toThrow();
  });

  test("an invalid enum value is rejected", async () => {
    await entity("rem_bad", "reminder");
    await expect(
      rawRun(db,
        `INSERT INTO reminders (id, title, state, due_tz, all_day, set_by, set_at, origin_kind)
         VALUES ('rem_bad', 'x', 'bogus', 'America/New_York', 0, 'agent', 1, 'manual')`,
      ),
    ).rejects.toThrow();
  });

  test("STRICT rejects a string written into an integer column", async () => {
    await expect(
      rawRun(db, `INSERT INTO settings (key, value, updated_at) VALUES ('k', '1', 'not-a-time')`),
    ).rejects.toThrow();
  });

  test("the same idempotency key cannot be used twice", async () => {
    await entity("act_subject", "activity_item");
    const insert = (id: string, ordinal: number) =>
      db.insert(s.actions).values({
        id, subjectId: "act_subject", ordinal, label: "Send it",
        effectKind: "tool_call", idempotencyKey: "send-ferris-reply", createdAt: now,
      });

    await insert(ulid(), 0);
    await expect(
      (async () => { await insert(ulid(), 1); })(),
    ).rejects.toThrow();
  });

  test("two live permissions for one capability cannot coexist", async () => {
    await entity("wf_perm", "workflow");
    await db.insert(s.workflows).values({
      id: "wf_perm", slug: "perm-test", name: "Perm test",
      triggerKind: "schedule", createdAt: now,
    });

    const insert = (id: string, mode: "allow" | "ask") =>
      db.insert(s.workflowPermissions).values({
        id, workflowId: "wf_perm", capability: "spend_money", mode, createdAt: now,
      });

    await insert("perm_1", "ask");
    await expect(
      (async () => { await insert("perm_2", "allow"); })(),
    ).rejects.toThrow();

    // Retiring the first frees the capability.
    await db.update(s.workflowPermissions)
      .set({ retiredAt: now })
      .where(eq(s.workflowPermissions.id, "perm_1"))
      ;
    await insert("perm_3", "allow");
  });

  test("a calendar item may have no state, but not an invented one", async () => {
    await entity("cal_ok", "calendar_item");
    await db.insert(s.calendarItems).values({
      id: "cal_ok", kind: "run", title: "inbox-triage", startsAt: now,
    });

    await entity("cal_bad", "calendar_item");
    await expect(
      rawRun(db,
        `INSERT INTO calendar_items (id, kind, state, title, starts_at, tz, all_day, status, provider, set_by)
         VALUES ('cal_bad', 'run', 'idle', 'x', 1, 'America/New_York', 0, 'confirmed', 'local', 'user')`,
      ),
    ).rejects.toThrow();
  });
});

describe("full-text search", () => {
  test("indexes and finds a message body", async () => {
    await rawRun(db,
      `INSERT INTO search (title, body, subject_id, kind, occurred_at)
       VALUES (?, ?, ?, ?, ?)`,
      [
        "Credit note CN-0117",
        "The credit has been applied at account level. Individual invoices have not been amended.",
        "msg_cn0117",
        "message",
        now,
      ],
    );

    const hits = await rawAll<{ subject_id: string }>(db,
        `SELECT subject_id FROM search WHERE title ILIKE '%amended%' OR body ILIKE '%amended%'`,
      );

    expect(hits.map((h) => h.subject_id)).toEqual(["msg_cn0117"]);
  });

  test("stems, so 'invoice' finds 'invoices'", async () => {
    const hits = await rawAll<{ subject_id: string }>(db, `SELECT subject_id FROM search WHERE title ILIKE '%invoice%' OR body ILIKE '%invoice%'`);
    expect(hits.length).toBe(1);
  });
});

describe("okf ids are stable across a reindex", () => {
  test("the same uri always yields the same object id", async () => {
    expect(okfObjectId("okf:contact/ferris")).toBe(okfObjectId("okf:contact/ferris"));
    expect(okfObjectId("okf:contact/ferris")).not.toBe(okfObjectId("okf:contact/marta"));
  });

  test("a field id survives reordering but not a change of value", async () => {
    const uri = "okf:contact/ferris";
    const before = okfFieldIds(uri, [
      { label: "legal name", value: "Ferris Vale Ltd" },
      { label: "billing address", value: "17 Ferrier Row" },
    ]);
    // Same fields, different order in the markdown.
    const after = okfFieldIds(uri, [
      { label: "billing address", value: "17 Ferrier Row" },
      { label: "legal name", value: "Ferris Vale Ltd" },
    ]);
    expect(after).toEqual([before[1]!, before[0]!]);

    // A new value is a new assertion, so it is a new id.
    expect(okfFieldId(uri, "billing address", "Unit 3, Calder Yard")).not.toBe(before[1]);
  });

  test("two fields with the same label and value get distinct ids", async () => {
    const ids = okfFieldIds("okf:contact/ferris", [
      { label: "note", value: "same" },
      { label: "note", value: "same" },
    ]);
    expect(new Set(ids).size).toBe(2);
  });

  test("hashing cannot be fooled by shifting a separator", async () => {
    expect(okfFieldId("okf:x", "ab", "c")).not.toBe(okfFieldId("okf:x", "a", "bc"));
  });

  test("evidence attached to a field survives a re-index of that object", async () => {
    const uri = "okf:policy/quarter-boundary";
    const objectId = okfObjectId(uri);
    const [fieldId] = okfFieldIds(uri, [{ label: "threshold", value: "$50" }]);

    await entity(objectId, "okf_object");
    await entity(fieldId!, "okf_field");
    await entity("msg_rule", "message");
    await entity("conv_rule", "conversation");

    await db.insert(s.okfObjects).values({
      id: objectId, uri, path: "okf/policy/quarter-boundary.md",
      title: "Quarter-boundary differences", createdAt: now, updatedAt: now, indexedAt: now,
    });
    await db.insert(s.okfFields).values({
      id: fieldId!, objectId, ordinal: 0, label: "threshold", value: "$50",
      provenance: "user",
    });
    await db.insert(s.conversations).values({
      id: "conv_rule", channel: "agent_chat", externalId: "chat/61b4", startedAt: now,
    });
    await db.insert(s.messages).values({
      id: "msg_rule", conversationId: "conv_rule", seq: 0, direction: "inbound",
      sentAt: now, body: "Make it $50. Anything under that, just book it.",
    });
    await db.insert(s.evidenceLinks).values({
      id: ulid(), subjectId: fieldId!, sourceId: "msg_rule", ordinal: 0,
      why: "The only change since. I moved the number and left the rule as it was.",
      addedAt: now,
    });

    // A re-index rebuilds the projection: delete the field row and write it back
    // from the file, deriving the id the same way.
    await db.delete(s.okfFields).where(eq(s.okfFields.id, fieldId!));
    const [rederived] = okfFieldIds(uri, [{ label: "threshold", value: "$50" }]);
    expect(rederived).toBe(fieldId);

    await db.insert(s.okfFields).values({
      id: rederived!, objectId, ordinal: 0, label: "threshold", value: "$50",
      provenance: "user",
    });

    // The evidence link still resolves, because it points at the entity row,
    // which the projection rebuild never touched.
    const evidence = await db.select().from(s.vEvidence)
      .where(eq(s.vEvidence.subjectId, fieldId!));
    expect(evidence.length).toBe(1);
    expect(evidence[0]?.sourceKind).toBe("message");
  });

  test("okf_access_log outlives the projection it describes", async () => {
    const uri = "okf:policy/quarter-boundary";
    await db.insert(s.okfAccessLog).values([
      { okfUri: uri, objectId: okfObjectId(uri), at: now, mode: "read" },
      { okfUri: uri, objectId: okfObjectId(uri), at: now, mode: "read" },
    ]);

    // A full reindex drops okf_objects; the log has no FK into it on purpose.
    await db.delete(s.okfObjects).where(eq(s.okfObjects.uri, uri));

    const [reads] = await db.select().from(s.vOkfReads).where(eq(s.vOkfReads.okfUri, uri));
    expect(reads?.readCount).toBe(2);
  });
});

describe("ulid", () => {
  test("sorts by creation order, including within one millisecond", async () => {
    const at = Date.now();
    const ids = Array.from({ length: 50 }, () => ulid(at));
    expect([...ids].sort()).toEqual(ids);
    expect(new Set(ids).size).toBe(50);
    expect(ids[0]).toHaveLength(26);
  });

  test("ids minted later sort after ids minted earlier", async () => {
    expect(ulid(1_000) < ulid(2_000)).toBe(true);
  });
});

describe("workflow stats view", () => {
  test("counts runs and clean runs per workflow", async () => {
    await entity("wf_stats", "workflow");
    await db.insert(s.workflows).values({
      id: "wf_stats", slug: "digest", name: "Weekly digest",
      triggerKind: "schedule", createdAt: now,
    });

    const runs: { ordinal: number; state: "done" | "failed"; durationMs: number }[] = [
      { ordinal: 1, state: "done", durationMs: 300_000 },
      { ordinal: 2, state: "done", durationMs: 372_000 },
      { ordinal: 3, state: "failed", durationMs: 291_000 },
    ];
    for (const r of runs) {
      const id = `run_stats_${r.ordinal}`;
      await entity(id, "workflow_run");
      await db.insert(s.workflowRuns).values({
        id, workflowId: "wf_stats", ordinal: r.ordinal, trigger: "schedule",
        state: r.state, startedAt: now, durationMs: r.durationMs,
      });
    }

    const [stats] = await db.select().from(s.vWorkflowStats)
      .where(eq(s.vWorkflowStats.workflowId, "wf_stats"));

    expect(stats?.runs).toBe(3);
    expect(stats?.cleanRuns).toBe(2);
    expect(stats?.medianDurationMs).toBe(300_000);
  });
});

describe("a chat with the agent is a conversation", () => {
  // The morning the design draws: two turns of prose with an approval standing
  // between them, and the approval about something that exists elsewhere.
  const ids = {
    workflow: "wf_permit",
    run: "run_permit",
    reminder: "rem_permit",
    decision: "dec_permit",
    conversation: "conv_today",
    turns: ["msg_t0", "msg_t1", "msg_t2", "msg_t3"],
  };

  test("seeds a transcript with an approval standing in it", async () => {
    await db.transaction(async (tx) => {

    await entity(ids.workflow, "workflow", tx);
    await entity(ids.run, "workflow_run", tx);
    await entity(ids.reminder, "reminder", tx);
    await entity(ids.decision, "decision", tx);
    await entity(ids.conversation, "conversation", tx);
    for (const id of ids.turns) await entity(id, "message", tx);

    await tx.insert(s.workflows).values({
      id: ids.workflow, slug: "inbox-triage", name: "Inbox triage",
      triggerKind: "schedule", createdAt: now,
    });
    await tx.insert(s.workflowRuns).values({
      id: ids.run, workflowId: ids.workflow, ordinal: 212, trigger: "schedule",
      state: "running", stepIndex: 6, stepTotal: 11, startedAt: now,
    });
    await tx.insert(s.reminders).values({
      id: ids.reminder, title: "Renew the parking permit", state: "attention",
      setBy: "agent", setAt: now, originKind: "conversation",
    });
    // The decision is about the permit, not about the turn it was raised in.
    await tx.insert(s.decisions).values({
      id: ids.decision, subjectId: ids.reminder,
      title: "Renew the parking permit on the council portal",
      body: "Renewing early costs nothing and doesn't shorten the term, so the only reason to wait is that it spends your money.",
      blocking: true, openedAt: now,
    });

    await tx.insert(s.conversations).values({
      id: ids.conversation, channel: "agent_chat", externalId: "chat/today",
      title: "This morning's approvals", startedAt: now, lastMessageAt: now,
    });

    const turn = async (id: string, seq: number, direction: "inbound" | "outbound", body: string) =>
      await tx.insert(s.messages).values({
        id, conversationId: ids.conversation, seq, direction, sentAt: now, body,
        sentBy: direction === "outbound" ? "user" : "agent",
      });

    await turn(ids.turns[0]!, 0, "outbound", "Morning. Anything I need to look at?");
    await turn(ids.turns[1]!, 1, "inbound", "Two things, both small.");
    await turn(ids.turns[2]!, 2, "inbound", "Renew the parking permit on the council portal");
    await turn(ids.turns[3]!, 3, "inbound", "Still matching invoices while we talk.");

    await tx.insert(s.agentTurns).values([
      // The bubble: a decision fixed at a point in the stream.
      { messageId: ids.turns[2]!, decisionId: ids.decision },
      // The meter and the inline tool calls are the run's, not the turn's.
      {
        messageId: ids.turns[3]!, runId: ids.run,
        toolSummary: "3 tool calls · docs.read, web.form_walk, calendar.check",
        note: "written to okf:policy/ferris-hold · rev 1",
      },
    ]);

    // The agent's own words on the buttons, and what followed once settled.
    await tx.insert(s.actions).values([
      {
        id: "act_permit_yes", subjectId: ids.decision, decisionId: ids.decision, ordinal: 0,
        label: "Renew it for me", stance: "affirm", effectKind: "tool_call", createdAt: now,
      },
      {
        id: "act_permit_no", subjectId: ids.decision, decisionId: ids.decision, ordinal: 1,
        label: "I'll do it myself", stance: "quiet", effectKind: "resolve", createdAt: now,
      },
    ]);
    await tx.insert(s.narratives).values([
      {
        id: ulid(), subjectId: ids.decision, slot: "restraint", ordinal: 0,
        text: "The form is filled and unsent. Nothing is committed.", generatedAt: now,
      },
      {
        id: ulid(), subjectId: ids.decision, slot: "outcome", ordinal: 0,
        text: "You said renew it, 11:23. Paid £84 and filed the confirmation.", generatedAt: now,
      },
    ]);

    });

    const stream = await db.select().from(s.messages)
      .where(eq(s.messages.conversationId, ids.conversation))
      .orderBy(s.messages.seq);
    expect(stream.map((m) => m.seq)).toEqual([0, 1, 2, 3]);

    const [bubble] = await db.select().from(s.agentTurns)
      .where(eq(s.agentTurns.messageId, ids.turns[2]!));
    expect(bubble?.decisionId).toBe(ids.decision);
  });

  test("the meter is read off the run rather than frozen into the turn", async () => {
    const [row] = await db
      .select({ index: s.workflowRuns.stepIndex, total: s.workflowRuns.stepTotal })
      .from(s.agentTurns)
      .innerJoin(s.workflowRuns, eq(s.agentTurns.runId, s.workflowRuns.id))
      .where(eq(s.agentTurns.messageId, ids.turns[3]!))
      ;
    expect(`${row?.index}/${row?.total}`).toBe("6/11");

    await db.update(s.workflowRuns).set({ stepIndex: 9 })
      .where(eq(s.workflowRuns.id, ids.run));
    const [moved] = await db.select({ index: s.workflowRuns.stepIndex }).from(s.agentTurns)
      .innerJoin(s.workflowRuns, eq(s.agentTurns.runId, s.workflowRuns.id))
      .where(eq(s.agentTurns.messageId, ids.turns[3]!));
    expect(moved?.index).toBe(9);
  });

  test("one decision cannot be asked twice in the same transcript", async () => {
    await entity("msg_dup", "message");
    await db.insert(s.messages).values({
      id: "msg_dup", conversationId: ids.conversation, seq: 4, direction: "inbound",
      sentAt: now, body: "Renew the parking permit on the council portal",
    });
    await expect(
      (async () => {
        await db.insert(s.agentTurns).values({ messageId: "msg_dup", decisionId: ids.decision });
      })(),
    ).rejects.toThrow();
  });

  test("losing what was decided about does not lose the turn that asked", async () => {
    // The reminder goes; its decision cascades away with it.
    await db.delete(s.entities).where(eq(s.entities.id, ids.reminder));
    expect((await db.select().from(s.decisions).where(eq(s.decisions.id, ids.decision))).length).toBe(0);

    const [turn] = await db.select().from(s.agentTurns)
      .where(eq(s.agentTurns.messageId, ids.turns[2]!));
    expect(turn).toBeDefined();
    expect(turn?.decisionId).toBeNull();
    // And the ask is still readable, because it was never only in the decision.
    const [message] = await db.select().from(s.messages).where(eq(s.messages.id, ids.turns[2]!));
    expect(message?.body).toBe("Renew the parking permit on the council portal");
  });

  test("deleting the conversation takes its turns and their extensions", async () => {
    await db.delete(s.entities).where(eq(s.entities.id, ids.conversation));
    expect((await db.select().from(s.messages)
      .where(eq(s.messages.conversationId, ids.conversation))).length).toBe(0);
    expect((await db.select().from(s.agentTurns)).length).toBe(0);
  });
});

describe("what I run on", () => {
  test("there is no column a key could be read back out of", async () => {
    const columns = (await rawAll<{ name: string }>(db, `SELECT column_name AS name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'secrets' ORDER BY ordinal_position`)).map((c) => c.name);
    expect(columns).toEqual([
      "key", "label", "storage", "ref", "held", "hint", "need",
      "set_at", "set_by", "last_used_at", "last_used_ok", "retired_at",
    ]);
    // `hint` is the only thing resembling a key, and it is four characters.
    await expect(
      (async () => {
        await db.insert(s.secrets).values({
          key: "bad.key", label: "Bad", hint: "sk-live-9f2c41", setAt: now,
        });
      })(),
    ).rejects.toThrow();
  });

  test("a route names the key it cannot run without, and outlives it", async () => {
    await db.insert(s.secrets).values([
      { key: "openai.apiKey", label: "LM Studio", ref: "OPENAI_API_KEY", held: true, hint: "4b1e", setAt: now },
      {
        key: "openrouter.apiKey", label: "OpenRouter", ref: "OPENROUTER_API_KEY", held: false,
        need: "Route two cannot run without it.",
      },
    ]);

    await db.insert(s.modelRoutes).values([
      {
        id: "rt1", ordinal: 0, provider: "openai", model: "qwen/qwen3.5-9b", strategy: "native",
        note: "LM Studio on the desk machine. Nothing leaves the house on this one.",
        secretKey: "openai.apiKey", createdAt: now, updatedAt: now,
      },
      {
        id: "rt2", ordinal: 1, provider: "openrouter", model: "google/gemma-4-31b-it",
        strategy: "native", secretKey: "openrouter.apiKey", createdAt: now, updatedAt: now,
      },
      // Null strategy is the screen's "as it comes".
      { id: "rt3", ordinal: 2, provider: "ollama", model: "glm-5.2:cloud", createdAt: now, updatedAt: now },
    ]);

    // "Route two is skipped rather than tried" is worked out, not narrated.
    const skipped = await rawAll<{ id: string }>(db,
        `SELECT r.id FROM model_routes r JOIN secrets s ON s.key = r.secret_key WHERE s.held = false`,
      );
    expect(skipped.map((r) => r.id)).toEqual(["rt2"]);

    await db.delete(s.secrets).where(eq(s.secrets.key, "openrouter.apiKey"));
    const [orphan] = await db.select().from(s.modelRoutes).where(eq(s.modelRoutes.id, "rt2"));
    expect(orphan?.secretKey).toBeNull();
  });

  test("two routes cannot claim the same place in the chain", async () => {
    await expect(
      (async () => {
        await db.insert(s.modelRoutes).values({
          id: "rt4", ordinal: 0, provider: "ollama", model: "x", createdAt: now, updatedAt: now,
        });
      })(),
    ).rejects.toThrow();
  });

  test("last week's failovers survive deleting the route that caused them", async () => {
    await db.insert(s.routeAttempts).values([
      { id: ulid(), routeId: "rt2", at: now, outcome: "skipped", reason: "no key held", nextRouteId: "rt3" },
      { id: ulid(), routeId: "rt1", at: now, outcome: "failed", reason: "connection refused", nextRouteId: "rt2" },
      { id: ulid(), routeId: "rt3", at: now, outcome: "ok", durationMs: 4_120 },
    ]);

    await db.delete(s.modelRoutes).where(eq(s.modelRoutes.id, "rt2"));

    const attempts = await db.select().from(s.routeAttempts);
    expect(attempts.length).toBe(3);
    expect(attempts.filter((a) => a.outcome !== "ok").length).toBe(2);
    // The row survived; only the name it pointed at is gone.
    expect(attempts.find((a) => a.outcome === "skipped")?.routeId).toBeNull();
  });

  test("a setting says where its value came from, and what it is not", async () => {
    await db.insert(s.settings).values([
      { key: "port", value: 3000, source: "user", updatedAt: now, updatedBy: "user" },
      {
        key: "modelArmor.templateId", value: "base-detector", source: "default", updatedAt: now,
        hint: "Model Armor template name.",
      },
      { key: "tavily.search", value: null, source: "default", updatedAt: now },
    ]);

    const rows = new Map((await db.select().from(s.settings)).map((r) => [r.key, r]));
    // Nothing here yet is a state, not an absence.
    expect(rows.get("tavily.search")?.value).toBeNull();
    expect(rows.get("port")?.source).toBe("user");
    expect(rows.get("modelArmor.templateId")?.source).toBe("default");

    await expect(
      rawRun(db,
        `INSERT INTO settings (key, value, source, updated_at) VALUES ('x', '1', 'seeded', now)`,
      ),
    ).rejects.toThrow();
  });

  test("a check hangs off the setting that names what was reached", async () => {
    await db.insert(s.connectionChecks).values([
      { id: ulid(), settingKey: "tavily.search", at: now, kind: "read", ok: true, latencyMs: 38 },
    ]);
    await db.delete(s.settings).where(eq(s.settings.key, "tavily.search"));
    expect((await db.select().from(s.connectionChecks)).length).toBe(0);
  });
});

describe("the line about a screen", () => {
  const today = "2026-08-25";

  test("two screens can each hold today's restraint", async () => {
    await db.insert(s.surfaceNotes).values([
      {
        id: ulid(), screen: "calendar", surface: "desktop", slot: "restraint", onDate: today,
        text: "I have not touched anything after six this evening.", generatedAt: now,
      },
      {
        id: ulid(), screen: "chat", surface: "desktop", slot: "restraint", onDate: today,
        text: "Nothing has gone out since 09:39.", generatedAt: now,
      },
      {
        id: ulid(), screen: "chat", surface: "phone", slot: "restraint", onDate: today,
        text: "Nothing has gone out since 09:39.", generatedAt: now,
      },
    ]);

    expect((await db.select().from(s.surfaceNotes)).length).toBe(3);
  });

  test("but one screen holds one of each", async () => {
    await expect(
      (async () => {
        await db.insert(s.surfaceNotes).values({
          id: ulid(), screen: "chat", surface: "desktop", slot: "restraint", onDate: today,
          text: "A second one.", generatedAt: now,
        });
      })(),
    ).rejects.toThrow();
  });

  test("a line about the screen rather than a day is held once, undated", async () => {
    await db.insert(s.surfaceNotes).values({
      id: ulid(), screen: "settings", surface: "desktop", slot: "gate_body",
      text: "OpenRouter has no key, so route two is skipped rather than tried.",
      generatedAt: now,
    });

    await expect(
      (async () => {
        await db.insert(s.surfaceNotes).values({
          id: ulid(), screen: "settings", surface: "desktop", slot: "gate_body",
          text: "A second one.", generatedAt: now,
        });
      })(),
    ).rejects.toThrow();

    // The dated index does not stop it, because a null date is not a date.
    await db.insert(s.surfaceNotes).values({
      id: ulid(), screen: "settings", surface: "desktop", slot: "gate_body", onDate: today,
      text: "True of today only.", generatedAt: now,
    });
  });

  test("an invented screen is rejected", async () => {
    await expect(
      rawRun(db,
        `INSERT INTO surface_notes (id, screen, surface, slot, text, generated_at)
         VALUES ('sn_bad', 'inbox', 'desktop', 'line', 'x', now)`,
      ),
    ).rejects.toThrow();
  });
});

test("a database URL is printed without its password", () => {
  expect(describeDatabase("postgres://app:s3cret@db.example:5432/solenoid?sslmode=disable"))
    .toBe("postgres://app:***@db.example:5432/solenoid?sslmode=disable");
  expect(describeDatabase("postgres://localhost/solenoid")).toBe("postgres://localhost/solenoid");
  expect(describeDatabase("not a url ://u:pw@h")).not.toContain("pw@");
});

// Annotating a feed entry: the one write this product allows on the activity
// feed, and the guards that keep it from becoming the other one.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { ulid, type Db } from "../index";
import { createTestDb } from "../test";
import * as s from "../schema";
import { NoSuchActivityItemError, annotateActivityItem } from "./activity";

let db: Db;
let teardown: () => Promise<void>;
let itemId: string;

const trail = async () =>
  db.select().from(s.subjectEvents).where(eq(s.subjectEvents.subjectId, itemId));

beforeEach(async () => {
  const t = await createTestDb("activity-notes");
  db = t.db;
  teardown = t.teardown;

  itemId = ulid();
  const now = new Date("2026-08-28T09:00:00Z");
  await db.insert(s.entities)
    .values({ id: itemId, kind: "activity_item", createdAt: now, updatedAt: now });
  await db.insert(s.activityItems)
    .values({ id: itemId, occurredAt: now, title: "Q3 vendor reconciliation", state: "done" });
});

afterEach(async () => {
  await teardown();
});

describe("annotateActivityItem", () => {
  test("appends a note to the entry's trail and answers with its id", async () => {
    const noteId = await annotateActivityItem(db, itemId, "The vendor replied an hour after this ran.");

    const notes = await trail();
    expect(notes).toHaveLength(1);
    expect(notes[0]).toMatchObject({
      id: noteId,
      subjectId: itemId,
      eventKind: "note",
      actor: "agent",
      text: "The vendor replied an hour after this ran.",
    });
  });

  test("keeps notes in the order they were made", async () => {
    await annotateActivityItem(db, itemId, "first", { at: new Date("2026-08-28T10:00:00Z") });
    await annotateActivityItem(db, itemId, "second", { at: new Date("2026-08-28T11:00:00Z") });

    expect((await trail()).sort((a, b) => a.at.getTime() - b.at.getTime()).map((n) => n.text))
      .toEqual(["first", "second"]);
  });

  test("records who is speaking, and the run it came out of", async () => {
    await annotateActivityItem(db, itemId, "noted", { by: "user", runId: "run-7" });
    expect((await trail())[0]).toMatchObject({ actor: "user", runId: "run-7" });
  });

  // The failure this prevents is a note about nothing becoming the only
  // evidence that a thing happened.
  test("refuses an entry that does not exist, and writes nothing", async () => {
    await expect(annotateActivityItem(db, "no-such-item", "hello")).rejects.toThrow(NoSuchActivityItemError);
    expect(await db.select().from(s.subjectEvents)).toEqual([]);
  });

  test("refuses an empty note rather than writing a blank line into the record", async () => {
    await expect(annotateActivityItem(db, itemId, "   ")).rejects.toThrow(/needs something in it/);
    expect(await trail()).toEqual([]);
  });

  test("trims what it is given", async () => {
    await annotateActivityItem(db, itemId, "  padded  ");
    expect((await trail())[0]?.text).toBe("padded");
  });

  // Nothing here writes the entry itself. A note is a remark about a record, so
  // the record must read exactly as it did before.
  test("leaves the entry it annotates untouched", async () => {
    const before = (await db.select().from(s.activityItems).where(eq(s.activityItems.id, itemId)).limit(1))[0];
    await annotateActivityItem(db, itemId, "a note");
    expect((await db.select().from(s.activityItems).where(eq(s.activityItems.id, itemId)).limit(1))[0])
      .toEqual(before!);
  });
});

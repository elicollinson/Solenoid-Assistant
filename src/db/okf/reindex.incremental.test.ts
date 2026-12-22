// The incremental skip and the batched writes, checked against a bundle that
// changes under the indexer: an unchanged file costs no rewrite, a changed file
// costs only itself, `full` forces the whole bundle, and a restored file comes
// back rather than staying missing on a matching hash.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Db } from "../index";
import { createTestDb } from "../test";
import * as s from "../schema";
import { eq } from "drizzle-orm";
import { writeOkfFixture, FIXTURE_IDS } from "../seed/okfBundle";
import { reindexOkf, uriFor } from "./reindex";

let dir: string;
let root: string;
let db: Db;
let teardown: () => Promise<void>;

const T1 = new Date("2026-08-25T13:20:00Z");
const T2 = new Date("2026-09-01T13:20:00Z");
const T3 = new Date("2026-09-15T13:20:00Z");

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "solenoid-okf-incremental-"));
  root = writeOkfFixture(join(dir, "okf"));
  const t = await createTestDb("okf-incremental");
  db = t.db;
  teardown = t.teardown;
});

afterAll(async () => {
  await teardown();
  rmSync(dir, { recursive: true, force: true });
});

// The uri is the stable join key; the stored `path` carries whatever follows
// the first "okf" substring of the concept path, which a tmpdir name can
// contain — never query on it.
const objectFor = async (concept: string) =>
  (await db.select().from(s.okfObjects).where(eq(s.okfObjects.uri, uriFor(concept))))[0];
const rowCount = async (table: typeof s.okfObjects | typeof s.okfFields | typeof s.links) =>
  (await db.select().from(table)).length;

describe("incremental reindex", () => {
  test("an unchanged bundle is scanned, not rewritten", async () => {
    const first = await reindexOkf(db, { root, now: T1 });
    expect(first.objects).toBe(FIXTURE_IDS.length);
    const before = {
      objects: await rowCount(s.okfObjects),
      fields: await rowCount(s.okfFields),
      links: await rowCount(s.links),
    };
    const second = await reindexOkf(db, { root, now: T2 });
    // Scanned the whole bundle …
    expect(second.objects).toBe(first.objects);
    // … but wrote nothing: no row moved, and nothing was stamped with T2.
    expect(await rowCount(s.okfObjects)).toBe(before.objects);
    expect(await rowCount(s.okfFields)).toBe(before.fields);
    expect(await rowCount(s.links)).toBe(before.links);
    const objects = await db.select().from(s.okfObjects);
    expect(objects.every((o) => o.indexedAt.getTime() === T1.getTime())).toBe(true);
    const sync = await db.select().from(s.okfSyncState);
    expect(sync.every((row) => row.lastIndexedAt?.getTime() === T1.getTime())).toBe(true);
  });

  test("a changed file is reindexed on its own", async () => {
    const edited = FIXTURE_IDS[0]!;
    writeFileSync(join(root, `${edited}.md`), readFileSync(join(root, `${edited}.md`), "utf8") + "\n## A later update\nNew detail.\n");
    await reindexOkf(db, { root, now: T2 });
    const touched = await objectFor(edited);
    expect(touched?.indexedAt.getTime()).toBe(T2.getTime());
    const others = (await db.select().from(s.okfObjects)).filter((o) => o.id !== touched?.id);
    expect(others.every((o) => o.indexedAt.getTime() === T1.getTime())).toBe(true);
  });

  test("full reindexes the whole bundle regardless of hashes", async () => {
    const result = await reindexOkf(db, { root, now: T3, full: true });
    expect(result.objects).toBe(FIXTURE_IDS.length);
    const all = await db.select().from(s.okfObjects);
    expect(all.every((o) => o.indexedAt.getTime() === T3.getTime())).toBe(true);
  });

  test("a vanished file goes missing and comes back when restored", async () => {
    const concept = FIXTURE_IDS[1]!;
    const path = join(root, `${concept}.md`);
    const text = readFileSync(path, "utf8");
    unlinkSync(path);
    await reindexOkf(db, { root, now: T3 });
    expect((await objectFor(concept))?.status).toBe("missing");
    // Restored with identical content: the hash matches okf_sync_state, but the
    // object is missing — the skip must not leave it missing.
    writeFileSync(path, text);
    await reindexOkf(db, { root, now: T3 });
    expect((await objectFor(concept))?.status).not.toBe("missing");
  });
});

import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Elysia } from "elysia";
import type { Db } from "../index";
import { createTestDb } from "../test";
import { createUiRoutes } from "../../http/routes/ui";
import { writeOkfFixture, FIXTURE_IDS } from "../seed/okfBundle";
import { createKnowledgeRefresh } from "./refresh";
import type { KnowledgePayload } from "../../shared/knowledge";
import { loadKnowledgeObject } from "../queries/knowledge";

let dir: string;
let db: Db;
let teardown: () => Promise<void>;

beforeEach(async () => {
  const t = await createTestDb("knowledge-refresh");
  db = t.db;
  teardown = t.teardown;
});
afterEach(async () => { await teardown(); if (dir) rmSync(dir, { recursive: true, force: true }); });

function setup() {
  dir = mkdtempSync(join(tmpdir(), "knowledge-refresh-"));
  const root = writeOkfFixture(join(dir, "okf"));
  const refresh = createKnowledgeRefresh(root);
  const app = new Elysia().use(createUiRoutes(() => db, refresh));
  return { root, refresh, app };
}

test("list bootstraps an empty projection and detail re-reads subsequent file edits", async () => {
  const { root, app } = setup();
  const response = await app.handle(new Request("http://localhost/api/knowledge"));
  expect(response.status).toBe(200);
  const list = await response.json() as KnowledgePayload;
  expect(list.rows).toHaveLength(5);
  const row = list.rows[0]!;
  const record = (await loadKnowledgeObject(db, row.id))!;
  const path = join(root, record.path.replace(/^okf\//, ""));
  writeFileSync(path, readFileSync(path, "utf8") + "\n## A later update\nNewly written detail.\n");
  const detail = await app.handle(new Request(`http://localhost/api/knowledge/${row.id}`));
  expect(detail.status).toBe(200);
  expect(await detail.text()).toContain("Newly written detail.");
});

test("concurrent refreshes share a pass; an unchanged bundle skips it; edits and force do not", async () => {
  const { root, refresh } = setup();
  const first = refresh(db);
  expect(refresh(db)).toBe(first);
  const firstResult = await first;
  // The fingerprint is unchanged inside the TTL: the second read is served
  // from the first pass instead of running another.
  expect(await refresh(db)).toBe(firstResult);
  const edited = join(root, `${FIXTURE_IDS[0]}.md`);
  writeFileSync(edited, readFileSync(edited, "utf8") + "\n## A later update\nNew detail.\n");
  // The edit changed the fingerprint: a fresh pass runs even inside the TTL.
  const afterEdit = await refresh(db);
  expect(afterEdit).not.toBe(firstResult);
  // Force reindexes even an unchanged bundle.
  expect(await refresh(db, { force: true })).not.toBe(afterEdit);
});

test("the TTL backstop reindexes an unchanged bundle once it expires", async () => {
  dir = mkdtempSync(join(tmpdir(), "knowledge-refresh-"));
  const root = writeOkfFixture(join(dir, "okf"));
  const refresh = createKnowledgeRefresh(root, 0);
  const first = await refresh(db);
  expect(await refresh(db)).not.toBe(first);
});

test("unavailable store fails the request rather than returning an empty success", async () => {
  setup();
  const app = new Elysia().use(createUiRoutes(() => db, createKnowledgeRefresh(join(dir, "missing"))));
  expect((await app.handle(new Request("http://localhost/api/knowledge"))).status).toBe(500);
});

import { beforeEach, afterEach, describe, test, expect } from "bun:test";
import { mkdir, mkdtemp, rm, stat, readFile, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { type Db } from "../db";
import { createTestDb } from "../db/test";
import { rawAll, rawGet, rawRun } from "../db/raw";
import {
  importBatch,
  completeInventory,
  records,
  changesSince,
  applyReplica,
  digest,
} from "./store";
import {
  stagePhoto,
  assetPath,
  candidate,
  finishCandidate,
  candidateStatus,
  purgeStaging,
} from "./assets";
import { storedContacts, storedMessages } from "./readers";
import { createSourceRoutes } from "../http/routes/sources";
import { consumeScreenshot, modelUnavailable } from "./consumer";
import { WORKFLOW_CATALOG } from "../workflows/catalog";
import { syncWorkflowCatalog } from "../workflows/sync";
import { processOneIngestionItem } from "../ingestion";
import type { Screener } from "@elicollinson/solenoid-engine";

const allowAllScreener: Screener = async (input) => ({
  decision: "allow",
  boundary: input.boundary ?? "input",
  origin: input.origin ?? "external",
  authoredCharsRedacted: 0,
  assessment: { flagged: false, blocked: false, label: "BENIGN", score: 0, provider: "test" },
});

async function drainIngestionQueue(database: Db) {
  while (true) {
    const step = await processOneIngestionItem(database, {
      screener: allowAllScreener,
      bypassGate: true,
    });
    if (step.outcome === "idle" || step.outcome === "paused") break;
  }
}

let root: string, db: Db, replica: Db;
let teardown: () => Promise<void>;
let replicaTeardown: () => Promise<void>;
let oldEnv: Record<string, string | undefined>;
const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 1, 2]);
const hash = digest(png);
const photo = {
  uuid: "photo-1",
  filename: "shot.png",
  date: "2026-09-01T00:00:00.000Z",
  width: 100,
  height: 100,
  hash,
};
const from = "2026-08-01T00:00:00.000Z",
  to = "2026-10-01T00:00:00.000Z";
const message = {
  sourceId: "message-1",
  body: "hello",
  sender: "+15551234567",
  senderName: null,
  conversationId: "chat-1",
  isFromMe: false,
  service: "iMessage",
  timestamp: photo.date,
  hasAttachments: false,
};
beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "source-test-"));
  const t = await createTestDb("sources");
  db = t.db; teardown = t.teardown;
  const t2 = await createTestDb("sources-replica");
  replica = t2.db; replicaTeardown = t2.teardown;
  oldEnv = Object.fromEntries(
    [
      "SOURCE_ASSET_DIR",
      "SOURCE_STAGING_DIR",
      "SOURCE_INGEST_TOKEN",
      "SOURCE_READ_TOKEN",
    ].map((k) => [k, process.env[k]]),
  );
  process.env.SOURCE_ASSET_DIR = path.join(root, "assets");
  process.env.SOURCE_STAGING_DIR = path.join(root, "stage");
  process.env.SOURCE_INGEST_TOKEN = "i".repeat(40);
  process.env.SOURCE_READ_TOKEN = "r".repeat(40);
});
afterEach(async () => {
  await teardown();
  await replicaTeardown();
  for (const [k, v] of Object.entries(oldEnv))
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  await rm(root, { recursive: true, force: true });
});
describe("source replication", () => {
  test("retries deduplicate, updates and tombstones catch up without touching local workflow state", async () => {
    await syncWorkflowCatalog(replica, new Date(), { registerOnly: true });
    await importBatch("messages", [message], db);
    // Inbound messages stay out of source_records until scanned clean.
    expect(await records("messages", db)).toHaveLength(0);
    await drainIngestionQueue(db);
    await importBatch("messages", [message], db);
    await drainIngestionQueue(db);
    expect((await changesSince(0, db)).changes).toHaveLength(1);
    await applyReplica(await changesSince(0, db), replica);
    const cursor = (await changesSince(0, db)).cursor;
    await importBatch("messages", [{ ...message, body: "edited" }], db);
    await drainIngestionQueue(db);
    await applyReplica(await changesSince(cursor, db), replica);
    expect((await records("messages", replica))[0]!.payload!.body).toBe("edited");
    await completeInventory("messages", [], from, to, db);
    await applyReplica(await changesSince(cursor, db), replica);
    expect(await records("messages", replica)).toHaveLength(0);
    expect(
      (await rawGet(replica, "SELECT count(*)::int AS n FROM workflows")) as { n: number },
    ).toEqual({ n: WORKFLOW_CATALOG.length });
    expect(
      (await rawGet(replica, "SELECT count(*)::int AS n FROM workflow_schedules")) as { n: number },
    ).toEqual({ n: 0 });
    expect(
      (await rawGet(replica, "SELECT count(*)::int AS n FROM workflow_permissions")) as { n: number },
    ).toEqual({ n: 0 });
  });
  test("readers use imported records and preserve the contact filter", async () => {
    await expect(storedContacts(db)).rejects.toThrow("not been collected");
    await importBatch(
      "contacts",
      [{ kind: "phone", handle: message.sender, name: "Known" }],
      db,
    );
    await completeInventory("contacts", [message.sender], from, to, db);
    await importBatch(
      "messages",
      [message, { ...message, sourceId: "stranger", sender: "+15559876543" }],
      db,
    );
    await drainIngestionQueue(db);
    await completeInventory("messages", ["message-1", "stranger"], from, to, db);
    const trusted = (await storedContacts(db)).filter(
      await storedMessages(new Date(from), new Date(to), db),
    );
    expect(trusted).toHaveLength(1);
    expect(trusted[0]!.senderName).toBe("Known");
  });
  test("a malformed batch makes no partial writes", async () => {
    await expect(
      importBatch("messages", [message, { bad: true }], db),
    ).rejects.toThrow();
    expect(await records("messages", db)).toHaveLength(0);
  });
});
describe("screenshot retention", () => {
  test("rejection deletes stage and retained bytes and leaves no image metadata", async () => {
    await stagePhoto(photo, png, db);
    const row = (await candidate(hash, db))!;
    await finishCandidate(
      row,
      { classification: "Rejected", name: "Unknown" },
      "rejected",
      db,
    );
    expect(
      await stat(assetPath(hash, ".png", true)).catch(() => null),
    ).toBeNull();
    expect(await stat(assetPath(hash, ".png")).catch(() => null)).toBeNull();
    expect(await records("photos", db)).toHaveLength(0);
    expect(await rawAll(db, "SELECT * FROM source_photo_candidates")).toHaveLength(0);
    expect(await stagePhoto(photo, png, db)).toEqual({ status: "rejected" });
    expect(
      await stat(assetPath(hash, ".png", true)).catch(() => null),
    ).toBeNull();
  });
  test("accepted images are promoted once and rejected after reassessment", async () => {
    await stagePhoto(photo, png, db);
    await finishCandidate(
      (await candidate(hash, db))!,
      { classification: "Movie", name: "Arrival" },
      "rejected",
      db,
    );
    expect(await readFile(assetPath(hash, ".png"))).toEqual(png);
    expect(await records("photos", db)).toHaveLength(1);
    expect(await candidateStatus(hash, db)).toEqual({ status: "accepted" });
    await finishCandidate((await candidate(hash, db))!, null, "rejected", db);
    expect(await records("photos", db)).toHaveLength(0);
    expect((await changesSince(0, db)).changes[0]!.deleted).toBe(true);
  });
  test("hash mismatch never enters the queue", async () => {
    await expect(
      stagePhoto({ ...photo, hash: "a".repeat(64) }, png, db),
    ).rejects.toThrow("hash mismatch");
    expect(await candidate(hash, db)).toBeNull();
  });
  test("consumer gives up after exactly five failures, as an error rather than a rejection", async () => {
    await stagePhoto(photo, png, db);
    let calls = 0;
    const fail = async () => { calls++; throw new Error("outage"); };
    for (let attempt = 1; attempt <= 5; attempt++) {
      await rawRun(db, "UPDATE source_candidates SET retry_at=? WHERE hash=?", [new Date(0), hash]);
      expect(await consumeScreenshot(db, fail)).toBe(true);
      expect((await candidate(hash, db))!.attempts).toBe(attempt);
      expect((await candidate(hash, db))!.status).toBe(attempt < 5 ? "failed" : "error");
    }
    expect(calls).toBe(5);
    expect(await stat(assetPath(hash, ".png", true)).catch(() => null)).toBeNull();
    expect(await stat(assetPath(hash, ".png")).catch(() => null)).toBeNull();
    expect(await rawAll(db, "SELECT * FROM source_photo_candidates")).toHaveLength(0);
    // Nothing more happens until the next collection brings it back.
    expect(await consumeScreenshot(db, fail)).toBe(false);
    expect(calls).toBe(5);
  });
  test("the next collection retries an error from the start, and it can still be accepted", async () => {
    await stagePhoto(photo, png, db);
    await rawRun(db, "UPDATE source_candidates SET attempts=4 WHERE hash=?", [hash]);
    await consumeScreenshot(db, async () => { throw new Error("outage"); });
    expect((await candidate(hash, db))!.status).toBe("error");

    expect(await candidateStatus(hash, db)).toEqual({ status: "upload-needed" });
    expect(await stagePhoto(photo, png, db)).toEqual({ status: "pending" });
    expect(await candidate(hash, db)).toMatchObject({ status: "pending", attempts: 0, retry_at: new Date(0) });
    await consumeScreenshot(db, async () => ({ result: { classification: "Movie", name: "Arrival" }, status: "rejected" }));
    expect(await candidate(hash, db)).toMatchObject({ status: "accepted", attempts: 1 });
    expect((await records("photos", db)).map((r) => r.id)).toEqual([photo.uuid]);
  });
  test("a real rejection stays rejected when collection brings it back", async () => {
    await stagePhoto(photo, png, db);
    await consumeScreenshot(db, async () => ({ result: { classification: "Rejected", name: "" }, status: "rejected" }));
    expect((await candidate(hash, db))!.status).toBe("rejected");
    expect(await candidateStatus(hash, db)).toEqual({ status: "rejected" });
    expect(await stagePhoto(photo, png, db)).toEqual({ status: "rejected" });
  });
  test("a fifth attempt can still succeed", async () => {
    await stagePhoto(photo, png, db);
    await rawRun(db, "UPDATE source_candidates SET attempts=4 WHERE hash=?", [hash]);
    await consumeScreenshot(db, async () => ({ result: { classification: "Movie", name: "Arrival" }, status: "rejected" }));
    expect((await candidate(hash, db))!.attempts).toBe(5);
    expect((await candidate(hash, db))!.status).toBe("accepted");
    expect(await readFile(assetPath(hash, ".png"))).toEqual(png);
  });
  test("legacy exhausted candidates are discarded without another call, respecting active leases", async () => {
    await stagePhoto(photo, png, db);
    await rawRun(db, "UPDATE source_candidates SET status='processing',attempts=11,retry_at=?,lease_until=? WHERE hash=?", [new Date(Date.now() + 3600000), new Date(Date.now() + 3600000), hash]);
    let calls = 0;
    const classify = async () => { calls++; throw new Error("must not run"); };
    expect(await consumeScreenshot(db, classify)).toBe(false);
    await rawRun(db, "UPDATE source_candidates SET lease_until=? WHERE hash=?", [new Date(0), hash]);
    expect(await consumeScreenshot(db, classify)).toBe(true);
    expect(calls).toBe(0);
    expect((await candidate(hash, db))!.attempts).toBe(11);
    expect((await candidate(hash, db))!.status).toBe("error");
    expect(await stat(assetPath(hash, ".png", true)).catch(() => null)).toBeNull();
  });
  test("a model host outage is waited out without using up the screenshot's attempts", async () => {
    await stagePhoto(photo, png, db);
    for (const message of ["400 No models loaded. Please load a model.", "connect ECONNREFUSED 192.168.5.2:1234"]) {
      await rawRun(db, "UPDATE source_candidates SET retry_at=? WHERE hash=?", [new Date(0), hash]);
      await consumeScreenshot(db, async () => { throw new Error(message); });
      expect(await candidate(hash, db)).toMatchObject({ status: "failed", attempts: 0 });
      expect((await candidate(hash, db))!.retry_at.getTime()).toBeGreaterThan(Date.now());
    }
    expect(await stat(assetPath(hash, ".png", true))).toBeTruthy();
    expect(modelUnavailable(new Error("chain failed", { cause: new Error("connect ECONNREFUSED 192.168.5.2:1234") }))).toBe(true);
    expect(modelUnavailable(new Error("Screenshot classification failed"))).toBe(false);
    // What an oversized request gets every time; it must be able to run out.
    expect(modelUnavailable(new Error('400 "LM Link connection closed"'))).toBe(false);
  });
  test("an upload landing under an error is not swept before it is marked pending", async () => {
    await stagePhoto(photo, png, db);
    await rawRun(db, "UPDATE source_candidates SET attempts=4 WHERE hash=?", [hash]);
    await consumeScreenshot(db, async () => { throw new Error("schema mismatch"); });
    expect((await candidate(hash, db))!.status).toBe("error");
    // The next collection's bytes are on disk; the row has not caught up yet.
    await mkdir(path.dirname(assetPath(hash, ".png", true)), { recursive: true });
    await writeFile(assetPath(hash, ".png", true), png);
    await purgeStaging(db);
    expect(await stat(assetPath(hash, ".png", true))).toBeTruthy();
    expect((await candidate(hash, db))!.status).toBe("error");
  });
  test("consumer retries transient errors without falsely rejecting", async () => {
    await stagePhoto(photo, png, db);
    await consumeScreenshot(db, async () => {
      throw new Error("outage");
    });
    expect((await candidate(hash, db))!.status).toBe("failed");
    expect(await stat(assetPath(hash, ".png", true))).toBeTruthy();
  });
});
test("ingestion and read credentials cannot cross scopes", async () => {
  const app = createSourceRoutes(() => db);
  const batch = () =>
    new Request("http://localhost/api/sources/batch", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${process.env.SOURCE_READ_TOKEN}`,
      },
      body: JSON.stringify({ kind: "messages", records: [message] }),
    });
  expect((await app.handle(batch())).status).toBe(401);
  expect(
    (
      await app.handle(
        new Request("http://localhost/api/sources/changes", {
          headers: {
            authorization: `Bearer ${process.env.SOURCE_INGEST_TOKEN}`,
          },
        }),
      )
    ).status,
  ).toBe(401);
  expect(
    (
      await app.handle(
        new Request("http://localhost/api/sources/changes", {
          headers: { authorization: `Bearer ${process.env.SOURCE_READ_TOKEN}` },
        }),
      )
    ).status,
  ).toBe(200);
});

test("expired staging is removed and an interrupted upload can be retried", async () => {
  await stagePhoto(photo, png, db);
  const file = assetPath(hash, ".png", true);
  const old = new Date(Date.now() - 25 * 3600_000);
  await utimes(file, old, old);
  await purgeStaging(db);
  expect(await stat(file).catch(() => null)).toBeNull();
  expect((await candidate(hash, db))!.status).toBe("expired");
  await stagePhoto(photo, png, db);
  expect(await stat(file)).toBeTruthy();
  expect((await candidate(hash, db))!.status).toBe("pending");
});
test("unknown classification categories are discarded", async () => {
  await stagePhoto(photo, png, db);
  await finishCandidate(
    (await candidate(hash, db))!,
    { classification: "Unrecognized", name: "Unknown" },
    "rejected",
    db,
  );
  expect(await records("photos", db)).toHaveLength(0);
  expect(
    await stat(assetPath(hash, ".png", true)).catch(() => null),
  ).toBeNull();
});

test("an in-flight duplicate upload cannot resurrect a completed rejection", async () => {
  await stagePhoto(photo, png, db);
  // The other process decides while the upload is in flight: its transaction
  // holds the row before the retry starts and commits only once the retry has
  // read the old status, so the retry must meet the decision at its own commit.
  let retry!: ReturnType<typeof stagePhoto>;
  await db.transaction(async (tx) => {
    const other = tx as unknown as Db;
    await rawRun(other, "UPDATE source_candidates SET status='rejected' WHERE hash=?", [hash]);
    await rawRun(other, "DELETE FROM source_photo_candidates WHERE hash=?", [hash]);
    retry = stagePhoto(photo, png, db);
    await Bun.sleep(50);
  });
  expect(await retry).toEqual({ status: "rejected" });
  expect(
    await stat(assetPath(hash, ".png", true)).catch(() => null),
  ).toBeNull();
  expect(await rawAll(db, "SELECT * FROM source_photo_candidates")).toHaveLength(0);
});

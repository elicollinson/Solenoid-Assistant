import { type Db } from "../db";
import { createTestDb } from "../db/test";
import { rawGet } from "../db/raw";
import { describe, expect, test } from "bun:test";
import type { AssistantAgent as Agent } from "../core/engine";
import type { AgentResource } from "../agents/resource";
import type { ClassifiedScreenshot } from "../tools/photos";
import type { PhotoRecord } from "../utils/osxPhotos";
import { classifyScreenshotWindow, ingestScreenshotWindow, type ScreenshotIngestionDependencies } from "./screenshotIngestion";
import { syncWorkflowCatalog } from "./sync";
import { withWorkflowPermissions } from "./permissions";
import { grantWorkflowPermission } from "../db/mutations/workflows";
import * as s from "../db/schema";

const WINDOW = { start: new Date("2026-09-12T00:00:00Z"), end: new Date("2026-09-13T00:00:00Z") };

/** The window's listing and the classifier, played back from fixed results. */
function playback(shots: ClassifiedScreenshot[]): Required<Pick<ScreenshotIngestionDependencies, "list" | "classifyOne">> & { classified: string[] } {
  const classified: string[] = [];
  return {
    classified,
    list: async () => shots.map((shot) => ({ uuid: shot.uuid, date: shot.date }) as PhotoRecord),
    classifyOne: async (photo) => {
      classified.push(photo.uuid);
      return shots.find((shot) => shot.uuid === photo.uuid)!;
    },
  };
}

function unusedResource(): AgentResource {
  return {
    agent: {} as Agent,
    close: async () => {},
  };
}

describe("ingestScreenshotWindow", () => {
  test("propagates classification quarantine into item status and summary", async () => {
    const { db, teardown } = await createTestDb("screenshot-ingestion-quarantine");
    let result: Awaited<ReturnType<typeof ingestScreenshotWindow>>;
    try {
    result = await ingestScreenshotWindow(WINDOW, {
      ...playback([
          {
            uuid: "unsafe-id",
            filename: "unsafe.png",
            date: "2026-01-01T12:00:00.000Z",
            path: "/tmp/unsafe.png",
            status: "quarantined",
            classification: null,
            error: "Classification quarantined by prompt-injection screening",
          },
          {
            uuid: "failed-id",
            filename: "failed.png",
            date: "2026-01-01T12:01:00.000Z",
            path: "/tmp/failed.png",
            status: "failed",
            classification: null,
            error: "Classification failed: provider unavailable",
          },
      ]),
      createContentResource: async () => unusedResource(),
      db,
      loadProcessed: async () => ({}),
    });
    } finally { await teardown(); }

    expect(result!.quarantined).toBe(1);
    expect(result!.failed).toBe(1);
    expect(result!.screenshots.map(({ status }) => status)).toEqual([
      "quarantined",
      "failed",
    ]);
  });
});

test("saves successful screenshots locally, skips receipts, and isolates sourcing failures", async () => {
  const { db, teardown } = await createTestDb("screenshot-ingestion-save");
  await syncWorkflowCatalog(db);
  let calls = 0, closes = 0;
  const shots = ["ok", "bad", "old", "reject"].map((uuid) => ({
    uuid, filename: `${uuid}.png`, path: `/tmp/${uuid}.png`, date: "2026-09-12T10:00:00Z",
    status: "classified" as const,
    classification: { classification: uuid === "reject" ? "Rejected" as const : "Music" as const, name: uuid },
  }));
  const dependencies = {
    db,
    ...playback(shots),
    loadProcessed: async () => ({ old: { classification: "Music", name: "old", ingestedAt: "2026-09-01" } }),
    createContentResource: async () => ({
      agent: { run: async (name: string) => {
        calls++;
        if (name === "bad") throw new Error("Search unavailable");
        return { name, type: "Song", url: "https://example.com/song", description: "A song", coverImageUrl: "" };
      } } as unknown as Agent,
      close: async () => { closes++; },
    }),
  };
  try {
    const result = await withWorkflowPermissions(db, "screenshot-ingestion", () => ingestScreenshotWindow(WINDOW, dependencies));
    expect(result.screenshots.map((s) => s.status)).toEqual(["ingested", "failed", "rejected"]);
    expect(result.screenshots[0]!.ingestion?.itemId).toBeTruthy();
    // "old" has a receipt, so it is passed over before the classifier sees it.
    expect(result).toMatchObject({ totalInWindow: 4, alreadyDone: 1, processed: 3, failed: 1 });
    expect(dependencies.classified).toEqual(["ok", "bad", "reject"]);
    expect(calls).toBe(2); expect(closes).toBe(1);
    // A rerun of the same window costs only what is still not in Collections.
    const retry = await withWorkflowPermissions(db, "screenshot-ingestion", () => ingestScreenshotWindow(WINDOW, dependencies));
    expect(retry).toMatchObject({ alreadyDone: 2, processed: 2 });
    expect(dependencies.classified).toEqual(["ok", "bad", "reject", "bad", "reject"]);
    expect(calls).toBe(3);
    expect(await rawGet<{ n: number }>(db, "SELECT count(*)::int AS n FROM collection_items")).toEqual({ n: 1 });
  } finally { await teardown(); }
});

for (const mode of ["allow", "deny", "ask", "missing-context"] as const) {
  test(`collection save respects ${mode} without creating a receipt on refusal`, async () => {
    const { db, teardown } = await createTestDb("screenshot-ingestion-mode");
    await syncWorkflowCatalog(db);
    if (mode !== "missing-context") await grantWorkflowPermission(db, "screenshot-ingestion", { capability: "collections.write", mode });
    const run = () => ingestScreenshotWindow(WINDOW, collectionDependencies(db));
    try {
      const result = await (mode === "missing-context" ? run() : withWorkflowPermissions(db, "screenshot-ingestion", run));
      expect(result.screenshots[0]!.status).toBe(mode === "allow" ? "ingested" : mode === "missing-context" ? "failed" : "skipped");
      expect(await db.select().from(s.collectionItems)).toHaveLength(mode === "allow" ? 1 : 0);
      expect(await db.select().from(s.collectionSources)).toHaveLength(mode === "allow" ? 1 : 0);
      expect(await db.select().from(s.decisions)).toHaveLength(0);
      if (mode !== "allow") expect(result.screenshots[0]!.error).toBeTruthy();
    } finally { await teardown(); }
  });
}

function collectionDependencies(db: Db) {
  return {
    db, loadProcessed: async () => ({}),
    ...playback([{ uuid: "book", filename: "book.png", path: "/tmp/book.png", date: "2026-09-12T10:00:00Z", status: "classified" as const,
      classification: { classification: "Book" as const, name: "Dune" } }]),
    createContentResource: async () => ({ agent: { run: async () => ({ name: "Dune", type: "Book", description: "A novel", url: "https://example.com/dune", coverImageUrl: "" }) } as unknown as Agent, close: async () => {} }),
  };
}

test("a window is walked oldest first and a stop between screenshots keeps what was saved", async () => {
  const { db, teardown } = await createTestDb("screenshot-ingestion-walk");
  await syncWorkflowCatalog(db);
  const shot = (uuid: string, date: string) => ({
    uuid, filename: `${uuid}.png`, path: `/tmp/${uuid}.png`, date, status: "classified" as const,
    classification: { classification: "Book" as const, name: uuid },
  });
  const stop = new AbortController();
  const replay = playback([shot("first", "2026-09-12T08:00:00Z"), shot("second", "2026-09-12T09:00:00Z")]);
  const dependencies = {
    ...collectionDependencies(db),
    ...replay,
    signal: stop.signal,
    createContentResource: async () => ({
      agent: { run: async (name: string) => {
        stop.abort(new Error("stopped"));
        return { name, type: "Book", description: "A novel", url: `https://example.com/${name}`, coverImageUrl: "" };
      } } as unknown as Agent,
      close: async () => {},
    }),
  };
  try {
    await expect(withWorkflowPermissions(db, "screenshot-ingestion", () => ingestScreenshotWindow(WINDOW, dependencies))).rejects.toThrow("stopped");
    expect(replay.classified).toEqual(["first"]);
    expect(await db.select().from(s.collectionSources)).toHaveLength(1);
  } finally { await teardown(); }
});

test("classifying a window looks at every screenshot in it, in order", async () => {
  const replay = playback(["a", "b", "c"].map((uuid, i) => ({
    uuid, filename: `${uuid}.png`, path: `/tmp/${uuid}.png`, date: `2026-09-12T0${i}:00:00Z`,
    status: "classified" as const, classification: { classification: "Rejected" as const, name: "Unknown" },
  })));
  const result = await classifyScreenshotWindow(WINDOW, replay);
  expect(replay.classified).toEqual(["a", "b", "c"]);
  expect(result).toMatchObject({ windowStart: WINDOW.start.toISOString(), returned: 3, totalInWindow: 3 });
});

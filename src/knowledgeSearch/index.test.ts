import { afterEach, expect, spyOn, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, unlinkSync, writeFileSync, renameSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Db } from "../db";
import { connectTestDb, createTestDb } from "../db/test";
import { rawGet, rawAll } from "../db/raw";
import { KnowledgeIndex, chunksFor } from "./index";
import { EmbeddingError, type EmbeddingConfig, type EmbeddingProvider } from "./embedding";
import { OkfStore } from "../okf/store";
import { serializeConcept } from "../okf/concept";

let dir = "", db: Db, root: string, now = 1_800_000_000_000, testDbName = "";
let teardown: (() => Promise<void>) | undefined;
const config: EmbeddingConfig = { enabled: true, provider: "google", project: "synthetic", location: "global", model: "gemini-embedding-2", dimensions: 3, dailyTokens: 100_000 };
let calls: string[] = [];
const provider: EmbeddingProvider = { async embed(input) {
  calls.push(input);
  return /cinema|movie|film/i.test(input) ? [1, 0, 0] : [0, 1, 0];
} };
async function setup(c = config, p = provider) {
  dir = mkdtempSync(join(tmpdir(), "okf-vector-test-"));
  root = join(dir, "okf"); mkdirSync(root);
  const t = await createTestDb("knowledge-search");
  db = t.db; testDbName = t.name; teardown = t.teardown;
  calls = [];
  return new KnowledgeIndex(() => db, root, c, p, () => now);
}
function write(id: string, body: string, extra: Record<string, unknown> = {}) {
  writeFileSync(join(root, `${id}.md`), serializeConcept({ frontmatter: { type: "Memory", title: id, ...extra }, body }));
}
async function drain(index: KnowledgeIndex) {
  for (let i = 0; i < 100; i++) { if (await index.processOne() === "idle") return; }
  throw new Error("queue did not drain");
}
/** A provider whose one call stays open until `finish`; `embedding` resolves once that call is in flight. */
function held() {
  let finish!: (v: number[]) => void, started!: () => void;
  const embedding = new Promise<void>(resolve => { started = resolve; });
  const embed = () => new Promise<number[]>(resolve => { finish = resolve; started(); });
  return { embed, embedding, finish: (v: number[]) => finish(v) };
}
afterEach(async () => { if (teardown) { await teardown(); teardown = undefined; } if (dir) rmSync(dir, { recursive: true, force: true }); });

test("initial existing corpus is lexical only until intentional backfill; unchanged scans make zero calls", async () => {
  const index = await setup(); write("Dad", "He enjoys movies.");
  expect(await index.reconcile()).toMatchObject({ unindexed: 1, pending: 0 });
  expect(await index.processOne()).toBe("idle");
  await index.reconcile({ enroll: "all" }); await drain(index);
  expect(await index.status()).toMatchObject({ ready: 1, pending: 0 });
  const previous = calls.length; await index.reconcile(); await drain(index);
  expect(calls.length).toBe(previous);
  expect((await index.plan()).estimatedOnlineCostUpperUsd).toBeGreaterThan(0);
});

test("a local provider indexes the existing corpus without enrolment, and has no daily ceiling", async () => {
  // A ceiling of zero would stop a paid provider at its first request.
  const index = await setup({ ...config, provider: "omlx", project: undefined, baseUrl: "http://proxy.test/omlx", dailyTokens: 0 });
  write("Dad", "He enjoys movies."); write("Mom", "She gardens.");
  expect(await index.reconcile()).toMatchObject({ unindexed: 0, pending: 2 });
  await drain(index);
  expect(await index.status()).toMatchObject({ ready: 2, pending: 0, failed: 0 });
  const dad = await rawGet<{ h: string }>(db, "SELECT source_hash AS h FROM okf_search_documents WHERE concept_id='Dad'");
  expect((await index.neighbors("Dad", dad!.h)).status).toBe("ready");
  // Without its endpoint it waits, and says what it is waiting for.
  const waiting = new KnowledgeIndex(() => db, root, { ...config, provider: "omlx", project: undefined, dailyTokens: 0 }, provider, () => now);
  expect(await waiting.processOne()).toBe("missing_endpoint");
});

test("jobs left queued under another model are cleared when the model changes; its finished vectors are kept", async () => {
  const local = { ...config, provider: "omlx" as const, project: undefined, baseUrl: "http://proxy.test/omlx", dailyTokens: 0 };
  const first = await setup({ ...local, model: "model-a" });
  write("Dad", "He enjoys movies."); await first.reconcile(); await drain(first);
  write("Mom", "She gardens."); await first.reconcile();
  const byModel = async () => await rawAll<{ c: string; s: string; n: number }>(db, "SELECT config_id AS c, state AS s, count(*)::int AS n FROM okf_search_chunks GROUP BY 1,2 ORDER BY 1,2");
  expect((await byModel()).map((row) => [row.c === first.configId, row.s])).toEqual([[true, "pending"], [true, "ready"]]);
  const ready = (await byModel()).find((row) => row.s === "ready")!.n;

  const second = new KnowledgeIndex(() => db, root, { ...local, model: "model-b" }, provider, () => now);
  await second.reconcile();
  const after = await byModel();
  expect(after.filter((row) => row.c === first.configId).map((row) => [row.s, row.n])).toEqual([["ready", ready]]);
  expect(after.filter((row) => row.c === second.configId).map((row) => row.s)).toEqual(["pending"]);
});

test("reconciliation recovers a crash between file save and post-write enqueue", async () => {
  const index = await setup(); write("Old", "Previously existing memory");
  await index.prepareWrite();
  write("New", "Likes movies"); // process dies here, no post-write callback
  const restarted = new KnowledgeIndex(() => db, root, config, provider);
  expect(await restarted.reconcile()).toMatchObject({ pending: 1, unindexed: 1 });
  await drain(restarted);
  expect((await restarted.status()).ready).toBe(1);
});

test("a second connection cannot claim the same running job", async () => {
  const { embed, embedding, finish } = held();
  const index = await setup(config, { embed });
  write("Dad", ""); await index.reconcile({ enroll: "all" });
  const first = index.processOne(); await embedding;
  const otherDb = connectTestDb(testDbName);
  try {
    const other = new KnowledgeIndex(() => otherDb, root, config, provider, () => now);
    expect(await other.processOne()).toBe("idle");
    finish([1, 0, 0]); await first;
  } finally { await otherDb.$client.close(); }
});

test("ready index falls back honestly when query budget is exhausted", async () => {
  const index = await setup(); write("Dad", "Likes movies"); await index.reconcile({ enroll: "all" }); await drain(index);
  const limited = new KnowledgeIndex(() => db, root, { ...config, dailyTokens: 0 }, provider, () => now);
  const before = calls.length;
  expect(await limited.search({ query: "movies" })).toMatchObject({ mode: "lexical", reason: "daily_budget_exhausted" });
  expect(calls.length).toBe(before);
});

test("write hooks enroll create, patch and move while preserving saved-memory feedback", async () => {
  const index = await setup();
  const store = new OkfStore({ root, actor: "human:test", index });
  expect(await store.create({ id: "dad", type: "Memory", body: "Favorite movie: Moon" })).toMatchObject({ indexing: { pending: 1 } });
  await drain(index);
  expect((await store.search({ query: "cinema" })).results[0]?.id).toBe("dad");
  await store.patch({ id: "dad", bodyOps: [{ op: "replaceAll", content: "Enjoys gardening" }] });
  expect(await (await index.status()).ready).toBe(0);
  await drain(index);
  await store.move("dad", "father");
  expect((await store.search({ query: "dad" })).results.some(r => r.id === "dad")).toBe(false);
  await drain(index);
  await store.deprecate("father");
  expect((await store.search({ query: "gardening" })).results).toHaveLength(0);
  expect((await store.search({ query: "gardening", status: "deprecated" })).results).toHaveLength(1);
});

test("local index failure does not undo a successful memory save", async () => {
  await setup();
  const broken = new KnowledgeIndex(() => { throw new Error("database unavailable"); }, root, config, provider);
  const store = new OkfStore({ root, actor: "human:test", index: broken });
  const saved = await store.create({ id: "Dad", type: "Memory", body: "Likes movies" });
  expect(saved.indexing).toEqual({ error: expect.stringContaining("Memory saved") });
  expect((await store.read("Dad")).body).toContain("Likes movies");
});

test("semantic synonyms, exact titles, FTS stemming, safe punctuation, and header-only matching", async () => {
  const index = await setup(); write("Dad", "He likes movies. Walking on trails.");
  write("cinema", "A glossary entry.");
  await index.reconcile({ enroll: "all" }); await drain(index);
  const found = await index.search({ query: "cinema" });
  expect(found.mode).toBe("hybrid");
  expect(found.results[0]?.conceptId).toBe("cinema");
  expect(found.results.some(r => r.conceptId === "Dad" && r.matchedIn.includes("semantic"))).toBe(true);
  const local = new KnowledgeIndex(() => db, root, { ...config, enabled: false }, provider);
  expect((await local.search({ query: "walked" })).results[0]?.conceptId).toBe("Dad");
  expect((await local.search({ query: '" OR * NEAR(' })).results).toHaveLength(0);
  expect((await index.search({ query: "movies", includeBody: false })).results).toHaveLength(0);
  expect((await index.search({ query: "okf:Dad" })).results[0]?.conceptId).toBe("Dad");
});

test("metadata filters apply before vector ranking, including explicit deprecated search", async () => {
  const index = await setup();
  write("Dad", "Likes movies", { tags: ["relationship"], stale_after: "2020-01-01", verified: [{ by: "human:test", at: "2026-01-01" }] });
  write("Other", "Likes movies", { type: "Reference", tags: ["work"] });
  await index.reconcile({ enroll: "all" }); await drain(index);
  const found = await index.search({ query: "cinema", type: "memory", tags: ["RELATIONSHIP"], minTrust: "human-reviewed", staleOnly: true, group: "People and contacts" });
  expect(found.results.map(r => r.conceptId)).toEqual(["Dad"]);
});

test("deletion and parse errors remove all searchable generations, failed mount preserves index", async () => {
  const index = await setup(); write("Dad", "Likes movies"); await index.reconcile({ enroll: "all" }); await drain(index);
  renameSync(root, `${root}-offline`);
  await expect(index.reconcile()).rejects.toThrow();
  expect(await (await index.status()).ready).toBe(1);
  renameSync(`${root}-offline`, root);
  writeFileSync(join(root, "Dad.md"), "no frontmatter");
  expect(await index.reconcile()).toMatchObject({ eligible: 0, problems: 1 });
  expect((await index.search({ query: "movies" })).results).toHaveLength(0);
  write("Dad", "Likes movies"); await index.reconcile(); await drain(index);
  rmSync(join(root, "Dad.md"));
  expect((await index.search({ query: "cinema" })).results).toHaveLength(0);
  expect(await rawAll(db, "SELECT * FROM okf_search_chunks")).toHaveLength(0);
});

test("late response cannot resurrect a deleted or replaced chunk", async () => {
  const { embed, embedding, finish } = held();
  const index = await setup(config, { embed });
  write("Dad", "Likes movies"); await index.reconcile({ enroll: "all" });
  const work = index.processOne(); await embedding;
  write("Dad", "A different fact");
  finish([1, 0, 0]);
  expect(await work).toBe("superseded");
  expect(await (await index.status()).ready).toBe(0);
});

test("crash leases recover with a new owner and obsolete worker cannot overwrite", async () => {
  const { embed, embedding, finish } = held();
  const index = await setup(config, { embed });
  write("Dad", "Likes movies"); await index.reconcile({ enroll: "all" });
  const abandoned = index.processOne(); await embedding;
  now += 61_000;
  const recovery = new KnowledgeIndex(() => db, root, config, provider, () => now);
  expect(await recovery.processOne()).toBe("ready");
  finish([0, 1, 0]);
  expect(await abandoned).toBe("superseded");
  await drain(recovery); expect(await (await recovery.status()).ready).toBe(1);
});

test("daily budget is durable and shared with query requests; disabled never calls provider", async () => {
  const index = await setup({ ...config, dailyTokens: 0 });
  write("Dad", "Likes movies"); await index.reconcile({ enroll: "all" });
  expect(await index.processOne()).toBe("daily_budget_exhausted");
  expect(calls).toHaveLength(0);
  const off = new KnowledgeIndex(() => db, root, { ...config, enabled: false }, provider);
  expect(await off.processOne()).toBe("disabled");
  expect((await off.search({ query: "movies" })).mode).toBe("lexical");
  expect(calls).toHaveLength(0);
});

test("failures are sanitized and bounded; explicit retry is supported", async () => {
  const index = await setup(config, { async embed() { throw new EmbeddingError("provider_403"); } });
  write("Dad", "Likes movies"); await index.reconcile({ enroll: "all" });
  expect(await index.processOne()).toBe("provider_403");
  expect(await (await index.status()).failed).toBe(1);
  await index.reconcile({ retryFailed: true });
  expect(await (await index.status()).failed).toBe(0);
});

test("partial generations are hidden and dimensions/model changes require enrollment", async () => {
  const index = await setup(); write("Dad", "## Movies\nMoon\n## Walks\nRiverside");
  await index.reconcile({ enroll: "all" }); await index.processOne();
  expect(await index.status()).toMatchObject({ ready: 0, pending: 1 });
  await drain(index);
  const migrated = new KnowledgeIndex(() => db, root, { ...config, dimensions: 4 }, { async embed() { return [1, 0, 0, 0]; } });
  expect(await migrated.reconcile()).toMatchObject({ ready: 0, unindexed: 1 });
  expect(await migrated.processOne()).toBe("idle");
  await migrated.reconcile({ enroll: "all" }); await drain(migrated);
  expect(await (await migrated.status()).ready).toBe(1);
});

test("query result revalidates files changed while awaiting the query embedding", async () => {
  const index = await setup(); write("Dad", "Likes movies"); await index.reconcile({ enroll: "all" }); await drain(index);
  const racing = new KnowledgeIndex(() => db, root, config, { async embed() { rmSync(join(root, "Dad.md")); return [1, 0, 0]; } });
  expect((await racing.search({ query: "cinema" })).results).toHaveLength(0);
});

test("chunking preserves Unicode and entire long tails within input caps", () => {
  const body = Array.from({ length: 2500 }, (_, i) => `${i}宇宙🦦`).join("") + "LAST_SENTENCE";
  const chunks = chunksFor({ title: "Title", header: "Title", body }, config);
  expect(chunks.slice(1).map(c => c.excerpt).join("")).toBe(body);
  expect(chunks.every(c => Buffer.byteLength(c.input) <= 5000)).toBe(true);
});

test("neighbor seam is local, excludes self and requires current source revision", async () => {
  const index = await setup(); write("Dad", "Likes movies"); write("Films", "Movie preferences");
  await index.reconcile({ enroll: "all" }); await drain(index);
  const row = (await index.search({ query: "Dad" })).results[0]!;
  const before = calls.length;
  const neighbors = await index.neighbors("Dad", row.sourceSha256);
  expect(neighbors.status).toBe("ready");
  expect(neighbors.candidates.map(c => c.id)).toEqual(["Films"]);
  expect(calls.length).toBe(before);
  expect((await index.neighbors("Dad", "old")).status).toBe("unavailable");
});

test("reconcile parses a file only when its bytes change, and still reports every outcome", async () => {
  const index = await setup(); await index.reconcile();
  write("Dad", "Enjoys movies."); write("Mum", "Enjoys tennis.");
  writeFileSync(join(root, "Broken.md"), "---\ntitle: [unclosed\n---\nBody");
  const parse = spyOn(Bun.YAML, "parse");
  try {
    const first = await index.reconcile();
    expect(parse).toHaveBeenCalledTimes(3);
    expect(first).toMatchObject({ problems: 1, eligible: 2, pending: 2 });

    parse.mockClear();
    expect(await index.reconcile()).toEqual(first);
    expect(parse).not.toHaveBeenCalled();

    write("Dad", "Enjoys cinema.");
    await index.reconcile();
    expect(parse).toHaveBeenCalledTimes(1);
    expect(await rawGet<{ body: string }>(db, "SELECT body FROM okf_search_documents WHERE concept_id='Dad'"))
      .toEqual({ body: "Enjoys cinema.\n" });

    // A deleted file leaves the cache as well: the same bytes back are parsed anew.
    parse.mockClear();
    unlinkSync(join(root, "Mum.md"));
    expect(await index.reconcile()).toMatchObject({ eligible: 1 });
    expect(parse).not.toHaveBeenCalled();
    write("Mum", "Enjoys tennis.");
    expect(await index.reconcile()).toMatchObject({ eligible: 2 });
    expect(parse).toHaveBeenCalledTimes(1);
  } finally { parse.mockRestore(); }
});

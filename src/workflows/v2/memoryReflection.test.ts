// Memory reflection as skills, end to end, over a real memory bundle in a
// temporary directory with a stand-in for the neighbour index.
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import * as s from "../../db/schema";
import { OkfStore } from "../../okf/store";
import type { DreamNeighbors } from "../dream";
import { requestSkillRun } from "./runs";
import { NOW, call, say, testWorld, type ScriptedTurn, type TestWorld } from "./testing";

const parent: ScriptedTurn = ({ step, last, said }) => {
  if (said.startsWith("Your subagents have finished")) return say("Connected what could be connected. Original accounts are kept.");
  if (step === 0) return call("reflection_fetch_groups", {});
  if (step === 1) {
    const list = (last as { list: { count: number } }).list;
    return list.count === 0 ? say("Nothing to connect this time.") : call("subagents_queue", { skill: "reflect-memories", items: list });
  }
  return say("Queued.");
};

interface Given { group: string; sources: Array<{ id: string; title: string; body: string }> }
const given = (opening: { content: string }): Given => JSON.parse(/\{"group":.*\}/s.exec(opening.content)![0]);
const synthesisOf = (input: Given, quote: (body: string) => string = (body) => body) => ({
  identity: "same" as const,
  identityReason: "Both accounts are about the same father.",
  claims: [
    {
      kind: "difference" as const,
      text: "Dad preferred short films in March and enjoyed a long one in April.",
      evidence: input.sources.map((source) => ({ sourceId: source.id, quote: quote(source.body) })),
    },
  ],
});

let w: TestWorld;
let dir: string;
let root: string;
async function world(): Promise<void> {
  dir = mkdtempSync(join(tmpdir(), "solenoid-reflect-"));
  root = join(dir, "okf");
  const store = new OkfStore({ root, actor: "human:test" });
  await store.create({ id: "memories/preferences", type: "Memory", title: "Dad's movies", body: "In March Dad preferred short movies." });
  await store.create({ id: "memories/experience", type: "Memory", title: "Dad and Film A", body: "In April Dad enjoyed the long Film A." });
  // Every memory's neighbour is the other one, at whatever version it is now.
  const neighbors: DreamNeighbors = async (id) => {
    const other = id === "memories/preferences" ? "memories/experience" : "memories/preferences";
    const text = await Bun.file(join(root, `${other}.md`)).text();
    const { hash } = await import("../../writeHistory/history");
    return { status: "ready", candidates: [{ id: other, sourceSha256: hash(text), score: 0.9 }] };
  };
  w = await testWorld({ reflection: { root, neighbors } });
  w.model.scripts.set("memory-reflection", parent);
}
const workflow = async () => (await w.db.select().from(s.workflows).where(eq(s.workflows.slug, "okf-reflection")).limit(1))[0]!;
async function run(): Promise<string> {
  const { runId } = await requestSkillRun(w.db, await workflow(), {}, { now: NOW });
  await w.runtime.queue.idle();
  return runId;
}
const overview = () => Bun.file(join(root, "overviews")).exists().then(async () => {
  const glob = new Bun.Glob("overviews/*.md");
  const files = [...glob.scanSync(root)];
  return files.length ? await Bun.file(join(root, files[0]!)).text() : undefined;
});

afterEach(async () => {
  await w.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("memory reflection as skills", () => {
  test("a group is synthesized by one subagent, saved with its quotes, and the sources are kept and linked", async () => {
    await world();
    w.model.scripts.set("reflect-memories", ({ step, opening }) =>
      step === 0 ? call("okf_save_reflection", { group: given(opening).group, synthesis: synthesisOf(given(opening)) }) : call("submit_result", { outcome: "saved" }),
    );
    const runId = await run();
    expect((await w.runRow(runId)).state).toBe("done");
    const saved = await overview();
    expect(saved).toContain("enjoyed a long one in April");
    expect(saved).toContain("> In March Dad preferred short movies.");
    const source = await Bun.file(join(root, "memories/preferences.md")).text();
    expect(source).toContain("In March Dad preferred short movies.");
    expect(source).toContain("Related overview");

    // The parent never saw a memory.
    const parentText = JSON.stringify(w.model.calls.filter((c) => c.skill === "memory-reflection").flatMap((c) => c.messages));
    expect(parentText).not.toContain("short movies");

    // A second run finds the overview current and queues nothing.
    const again = await run();
    expect((await w.runRow(again)).state).toBe("done");
    expect(await w.db.select().from(s.agentRuns).where(eq(s.agentRuns.rootId, again))).toHaveLength(1);
  });

  test("a synthesis with a quote that is not in its source is refused and nothing is written", async () => {
    await world();
    let refusal = "";
    w.model.scripts.set("reflect-memories", ({ step, opening, last }) => {
      if (step === 0) return call("okf_save_reflection", { group: given(opening).group, synthesis: synthesisOf(given(opening), () => "Dad loves every film.") });
      refusal = String(last);
      return call("submit_result", { outcome: "kept_separate", reason: "The save was refused." });
    });
    const runId = await run();
    expect((await w.runRow(runId)).state).toBe("done");
    expect(refusal).toContain("unsupported source evidence");
    expect(await overview()).toBeUndefined();
    expect(await Bun.file(join(root, "memories/preferences.md")).text()).not.toContain("Related overview");
  });

  test("a memory goes to one group a run, so groups do not overlap", async () => {
    dir = mkdtempSync(join(tmpdir(), "solenoid-reflect-"));
    root = join(dir, "okf");
    const store = new OkfStore({ root, actor: "human:test" });
    for (const name of ["a", "b", "c"]) await store.create({ id: `memories/${name}`, type: "Memory", title: `Dad ${name}`, body: `Dad account ${name}.` });
    // a is nearest b, b is nearest c, c is nearest b: without the rule, {a,b} and {b,c}.
    const nearest: Record<string, string> = { "memories/a": "memories/b", "memories/b": "memories/c", "memories/c": "memories/b" };
    const { hash } = await import("../../writeHistory/history");
    const neighbors: DreamNeighbors = async (id) => {
      const other = nearest[id]!;
      return { status: "ready", candidates: [{ id: other, sourceSha256: hash(await Bun.file(join(root, `${other}.md`)).text()), score: 0.9 }] };
    };
    w = await testWorld({ reflection: { root, neighbors } });
    w.model.scripts.set("memory-reflection", parent);
    const groups: string[][] = [];
    w.model.scripts.set("reflect-memories", ({ opening }) => {
      groups.push(given(opening).sources.map((source) => source.id));
      return call("submit_result", { outcome: "kept_separate", reason: "Only counting." });
    });
    await run();
    expect(groups).toEqual([["memories/a", "memories/b"]]);
  });

  test("an uncertain identity cannot be saved", async () => {
    await world();
    let refusal = "";
    w.model.scripts.set("reflect-memories", ({ step, opening, last }) => {
      if (step === 0) return call("okf_save_reflection", { group: given(opening).group, synthesis: { ...synthesisOf(given(opening)), identity: "uncertain" } });
      refusal = String(last);
      return call("submit_result", { outcome: "kept_separate", reason: "Could not tell whether it is the same person." });
    });
    await run();
    expect(refusal).toContain("keep these accounts separate");
    expect(await overview()).toBeUndefined();
  });
});

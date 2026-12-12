// A workflow runtime over a temporary database and a model that answers from
// a script, for tests. No network: the model is a function, and web search is
// answered by whatever the test stubs `fetch` with.
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ChatMessage, ChatOptions, ChatProvider } from "@elicollinson/solenoid-engine";
import { eq } from "drizzle-orm";
import { ulid, type Db } from "../../db";
import { createTestDb } from "../../db/test";
import * as s from "../../db/schema";
import { ensureBuiltinSkills } from "../../db/skills";
import { assetPath } from "../../sources/assets";
import { completeInventory, putRecord } from "../../sources/store";
import { syncWorkflowCatalog } from "../sync";
import { linkCatalogSkills } from "./link";
import { createWorkflowRuntime, type WorkflowRuntime, type WorkflowRuntimeOptions } from "./runtime";
import { requestSkillRun } from "./runs";

/** What one model call is answered with, given the conversation so far. */
export type ScriptedTurn = (turn: {
  messages: ChatMessage[];
  /** Assistant turns already in the conversation. */
  step: number;
  /** The last tool result, parsed when it is JSON. */
  last: unknown;
  /** The newest user message. */
  said: string;
  /** The opening message: the task, and for a subagent its item. */
  opening: ChatMessage;
}) => ChatMessage | Promise<ChatMessage>;

export const say = (content: string): ChatMessage => ({ role: "assistant", content });
export const call = (name: string, args: unknown, id = `call_${name}_${Math.random().toString(36).slice(2, 8)}`): ChatMessage => ({
  role: "assistant",
  content: "",
  toolCalls: [{ id, name, arguments: args }],
});

/** Answers each call with the script of the skill whose instructions the conversation opens with. */
export class ScriptedModel implements ChatProvider {
  readonly providerName = "scripted";
  readonly calls: Array<{ skill: string; messages: ChatMessage[] }> = [];
  readonly scripts = new Map<string, ScriptedTurn>();

  async chat(messages: ChatMessage[], opts: ChatOptions): Promise<ChatMessage> {
    const system = messages.find((m) => m.role === "system")?.content ?? "";
    const skill = /# Skill: .*\((\S+)\)/.exec(system)?.[1] ?? "unknown";
    this.calls.push({ skill, messages: messages.map((m) => ({ ...m })) });
    const script = this.scripts.get(skill);
    if (!script) throw new Error(`No script for skill ${skill}`);
    const lastTool = messages.filter((m) => m.role === "tool").at(-1)?.content;
    let last: unknown = lastTool;
    try {
      last = lastTool === undefined ? undefined : JSON.parse(lastTool);
    } catch {}
    const users = messages.filter((m) => m.role === "user");
    const reply = await script({
      messages,
      step: messages.filter((m) => m.role === "assistant").length,
      last,
      said: users.at(-1)?.content ?? "",
      opening: users[0]!,
    });
    if (opts.signal?.aborted) throw new Error("aborted");
    return reply;
  }
}

/** The smallest PNG there is: one transparent pixel. */
const PIXEL = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
  "base64",
);

export interface TestWorld {
  db: Db;
  dir: string;
  model: ScriptedModel;
  runtime: WorkflowRuntime;
  /** The screenshot-ingestion row as it stands now: read each time, since approving and editing change it. */
  workflow(): Promise<typeof s.workflows.$inferSelect>;
  notified: Array<{ id: string; title: string }>;
  /** Put a collected screenshot in the source store, captured `hoursAgo` before `now`. */
  addScreenshot(uuid: string, hoursAgo?: number): Promise<void>;
  /** Ask for a run of screenshot-ingestion and let the queue come to rest. */
  run(args?: Record<string, unknown>): Promise<string>;
  /** The run row the screen draws. */
  runRow(runId: string): Promise<typeof s.workflowRuns.$inferSelect>;
  close(): Promise<void>;
}

export const NOW = new Date("2026-11-30T15:00:00Z");

/**
 * A workflow the catalog does not name: a row with a daily schedule, no rule
 * of its own and no skill behind it. For tests of what can be changed about
 * any row, since every catalogued workflow ships with a permission already
 * seeded and counts of them would be counting that.
 */
export async function addPlainWorkflow(db: Db, slug: string, now: Date = new Date()): Promise<string> {
  const id = ulid(now.getTime());
  await db.insert(s.entities).values({ id, kind: "workflow", createdAt: now, updatedAt: now });
  await db.insert(s.workflows).values({ id, slug, name: slug, triggerKind: "schedule", createdAt: now });
  await db.insert(s.workflowSchedules)
    .values({ id: ulid(now.getTime()), workflowId: id, rrule: "FREQ=DAILY;BYHOUR=7;BYMINUTE=0", label: "Daily, 07:00", enabled: true })
    ;
  return id;
}

/**
 * A migrated database with the catalog synced, the built-in skills seeded and
 * linked, and a runtime that runs sessions against `model`.
 */
export async function testWorld(options: Partial<WorkflowRuntimeOptions> = {}): Promise<TestWorld> {
  const dir = mkdtempSync(join(tmpdir(), "solenoid-wf2-"));
  const previousAssets = process.env.SOURCE_ASSET_DIR;
  process.env.SOURCE_ASSET_DIR = join(dir, "assets");
  mkdirSync(process.env.SOURCE_ASSET_DIR, { recursive: true });

  const t = await createTestDb("workflows-v2-world");
  const db = t.db;
  await syncWorkflowCatalog(db, NOW);
  await ensureBuiltinSkills(db, NOW);
  await linkCatalogSkills(db, NOW);

  const model = new ScriptedModel();
  const notified: TestWorld["notified"] = [];
  const runtime = await createWorkflowRuntime(db, {
    execute: true,
    routes: [{ client: model, model: "scripted" }],
    screener: null,
    notify: async (question) => {
      notified.push(question);
    },
    ...options,
  });

  const workflow = async () => (await db.select().from(s.workflows).where(eq(s.workflows.slug, "screenshot-ingestion")))[0]!;
  const ids: string[] = [];
  let closed = false;

  return {
    db,
    dir,
    model,
    runtime,
    workflow,
    notified,
    async addScreenshot(uuid, hoursAgo = 1) {
      // Each screenshot is its own bytes, so each has its own hash.
      const bytes = Buffer.concat([PIXEL, Buffer.from(uuid)]);
      const hash = createHash("sha256").update(bytes).digest("hex");
      const date = new Date(NOW.getTime() - hoursAgo * 3600_000).toISOString();
      writeFileSync(assetPath(hash, ".png"), bytes);
      await putRecord("photos", uuid, { uuid, filename: `${uuid}.png`, date, width: 1, height: 1, hash, extension: ".png" }, date, db);
      ids.push(uuid);
      await completeInventory("photos", ids, "2026-01-01T00:00:00.000Z", NOW.toISOString(), db);
    },
    async run(args = { start: new Date(NOW.getTime() - 24 * 3600_000).toISOString(), end: NOW.toISOString() }) {
      const { runId } = await requestSkillRun(db, await workflow(), args, { now: NOW });
      await runtime.queue.idle();
      return runId;
    },
    runRow: async (runId) => (await db.select().from(s.workflowRuns).where(eq(s.workflowRuns.id, runId)))[0]!,
    async close() {
      // A file's afterEach closes the last world again after a test that made none.
      if (closed) return;
      closed = true;
      await runtime.close();
      await t.teardown();
      if (previousAssets === undefined) delete process.env.SOURCE_ASSET_DIR;
      else process.env.SOURCE_ASSET_DIR = previousAssets;
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

/** The parent's usual turns: fetch the window, queue the list, and a short account when woken. */
export const parentScript: ScriptedTurn = ({ step, last, said, opening }) => {
  if (said.startsWith("Your subagents have finished")) return say("Went through the window. Everything that could be saved was.");
  if (said.startsWith("This run was stopped")) return say("Carried on and finished.");
  if (step === 0) {
    const start = /- start: "([^"]+)"/.exec(opening.content)?.[1];
    const end = /- end: "([^"]+)"/.exec(opening.content)?.[1];
    return call("photos_fetch_screenshots", { ...(start ? { start } : {}), ...(end ? { end } : {}) });
  }
  if (step === 1) {
    const list = (last as { list: { count: number } }).list;
    return list.count === 0 ? say("Nothing new in the window.") : call("subagents_queue", { skill: "ingest-screenshot", items: list });
  }
  return say("Queued.");
};

/** The uuid a subagent was given with its image. */
export const uuidOf = (opening: ChatMessage): string => /Screenshot uuid: (\S+)/.exec(opening.content)![1]!;

/** A subagent's usual turns: save what it sees as a film, then answer. */
export const childScript: ScriptedTurn = ({ step, opening }) => {
  const uuid = uuidOf(opening);
  if (step === 0) {
    return call("collections_save_screenshot", {
      uuid,
      classification: { classification: "Movie", name: `Film ${uuid}` },
      contentCard: {
        name: `Film ${uuid}`,
        type: "Movie",
        description: "A film.",
        coverImageUrl: "",
        url: `https://example.com/${uuid}`,
      },
      collection: "movie",
    });
  }
  return call("submit_result", { outcome: "saved", name: `Film ${uuid}` });
};
// Starting a workflow from chat: what the `workflows` tools tell the model, the
// run a start leaves queued for the worker, and each way a start is refused.
// What the run does once the worker claims it is ./v2/'s to test.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import type { ChatMessage, ChatProvider } from "../core/providers";
import { createDb, runMigrations, ulid, type Db } from "../db";
import * as s from "../db/schema";
import { ensureBuiltinSkills } from "../db/skills";
import { runChatTurn, answerApproval } from "../chat/session";
import { startConversation } from "../db/mutations/chat";
import { ChatAgent } from "../agents/chat";
import { workflowsGroup } from "../tools/workflows";
import { WORKFLOW_CATALOG } from "./catalog";
import { syncWorkflowCatalog } from "./sync";
import { linkCatalogSkills } from "./v2/link";

let dir: string;
let db: Db;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "chat-workflows-"));
  db = createDb(join(dir, "test.db"));
  runMigrations(db);
  syncWorkflowCatalog(db);
  ensureBuiltinSkills(db);
  linkCatalogSkills(db);
});
afterEach(() => { db.$client.close(); rmSync(dir, { recursive: true, force: true }); });

async function call(name: string, args: unknown = {}): Promise<any> {
  const tool = workflowsGroup({ db }).tools.find((t) => t.definition.function.name === name)!;
  return tool.execute(tool.schema.parse(args));
}
const provider = (chat: ChatProvider["chat"]): ChatProvider => ({ providerName: "scripted", chat });
const reply = (content = "done"): ChatMessage => ({ role: "assistant", content, finishReason: "stop" });
const logOf = (runId: string) => db.select().from(s.runLogs).where(eq(s.runLogs.runId, runId)).all().map((line) => line.text);

// Every catalogued workflow, through the one tool. There is no dispatch branch
// to update when another is added.
test("discovery and dispatch cover every catalogued workflow", async () => {
  const listed = await call("workflows_list", { runnable: true });
  expect(listed.rows.map((row: any) => row.slug).sort()).toEqual(WORKFLOW_CATALOG.map((entry) => entry.slug).sort());
  for (const entry of WORKFLOW_CATALOG) {
    expect(listed.rows.find((row: any) => row.slug === entry.slug)).toMatchObject({
      description: entry.description, inputs: entry.inputs,
    });
    expect(await call("workflows_read", { slug: entry.slug })).toMatchObject({ runnable: true, inputs: entry.inputs });
    const started = await call("workflows_run", { slug: entry.slug, guidance: "Focus on today" });
    expect(started).toMatchObject({ slug: entry.slug, ordinal: 1, state: "queued", error: null });
    expect(await call("workflows_read_run", { runId: started.runId })).toMatchObject({ state: "queued", label: "Run 1" });
    // The worker claims the parent agent run a start opens beside the run row.
    expect(db.select().from(s.agentRuns).where(eq(s.agentRuns.id, started.runId)).get()).toMatchObject({ role: "parent", state: "queued" });
  }
});

test("a start passes the skill's parameters on, coerced, and says guidance was not", async () => {
  const started = await call("workflows_run", { slug: "log-monitoring", args: { dryRun: "true" }, guidance: "Look at the database" });
  expect(db.select().from(s.agentRuns).where(eq(s.agentRuns.id, started.runId)).get()?.params).toEqual({ dryRun: true });
  expect(logOf(started.runId).some((line) => line.includes("Guidance for this run was given and not passed on"))).toBe(true);
});

test("start rejects invalid args, unknown, unimplemented, paused and already-going workflows without creating runs", async () => {
  await expect(call("workflows_run", { slug: "log-monitoring", args: { city: "Lisbon" } })).rejects.toThrow("Invalid arguments");
  await expect(call("workflows_run", { slug: "log-monitoring", args: { dryRun: "maybe" } })).rejects.toThrow("dryRun");
  await expect(call("workflows_run", { slug: "missing" })).rejects.toThrow("No workflow");
  const id = ulid();
  db.insert(s.entities).values({ id, kind: "workflow", createdAt: new Date(), updatedAt: new Date() }).run();
  db.insert(s.workflows).values({ id, slug: "weather-briefing", name: "Weather briefing", triggerKind: "on_demand", createdAt: new Date() }).run();
  await expect(call("workflows_run", { slug: "weather-briefing", args: { city: "Lisbon" } })).rejects.toThrow("no skill");
  await expect(call("workflows_run", { slug: "log-monitoring", guidance: "x".repeat(16_001) })).rejects.toThrow();
  db.update(s.workflows).set({ pausedAt: new Date() }).where(eq(s.workflows.slug, "log-monitoring")).run();
  await expect(call("workflows_run", { slug: "log-monitoring" })).rejects.toThrow("paused");
  expect(db.select().from(s.workflowRuns).all()).toEqual([]);

  db.update(s.workflows).set({ pausedAt: null }).where(eq(s.workflows.slug, "log-monitoring")).run();
  await call("workflows_run", { slug: "log-monitoring" });
  await expect(call("workflows_run", { slug: "log-monitoring" })).rejects.toThrow("still going");
  expect(db.select().from(s.workflowRuns).all()).toHaveLength(1);
});

test("normal chat discovers, approves, starts a workflow and reads the run it queued", async () => {
  const conversationId = startConversation(db);
  const calls = ["get_workflows_tools", "workflows_list", "workflows_read", "workflows_run", "workflows_read_run"];
  let index = 0;
  let runId = "";
  const chat = new ChatAgent({ context: { db }, groups: ["workflows"], promptInjectionScreening: false,
    routes: [{ model: "scripted", client: provider(async (messages) => {
      const name = calls[index++];
      let args: unknown = {};
      if (name === "workflows_list") args = { runnable: true };
      if (name === "workflows_read") args = { slug: "log-monitoring" };
      if (name === "workflows_run") {
        const detail = JSON.parse(messages.at(-1)!.content);
        expect(detail.inputs[0].name).toBe("dryRun");
        args = { slug: "log-monitoring", args: { dryRun: true }, guidance: "Focus on the database" };
      }
      if (name === "workflows_read_run") {
        runId = JSON.parse(messages.at(-1)!.content).runId;
        expect(runId).toBeTruthy();
        args = { runId };
      }
      if (!name) {
        const result = JSON.parse(messages.at(-1)!.content);
        expect(result.state).toBe("queued");
        return reply(`Run ${runId} is ${result.state}.`);
      }
      return { role: "assistant", content: "", finishReason: "tool_calls", toolCalls: [{ id: `call-${index}`, name, arguments: args }] };
    }) }],
  });
  const events = [];
  for await (const event of runChatTurn(db, chat, conversationId, "Do a dry run of log monitoring, focusing on the database.")) {
    events.push(event);
    if (event.type === "approval") answerApproval(db, event.actions.find((a) => a.stance === "affirm")!.id);
  }
  expect(events.filter((e) => e.type === "approval")).toHaveLength(1);
  expect(events.find((e) => e.type === "tool" && e.name === "workflows.run")).toMatchObject({ ok: true, kind: "write" });
  expect(events.at(-1)).toMatchObject({ type: "message", body: `Run ${runId} is queued.` });
  // A chat start is still a person's run, and its record says where it came from.
  expect(db.select().from(s.workflowRuns).where(eq(s.workflowRuns.id, runId)).get()).toMatchObject({ trigger: "manual", triggeredBy: "user" });
  expect(logOf(runId).some((line) => line.includes("queued from chat"))).toBe(true);
});

test("chat decline and approved-but-invalid arguments do not start a run or report a successful tool call", async () => {
  for (const approve of [false, true]) {
    const conversationId = startConversation(db);
    let index = 0;
    const chat = new ChatAgent({ context: { db }, groups: ["workflows"], promptInjectionScreening: false,
      routes: [{ model: "scripted", client: provider(async (messages) => {
        index++;
        if (index === 1) return { role: "assistant", content: "", finishReason: "tool_calls", toolCalls: [{ id: "load", name: "get_workflows_tools", arguments: {} }] };
        if (index === 2) return { role: "assistant", content: "", finishReason: "tool_calls", toolCalls: [{ id: "run", name: "workflows_run", arguments: { slug: "log-monitoring", args: { dryRun: "maybe" }, guidance: "please run" } }] };
        expect(messages.at(-1)?.content).toContain(approve ? "dryRun" : "declined");
        return reply(approve ? "I need to know whether this is a dry run." : "I did not start it.");
      }) }],
    });
    const events = [];
    for await (const event of runChatTurn(db, chat, conversationId, "Start log monitoring.")) {
      events.push(event);
      if (event.type === "approval") answerApproval(db, event.actions.find((a) => a.stance === (approve ? "affirm" : "quiet"))!.id);
    }
    if (approve) expect(events.find((e) => e.type === "tool" && e.name === "workflows.run")).toMatchObject({ ok: false });
    expect(db.select().from(s.workflowRuns).all()).toEqual([]);
  }
});

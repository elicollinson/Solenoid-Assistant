// What a workflow may do with nobody watching, exercised through a real agent.
//
// The thing under test is not the lookup — that is three rows and a fallback —
// but the seam: a write tool called under a workflow's permissions has to be
// governed by the rule in the database without the agent or the tool knowing
// that permissions exist. So every gated case here goes through
// `Agent.invokeTool` with a scripted model, and asserts on what the tool
// actually did to the world. A workflow RUN's gate, which pauses and asks, is
// ./v2/runtime.test.ts's.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { and, eq, isNull } from "drizzle-orm";
import { z } from "zod";
import { createDb, runMigrations, ulid, type Db } from "../db";
import * as s from "../db/schema";
import { AssistantAgent } from "../core/engine";
import { defineTool } from "../core/tools";
import type { ChatMessage, ChatProvider } from "../core/providers";
import { grantWorkflowPermission } from "../db/mutations/workflows";
import { syncWorkflowCatalog } from "./sync";
import { capabilityFor, resolvePermission, withWorkflowPermissions } from "./permissions";

class Scripted implements ChatProvider {
  readonly providerName = "scripted";
  calls = 0;
  constructor(private readonly script: Partial<ChatMessage>[]) {}
  async chat(): Promise<ChatMessage> {
    const next = this.script[this.calls++];
    if (!next) throw new Error(`no scripted response for call ${this.calls}`);
    return { role: "assistant", content: "", finishReason: "stop", ...next };
  }
}

let dir: string;
let db: Db;
let workflowId: string;
/** What the gated tool actually did, if it ran at all. */
let ran: string[];

/** A write tool whose family is `memory`, so its capability is `memory.write`. */
const remember = defineTool({
  name: "memory_write",
  description: "Write a line into memory. Stands in for okf_patch, which needs a bundle on disk.",
  kind: "write",
  schema: z.object({ line: z.string() }),
  execute: ({ line }) => {
    ran.push(line);
    return { written: line };
  },
});

function agentFor(script: Partial<ChatMessage>[]): AssistantAgent {
  return new AssistantAgent({
    name: "under-test",
    routes: [{ client: new Scripted(script), model: "scripted" }],
    tools: [remember],
  });
}

const write = (line: string): Partial<ChatMessage> => ({
  finishReason: "tool_calls",
  toolCalls: [{ id: "c1", name: "memory_write", arguments: { line } }],
});

const openDecisions = () =>
  db.select().from(s.decisions).where(eq(s.decisions.state, "open")).all();

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "permissions-"));
  db = createDb(join(dir, "test.db"));
  runMigrations(db);
  syncWorkflowCatalog(db);
  ran = [];

  const [workflow] = db
    .select({ id: s.workflows.id })
    .from(s.workflows)
    .where(eq(s.workflows.slug, "log-monitoring"))
    .all();
  workflowId = workflow!.id;
});

afterEach(() => {
  db.$client.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("naming the thing being governed", () => {
  test("a capability is the tool's family, however the family is spelled", () => {
    expect(capabilityFor("okf_create")).toBe("okf.write");
    expect(capabilityFor("calendar_set_attendees")).toBe("calendar.write");
    // MCP servers hyphenate. Both conventions have to land on one string, or a
    // rule written against one would silently govern nothing.
    expect(capabilityFor("remote-create-pages")).toBe("remote.write");
    expect(capabilityFor("standalone")).toBe("standalone.write");
  });
});

describe("resolving a rule", () => {
  test("this workflow's answer beats the global one", () => {
    db.insert(s.workflowPermissions)
      .values({ id: ulid(), workflowId: null, capability: "memory.write", mode: "allow", createdAt: new Date() })
      .run();
    grantWorkflowPermission(db, "log-monitoring", { capability: "memory.write", mode: "deny" });

    expect(resolvePermission(db, workflowId, "memory.write")).toEqual({ mode: "deny", scope: "workflow" });
  });

  test("a global rule governs a workflow that says nothing", () => {
    db.insert(s.workflowPermissions)
      .values({ id: ulid(), workflowId: null, capability: "memory.write", mode: "allow", createdAt: new Date() })
      .run();
    expect(resolvePermission(db, workflowId, "memory.write")).toEqual({ mode: "allow", scope: "global" });
  });

  test("revoking this workflow's rule falls back to the global one, not to the default", () => {
    db.insert(s.workflowPermissions)
      .values({ id: ulid(), workflowId: null, capability: "memory.write", mode: "allow", createdAt: new Date() })
      .run();
    grantWorkflowPermission(db, "log-monitoring", { capability: "memory.write", mode: "deny" });
    db.update(s.workflowPermissions)
      .set({ retiredAt: new Date() })
      .where(and(eq(s.workflowPermissions.workflowId, workflowId), isNull(s.workflowPermissions.retiredAt)))
      .run();

    expect(resolvePermission(db, workflowId, "memory.write")).toEqual({ mode: "allow", scope: "global" });
  });

  test("nothing anywhere is ask", () => {
    expect(resolvePermission(db, workflowId, "memory.write")).toEqual({ mode: "ask", scope: "default" });
  });
});

describe("outside a run", () => {
  test("there is no gate, because there is no workflow to have a rule about", async () => {
    const agent = agentFor([write("straight through"), { content: "done" }]);
    expect((await agent.runMessages([{ role: "user", content: "remember", origin: "operator" }])).output).toBe("done");
    expect(ran).toEqual(["straight through"]);
  });
});

describe("what the catalog ships with", () => {
  test("the workflows that write unattended declare their capabilities", () => {
    const seeded = db
      .select({ slug: s.workflows.slug, capability: s.workflowPermissions.capability, mode: s.workflowPermissions.mode })
      .from(s.workflowPermissions)
      .innerJoin(s.workflows, eq(s.workflows.id, s.workflowPermissions.workflowId))
      .where(isNull(s.workflowPermissions.retiredAt))
      .all();

    expect(seeded.map((r) => `${r.slug}:${r.capability}=${r.mode}`).sort()).toEqual([
      "log-monitoring:github.write=allow",
      "message-extraction:okf.write=allow",
      "okf-reflection:okf.write=allow",
      "screenshot-ingestion:collections.write=allow",
    ]);
  });

  test("seeding twice does not write a second rule, and never reopens one you retired", () => {
    db.update(s.workflowPermissions)
      .set({ retiredAt: new Date() })
      .where(eq(s.workflowPermissions.capability, "okf.write"))
      .run();

    syncWorkflowCatalog(db);

    const okf = db.select().from(s.workflowPermissions).where(eq(s.workflowPermissions.capability, "okf.write")).all();
    // Both workflows retain their retired rule. A sync is not the moment to hand
    // back a permission somebody took away.
    expect(okf.length).toBe(2);
    expect(okf.every(rule => rule.retiredAt !== null)).toBe(true);
  });
});

describe("a caller that is not a run", () => {
  // `GET /message-extraction`, `GET /screenshots/ingest` and
  // `scripts/catchup-screenshot-ingestion.ts` execute a workflow's body without
  // opening a run. Each was ungated — `currentConsent()` outside a run is
  // undefined, and undefined lets everything through — which made every one of
  // them a way around a standing deny.
  const turnDirectly = (slug = "log-monitoring") =>
    withWorkflowPermissions(db, slug, () =>
      agentFor([write("Ferris pays on the 30th."), { content: "done" }])
        .runMessages([{ role: "user", content: "remember that", origin: "operator" }]),
    );

  test("an allowed capability goes through exactly as it does in a run", async () => {
    grantWorkflowPermission(db, "log-monitoring", { capability: "memory.write", mode: "allow" });
    await turnDirectly();
    expect(ran).toEqual(["Ferris pays on the 30th."]);
  });

  test("a denied one is refused here too, which is the hole this closes", async () => {
    grantWorkflowPermission(db, "log-monitoring", { capability: "memory.write", mode: "deny" });
    await turnDirectly();
    expect(ran).toEqual([]);
  });

  test("ask refuses rather than defers, because there is no run to answer through", async () => {
    // Nothing granted, so `memory.write` falls to the default.
    await turnDirectly();
    expect(ran).toEqual([]);
    // And no question was written, because nothing could carry it: a decision
    // is answered through the run it belonged to, and this had none. The model
    // is told exactly that rather than being left to think one is waiting.
    expect(openDecisions()).toEqual([]);
  });

  test("a slug this database has never synced refuses instead of writing", async () => {
    await turnDirectly("no-such-workflow");
    expect(ran).toEqual([]);
    expect(openDecisions()).toEqual([]);
  });

  test("a read is never gated, whatever the rules say", async () => {
    grantWorkflowPermission(db, "log-monitoring", { capability: "memory.write", mode: "deny" });
    const seen: string[] = [];
    const look = defineTool({
      name: "memory_read",
      description: "Read a line back out of memory, changing nothing at all about it.",
      kind: "read",
      schema: z.object({}),
      execute: () => {
        seen.push("read");
        return { lines: [] };
      },
    });
    const agent = new AssistantAgent({
      name: "reader",
      routes: [{ client: new Scripted([
        { finishReason: "tool_calls", toolCalls: [{ id: "c1", name: "memory_read", arguments: {} }] },
        { content: "nothing there" },
      ]), model: "scripted" }],
      tools: [look],
    });

    await withWorkflowPermissions(db, "log-monitoring", () =>
      agent.runMessages([{ role: "user", content: "look", origin: "operator" }]));
    expect(seen).toEqual(["read"]);
    expect(openDecisions()).toEqual([]);
  });
});

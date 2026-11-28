// Web search as app code: what is sent, what comes back, and the two failures
// that made it stop being an MCP tool — a search held as a write, and a held
// search that no build could find again.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { AssistantAgent } from "../core/engine";
import type { ChatMessage, ChatProvider } from "../core/providers";
import { readOnly } from "../core/toolGroups";
import type { AgentTool } from "../core/tools";
import { createDb, runMigrations, ulid, type Db } from "../db";
import * as s from "../db/schema";
import { resolveDeferredTool } from "../workflows/deferred";
import { resolvePermission, withRunPermissions } from "../workflows/permissions";
import { syncWorkflowCatalog } from "../workflows/sync";
import { tavilyGroup } from "./tavily";

const KEY = "test-caller-token-not-a-real-key";
const ENV = ["TAVILY_API_KEY", "TAVILY_BASE_URL", "TAVILY_MCP_URL"] as const;
const originalFetch = globalThis.fetch;
let env: Record<string, string | undefined>;
let requests: { url: string; body: string; method: string; authorization: string | null; redirect: unknown }[];

function mockFetch(fn: (url: string) => Response | Promise<Response>) {
  globalThis.fetch = (async (url: any, init: RequestInit = {}) => {
    requests.push({ url: String(url), body: String(init.body ?? ""), method: init.method ?? "GET", authorization: new Headers(init.headers).get("authorization"), redirect: init.redirect });
    init.signal?.throwIfAborted();
    return fn(String(url));
  }) as typeof fetch;
}
async function call(name: string, args: unknown, signal?: AbortSignal): Promise<any> {
  const tool = named(tavilyGroup().tools, name);
  return tool.execute(tool.schema.parse(args), { signal });
}
const named = (tools: readonly AgentTool[], name: string) => tools.find(t => t.definition.function.name === name)!;
const searchPage = { query: "dune part two", answer: "A 2024 film.", results: [
  { title: "Dune: Part Two", url: "https://example.com/dune", content: "Directed by Denis Villeneuve.", score: 0.98, raw_content: null },
  { title: "Long", url: "https://example.com/long", content: "x".repeat(5000), score: 0.5 },
] };

beforeEach(() => {
  env = Object.fromEntries(ENV.map(k => [k, process.env[k]]));
  process.env.TAVILY_API_KEY = KEY;
  delete process.env.TAVILY_BASE_URL;
  delete process.env.TAVILY_MCP_URL;
  requests = [];
});
afterEach(() => {
  globalThis.fetch = originalFetch;
  for (const [k, v] of Object.entries(env)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
});

describe("the group", () => {
  test("is two reads, so its read-only form is the group itself", () => {
    const group = tavilyGroup();
    expect(group.tools.map(t => [t.definition.function.name, t.kind])).toEqual([["tavily_search", "read"], ["tavily_extract", "read"]]);
    expect(readOnly(group).tools).toHaveLength(2);
  });
});

describe("tavily_search", () => {
  test("posts to the REST API with the key as a Bearer header and nowhere else", async () => {
    mockFetch(() => Response.json(searchPage));
    const result = await call("tavily_search", { query: "  dune part two ", maxResults: 2, topic: "news", timeRange: "week", includeDomains: ["example.com"] });

    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({ url: "https://api.tavily.com/search", method: "POST", authorization: `Bearer ${KEY}`, redirect: "error" });
    expect(requests[0]!.url + requests[0]!.body).not.toContain(KEY);
    expect(JSON.parse(requests[0]!.body)).toEqual({ query: "dune part two", max_results: 2, topic: "news", search_depth: "basic", include_answer: true, time_range: "week", include_domains: ["example.com"] });

    expect(result).toMatchObject({ source: "tavily", query: "dune part two", answer: "A 2024 film.", count: 2 });
    expect(result.results[0]).toEqual({ title: "Dune: Part Two", url: "https://example.com/dune", content: "Directed by Denis Villeneuve.", score: 0.98 });
    expect(result.results[1].content).toHaveLength(2000);
  });

  test("TAVILY_BASE_URL sends it through a credential proxy instead, token still in the header", async () => {
    process.env.TAVILY_BASE_URL = "http://proxy.test:8787/tavily/";
    mockFetch(() => Response.json({ results: [] }));
    expect(await call("tavily_search", { query: "anything" })).toMatchObject({ count: 0, answer: null, results: [] });
    expect(requests[0]).toMatchObject({ url: "http://proxy.test:8787/tavily/search", authorization: `Bearer ${KEY}` });
  });

  test("accepts the arguments a call held under the MCP tool was written with", () => {
    const tool = named(tavilyGroup().tools, "tavily_search");
    expect(tool.schema.parse({ query: "dune", max_results: 10, search_depth: "advanced" })).toMatchObject({ query: "dune", maxResults: 5, searchDepth: "basic" });
  });

  test("sends nothing without a key, or with only the retired MCP URL", async () => {
    mockFetch(() => Response.json(searchPage));
    delete process.env.TAVILY_API_KEY;
    await expect(call("tavily_search", { query: "dune" })).rejects.toThrow("TAVILY_API_KEY is required; no request was sent");

    process.env.TAVILY_API_KEY = KEY;
    process.env.TAVILY_MCP_URL = "http://proxy.test:8787/tavily";
    await expect(call("tavily_search", { query: "dune" })).rejects.toThrow(/TAVILY_MCP_URL is set without TAVILY_BASE_URL.*No request was sent/);
    await expect(call("tavily_extract", { urls: ["https://example.com/dune"] })).rejects.toThrow(/No request was sent/);
    expect(requests).toHaveLength(0);

    process.env.TAVILY_BASE_URL = "http://proxy.test:8787/tavily";
    await call("tavily_search", { query: "dune" });
    expect(requests).toHaveLength(1);
  });

  test("a refusal is an error carrying the status and a fixed reason, never the response text", async () => {
    mockFetch(() => Response.json({ error: "not_allowlisted" }, { status: 403 }));
    await expect(call("tavily_search", { query: "dune" })).rejects.toThrow("Tavily /search request failed (403); reason=not_allowlisted");

    mockFetch(() => Response.json({ detail: { error: `Unauthorized: invalid key ${KEY}` } }, { status: 401, headers: { "retry-after": "30" } }));
    const error = await call("tavily_search", { query: "dune" }).catch(e => e as Error);
    expect(error.message).toBe("Tavily /search request failed (401); reason=unknown; retry-after=30");

    mockFetch(() => new Response("<html>secret remote details</html>", { status: 502 }));
    await expect(call("tavily_search", { query: "dune" })).rejects.toThrow("(502); reason=unknown");
    mockFetch(() => Response.json({ unexpected: true }));
    await expect(call("tavily_search", { query: "dune" })).rejects.toThrow("Invalid Tavily /search response");
    mockFetch(() => { throw new Error("connection lost"); });
    await expect(call("tavily_search", { query: "dune" })).rejects.toThrow("connection lost");
  });

  test("an aborted call sends nothing, and bad arguments never reach the network", async () => {
    mockFetch(() => Response.json(searchPage));
    await expect(call("tavily_search", { query: "dune" }, AbortSignal.abort())).rejects.toThrow();
    const tool = named(tavilyGroup().tools, "tavily_search");
    expect(() => tool.schema.parse({ query: "   " })).toThrow();
    expect(() => tool.schema.parse({ query: "dune", maxResults: 21 })).toThrow();
    expect(requests).toHaveLength(0);
  });
});

describe("tavily_extract", () => {
  test("reads pages in bounded pieces and lists the ones that failed", async () => {
    mockFetch(() => Response.json({ results: [{ url: "https://example.com/dune", raw_content: "a".repeat(20000) + "b".repeat(10) }],
      failed_results: [{ url: "https://example.com/gone", error: "Not found" }] }));
    const first = await call("tavily_extract", { urls: ["https://example.com/dune", "https://example.com/gone"] });

    expect(requests[0]).toMatchObject({ url: "https://api.tavily.com/extract", method: "POST", authorization: `Bearer ${KEY}` });
    expect(JSON.parse(requests[0]!.body)).toEqual({ urls: ["https://example.com/dune", "https://example.com/gone"], extract_depth: "basic" });
    expect(first.results[0]).toMatchObject({ url: "https://example.com/dune", contentOffset: 0, contentTruncated: true, nextContentOffset: 20000 });
    expect(first.results[0].content).toHaveLength(20000);
    expect(first.failed).toEqual([{ url: "https://example.com/gone", error: "Not found" }]);

    const rest = await call("tavily_extract", { urls: ["https://example.com/dune"], contentOffset: 20000 });
    expect(rest.results[0]).toMatchObject({ content: "b".repeat(10), contentTruncated: false, nextContentOffset: null });
  });

  test("refuses anything that is not a plain web URL", () => {
    const tool = named(tavilyGroup().tools, "tavily_extract");
    for (const urls of [[], ["file:///etc/passwd"], ["https://user:pass@example.com/"], ["not a url"], Array(6).fill("https://example.com/")]) {
      expect(() => tool.schema.parse({ urls })).toThrow();
    }
  });
});

describe("inside a workflow run", () => {
  class Scripted implements ChatProvider {
    readonly providerName = "scripted";
    constructor(private readonly script: Partial<ChatMessage>[]) {}
    async chat(): Promise<ChatMessage> { return { role: "assistant", content: "", finishReason: "stop", ...this.script.shift() }; }
  }
  let dir: string, db: Db;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "tavily-tools-")); db = createDb(join(dir, "test.db")); runMigrations(db); syncWorkflowCatalog(db); });
  afterEach(() => { db.$client.close(); rmSync(dir, { recursive: true, force: true }); });

  // The incident: with the rule at `ask`, every search was written down as a
  // question for the morning and none of them ran.
  test("a search runs under a rule of ask, and leaves no question behind", async () => {
    const workflowId = db.select({ id: s.workflows.id }).from(s.workflows).where(eq(s.workflows.slug, "screenshot-ingestion")).get()!.id;
    const runId = ulid(), now = new Date();
    db.insert(s.entities).values({ id: runId, kind: "workflow_run", createdAt: now, updatedAt: now }).run();
    db.insert(s.workflowRuns).values({ id: runId, workflowId, ordinal: 1, trigger: "manual", triggeredBy: "system", state: "running", startedAt: now }).run();
    expect(resolvePermission(db, workflowId, "tavily.write").mode).toBe("ask");

    mockFetch(() => Response.json(searchPage));
    const agent = new AssistantAgent({ name: "under-test", tools: tavilyGroup().tools, routes: [{ model: "scripted", client: new Scripted([
      { finishReason: "tool_calls", toolCalls: [{ id: "c1", name: "tavily_search", arguments: { query: "dune part two" } }] },
      { content: "done" },
    ]) }] });
    const result = await withRunPermissions({ db, workflowId, runId, slug: "screenshot-ingestion" },
      () => agent.runMessages([{ role: "user", content: "look it up", origin: "operator" }]));

    expect(result.output).toBe("done");
    expect(requests).toHaveLength(1);
    expect(db.select().from(s.decisions).all()).toEqual([]);
  });

  // The second half: approving a held search said "this build has no tool
  // called tavily_search", because the tool only existed while MCP was connected.
  test("a held call can find both tools again", async () => {
    for (const name of ["tavily_search", "tavily_extract"]) {
      const tool = await resolveDeferredTool({ db }, name);
      expect(tool?.definition.function.name).toBe(name);
      expect(tool?.kind).toBe("read");
    }
  });
});

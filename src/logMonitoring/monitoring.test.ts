import { afterEach, beforeEach, expect, test } from "bun:test";
import { createTestDb } from "../db/test";
import { rawGet } from "../db/raw";
import type { Db } from "../db";
import { collect, digest, evidenceOf, type Query } from "./collection";
import { loadMonitorConfig } from "./config";
import { GitHubClient, marker, type GitHubIssues, type Issue } from "./github";
import { MonitorState } from "./state";
import { sanitize } from "./sanitize";
import { createMonitorTools } from "./tools";
import { logScanGroup, resetLogScans, type LogScanDeps } from "../tools/logScan";
import type { AgentTool } from "../core/tools";
import type { RawLog } from "../core/logging/query";
import { runRawQuery } from "../core/logging/query";
import { loadRuntimeConfig } from "../core/config";

let db: Db;
let teardown: () => Promise<void>;
beforeEach(async () => {
  const t = await createTestDb("monitoring");
  db = t.db;
  teardown = t.teardown;
  resetLogScans();
});
afterEach(async () => { await teardown(); });
const now = Date.now();
const at = new Date(now - 120000).toISOString();
const records: RawLog[] = [
  { _time: at, service: "database", level: "ERROR", _msg: "Connection refused", "exception.stacktrace": "Database.connect at server.ts:23" },
  { _time: at, "service.name": "api", "log.level": "warn", _msg: "Database unavailable; requests failing" },
  { _time: at, "container.name": "frontend", _msg: "Upstream unavailable" },
  { _time: at, service: "quiet", level: "info", _msg: "Heartbeat healthy" },
];
const queryFor = (rows: RawLog[]): Query => async (query, { limit }) => {
  expect(query).not.toContain("service:");
  expect(query).not.toContain("level:");
  const match = query.match(/^_time:\[(.*), (.*)\)$/)!;
  return rows.filter(row => Date.parse(String(row._time)) >= Date.parse(match[1]!) && Date.parse(String(row._time)) < Date.parse(match[2]!)).slice(0, limit);
};
function fakeGitHub() {
  const issues: Issue[] = [];
  let creates = 0;
  const github: GitHubIssues = {
    list: async () => [...issues],
    create: async (title, body) => {
      creates++;
      const issue = { number: creates, title, body, url: `https://github.com/test/repo/issues/${creates}`, state: "open" };
      issues.push(issue); return issue;
    },
  };
  return { github, issues, count: () => creates };
}
async function call(tools: readonly AgentTool[], name: string, args: unknown = {}) {
  const tool = tools.find(t => t.definition.function.name === name)!;
  return await tool.execute(tool.schema.parse(args)) as any;
}
const incident = (ids: string[]) => ({ evidenceIds: ids, title: "Database outage causes downstream failures", summary: "Database connection failures coincide with API and frontend unavailability.", observedImpact: "API and frontend report upstream failures; user impact is unknown.", suggestedInvestigation: "Inspect database availability and dependency configuration.", existingIssueNumber: null });
const config = loadMonitorConfig({ LOG_MONITOR_ENABLED: "true", LOG_MONITOR_GITHUB_REPOSITORY: "test/repo" });
const scope = digest("test-endpoint\ntest/repo");
/** One scan through the `logscan` tools, as the log-monitoring skill makes it: open, look for issues, file one incident for everything not quiet, finish. */
async function scan(runId: string, github: GitHubIssues, deps: LogScanDeps = {}) {
  const { tools } = logScanGroup({ db, runId, logScan: { config, endpoint: "test-endpoint", query: queryFor(records), github, now: () => now, ...deps } });
  const logs = await call(tools, "logs_open_scan");
  await call(tools, "github_find_issues", { terms: [], page: 1 });
  const actionable = logs.groups.filter((e: any) => e.service !== "quiet");
  await call(tools, "github_file_incident", incident(actionable.map((e: any) => e.id)));
  return call(tools, "logs_finish_scan", { reviewed: logs.groups.map((e: any) => ({ id: e.id, disposition: e.service === "quiet" ? "not_actionable" as const : "incident" as const, reason: "Reviewed correlated evidence" })) });
}

test("all-service collection retains quiet/info services, errors and unfamiliar metadata", async () => {
  const result = await collect(now - 3600000, now, { signal: new AbortController().signal, maxRows: 100, maxGroups: 100, expectedServices: ["missing"], query: queryFor(records) });
  expect(Object.keys(result.services).sort()).toEqual(["api", "database", "frontend", "quiet"]);
  expect(result.groups.find(e => e.service === "database")?.pattern).toContain("Database.connect");
  expect(result.gaps).toEqual(["No logs observed for expected service: missing"]);
});

test("saturated windows split without losing boundary records or quiet services", async () => {
  const rows = Array.from({ length: 1500 }, (_, i) => ({ _time: new Date(now - 10000 + i).toISOString(), service: "noisy", _msg: "error" }));
  rows.push({ _time: new Date(now - 8500).toISOString(), service: "quiet", _msg: "healthy" });
  const result = await collect(now - 10000, now, { signal: new AbortController().signal, maxRows: 2000, maxGroups: 10, expectedServices: [], query: queryFor(rows) });
  expect(result.total).toBe(1501);
  expect(result.services.quiet).toBe(1);
});

test("lost POST response reconciles committed remote issue by marker without duplicate", async () => {
  const fake = fakeGitHub();
  const github = { ...fake.github, create: async (...args: Parameters<GitHubIssues["create"]>) => { await fake.github.create(...args); throw new Error("response lost"); } };
  await expect(scan("run-1", github)).rejects.toThrow("response lost");
  expect(await new MonitorState(db, scope).unresolved()).toBe(3);
  await scan("run-2", fake.github);
  expect(fake.count()).toBe(1);
  expect(await new MonitorState(db, scope).unresolved()).toBe(0);
});

test("ambiguous POST with no visible issue fails closed on retry", async () => {
  const fake = fakeGitHub(); let attempts = 0;
  const github = { ...fake.github, create: async () => { attempts++; throw new Error("timeout"); } };
  await expect(scan("run-1", github)).rejects.toThrow("timeout");
  await expect(scan("run-2", github)).rejects.toThrow("unknown outcome");
  expect(attempts).toBe(1);
});

test("failed collection preserves the exact pending window across retries", async () => {
  const fake = fakeGitHub();
  await expect(scan("run-1", fake.github, { query: async () => { throw new Error("offline"); } })).rejects.toThrow("offline");
  const result = await scan("run-2", fake.github, { now: () => now + 7200000 });
  expect(result.window?.to).toBe(new Date(now - 60000).toISOString());
  expect(result.records).toBe(4);
});

test("row saturation never advances the checkpoint", async () => {
  const fake = fakeGitHub();
  await expect(scan("run-1", fake.github, { config: { ...config, maxRows: 1 } })).rejects.toThrow("row budget");
  expect(fake.count()).toBe(0);
  expect((await rawGet<{ at: Date | null }>(db, "SELECT completed_to AS at FROM log_monitor_scans WHERE scope=?", [scope]))?.at ?? null).toBeNull();
});

test("leases exclude concurrent scans and fence expired owners", async () => {
  const state = new MonitorState(db, scope);
  const first = await state.acquire(now);
  await expect(state.acquire(now)).rejects.toThrow("lease");
  const second = await state.acquire(now + 120001);
  await expect(state.complete(first.owner, now, now + 120001)).rejects.toThrow("lease lost");
  await state.release(first.owner);
  await state.complete(second.owner, now, now + 120001);
});

test("sanitization removes secrets/private payloads from context, issue prose and snippets", async () => {
  const secret = "ghp_1234567890abcdefghijklmnop";
  const raw = `request body: private diary for person@example.com\nAuthorization: Bearer ${secret}\nfailed at /Users/eli/private.txt from 192.168.1.4\nhttps://user:pass@example.com/private?q=private`;
  expect(sanitize("token: abcShortToken\ninput: private conversation\nBearer shortCredential")).not.toMatch(/abcShortToken|private conversation|shortCredential/);
  const cleaned = sanitize(raw);
  for (const value of [secret, "private diary", "person@example.com", "192.168.1.4", "/Users/eli", "user:pass", "q=private"]) expect(cleaned).not.toContain(value);
  expect(evidenceOf({ ...records[0], arbitraryPrivateField: "private diary" }).message).not.toContain("private diary");
});

test("GitHub paginates all states and does not use eventually-indexed search for dedup", async () => {
  const urls: string[] = [];
  const github = new GitHubClient("test/repo", "token", (async (url: string) => {
    urls.push(url);
    return Response.json(url.endsWith("page=1") ? Array.from({ length: 100 }, (_, i) => ({ number: i + 1, html_url: `https://github.com/test/repo/issues/${i + 1}`, state: "closed" })) : []);
  }) as typeof fetch);
  expect((await github.list(new AbortController().signal)).length).toBe(100);
  expect(urls.length).toBe(2);
  expect(urls.every(url => url.includes("state=all"))).toBe(true);
});

test("remote marker and closed incidents deduplicate after local mapping loss", async () => {
  const fake = fakeGitHub();
  fake.issues.push({ number: 99, title: "Known incident", body: marker(scope, evidenceOf(records[0]!).id), url: "https://github.com/test/repo/issues/99", state: "closed" });
  await scan("run-1", fake.github);
  expect(fake.count()).toBe(0);
});

test("strict raw reader rejects malformed evidence instead of silently skipping it", async () => {
  const server = Bun.serve({ port: 0, fetch: () => new Response('{"_time":"ok"}\nnot-json\n') });
  try {
    const runtime = loadRuntimeConfig();
    runtime.logging.victoriaLogs.endpoint = server.url.origin;
    await expect(runRawQuery("*", { limit: 10, signal: new AbortController().signal, config: runtime })).rejects.toThrow("Malformed");
  } finally { server.stop(true); }
});

test("failed tool reads cannot be concealed by an otherwise complete agent result", async () => {
  const state = new MonitorState(db, scope); const { owner } = await state.acquire(now);
  const collection = await collect(now - 3600000, now, { signal: new AbortController().signal, maxRows: 100, maxGroups: 100, expectedServices: [], query: queryFor(records) });
  const session = createMonitorTools({ collection, state, owner, dryRun: false, signal: new AbortController().signal, github: { list: async () => { throw new Error("rate limited"); }, create: fakeGitHub().github.create } });
  await call(session.tools, "logs_recent");
  await expect(call(session.tools, "github_find_issues", { terms: [], page: 1 })).rejects.toThrow();
  await expect(session.verify({ reviewed: collection.groups.map(g => ({ id: g.id, disposition: "not_actionable", reason: "fine" })) })).rejects.toThrow("rate limited");
});

test("GitHub client sends requests to the configured API host", async () => {
  const urls: string[] = [];
  const github = new GitHubClient("test/repo", "token", (async (url: string) => {
    urls.push(url);
    return Response.json({ number: 1, html_url: "https://github.com/test/repo/issues/1", state: "open" });
  }) as typeof fetch, "http://proxy.test:8787/github");
  await github.create("t", "b", new AbortController().signal);
  expect(urls).toEqual(["http://proxy.test:8787/github/repos/test/repo/issues"]);
});

test("GitHub API URL defaults to api.github.com and must be http(s)", () => {
  expect(loadMonitorConfig({}).apiUrl).toBe("https://api.github.com");
  expect(loadMonitorConfig({ LOG_MONITOR_GITHUB_API_URL: "http://proxy.test:8787/github/" }).apiUrl).toBe("http://proxy.test:8787/github");
  expect(() => loadMonitorConfig({ LOG_MONITOR_GITHUB_API_URL: "file:///etc/passwd" })).toThrow();
});

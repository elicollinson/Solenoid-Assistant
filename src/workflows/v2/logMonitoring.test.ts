// The log-monitoring skill end to end: the real queue, the real `logscan`
// tools and a real database, with a scripted model, canned logs and a
// stand-in for GitHub.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { Screener } from "@elicollinson/solenoid-engine";
import { eq } from "drizzle-orm";
import type { RawLog } from "../../core/logging/query";
import * as s from "../../db/schema";
import { digest, type Query } from "../../logMonitoring/collection";
import { loadMonitorConfig } from "../../logMonitoring/config";
import type { GitHubIssues, Issue } from "../../logMonitoring/github";
import { resetLogScans, scanWindow } from "../../tools/logScan";
import { rawGet, rawRun } from "../../db/raw";
import { requestSkillRun, supersedeStoppedRun } from "./runs";
import { NOW, call, say, testWorld, type ScriptedTurn, type TestWorld } from "./testing";

const at = new Date(NOW.getTime() - 120_000).toISOString();
const records: RawLog[] = [
  { _time: at, service: "database", level: "ERROR", _msg: "Connection refused" },
  { _time: at, service: "api", level: "warn", _msg: "Database unavailable; requests failing" },
  { _time: at, service: "quiet", level: "info", _msg: "Heartbeat healthy" },
];
const query: Query = async (text, { limit }) => {
  const match = text.match(/^_time:\[(.*), (.*)\)$/)!;
  return records
    .filter((row) => Date.parse(String(row._time)) >= Date.parse(match[1]!) && Date.parse(String(row._time)) < Date.parse(match[2]!))
    .slice(0, limit);
};
function fakeGitHub() {
  const issues: Issue[] = [];
  const github: GitHubIssues = {
    list: async () => [...issues],
    create: async (title, body) => {
      const issue = { number: issues.length + 1, title, body, url: `https://github.com/test/repo/issues/${issues.length + 1}`, state: "open" };
      issues.push(issue);
      return issue;
    },
  };
  return { github, issues };
}
const config = loadMonitorConfig({ LOG_MONITOR_ENABLED: "true", LOG_MONITOR_GITHUB_REPOSITORY: "test/repo" });
const scope = digest("test-endpoint\ntest/repo");

interface Group { id: string; service: string }
const incident = (ids: string[]) => ({
  evidenceIds: ids,
  title: "Database outage causes downstream failures",
  summary: "Database connection failures coincide with API unavailability.",
  observedImpact: "API requests failed while the database refused connections.",
  suggestedInvestigation: "Check database availability and connection limits.",
  existingIssueNumber: null,
});
const reviewOf = (groups: Group[]) =>
  groups.map((g) => ({ id: g.id, disposition: g.service === "quiet" ? ("not_actionable" as const) : ("incident" as const), reason: "Reviewed with the rest." }));

/** The usual scan: open, look for issues, file one incident for everything not quiet, finish, say so. */
function scanScript(change: { atStep?: (step: number, groups: Group[]) => ReturnType<ScriptedTurn> | undefined } = {}): ScriptedTurn {
  let groups: Group[] = [];
  return ({ step, last }) => {
    if (step === 1 && last && typeof last === "object" && "groups" in last) groups = (last as { groups: Group[] }).groups;
    const other = change.atStep?.(step, groups);
    if (other) return other;
    if (step === 0) return call("logs_open_scan", {});
    if (step === 1) return call("github_find_issues", { terms: [], page: 1 });
    if (step === 2) return call("github_file_incident", incident(groups.filter((g) => g.service !== "quiet").map((g) => g.id)));
    if (step === 3) return call("logs_finish_scan", { reviewed: reviewOf(groups) });
    return say("Scanned the window and filed what was actionable.");
  };
}

let w: TestWorld;
let github: ReturnType<typeof fakeGitHub>;

async function world(options: Parameters<typeof testWorld>[0] = {}): Promise<void> {
  github = fakeGitHub();
  w = await testWorld({
    logScan: { config, endpoint: "test-endpoint", query, github: github.github, now: () => NOW.getTime() },
    ...options,
  });
}
const workflow = async () => (await w.db.select().from(s.workflows).where(eq(s.workflows.slug, "log-monitoring")))[0]!;
async function scan(args: Record<string, unknown> = {}): Promise<string> {
  const { runId } = await requestSkillRun(w.db, await workflow(), args, { now: NOW });
  await w.runtime.queue.idle();
  return runId;
}
const completedTo = async () =>
  (await rawGet<{ at: Date | null }>(w.db, "SELECT completed_to AS at FROM log_monitor_scans WHERE scope=?", [scope]))?.at?.getTime() ?? null;

const HOUR = 3_600_000;
const setCompletedTo = async (at: number) => {
  await rawRun(w.db, "INSERT INTO log_monitor_scans(scope,completed_to) VALUES(?,?)", [scope, new Date(at)]);
};

describe("the window a scan covers", () => {
  const rules = { lookbackMinutes: 60, overlapMinutes: 5, maxBehindMinutes: 1440 };
  const latest = NOW.getTime();

  test("a first scan covers one lookback, and one on time carries on from the last", () => {
    expect(scanWindow(null, latest, rules)).toEqual({ from: latest - HOUR, to: latest, skipped: null });
    expect(scanWindow(latest - HOUR, latest, rules)).toEqual({ from: latest - HOUR - 300_000, to: latest, skipped: null });
  });

  test("a scan that is behind covers more than an hour, so hourly scans catch up", () => {
    const window = scanWindow(latest - 10 * HOUR, latest, rules);
    expect(window.to - (latest - 10 * HOUR)).toBe(3 * HOUR);
    expect(window.skipped).toBeNull();
  });

  test("a scan too far behind starts from the present and says what it gave up", () => {
    const old = latest - 49 * 24 * HOUR;
    expect(scanWindow(old, latest, rules)).toEqual({ from: latest - HOUR, to: latest, skipped: { from: old, to: latest - HOUR } });
  });
});

describe("log monitoring as a skill", () => {
  beforeEach(() => resetLogScans());
  afterEach(async () => {
    await w.close();
  });

  test("a scan weeks behind reads the present, tells the model what it skipped, and moves the window to now", async () => {
    await world();
    await setCompletedTo(NOW.getTime() - 49 * 24 * HOUR);
    let opened: Record<string, unknown> = {};
    const usual = scanScript();
    w.model.scripts.set("log-monitoring", (turn) => {
      if (turn.step === 1) opened = turn.last as Record<string, unknown>;
      return usual(turn);
    });

    const run = await scan();
    expect((await w.runRow(run)).state).toBe("done");
    expect(opened.total).toBe(3);
    expect((opened.skipped as { to: string }).to).toBe(new Date(NOW.getTime() - 60_000 - HOUR).toISOString());
    expect(await completedTo()).toBe(NOW.getTime() - 60_000);
  });

  test("a call with an ID that is not in the scan is refused without costing the scan", async () => {
    await world();
    let groups: Group[] = [];
    let refusal = "";
    w.model.scripts.set("log-monitoring", ({ step, last, messages }) => {
      if (step === 0) return call("logs_open_scan", {});
      if (step === 1) {
        groups = (last as { groups: Group[] }).groups;
        return call("logs_context", { evidenceId: "none", seconds: 5 });
      }
      if (step === 2) {
        refusal = String(messages.filter((m) => m.role === "tool").at(-1)?.content);
        return call("github_find_issues", { terms: [], page: 1 });
      }
      if (step === 3) return call("github_file_incident", incident(groups.filter((g) => g.service !== "quiet").map((g) => g.id)));
      if (step === 4) return call("logs_finish_scan", { reviewed: reviewOf(groups) });
      return say("Scanned.");
    });

    const run = await scan();
    expect(refusal).toContain("not an evidence pattern ID");
    expect((await w.runRow(run)).state).toBe("done");
    expect(await completedTo()).toBe(NOW.getTime() - 60_000);
  });

  test("opening again after finishing is told the scan is over and holds no lease", async () => {
    await world();
    let again: unknown;
    const usual = scanScript();
    w.model.scripts.set("log-monitoring", (turn) => {
      if (turn.step === 4) return call("logs_open_scan", {});
      if (turn.step === 5) {
        again = turn.last;
        return say("Done.");
      }
      return usual(turn);
    });

    await scan();
    expect(again).toMatchObject({ finished: true });
    const row = await rawGet<{ owner: string | null; pending: Date | null }>(w.db, "SELECT owner, pending_from AS pending FROM log_monitor_scans WHERE scope=?", [scope]);
    expect(row).toEqual({ owner: null, pending: null });
  });

  test("a clean scan files one incident, moves the window on, and a second scan does not file it again", async () => {
    await world();
    w.model.scripts.set("log-monitoring", scanScript());

    const first = await scan();
    expect((await w.runRow(first)).state).toBe("done");
    expect(github.issues).toHaveLength(1);
    expect(github.issues[0]!.body).toContain("Connection refused");
    expect(await completedTo()).toBe(NOW.getTime() - 60_000);
    // It ran as one agent: nothing was queued under it.
    expect(await w.db.select().from(s.agentRuns).where(eq(s.agentRuns.rootId, first))).toHaveLength(1);

    // The overlap brings the same records back; they are linked, not filed again.
    w.model.scripts.set("log-monitoring", scanScript());
    const second = await scan();
    expect((await w.runRow(second)).state).toBe("done");
    expect(github.issues).toHaveLength(1);
  });

  test("finishing is refused while a pattern is unreviewed, and the window stays until it is not", async () => {
    await world();
    let refused: Promise<unknown> | null = null;
    w.model.scripts.set(
      "log-monitoring",
      scanScript({
        atStep: (step, groups) => {
          if (step === 3) return call("logs_finish_scan", { reviewed: reviewOf(groups).slice(1) });
          if (step === 4) {
            refused = completedTo();
            return call("logs_finish_scan", { reviewed: reviewOf(groups) });
          }
          return undefined;
        },
      }),
    );
    const runId = await scan();
    expect(await refused).toBeNull();
    expect((await w.runRow(runId)).state).toBe("done");
    expect(await completedTo()).toBe(NOW.getTime() - 60_000);
    const refusal = w.model.calls.flatMap((c) => c.messages).find((m) => m.role === "tool" && m.content.includes("did not review every log pattern"));
    expect(refusal).toBeDefined();
  });

  test("a run that ends without finishing leaves the window where it was, and the next run takes the scan over", async () => {
    await world();
    w.model.scripts.set("log-monitoring", ({ step }) => (step === 0 ? call("logs_open_scan", {}) : say("That is all.")));
    await scan();
    expect(await completedTo()).toBeNull();
    expect(github.issues).toHaveLength(0);

    resetLogScans();
    w.model.scripts.set("log-monitoring", scanScript());
    const next = await scan();
    expect((await w.runRow(next)).state).toBe("done");
    expect(await completedTo()).toBe(NOW.getTime() - 60_000);
  });

  test("a scan carried on by a restarted worker collects its window again and finishes", async () => {
    await world();
    w.model.scripts.set(
      "log-monitoring",
      scanScript({
        atStep: (step) => {
          // The worker's memory of the scan is gone before the write.
          if (step === 2) resetLogScans();
          return undefined;
        },
      }),
    );
    const runId = await scan();
    expect((await w.runRow(runId)).state).toBe("done");
    expect(github.issues).toHaveLength(1);
    expect(await completedTo()).toBe(NOW.getTime() - 60_000);
  });

  test("a failed write cannot be finished over, even by reclassifying", async () => {
    await world();
    github.github.create = async () => {
      throw new Error("GitHub is down");
    };
    w.model.scripts.set(
      "log-monitoring",
      scanScript({
        atStep: (step, groups) =>
          step === 3
            ? call("logs_finish_scan", { reviewed: groups.map((g) => ({ id: g.id, disposition: "not_actionable" as const, reason: "Changed my mind." })) })
            : undefined,
      }),
    );
    await scan();
    expect(await completedTo()).toBeNull();
  });

  test("a dry run drafts the incident and changes nothing", async () => {
    await world();
    w.model.scripts.set("log-monitoring", scanScript());
    const runId = await scan({ dryRun: true });
    expect((await w.runRow(runId)).state).toBe("done");
    expect(github.issues).toHaveLength(0);
    expect(await completedTo()).toBeNull();
    const drafted = w.model.calls.flatMap((c) => c.messages).find((m) => m.role === "tool" && m.content.includes("dry_run"));
    expect(drafted).toBeDefined();
  });

  test("a flagged tool result stops the run where it is, and the window does not move", async () => {
    const flagging: Screener = async (input) => {
      const text = typeof input.content === "string" ? input.content : input.content.join("\n");
      const flagged = input.boundary === "tool_output" && text.includes("Connection refused");
      return {
        decision: flagged ? "quarantine" : "allow",
        boundary: input.boundary ?? "tool_output",
        origin: input.origin ?? "external",
        authoredCharsRedacted: 0,
        ...(flagged ? { assessment: { flagged: true, blocked: false, label: "MALICIOUS" as const, score: 0.9 } } : {}),
      };
    };
    await world({ screener: flagging });
    w.model.scripts.set("log-monitoring", scanScript());
    const runId = await scan();
    // Stopped, and waiting on a person: the run view says why and offers Continue.
    expect((await w.runRow(runId)).state).toBe("attention");
    const parent = (await w.db.select().from(s.agentRuns).where(eq(s.agentRuns.id, runId)))[0]!;
    expect(parent.state).toBe("stopped");
    expect(parent.error).toMatch(/injection/i);
    expect(github.issues).toHaveLength(0);
    expect(await completedTo()).toBeNull();
    // The model was called once, to open the scan, and never saw the result.
    expect(w.model.calls.filter((c) => c.skill === "log-monitoring")).toHaveLength(1);

    // The next scheduled firing does not wait for someone to look: it ends the stopped run and starts.
    await expect(requestSkillRun(w.db, await workflow(), {}, { now: NOW, trigger: "schedule" })).rejects.toThrow(/still going/);
    expect(await supersedeStoppedRun(w.runtime, w.db, await workflow(), NOW)).toBe(1);
    expect((await w.runRow(runId)).state).toBe("cancelled");
    const next = await requestSkillRun(w.db, await workflow(), {}, { now: NOW, trigger: "schedule" });
    await w.runtime.queue.idle();
    expect((await w.runRow(next.runId)).state).toBe("attention");
  });

  test("a skill that withholds carries on past a flagged result", async () => {
    const flagging: Screener = async (input) => ({
      decision: input.boundary === "tool_output" ? "quarantine" : "allow",
      boundary: input.boundary ?? "tool_output",
      origin: input.origin ?? "external",
      authoredCharsRedacted: 0,
    });
    await world({ screener: flagging });
    await w.db.update(s.skills).set({ onFlaggedOutput: "withhold" }).where(eq(s.skills.slug, "log-monitoring"));
    w.model.scripts.set("log-monitoring", ({ step }) => (step === 0 ? call("logs_open_scan", {}) : say("The result was withheld.")));
    const runId = await scan();
    expect((await w.runRow(runId)).state).toBe("done");
  });
});

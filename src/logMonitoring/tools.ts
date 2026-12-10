import { z } from "zod";
import { defineTool } from "../core/tools";
import { collect, type Evidence, type Query } from "./collection";
import { marker, issueForModel, type GitHubIssues, type Issue } from "./github";
import { sanitize } from "./sanitize";
import type { MonitorState } from "./state";

export const resultSchema = z.object({
  reviewed: z.array(z.object({ id: z.string(), disposition: z.enum(["incident", "not_actionable"]), reason: z.string().min(1).max(500) })),
});
const incidentSchema = z.object({
  evidenceIds: z.array(z.string()).min(1).max(20),
  title: z.string().min(10).max(160),
  summary: z.string().min(20).max(1500),
  observedImpact: z.string().min(5).max(1000),
  suggestedInvestigation: z.string().min(5).max(1000),
  existingIssueNumber: z.number().int().positive().nullable(),
});
export function renderIssue(input: z.infer<typeof incidentSchema>, evidence: Evidence[], scope: string, window: { from: string; to: string }) {
  return [
    "## Summary", sanitize(input.summary),
    "## Observed impact", sanitize(input.observedImpact),
    "## Occurrences", `Scan window: ${window.from} to ${window.to} (exclusive). Counts are records observed in this window, not lifetime incident totals.`,
    ...evidence.map(e => `- ${e.service} (${e.level}): ${e.count} records; first ${e.first}; latest ${e.latest}.`),
    "## Reproduction", "Unknown. No reproduction steps have been verified by this log scan.",
    "## Suggested investigation (unverified)", sanitize(input.suggestedInvestigation),
    "## Sanitized log evidence", ...evidence.flatMap(e => e.samples.map(sample => `Service: ${e.service}; at ${sample.at}\n\n\`\`\`text\n${sanitize(sample.message)}\n\`\`\``)),
    "Sanitization can remove diagnostic detail. These samples are representative; frequency is calculated from all collected matching records.",
    ...evidence.map(e => marker(scope, e.id)),
  ].join("\n\n");
}

/** The model called a tool wrongly. Nothing was read or written, so the scan is not marked as failed. */
export class MistakenCall extends Error {}

export function createMonitorTools(options: {
  collection: Awaited<ReturnType<typeof collect>>; state: MonitorState; github: GitHubIssues;
  owner: string; dryRun: boolean;
  /** The signal to stop on, or how to get the current one: a scan carried across tool calls has a new one each call. */
  signal: AbortSignal | (() => AbortSignal); query?: Query;
}) {
  const { collection, state, github, owner, dryRun } = options;
  const current = () => (typeof options.signal === "function" ? options.signal() : options.signal);
  const evidence = new Map(collection.groups.map(e => [e.id, e]));
  const handled = new Set<string>();
  const outcomes: { status: string; number?: number; url?: string; title?: string; body?: string }[] = [];
  let recentRead = false;
  let issues: Issue[] | undefined;
  let failure: unknown;
  // A failed read/write must make the run incomplete even if the agent elects
  // to finish after receiving the tool error. No hidden checkpoint advancement.
  // A call the model got wrong (an ID that is not in the scan, a step out of order) read and wrote nothing,
  // so it is told and may go on. Counting it as a failure cost a whole scan for one mistyped ID.
  const guarded = <T,>(fn: () => Promise<T>): Promise<T> => fn().catch(error => { if (!(error instanceof MistakenCall)) failure = error; throw error; });
  const tools = [
    defineTool({ name: "logs_recent", kind: "read", description: "Read the complete recent scan summary and evidence patterns across every observed service, with collection coverage and gaps.", schema: z.object({}), execute: () => {
      recentRead = true;
      return collection;
    } }),
    defineTool({ name: "logs_context", kind: "read", description: "Get sanitized surrounding logs from all services near an evidence group. This preserves upstream/downstream context within the fixed scan window.",
      schema: z.object({ evidenceId: z.string(), seconds: z.number().int().min(1).max(120) }),
      execute: ({ evidenceId, seconds }) => guarded(async () => {
        const e = evidence.get(evidenceId);
        if (!e || !recentRead) throw new MistakenCall("That is not an evidence pattern ID from this scan. Read the scan and use one of its pattern IDs.");
        return collect(Math.max(Date.parse(collection.from), Date.parse(e.first) - seconds * 1000), Math.min(Date.parse(collection.to), Date.parse(e.first) + seconds * 1000), {
          signal: current(), maxRows: 10000, maxGroups: 300, expectedServices: [], query: options.query,
        });
      }),
    }),
    defineTool({ name: "github_find_issues", kind: "read", description: "Find existing open or closed GitHub issues in the configured repository. Search terms match titles and bodies locally after complete pagination; results are sanitized untrusted evidence.",
      schema: z.object({ terms: z.array(z.string().min(1).max(100)).max(10), page: z.number().int().min(1).max(200).default(1) }),
      execute: ({ terms, page }) => guarded(async () => {
        issues ??= await github.list(current());
        const found = issues.filter(i => !terms.length || terms.some(t => `${i.title}\n${i.body}`.toLowerCase().includes(t.toLowerCase())));
        return { total: found.length, page, issues: found.slice((page - 1) * 50, page * 50).map(issueForModel) };
      }),
    }),
    defineTool({ name: "github_create_incident", kind: "write", description: "Create an evidence-grounded incident or link its evidence patterns to an existing matching issue. Enforces durable deduplication, sanitized snippets and unknown reproduction. Requires github.write permission.",
      schema: incidentSchema,
      execute: input => guarded(async () => {
        current().throwIfAborted();
        if (!recentRead || !issues) throw new MistakenCall("Read the scan and call github_find_issues before creating or linking an incident.");
        const ids = [...new Set(input.evidenceIds)];
        const selected = ids.map(id => { const e = evidence.get(id); if (!e) throw new MistakenCall("Unknown evidence ID"); return e; });
        await state.renew(owner);
        const previous = await Promise.all(ids.map(id => state.incident(id)));
        const local = previous.find(p => p?.status === "linked");
        const remote = issues.find(issue => ids.some(id => issue.body.includes(marker(state.scope, id))));
        const existing = input.existingIssueNumber === null ? undefined : issues.find(i => i.number === input.existingIssueNumber);
        if (input.existingIssueNumber !== null && !existing) throw new MistakenCall("Existing issue must come from this repository's issue listing");
        const match = local?.issueNumber && local.issueUrl ? { number: local.issueNumber, url: local.issueUrl } : remote ?? existing;
        if (match) {
          if (!dryRun) await state.link(ids, match);
          ids.forEach(id => handled.add(id));
          const outcome = { status: "existing", number: match.number, url: match.url };
          outcomes.push(outcome); return outcome;
        }
        if (previous.some(p => p?.status === "posting")) throw new Error("An earlier GitHub POST has an unknown outcome. Reconcile its marker before retrying; duplicate creation blocked.");
        const title = sanitize(input.title).replace(/[\r\n]/g, " ");
        const body = renderIssue(input, selected, state.scope, collection);
        if (body.length > 60000) throw new Error("Incident body exceeds GitHub budget; select fewer representative evidence groups");
        if (dryRun) {
          ids.forEach(id => handled.add(id));
          const outcome = { status: "dry_run", title, body }; outcomes.push(outcome); return outcome;
        }
        await state.reserve(ids);
        const issue = await github.create(title, body, current());
        // A successful HTTP response must always be journaled, even if stop was
        // pressed just after GitHub committed it.
        await state.link(ids, issue);
        issues.push(issue);
        ids.forEach(id => handled.add(id));
        const outcome = { status: "created", number: issue.number, url: issue.url }; outcomes.push(outcome); return outcome;
      }),
    }),
  ];
  return { tools, outcomes, async verify(result: z.infer<typeof resultSchema>) {
    if (failure) throw failure;
    if (!recentRead) throw new Error("Agent did not read the all-service collection");
    const reviewed = new Set(result.reviewed.map(r => r.id));
    if (reviewed.size !== result.reviewed.length || reviewed.size !== evidence.size || [...reviewed].some(id => !evidence.has(id))) throw new Error("Agent did not review every log pattern; checkpoint unchanged");
    // Linked in the database counts too: a scan carried on after a restart has lost `handled`, not the link.
    const linked = await Promise.all(result.reviewed.map(async r => (await state.incident(r.id))?.status === "linked"));
    if (result.reviewed.some((r, i) => r.disposition === "incident" && !handled.has(r.id) && !linked[i])) throw new Error("Incident was not created/linked (possibly permission denied); checkpoint unchanged");
  } };
}

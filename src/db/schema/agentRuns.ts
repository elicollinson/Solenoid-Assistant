// Workflows v2: a workflow run as a parent agent session that queues child
// sessions, and the content they pass each other by reference.
//
// `solenoid-engine` owns the queue's rules (see its harness/headless); these
// tables are where its runs, lists and kept results live, so a run survives
// the worker and can be paused, stopped and carried on.
//
// A parent's row has the id of its `workflow_runs` row, which stays the record
// the Workflows screen draws. `workflow_runs.state` is the coarse reading of
// it; the state here is the one the queue acts on.
import type {
  ListItem,
  ResumePlan,
  RunPause,
  SkillParamValue,
} from "@elicollinson/solenoid-engine";
import { sql } from "drizzle-orm";
import { check, index, integer, primaryKey, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { bool, inList, json, ts, tsReq } from "./_shared";
import { workflowRuns, workflows } from "./workflows";

/** The engine's RunState, repeated so the CHECK and the type cannot drift apart silently:
 *  src/workflows/v2/store.test.ts fails if this list and the engine's differ. */
export const AGENT_RUN_STATE = [
  "queued", "running", "sleeping", "paused", "stopped", "done", "failed", "cancelled", "dead",
] as const;
export const AGENT_RUN_ROLE = ["parent", "child"] as const;

export const agentRuns = sqliteTable("agent_runs", {
  id: text().primaryKey(),
  role: text({ enum: AGENT_RUN_ROLE }).notNull(),
  /** The parent run, which is the workflow run. A parent's own id. */
  rootId: text().notNull().references(() => workflowRuns.id, { onDelete: "cascade" }),
  /** What the run is a run of: grants, dedupe and kept state hang off the workflow. */
  workflowId: text().notNull().references(() => workflows.id, { onDelete: "cascade" }),
  /** Children queued by one call share a batch. */
  batchId: text(),
  skill: text().notNull(),
  /** The skill's revision when this was queued. A child is not run against another. */
  skillRevision: integer().notNull(),
  /** Stable name of the work within the workflow: the item's own key by default. */
  key: text().notNull(),
  params: json<Record<string, SkillParamValue>>().notNull().default(sql`'{}'`),
  /** The content it works on, by reference. Never the content. */
  items: json<ListItem[]>().notNull().default(sql`'[]'`),
  state: text({ enum: AGENT_RUN_STATE }).notNull().default("queued"),
  /** Task failures of this key so far, across runs. */
  attempts: integer().notNull().default(0),
  /** The `chat_sessions` row its checkpoints are kept under, once it has one. */
  sessionId: text(),
  /** What it does when next claimed. Null: it starts from its input. */
  resume: json<ResumePlan>(),
  output: json<unknown>(),
  error: text(),
  /** The write it is paused on. */
  pause: json<RunPause>(),
  /** True once a private source was resolved into it: untraced, and its scratch is private. */
  private: bool(),
  /** A child whose result its parent has been told. */
  reported: bool(),
  /** The worker holding it while it runs. */
  worker: text(),
  /** A parent's `workflow_state_set`, kept only if the run ends done. */
  stagedState: json<{ value: unknown }>(),
  /** A parent's answers for this run alone: capability to allow or deny. */
  grants: json<Record<string, "allow" | "deny">>().notNull().default(sql`'{}'`),
  traceId: text(),
  spanId: text(),
  createdAt: tsReq(),
  updatedAt: tsReq(),
  startedAt: ts(),
  endedAt: ts(),
}, (t) => [
  check("agent_runs_state_check", inList(t.state, AGENT_RUN_STATE)),
  check("agent_runs_role_check", inList(t.role, AGENT_RUN_ROLE)),
  // The claim: the longest-queued run of a role.
  index("agent_runs_claim").on(t.role, t.state, t.createdAt),
  index("agent_runs_root").on(t.rootId, t.role, t.state),
  index("agent_runs_batch").on(t.rootId, t.batchId),
]);

export const AGENT_KEY_OUTCOME = ["done", "failed", "dead"] as const;

/**
 * What is kept about a finished key once its run has expired: enough for
 * `dedupe: "workflow"` to skip it and for a dead item to stay skipped.
 */
export const agentRunKeys = sqliteTable("agent_run_keys", {
  workflowId: text().notNull().references(() => workflows.id, { onDelete: "cascade" }),
  skill: text().notNull(),
  key: text().notNull(),
  outcome: text({ enum: AGENT_KEY_OUTCOME }).notNull(),
  attempts: integer().notNull().default(0),
  /** The skill revision the outcome was reached under. */
  revision: integer().notNull(),
  updatedAt: tsReq(),
}, (t) => [
  primaryKey({ columns: [t.workflowId, t.skill, t.key] }),
  check("agent_run_keys_outcome_check", inList(t.outcome, AGENT_KEY_OUTCOME)),
]);

/** A list of references: what a fetch tool answers with, and what a parent queues over. */
export const referenceLists = sqliteTable("reference_lists", {
  id: text().primaryKey(),
  /** The run that made it. Null for one made outside a run. */
  rootId: text().references(() => workflowRuns.id, { onDelete: "cascade" }),
  items: json<ListItem[]>().notNull(),
  count: integer().notNull(),
  private: bool(),
  createdAt: tsReq(),
}, (t) => [index("reference_lists_root").on(t.rootId)]);

/** Content with no other home, such as text a parent wrote. The id is the hash of the text. */
export const scratchContent = sqliteTable("scratch_content", {
  id: text().primaryKey(),
  rootId: text().references(() => workflowRuns.id, { onDelete: "cascade" }),
  text: text().notNull(),
  private: bool(),
  createdAt: tsReq(),
}, (t) => [index("scratch_content_root").on(t.rootId)]);

/** What a keyed write returned, so a repeat answers from here instead of writing again. */
export const toolIdempotency = sqliteTable("tool_idempotency", {
  key: text().primaryKey(),
  rootId: text().notNull().references(() => workflowRuns.id, { onDelete: "cascade" }),
  tool: text().notNull(),
  result: json<unknown>(),
  createdAt: tsReq(),
}, (t) => [index("tool_idempotency_root").on(t.rootId)]);

/** The small state a workflow keeps between runs (a cursor), as last committed. */
export const workflowState = sqliteTable("workflow_state", {
  workflowId: text().primaryKey().references(() => workflows.id, { onDelete: "cascade" }),
  value: json<unknown>(),
  updatedAt: tsReq(),
});

// The wire shape of GET /api/workflows and GET /api/workflows/:slug.
//
// Pure types and nothing else, for the same reason src/shared/home.ts is:
// the browser half compiles against this file and has no Bun types.
import type { HomeAction, HomeState } from "./home";

export type WorkflowStepState = "ok" | "running" | "failed" | "waiting" | "skipped";
export type WorkflowLogLevel = "debug" | "info" | "ok" | "warn" | "error";

/** How the trigger form draws one argument. */
export type WorkflowInputKind = "text" | "textarea" | "number" | "datetime";

/**
 * One argument a runnable workflow takes.
 *
 * The catalog in src/workflows/catalog.ts is the only place these are written;
 * the form is drawn from them rather than hand-built per workflow, so adding a
 * workflow adds its form. `default` is both what the field is prefilled with
 * and what the server falls back to when it is left blank.
 */
export interface WorkflowInputField {
  name: string;
  label: string;
  kind: WorkflowInputKind;
  required: boolean;
  placeholder: string | null;
  default: string | number | null;
  help: string | null;
}

/** One line of the workflow table. */
export interface WorkflowRow {
  slug: string;
  name: string;
  state: HomeState;
  /** "6/11". Null until it has run at all. */
  step: string | null;
  /** "Weekdays, 06:00", "On demand". */
  cadence: string;
  /** "Running since 06:12", "Halted yesterday, 21:04", "Paused by you on 09 Aug". */
  last: string;
  paused: boolean;
  /** Whether a schedule fires it, as opposed to you or an event. */
  scheduled: boolean;
  /**
   * One line from me about this workflow, where the phone has no room for the
   * cadence, last-run and step columns. Null on a surface nobody wrote one for
   * — the desktop table draws those columns instead and needs no sentence.
   */
  lede: string | null;
  /**
   * Whether this row can actually be started from here.
   *
   * False for the design's demonstration workflows, which have runs on the
   * record but no skill behind them — the Run control is absent rather than
   * present and lying about what a click would do.
   */
  runnable: boolean;
}

export interface WorkflowsPayload {
  /** The agent's own line, plus what is true of the table right now. */
  lede: string;
  /** What I have not done about any of it — the digest I did not restart, the
   *  sweep I have not resumed. Under the list rather than in the lede, and null
   *  where nobody wrote one. */
  restraint: string | null;
  rows: WorkflowRow[];
}

export interface WorkflowStat {
  label: string;
  value: string;
}

export interface WorkflowPermissionItem {
  capability: string;
  label: string;
  description: string;
  tools: readonly string[];
  mode: "allow" | "ask" | "deny";
  scope: "workflow" | "global" | "default";
}

/** An open decision the run is sitting on, with the buttons that close it. */
export interface WorkflowGate {
  id: string;
  title: string;
  body: string | null;
  actions: HomeAction[];
  pendingCount?: number;
}

export interface WorkflowToolCall {
  name: string;
  arg: string | null;
  duration: string | null;
}

export interface WorkflowTraceNode {
  name: string;
  detail: string | null;
  note: string | null;
  duration: string | null;
  state: WorkflowStepState;
  children: WorkflowTraceNode[];
}

export interface WorkflowLogLine {
  /** "06:12:04.221" */
  t: string;
  level: WorkflowLogLevel;
  text: string;
  /**
   * Which part of the app said it — "workflow", "http", "imessage".
   *
   * Absent on the lines kept in the run record, which are all the runner's
   * own. Present on the ones read back out of the log store, where a run's
   * log is everything that happened during it rather than the four sentences
   * the runner wrote down about it.
   */
  component?: string;
  /** Which process said it: "solenoid-server", "solenoid-worker". */
  service?: string;
  /** Complete stored record, including structured tool arguments/results. */
  record?: Record<string, unknown>;
}

/**
 * The log for one run, and where it came from.
 *
 * Two sources on purpose. VictoriaLogs is the one worth reading — it has every
 * line from every part of the app that ran under this run's id, correlated by
 * trace. The run record in SQLite holds only the runner's own bookkeeping, and
 * is what answers when the log store is off or unreachable. `source` says
 * which you are looking at rather than letting the thinner one pass for the
 * fuller one.
 */
export interface WorkflowRunLogsPayload {
  runId: string;
  source: "victorialogs" | "database";
  /** Why the store was not used. Null when it was. */
  note: string | null;
  lines: WorkflowLogLine[];
}

/** One skill in a workflow's tree, as the approval shows it. */
export interface WorkflowTreeSkill {
  slug: string;
  title: string;
  description: string;
  /** The parent skill, or one it may queue as a subagent. */
  role: "parent" | "subagent";
  /** The tool groups it holds when it runs. Its whole tool set. */
  toolGroups: string[];
  /** The writes it declares, each with the person's answer. `answered` is false until there is an allow or a deny. */
  capabilities: { capability: string; label: string; mode: "allow" | "ask" | "deny"; answered: boolean }[];
  /** True when it was edited after the tree was last approved, or was never approved here. */
  changed: boolean;
}

/**
 * The skills behind a workflow whose work is a skill rather than code.
 *
 * What a person approves is this whole tree. `blockers` is why it cannot run
 * as it stands, in sentences; `approvable` says whether Approve would clear
 * them, which it will not while a capability has no answer.
 */
export interface WorkflowSkillTree {
  skills: WorkflowTreeSkill[];
  blockers: string[];
  approvable: boolean;
}

/** Where the subagents of the latest run stand. */
export interface WorkflowSubagents {
  /** "done 12 · failed 2 · running 2 · queued 4", the mono line under the meter. */
  line: string;
  /** How many are paused on a write that needs an answer. */
  waiting: number;
}

/** A piece of content a subagent was given, by the reference that named it. Never the content. */
export interface WorkflowReference {
  id: string;
  /** "photo", "scratch", "subagent_output". */
  kind: string;
  /** The reference's own id: a Photos uuid, a content hash. */
  ref: string;
  /** The hash it was at when it was referenced, when the reference carried one. */
  hash: string | null;
  /** The subagent it went to, and how that subagent ended. */
  skill: string;
  state: string;
  /** Where the image can be loaded from, for a reference that is one. */
  image: string | null;
}

/**
 * What one subagent of a run came back with.
 *
 * The trace folds subagents that ended the same way into one line; this is
 * each of them, so a rejected or failed one can be read without counting.
 * `output` is its whole answer as it was stored, for the ones written to be
 * read (a digest) rather than tallied. A run marked `private` is untraced and
 * unlogged, and its answer is still the owner's to read here, the same as the
 * parent's result is.
 */
export interface WorkflowSubagentResult {
  id: string;
  skill: string;
  /** The queue's own word: "done", "failed", "dead", "paused", "queued"… */
  state: string;
  mark: WorkflowStepState;
  /** The key of the item it was given, or its own key when it was given several. */
  key: string;
  /** How many items it was given. */
  items: number;
  attempts: number;
  /** The `outcome` and `reason` of its answer, when it gave them. */
  outcome: string | null;
  reason: string | null;
  /** Why it failed, was cancelled or is held. Null for one that ended well. */
  error: string | null;
  /** Its answer in full: text, or the JSON value it submitted. Null until it has one. */
  output: unknown;
  /** True when it read a private source. */
  private: boolean;
}

export interface WorkflowTurn {
  who: "you" | "agent";
  text: string;
}

/** Everything kept about one execution. Absent for runs predating the record. */
export interface WorkflowRunDetail {
  prose: string[];
  /** What the workflow returned, pretty-printed. Null for runs that kept no
   *  result — every design fixture, and any run that failed before returning. */
  output: string | null;
  calls: WorkflowToolCall[];
  trace: WorkflowTraceNode[];
  logs: WorkflowLogLine[];
  transcript: WorkflowTurn[];
  /** What the run's subagents were given, by reference. Empty for a run with none. */
  references: WorkflowReference[];
  /** Each subagent of the run and what it answered, in the order they were queued. Empty for a run with none. */
  subagents: WorkflowSubagentResult[];
}

export interface WorkflowExecution {
  id: string;
  /** "Run 14" */
  label: string;
  /** "Today 06:12" */
  when: string;
  state: HomeState;
  /** How this one ended, in a word: "done", "halted", "stopped", "running",
   *  "needs you", "queued". Same reason the workflow carries one — the status
   *  mark cannot tell a run you stopped from one that never started. */
  badge: string;
  /** "18m 40s", or what it is doing instead of having taken one. */
  duration: string;
  /** Why it halted, in the words the error came with. Null unless it failed. */
  error: string | null;
  detail: WorkflowRunDetail | null;
}

export interface WorkflowDetailPayload {
  slug: string;
  name: string;
  /** What the workflow is for, from the catalog. Null for a workflow the
   *  catalog does not name, which is every design fixture. */
  description: string | null;
  state: HomeState;
  /**
   * The word under the name: "running", "needs you", "halted", "done",
   * "stopped", "paused", "never run".
   *
   * Said here rather than derived from `state` in the browser, because `state`
   * is the five-value status mark and is lossy on purpose — a run you stopped
   * and a workflow you paused are both "idle" to a coloured dot, and only one
   * of them is paused. The badge is the place that distinction has to survive.
   */
  badge: string;
  step: string | null;
  cadence: string;
  last: string;
  paused: boolean;
  /** The agent's account of where this stands. */
  summary: string | null;
  /** The `changed` list from the latest run. */
  changed: string[];
  stats: WorkflowStat[];
  /** Standing instructions, in your words. Null when there are none. */
  instructions: string | null;
  gate: WorkflowGate | null;
  /** Permissions configured for this workflow and their current status. */
  permissions: WorkflowPermissionItem[];
  /** Whether POST /api/workflows/:slug/run will do anything. */
  runnable: boolean;
  /** The arguments it takes, in the order the form draws them. Empty for a
   *  workflow that takes none, and for one that cannot be run at all. */
  inputs: WorkflowInputField[];
  progress: { value: number; total: number } | null;
  /** Newest first. */
  executions: WorkflowExecution[];
  /** The skill tree behind it. Null for a workflow with no skill behind it, which cannot run. */
  skill: WorkflowSkillTree | null;
  /** The latest run's subagents, counted. Null when it has none. */
  subagents: WorkflowSubagents | null;
  /** Set when the latest run is stopped and can be continued: why it stopped. */
  stopped: string | null;
  /** Set when screening withheld or stopped something in the latest run: which run, and how many times. */
  screening: { runId: string; count: number } | null;
  /** Runs asked for once at a later time and still waiting for it, soonest first. `runAt` is an ISO time. */
  oneOffRuns: Array<{ id: string; runAt: string }>;
}

/** What POST /api/workflows/:slug/run-at answers with: the one-off run now waiting for its time. */
export interface WorkflowRunLaterAccepted {
  id: string;
  /** ISO time. */
  runAt: string;
}

/** What POST /api/workflows/:slug/run answers with. The run is under way by
 *  the time this arrives; the table and the detail read its state as it goes. */
export interface WorkflowRunAccepted {
  runId: string;
  ordinal: number;
  /** "Run 3" — the same label the executions list gives it. */
  label: string;
  /** True when inference is on hold and the run waits in the queue instead. */
  queued: boolean;
}

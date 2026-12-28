// The workflow runtime: the engine's subagent queue, bound to this app.
//
// Everything the queue needs from the app is handed to it here and nowhere
// else: where runs are kept, what a reference resolves to, the profile a skill
// runs with, the person's answer for a capability, and what gets written down
// when a run changes state.
//
// Two processes build one. The worker builds it to run work: it is the only
// place a session is opened, so its two child slots and one parent slot are
// the one limit on what reaches the model from workflows. The server builds it
// to give commands (cancel, continue, an answer), which are changes to rows the
// worker then acts on.
import {
  AppSettingsSchema,
  SubagentQueue,
  createHarness,
  headlessSystemPrompt,
  isTerminal,
  type AgentProfile,
  type AgentTool,
  type Harness,
  type HeadlessRun,
  type ModelRouteChain,
  type PermissionMode,
  type ResolvedItem,
  type RunSurroundings,
  type Screener,
  type Skill,
} from "@elicollinson/solenoid-engine";
import { eq } from "drizzle-orm";
import { today } from "../../agents/chat";
import { loadRuntimeConfig, type RuntimeConfig } from "../../core/config";
import { createEngineLogger } from "../../core/engine";
import { log as baseLog, withLogContext } from "../../core/logger";
import { privateSourceContext } from "../../core/privateSourceContext";
import { createModelRoutes } from "../../core/providerFactory";
import { SemanticConventions, safeJson, withSpanKind, withTraceSession } from "../../core/tracing";
import type { Db } from "../../db";
import { DrizzleCheckpointStore } from "../../db/chatCheckpoints";
import * as s from "../../db/schema";
import { workflowSkillSource } from "../../db/skills";
import { sendPush } from "../../pushover/delivery";
import { createSecurityScreener } from "../../safety/modelArmor";
import { withScreeningScope } from "../../safety/screeningRecord";
import type { AppSkill } from "../../skills/builtins";
import type { ReadMessages } from "../../tools/conversations";
import type { LogScanDeps } from "../../tools/logScan";
import type { ReflectionDeps } from "../../tools/reflection";
import { compileToolCatalog, type ToolGroupName } from "../../tools/groupAdapter";
import { chatBusy, inferenceHeld } from "../inferenceHold";
import { resolvePermission } from "../permissions";
import { PAUSE_TIMEOUT_MS, openPermissionQuestions, recordRunChange } from "./record";
import { createReferences } from "./references";
import { DrizzleIdempotencyStore, DrizzleListStore, DrizzleQueueStore, DrizzleScratchStore, runGrants } from "./store";

const log = baseLog.child("workflow");

/** Text of a resolved reference kept on its span. Image and audio bytes are never kept. */
const RESOLVED_TEXT_CHARS = 16_000;

export interface WorkflowRuntimeOptions {
  /**
   * True where sessions are run (the worker). False where only commands are
   * given (the server): no model routes are built and no session can open.
   */
  execute: boolean;
  config?: RuntimeConfig;
  /** Model routes, in place of the configured ones. For tests. */
  routes?: ModelRouteChain;
  /** The injection screen, or null for none, in place of the configured one. For tests. */
  screener?: Screener | null;
  /** Tell a person's phone that a run is waiting on them. The push service, unless a test says otherwise. */
  notify?: (question: { id: string; title: string }) => Promise<void>;
  now?: () => Date;
  /** Stand-ins for the log scan's services. For tests. */
  logScan?: LogScanDeps;
  /** Where the memory tools write, when not the default bundle. For tests. */
  okf?: { root: string; actor: string };
  /** A stand-in for the collected messages. For tests. */
  messages?: ReadMessages;
  /** Stand-ins for the memory bundle and its neighbour index. For tests. */
  reflection?: ReflectionDeps;
}

export interface WorkflowRuntime {
  queue: SubagentQueue;
  store: DrizzleQueueStore;
  lists: DrizzleListStore;
  /** Stop the loop and anything in flight, leaving runs where the next start can take them back. */
  close(): Promise<void>;
}

/** The workflow a run belongs to, for a log line and a span name. */
async function slugOf(db: Db, workflowId: string): Promise<string> {
  return (await db.select({ slug: s.workflows.slug }).from(s.workflows).where(eq(s.workflows.id, workflowId)))[0]?.slug ?? workflowId;
}

/** What a resolved reference leaves on its span: everything but the bytes. */
function resolvedForTrace(items: readonly ResolvedItem[]) {
  return items.map(({ key, ref, resolved }) => ({
    key,
    ref,
    mediaType: resolved.mediaType,
    size: resolved.size,
    hash: resolved.hash,
    ...(resolved.label ? { label: resolved.label } : {}),
    ...(resolved.text !== undefined
      ? {
          text: resolved.text.length > RESOLVED_TEXT_CHARS
            ? `${resolved.text.slice(0, RESOLVED_TEXT_CHARS)}… [truncated ${resolved.text.length - RESOLVED_TEXT_CHARS} chars]`
            : resolved.text,
        }
      : {}),
    ...(resolved.bytes ? { bytes: `[omitted ${resolved.bytes.length} bytes]` } : {}),
  }));
}

export async function createWorkflowRuntime(db: Db, options: WorkflowRuntimeOptions): Promise<WorkflowRuntime> {
  const now = options.now ?? (() => new Date());
  const store = new DrizzleQueueStore(db, now);
  const lists = new DrizzleListStore(db);
  const scratch = new DrizzleScratchStore(db);
  const references = createReferences(db, { queue: store, scratch }, { messages: options.messages, reflection: options.reflection });
  const checkpoints = new DrizzleCheckpointStore(db);

  let harness: Pick<Harness, "checkpoints" | "createSession" | "resumeSession">;
  let closeHarness: () => Promise<void> = async () => {};
  if (options.execute) {
    const config = options.config ?? loadRuntimeConfig();
    const built = await createHarness(
      AppSettingsSchema.parse({
        // The screen is passed in below; the engine builds none of its own.
        screening: { enabled: false },
        checkpoints: { enabled: true },
        device: { id: "solenoid-worker", name: "solenoid-worker" },
      }),
      {
        checkpointStore: checkpoints,
        routes: options.routes ?? createModelRoutes(config),
        screener: options.screener === undefined ? (createSecurityScreener(config) ?? null) : options.screener,
        baseTools: [],
        logger: createEngineLogger("workflow"),
        shouldTrace: () => !privateSourceContext.getStore(),
        references,
      },
    );
    harness = built;
    closeHarness = () => built.close();
  } else {
    const unavailable = () => {
      throw new Error("This process gives workflow commands and does not run sessions");
    };
    harness = { checkpoints, createSession: unavailable, resumeSession: unavailable };
  }

  /**
   * Calls made so far to each budgeted tool group, by run. Kept here and not in
   * the session, so a run carried on from a checkpoint in this worker keeps its
   * count. A worker restart starts the count again, which errs toward more calls.
   */
  const spent = new Map<string, Map<string, number>>();

  /** A tool that counts against its group's budget and, once that is spent, answers so instead of running. */
  const budgeted = (tool: AgentTool, runId: string, group: string, limit: number): AgentTool => ({
    ...tool,
    execute: async (args, context) => {
      const counts = spent.get(runId) ?? new Map<string, number>();
      spent.set(runId, counts);
      const used = counts.get(group) ?? 0;
      if (used >= limit) {
        return {
          error: `The budget of ${limit} ${group} call${limit === 1 ? "" : "s"} for this run is spent, so this call was not made. Finish with what you already have.`,
        };
      }
      counts.set(group, used + 1);
      return tool.execute(args, context);
    },
  });

  /**
   * The profile a skill runs with: its tool groups held open from the start,
   * and nothing else. In chat a skill adds its groups to what chat already
   * has; unattended, they are its whole tool set.
   */
  const profileFor = (skill: Skill, run: HeadlessRun): AgentProfile => {
    const groups = compileToolCatalog(
      { db, lists, runId: run.rootId, okf: options.okf, logScan: options.logScan, messages: options.messages, reflection: options.reflection },
      { groups: (skill.toolGroups ?? []) as ToolGroupName[] },
    );
    const budgets = (skill as AppSkill).toolBudgets ?? {};
    const held = new Map<string, AgentTool>();
    for (const group of groups) {
      const limit = budgets[group.name];
      for (const tool of group.tools) {
        held.set(tool.definition.function.name, limit === undefined ? tool : budgeted(tool, run.id, group.name, limit));
      }
    }
    return {
      name: `workflow/${skill.name}`,
      // The same for every child of a batch, so the model server's cache holds across them.
      systemPrompt: headlessSystemPrompt(skill, groups),
      tools: [...held.values()],
      abortOnWriteQuarantine: true,
      // A skill may ask for a flagged tool result to end the run instead of being withheld.
      ...((skill as AppSkill).onFlaggedOutput === "stop" ? { onToolOutputInjection: "abort" as const } : {}),
      shouldTrace: () => !privateSourceContext.getStore(),
      turnContext: () => today(now()),
    };
  };

  /**
   * The person's answer for a capability in this run: one given for this run
   * alone, else the workflow's rule, else the global one. No rule, or a rule
   * of `ask`, is no answer, and the write pauses.
   */
  const grant = async (run: HeadlessRun, capability: string): Promise<PermissionMode | undefined> => {
    const own = (await runGrants(db, run.rootId))[capability];
    if (own) return own;
    const resolved = await resolvePermission(db, run.scope, capability);
    return resolved.scope === "default" ? undefined : resolved.mode;
  };

  /**
   * Run one agent run as itself: its log lines carry the workflow run's id, and
   * every span carries it as `session.id`, so the parent's trace and each
   * child's read as one session. A run holding private content makes no spans
   * at all; its row is the only record.
   */
  const around = async <T>(run: HeadlessRun, surroundings: RunSurroundings, fn: () => Promise<T>): Promise<T> => {
    const slug = await slugOf(db, run.scope);
    const traced = async () =>
      withLogContext({ component: "workflow", run_id: run.rootId, workflow: slug }, async () =>
        withTraceSession(run.rootId, async () =>
          withSpanKind(
            "CHAIN",
            `workflow:${slug}:${run.skill}`,
            {
              [SemanticConventions.INPUT_VALUE]: safeJson({ params: run.params, items: run.items }),
              [SemanticConventions.INPUT_MIME_TYPE]: "application/json",
              "workflow.run_id": run.rootId,
              "workflow.role": run.role,
              "workflow.skill": run.skill,
              "workflow.key": run.key,
              ...(run.batchId ? { "workflow.batch_id": run.batchId } : {}),
            },
            async (span) => {
              const { traceId, spanId } = span.spanContext();
              if (traceId && !/^0+$/.test(traceId)) {
                await db.update(s.agentRuns).set({ traceId, spanId }).where(eq(s.agentRuns.id, run.id));
                if (run.role === "parent") {
                  await db.update(s.workflowRuns).set({ traceId, spanId }).where(eq(s.workflowRuns.id, run.id));
                }
              }
              if (surroundings.resolved.length) {
                // What the child was given, beside the reference that named it.
                await withSpanKind(
                  "RETRIEVER",
                  "resolve references",
                  {
                    [SemanticConventions.INPUT_VALUE]: safeJson(run.items),
                    [SemanticConventions.INPUT_MIME_TYPE]: "application/json",
                    [SemanticConventions.OUTPUT_VALUE]: safeJson(resolvedForTrace(surroundings.resolved)),
                    [SemanticConventions.OUTPUT_MIME_TYPE]: "application/json",
                  },
                  async () => {},
                );
              }
              return fn();
            },
          ),
        ),
      );
    // One scope per run, so a screen of a tool's output can say which call it was.
    const scoped = () => withScreeningScope(traced);
    return surroundings.private ? await privateSourceContext.run(true, scoped) : await scoped();
  };

  const notify = options.notify ?? (async (question: { id: string; title: string }) => {
    // A request id that names this asking of the question, so a reopened one is told again.
    const requestId = `wf-${Bun.hash(`${question.id}:${now().toISOString().slice(0, 13)}`).toString(36)}`.padEnd(8, "0");
    await sendPush(db, requestId, {
      title: "Solenoid needs an answer",
      message: `${question.title}. Open Workflows to allow or deny it; unanswered, it fails in ${Math.round(PAUSE_TIMEOUT_MS / 60_000)} minutes.`,
    });
  });

  const queue = new SubagentQueue({
    harness,
    store,
    skills: workflowSkillSource(db),
    references,
    lists,
    scratch,
    idempotency: new DrizzleIdempotencyStore(db),
    profileFor,
    grant,
    around,
    // What a person approved is each skill at a revision. A skill edited since
    // is not queued under that approval, even by a run already going: the
    // parent is told, and the workflow is run again once it is approved.
    mayQueue: async (parent, skill) => {
      const approved = (await db
        .select({ tree: s.workflows.approvedTree })
        .from(s.workflows)
        .where(eq(s.workflows.id, parent.scope)))[0]?.tree;
      // The engine's skill has no separate slug: its `name` is the slug, which
      // is what the approved tree is keyed by.
      return approved?.[skill.name] === (skill.revision ?? 1)
        ? undefined
        : `The skill "${skill.name}" has changed since this workflow was approved, so it cannot be queued. Do not retry: finish, and say that the workflow needs approving again before the rest can run.`;
    },
    // Chat goes first, and so does anything the model host has been lent to.
    held: async () => (await inferenceHeld(db, now())) || (await chatBusy(db, now())),
    pauseTimeoutMs: PAUSE_TIMEOUT_MS,
    worker: options.execute ? "solenoid-worker" : "solenoid-server",
    // The server changes rows and claims nothing: the worker is the one limit on model use.
    commandOnly: !options.execute,
    now,
    logger: createEngineLogger("workflow"),
    onChange: async (run, previous) => {
      if (isTerminal(run.state)) spent.delete(run.id);
      const before = run.state === "paused" && previous !== "paused" ? new Set((await openPermissionQuestions(db, run.rootId)).map((q) => q.id)) : undefined;
      await recordRunChange(db, run, previous, now());
      if (!before) return;
      // Told once per question: the first paused write opens it, the rest only raise its count.
      for (const question of await openPermissionQuestions(db, run.rootId)) {
        if (before.has(question.id)) continue;
        notify(question).catch((error: unknown) =>
          log.warn("Could not send the push for a waiting workflow", {
            run_id: run.rootId,
            error: error instanceof Error ? error.message : String(error),
          }));
      }
    },
  });

  return {
    queue,
    store,
    lists,
    close: async () => {
      await queue.stopLoop();
      await closeHarness();
    },
  };
}
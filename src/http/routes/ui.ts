import { createCollectionRoutes } from "./collections";
import { createScreeningRoutes } from "./screening";
import { Elysia, t } from "elysia";
import { isSurface, type Surface } from "../../shared/surface";
import { getDb, type Db } from "../../db";
import { loadCalendar, loadCalendarItem } from "../../db/queries/calendar";
import { loadHome } from "../../db/queries/home";
import { BadCursorError, loadActivity, loadActivityRepeat, loadActivityToolCalls } from "../../db/queries/activity";
import { dismissActivityRepeat } from "../../db/mutations/dismissActivity";
import { loadKnowledge, loadKnowledgeObject } from "../../db/queries/knowledge";
import { loadRecommendation, loadRecommendations } from "../../db/queries/recommendations";
import { loadReminder, loadReminders } from "../../db/queries/reminders";
import { loadWorkflow, loadWorkflowId, loadWorkflows } from "../../db/queries/workflows";
import {
  NoSuchWorkflowError,
  cancelOneOffRun,
  grantWorkflowPermission,
  pendingOneOffRuns,
  scheduleOneOffRun,
  setWorkflowInstructions,
  setWorkflowPaused,
} from "../../db/mutations/workflows";
import {
  NoSuchRecommendationError,
  RecommendationSettledError,
  answerRecommendation,
} from "../../db/mutations/recommendations";
import {
  NotRunnableError,
  NotRunningError,
  UnknownWorkflowError,
  WorkflowArgsError,
  continueWorkflow,
  requestWorkflowRun,
  stopWorkflow,
} from "../../workflows/runner";
import { workflowCommands } from "../../workflows/v2/commands";
import { NotApprovableError, approveWorkflowTree } from "../../workflows/v2/link";
import { answerRunPermission, readRunPermission } from "../../workflows/v2/runs";

/**
 * The web app's own routes. Everything here answers "what does this screen
 * draw", so there is one route per surface rather than one per table — the home
 * screen would otherwise be six round trips before it can render anything.
 *
 * The reads are one per surface; the writes are the four things the Workflows
 * detail pane can change — start a run, stop it, pause the workflow, and
 * rewrite its standing instruction.
 *
 * Starting answers 202 and the id of a run queued for the worker rather than
 * holding the request open: a screenshot sweep outlives any sensible timeout,
 * and the screen it came from is already reading run state on a timer.
 * The other three answer with what they set and leave the caller to re-read,
 * because that same timer is about to ask anyway.
 *
 * The database is injected so a test can point the routes at a temporary file
 * instead of the real one.
 */
/**
 * The paused writes being answered right now, by run and capability.
 *
 * A double click is two requests, and both read the same open question before
 * either has settled it — so the row is not enough on its own and this is the
 * thing that actually stops one answer being given twice. Module-level because
 * what is in flight is a property of the process, not of a request or of the
 * database.
 */
const answering = new Set<string>();

export function createUiRoutes(
  resolveDb: () => Db = getDb,
  refreshKnowledge: (db: Db) => Promise<unknown> = async () => {},
) {
  /**
   * Which frame is asking.
   *
   * Optional, because the desktop is the frame the design starts from and a
   * client that says nothing means that one. Named rather than free — asking as
   * something that is not a surface is refused rather than quietly answered as
   * the desktop, so a typo in a client shows up as a 422 here instead of as
   * long sentences on a small screen.
   *
   * `isSurface` still guards the read: the validator and the loader should not
   * have to be trusted to agree about what the two names are.
   */
  const asked = (query: { surface?: string }): Surface => (isSurface(query.surface) ? query.surface : "desktop");
  const surface = t.Object({ surface: t.Optional(t.Union([t.Literal("desktop"), t.Literal("phone")])) });

  return new Elysia({ name: "routes.ui" })
    .use(createCollectionRoutes(resolveDb))
    .use(createScreeningRoutes(resolveDb))
    .get("/api/home", ({ query }) => loadHome(resolveDb(), new Date(), asked(query)), {
      query: surface,
      detail: { summary: "The shell every screen shares: header, rail counts, aside" },
    })
    .get(
      "/api/activity",
      async ({ query, set }) => {
        try {
          return await loadActivity(resolveDb(), {
            before: query.before,
            limit: query.limit,
            filter: query.filter,
          });
        } catch (error) {
          if (error instanceof BadCursorError) {
            set.status = 400;
            return { error: error.message };
          }
          throw error;
        }
      },
      {
        query: t.Object({
          before: t.Optional(t.String()),
          limit: t.Optional(t.Numeric({ minimum: 1, maximum: 200 })),
          filter: t.Optional(t.Union([t.Literal("all"), t.Literal("needs-you"), t.Literal("running")])),
        }),
        detail: { summary: "One page of the Activity feed, newest first, with repeated messages folded" },
      },
    )
    .get(
      "/api/activity/repeat",
      async ({ query, set }) => {
        try {
          return await loadActivityRepeat(resolveDb(), query);
        } catch (error) {
          if (error instanceof BadCursorError) {
            set.status = 400;
            return { error: error.message };
          }
          throw error;
        }
      },
      {
        query: t.Object({
          from: t.String(),
          through: t.String(),
          before: t.Optional(t.String()),
          limit: t.Optional(t.Numeric({ minimum: 1, maximum: 200 })),
        }),
        detail: { summary: "One page of the entries a repeat folded together" },
      },
    )
    .get(
      "/api/activity/:id/tool-calls",
      async ({ params, set }) => {
        const calls = await loadActivityToolCalls(resolveDb(), params.id);
        if (!calls) {
          set.status = 404;
          return { error: `No feed entry ${params.id}` };
        }
        return calls;
      },
      {
        params: t.Object({ id: t.String() }),
        detail: { summary: "The tool calls behind one feed entry, read when its strip is opened" },
      },
    )
    .post(
      "/api/activity/repeat/dismiss",
      async ({ body, set }) => {
        try {
          return { dismissed: await dismissActivityRepeat(resolveDb(), body.from, body.through) };
        } catch (error) {
          if (error instanceof BadCursorError) {
            set.status = 400;
            return { error: error.message };
          }
          throw error;
        }
      },
      {
        body: t.Object({ from: t.String(), through: t.String() }),
        detail: { summary: "Dismiss every entry a repeat folded together" },
      },
    )
    .get("/api/workflows", async ({ query }) => await loadWorkflows(resolveDb(), new Date(), asked(query)), {
      query: surface,
      detail: { summary: "The workflow table: state, cadence, last run and step for each" },
    })
    .get(
      "/api/workflows/:slug",
      async ({ params, query, set }) => {
        const detail = await loadWorkflow(resolveDb(), params.slug, new Date(), asked(query));
        if (!detail) {
          set.status = 404;
          return { error: `No workflow called ${params.slug}` };
        }
        return detail;
      },
      {
        params: t.Object({ slug: t.String() }),
        query: surface,
        detail: { summary: "One workflow: summary, executions, trace and logs" },
      },
    )
    .post(
      "/api/workflows/:slug/run",
      async ({ params, body, set }) => {
        try {
          const started = await requestWorkflowRun(resolveDb(), params.slug, body?.args ?? {});
          set.status = 202;
          // Always queued: the worker starts it, so the screen is never told a
          // run is going before one is.
          return { runId: started.runId, ordinal: started.ordinal, label: `Run ${started.ordinal}`, queued: true };
        } catch (error) {
          // Each refusal is a different thing to say on screen: no such
          // workflow, nothing behind it, you paused it, a run is still going,
          // its skills need approving, or the arguments are wrong. A 502 would
          // collapse them all into "it broke".
          if (error instanceof UnknownWorkflowError) {
            set.status = 404;
            return { error: error.message };
          }
          if (error instanceof NotRunnableError) {
            set.status = 409;
            return { error: error.message };
          }
          if (error instanceof WorkflowArgsError) {
            set.status = 400;
            return { error: error.message };
          }
          set.status = 500;
          return { error: error instanceof Error ? error.message : "Could not start the run" };
        }
      },
      {
        params: t.Object({ slug: t.String() }),
        body: t.Optional(t.Object({ args: t.Optional(t.Record(t.String(), t.Unknown())) })),
        detail: { summary: "Queue a run of one workflow for the worker and answer with the run it opened" },
        response: {
          202: t.Object({ runId: t.String(), ordinal: t.Number(), label: t.String(), queued: t.Boolean() }),
          400: t.Object({ error: t.String() }),
          404: t.Object({ error: t.String() }),
          409: t.Object({ error: t.String() }),
          500: t.Object({ error: t.String() }),
        },
      },
    )
    .post(
      "/api/workflows/:slug/run-at",
      async ({ params, body, set }) => {
        const runAt = new Date(body.at);
        try {
          const waiting = await scheduleOneOffRun(resolveDb(), params.slug, { runAt, args: body.args ?? {}, createdBy: "user" });
          return { id: waiting.id, runAt: waiting.runAt.toISOString() };
        } catch (error) {
          if (error instanceof NoSuchWorkflowError) {
            set.status = 404;
            return { error: error.message };
          }
          // The two things a person can get wrong about a time: it is not one,
          // or it has passed. Anything else is not theirs to fix.
          const badTime = Number.isNaN(runAt.getTime()) || runAt.getTime() <= new Date().getTime();
          set.status = badTime ? 400 : 500;
          return { error: error instanceof Error ? error.message : "Could not schedule the run" };
        }
      },
      {
        params: t.Object({ slug: t.String() }),
        body: t.Object({ at: t.String(), args: t.Optional(t.Record(t.String(), t.Unknown())) }),
        detail: { summary: "Ask for one run of a workflow at a later time; the worker starts it when that time comes" },
        response: {
          200: t.Object({ id: t.String(), runAt: t.String() }),
          400: t.Object({ error: t.String() }),
          404: t.Object({ error: t.String() }),
          500: t.Object({ error: t.String() }),
        },
      },
    )
    .delete(
      "/api/workflows/:slug/run-at/:id",
      async ({ params, set }) => {
        const db = resolveDb();
        // Only a run waiting under this workflow: an id from another one is
        // not this address's to cancel.
        const workflow = await loadWorkflowId(db, params.slug);
        const waiting = workflow != null && (await pendingOneOffRuns(db, workflow)).some((run) => run.id === params.id);
        if (!waiting || !await cancelOneOffRun(db, params.id)) {
          set.status = 404;
          return { error: "No one-off run by that id is waiting for this workflow" };
        }
        return { cancelled: true as const };
      },
      {
        params: t.Object({ slug: t.String(), id: t.String() }),
        detail: { summary: "Call off a one-off run that has not started" },
        response: {
          200: t.Object({ cancelled: t.Literal(true) }),
          404: t.Object({ error: t.String() }),
        },
      },
    )
    .post(
      "/api/workflows/:slug/stop",
      async ({ params, set }) => {
        try {
          return { runId: await stopWorkflow(resolveDb(), params.slug) };
        } catch (error) {
          if (error instanceof UnknownWorkflowError) {
            set.status = 404;
            return { error: error.message };
          }
          if (error instanceof NotRunningError) {
            set.status = 409;
            return { error: `Nothing to stop — ${params.slug} isn't running.` };
          }
          set.status = 500;
          return { error: error instanceof Error ? error.message : "Could not stop the run" };
        }
      },
      {
        params: t.Object({ slug: t.String() }),
        detail: { summary: "Stop the run this workflow has going, and stop recording what it returns" },
        response: {
          200: t.Object({ runId: t.String() }),
          404: t.Object({ error: t.String() }),
          409: t.Object({ error: t.String() }),
          500: t.Object({ error: t.String() }),
        },
      },
    )
    .post(
      "/api/workflows/:slug/continue",
      async ({ params, set }) => {
        try {
          return { runId: await continueWorkflow(resolveDb(), params.slug) };
        } catch (error) {
          if (error instanceof UnknownWorkflowError) {
            set.status = 404;
            return { error: error.message };
          }
          if (error instanceof NotRunningError) {
            set.status = 409;
            return { error: error.message };
          }
          set.status = 500;
          return { error: error instanceof Error ? error.message : "Could not continue the run" };
        }
      },
      {
        params: t.Object({ slug: t.String() }),
        detail: {
          summary:
            "Continue this workflow's stopped run: subagents held at a checkpoint are released and the parent gets a fresh budget of steps",
        },
        response: {
          200: t.Object({ runId: t.String() }),
          404: t.Object({ error: t.String() }),
          409: t.Object({ error: t.String() }),
          500: t.Object({ error: t.String() }),
        },
      },
    )
    .post(
      "/api/workflows/:slug/approve",
      async ({ params, set }) => {
        try {
          const tree = await approveWorkflowTree(resolveDb(), params.slug);
          return { approved: tree.skills.map((skill) => ({ slug: skill.slug, revision: skill.revision })) };
        } catch (error) {
          if (error instanceof NotApprovableError) {
            set.status = 409;
            return { error: error.message };
          }
          set.status = 500;
          return { error: error instanceof Error ? error.message : "Could not approve it" };
        }
      },
      {
        params: t.Object({ slug: t.String() }),
        detail: {
          summary:
            "Approve the workflow's skill tree as it stands: every skill at its current revision. Refused while a capability in the tree has no allow or deny.",
        },
        response: {
          200: t.Object({ approved: t.Array(t.Object({ slug: t.String(), revision: t.Number() })) }),
          409: t.Object({ error: t.String() }),
          500: t.Object({ error: t.String() }),
        },
      },
    )
    .post(
      "/api/workflows/:slug/pause",
      async ({ params, body, set }) => {
        try {
          await setWorkflowPaused(resolveDb(), params.slug, body.paused);
          return { paused: body.paused };
        } catch (error) {
          if (error instanceof NoSuchWorkflowError) {
            set.status = 404;
            return { error: error.message };
          }
          set.status = 500;
          return { error: error instanceof Error ? error.message : "Could not change it" };
        }
      },
      {
        params: t.Object({ slug: t.String() }),
        body: t.Object({ paused: t.Boolean() }),
        detail: { summary: "Pause or resume a workflow, so the schedule and the Run button both honour it" },
        response: {
          200: t.Object({ paused: t.Boolean() }),
          404: t.Object({ error: t.String() }),
          500: t.Object({ error: t.String() }),
        },
      },
    )
    .put(
      "/api/workflows/:slug/instructions",
      async ({ params, body, set }) => {
        try {
          await setWorkflowInstructions(resolveDb(), params.slug, body.text);
          return { text: body.text.trim() || null };
        } catch (error) {
          if (error instanceof NoSuchWorkflowError) {
            set.status = 404;
            return { error: error.message };
          }
          set.status = 500;
          return { error: error instanceof Error ? error.message : "Could not save it" };
        }
      },
      {
        params: t.Object({ slug: t.String() }),
        // Capped where a standing rule stops being one. The column is untyped
        // text; the limit is about what a person will read back later.
        body: t.Object({ text: t.String({ maxLength: 2000 }) }),
        detail: { summary: "Replace the standing instruction, retiring the one it supersedes" },
        response: {
          200: t.Object({ text: t.Union([t.String(), t.Null()]) }),
          404: t.Object({ error: t.String() }),
          500: t.Object({ error: t.String() }),
        },
      },
    )
    .put(
      "/api/workflows/:slug/permissions",
      async ({ params, body, set }) => {
        try {
          const db = resolveDb();
          await grantWorkflowPermission(db, params.slug, {
            capability: body.capability,
            mode: body.mode,
            by: "user",
          });
          return { ok: true };
        } catch (error) {
          if (error instanceof NoSuchWorkflowError) {
            set.status = 404;
            return { error: error.message };
          }
          set.status = 500;
          return { error: error instanceof Error ? error.message : "Could not save permission" };
        }
      },
      {
        params: t.Object({ slug: t.String() }),
        body: t.Object({
          capability: t.String({ minLength: 1 }),
          mode: t.Union([t.Literal("allow"), t.Literal("ask"), t.Literal("deny")]),
        }),
        detail: { summary: "Set or update the permission mode for a workflow capability" },
        response: {
          200: t.Object({ ok: t.Boolean() }),
          404: t.Object({ error: t.String() }),
          500: t.Object({ error: t.String() }),
        },
      },
    )
    .get("/api/reminders", () => loadReminders(resolveDb()), {
      detail: { summary: "Everything I'm holding for you, bucketed by when it is due" },
    })
    .get(
      "/api/reminders/:id",
      async ({ params, set }) => {
        const detail = await loadReminder(resolveDb(), params.id);
        if (!detail) {
          set.status = 404;
          return { error: `No reminder with id ${params.id}` };
        }
        return detail;
      },
      {
        params: t.Object({ id: t.String() }),
        detail: { summary: "One reminder: why I set it, what it came from, and what has happened since" },
      },
    )
    .get("/api/recommendations", () => loadRecommendations(resolveDb()), {
      detail: { summary: "Standing suggestions, shelved by whether you have answered them" },
    })
    .get(
      "/api/recommendations/:id",
      async ({ params, set }) => {
        const detail = await loadRecommendation(resolveDb(), params.id);
        if (!detail) {
          set.status = 404;
          return { error: `No recommendation with id ${params.id}` };
        }
        return detail;
      },
      {
        params: t.Object({ id: t.String() }),
        detail: { summary: "One suggestion: what I noticed, what would change, and what I formed it from" },
      },
    )
    .post(
      "/api/workflows/decisions",
      async ({ body, set }) => {
        const db = resolveDb();
        // One of the three answers to a paused write in a workflow run.
        // Nothing is run here: the answer is written down and the subagents
        // waiting on it are released to the worker, or failed.
        const permission = await readRunPermission(db, body.actionId);
        if (!permission) {
          set.status = 404;
          return { error: `No paused write is waiting on action ${body.actionId}` };
        }
        if (!permission.open) {
          set.status = 409;
          return { error: "That has already been answered. Re-read; the workflow says what was chosen." };
        }
        const claim = `${permission.runId}:${permission.capability}`;
        if (answering.has(claim)) {
          set.status = 409;
          return { error: "That is being answered right now. Re-read in a moment." };
        }
        answering.add(claim);
        try {
          const answered = await answerRunPermission(await workflowCommands(db), db, body.actionId);
          return { ran: permission.choice !== "deny", outcome: answered.outcome };
        } finally {
          answering.delete(claim);
        }
      },
      {
        body: t.Object({
          actionId: t.String({
            minLength: 1,
            description:
              "The id of the button that was pressed. Never a boolean and never the capability: " +
              "the button says which run and which paused write it answers.",
          }),
        }),
        detail: {
          summary:
            "Answer a write a workflow run is paused on: allow it for this run, allow it always, or deny it. " +
            "Nothing runs here; the worker releases the subagents waiting on the answer, or fails them.",
        },
        response: {
          200: t.Object({ ran: t.Boolean(), outcome: t.String() }),
          404: t.Object({ error: t.String() }),
          409: t.Object({ error: t.String() }),
        },
      },
    )
    .post(
      "/api/recommendations/:id/answer",
      async ({ params, body, set }) => {
        try {
          await answerRecommendation(resolveDb(), params.id, body.stance, { by: "user" });
          return { status: body.stance };
        } catch (error) {
          if (error instanceof NoSuchRecommendationError) {
            set.status = 404;
            return { error: error.message };
          }
          // Already answered — by you in another tab, or withdrawn by me while
          // this page was open. A 409 rather than a 500: the request was fine,
          // the question is simply not open any more, and the next read says so.
          if (error instanceof RecommendationSettledError) {
            set.status = 409;
            return { error: error.message };
          }
          set.status = 500;
          return { error: error instanceof Error ? error.message : "Could not write it down" };
        }
      },
      {
        params: t.Object({ id: t.String() }),
        body: t.Object({ stance: t.Union([t.Literal("adopted"), t.Literal("declined")]) }),
        detail: { summary: "Adopt or decline a suggestion, closing the question behind it" },
        response: {
          200: t.Object({ status: t.String() }),
          404: t.Object({ error: t.String() }),
          409: t.Object({ error: t.String() }),
          500: t.Object({ error: t.String() }),
        },
      },
    )
    .get("/api/calendar", ({ query }) => loadCalendar(resolveDb(), new Date(), asked(query)), {
      query: surface,
      detail: { summary: "The week: your commitments, my runs, the reminders due and the slots I am holding" },
    })
    .get(
      "/api/calendar/:id",
      async ({ params, set }) => {
        const detail = await loadCalendarItem(resolveDb(), params.id);
        if (!detail) {
          set.status = 404;
          return { error: `Nothing on the calendar with id ${params.id}` };
        }
        return detail;
      },
      {
        params: t.Object({ id: t.String() }),
        detail: { summary: "One thing on the canvas: why it is there, and the way through to whatever it projects" },
      },
    )
    .get("/api/knowledge", async ({ query }) => {
      const db = resolveDb();
      await refreshKnowledge(db);
      return loadKnowledge(db, new Date(), asked(query));
    }, {
      query: surface,
      detail: { summary: "The OKF store: every memory I hold, grouped by what it is about" },
    })
    .get(
      "/api/knowledge/:id",
      async ({ params, set }) => {
        const db = resolveDb();
        await refreshKnowledge(db);
        const detail = await loadKnowledgeObject(db, params.id);
        if (!detail) {
          set.status = 404;
          return { error: `No memory with id ${params.id}` };
        }
        return detail;
      },
      {
        params: t.Object({ id: t.String() }),
        detail: { summary: "One memory: how it came to be, the facts in it, and what links to it" },
      },
    );
}

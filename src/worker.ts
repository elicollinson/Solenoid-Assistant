import { installHistoryRuntime } from "./writeHistory/runtime";
import { consumeScreenshot } from "./sources/consumer";
import { deliverDueReminder, REMINDER_POLL_MS } from "./pushover/delivery";
import { syncFinance } from "./finance/sync";
import { embedPendingPipeItems } from "./pipes/clustering";
import { pollNextDuePipe } from "./pipes/poller";
import { sweepExpiredPipeItems } from "./pipes/retention";
import { loadRuntimeConfig } from "./core/config";
import { startIngestionWorker } from "./ingestion";
import { createRawSecurityScreener } from "./safety/modelArmor";
import { knowledgeIndex, startEmbeddingWorker } from "./knowledgeSearch/runtime";
import { startEmailEmbeddingWorker } from "./email/embeddings";
// The cron worker: runs what the DATABASE says to run, when it says to.
//
// Runs as its own process (`bun run start:worker`), separate from the HTTP
// server — both are launched together by `bun start` (scripts/start-all.ts).
//
// It used to read `tasks.yaml`, and that was the bug behind "I asked for a
// daily 3am run, the screen agreed, and nothing happened". There were two
// schedulers: `workflow_schedules`, which the Workflows screen drew, the
// calendar laid out and the agent could write — and which nothing executed —
// and this process, reading a file neither the screen nor the agent could see.
// Both halves worked exactly as built and the product did not.
//
// So the row is the schedule now. There is no second list, and a unit of work
// is a workflow whether a person starts it or a rule does.
//
// ## It re-reads
//
// A schedule changed while this is up takes effect within RELOAD_MS without a
// restart, which matters because the agent can change one mid-conversation and
// "you have to restart the worker" is not an answer you can give somebody who
// just asked for a 3am run. The reload is a diff: an unchanged database costs
// one query, and jobs are only torn down when the fingerprint moves.
import { configureLogging } from "./core/logger";
configureLogging({ service: "solenoid-worker" });

import { initTracing, shutdownTracing } from "./core/tracing";
initTracing();

import { Cron } from "croner";
import { eq } from "drizzle-orm";
import { getDb, runMigrations } from "./db";
import * as s from "./db/schema";
import { recordSkippedFiring, releaseAnsweredPauses, supersedeStoppedRun } from "./workflows/v2/runs";
import { flushLogs, log, shutdownLogging, withLogContext } from "./core/logger";
import { installShutdownHandler } from "./core/shutdown";
import { NotRunnableError, WorkflowArgsError, requestWorkflowRun } from "./workflows/runner";
import { cancelOneOffRun } from "./db/mutations/workflows";
import { ensureBuiltinSkills } from "./db/skills";
import { useWorkflowRuntime } from "./workflows/v2/commands";
import { linkCatalogSkills } from "./workflows/v2/link";
import { sweepScreeningEvents } from "./db/queries/screening";
import { retentionDays, sweepExpiredRuns } from "./workflows/v2/retention";
import { createWorkflowRuntime, type WorkflowRuntime } from "./workflows/v2/runtime";
import { inferenceHeld } from "./workflows/inferenceHold";
import {
  dueOneOffRuns,
  noteFiring,
  noteNextRuns,
  noteOneOffFired,
  readSchedules,
  scheduleFingerprint,
  type DueSchedule,
} from "./workflows/schedule";

const scheduler = log.child("scheduler");

/** How often to notice that a schedule changed. */
const RELOAD_MS = 30_000;

const db = getDb();
// The server migrates too; whichever starts first does the work.
await runMigrations(db);
const okfCapture = await installHistoryRuntime();
const stopEmbeddings = startEmbeddingWorker(knowledgeIndex(undefined, () => db),
  state => scheduler.warn(`Knowledge embedding worker: ${state}`));
const stopEmailEmbeddings = startEmailEmbeddingWorker(db, {
  onProblem: state => scheduler.warn(`Email embedding worker: ${state}`),
});
let jobs: Cron[] = [];
let fingerprint = "";

// Workflows whose work is a skill.
//
// The skills they are defined by ship with the code, so they are seeded here:
// additive, never overwriting a row a person has edited, and a workflow already
// linked to a skill is left alone. A workflow skill nobody has edited is brought
// up to the text this build ships. This is the process that runs them, so it is the
// one that must find them there.
const seeded = await ensureBuiltinSkills(db);
const linked = await linkCatalogSkills(db);
if (seeded.added || linked.linked.length) {
  scheduler.info(`Seeded ${seeded.added} built-in skill(s); linked ${linked.linked.length} workflow(s) to their skill`, {
    linked: linked.linked.join(","),
  });
}
if (seeded.refreshed) {
  scheduler.info(`Refreshed ${seeded.refreshed} unedited workflow skill(s) to this build's instructions`);
}

// The one place a workflow's agent sessions are opened: two subagents at a
// time and one parent, whoever asked for the run.
//
// Guarded, because everything else this process does (noting firings as
// queued runs, reminders, the source consumer) must not go down with it: a
// model route that cannot be built leaves workflow runs queued and says so,
// loudly, rather than restarting the worker in a loop.
let workflows: WorkflowRuntime | undefined;
try {
  workflows = await createWorkflowRuntime(db, { execute: true });
  useWorkflowRuntime(db, workflows);
  // Before anything is claimed: what the last process left running is put
  // back, to carry on from its last checkpoint.
  const recovered = await workflows.queue.recover();
  if (recovered.requeued || recovered.failed) {
    scheduler.warn(
      `Took back ${recovered.requeued} workflow run(s) left running by the last worker; ` +
        `${recovered.failed} subagent(s) had made a change and were failed rather than carried on`,
      recovered,
    );
  }
  workflows.queue.startLoop();
} catch (error) {
  workflows = undefined;
  scheduler.error(
    `The workflow queue did not start, so workflow runs will stay queued: ${error instanceof Error ? error.message : String(error)}`,
  );
}

/**
 * Build one croner job from one row.
 *
 * The jitter is applied inside the firing rather than to the rule, because it
 * is a spread and not an offset: several rules landing on 03:00 should not all
 * open a model connection in the same second, and each firing wants its own
 * delay rather than the whole schedule moving.
 */
function schedule(entry: DueSchedule): Cron {
  return new Cron(
    entry.cron,
    {
      name: entry.slug,
      timezone: entry.tz,
      // croner's own guard, which only covers the handler below — the run it
      // queues outlives that. The run row is the real one: a firing that finds
      // a run still going is refused by `requestWorkflowRun`.
      protect: true,
      catch: (err: unknown) =>
        scheduler.error(
          `[${entry.slug}] could not start: ${err instanceof Error ? err.message : String(err)}`,
          { workflow: entry.slug },
        ),
    },
    async (self: Cron) => {
      if (entry.jitterSecs > 0) {
        await Bun.sleep(Math.floor(Math.random() * entry.jitterSecs * 1000));
      }
      // Every line the run logs — at any depth, through any tool — inherits the
      // workflow from here, which is what makes `workflow:message-extraction` a
      // useful thing to type into the Logs tab.
      await withLogContext({ component: "task", workflow: entry.slug }, async () => {
        // The firing is queued for the subagent queue above, which holds for
        // chat and for a lent host on its own. One run at a time: a firing
        // that finds one still going is refused and noted on that run.
        try {
          // A run stopped and waiting on a person does not hold the schedule up.
          const [row] = await db.select().from(s.workflows).where(eq(s.workflows.slug, entry.slug)).limit(1);
          const ended = row && workflows ? await supersedeStoppedRun(workflows, db, row) : undefined;
          if (ended) scheduler.warn(`[${entry.slug}] run ${ended} was stopped; ended it for this firing`, { workflow: entry.slug });
          const queued = await requestWorkflowRun(db, entry.slug, entry.args, { trigger: "schedule" });
          await noteFiring(db, entry.scheduleId, new Date(), self.nextRun());
          scheduler.info(`[${entry.slug}] queued run ${queued.ordinal}`, { workflow: entry.slug, run_id: queued.runId });
        } catch (error) {
          if (!(error instanceof NotRunnableError)) throw error;
          void skippedFiring(entry.slug);
          scheduler.warn(`[${entry.slug}] firing skipped: ${error.message}`, { workflow: entry.slug });
        }
      });
    },
  );
}

/** One-off runs already said to be waiting, so the wait is logged once and not every thirty seconds. */
const waitingOneOffs = new Set<string>();

/**
 * Start the one-off runs whose time has come.
 *
 * Checked on the reload timer, so one starts within half a minute of its time.
 * One that cannot start yet (another run of the workflow is going, say) is
 * left as it is and tried again at the next check: it was asked for once, and
 * skipping it would lose it.
 */
async function fireOneOffRuns(): Promise<void> {
  for (const due of await dueOneOffRuns(db, new Date())) {
    await withLogContext({ component: "task", workflow: due.slug }, async () => {
      try {
        const queued = await requestWorkflowRun(db, due.slug, due.args, { trigger: "schedule" });
        await noteOneOffFired(db, due.id, queued.runId, new Date());
        waitingOneOffs.delete(due.id);
        scheduler.info(`[${due.slug}] queued run ${queued.ordinal}, asked for once at ${due.runAt.toISOString()}`, {
          workflow: due.slug,
          run_id: queued.runId,
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (error instanceof WorkflowArgsError) {
          // Its arguments no longer fit the skill, and no later try will make them fit.
          await cancelOneOffRun(db, due.id);
          scheduler.error(`[${due.slug}] the run asked for at ${due.runAt.toISOString()} was called off: ${message}`, { workflow: due.slug });
          return;
        }
        if (waitingOneOffs.has(due.id)) return;
        waitingOneOffs.add(due.id);
        const say = error instanceof NotRunnableError ? scheduler.warn : scheduler.error;
        say.call(scheduler, `[${due.slug}] the run asked for at ${due.runAt.toISOString()} is waiting: ${message}`, { workflow: due.slug });
      }
    });
  }
}

/** Note a skipped firing on the run that was in its way, so the skip is on the record. */
async function skippedFiring(slug: string): Promise<void> {
  const [workflow] = await db.select().from(s.workflows).where(eq(s.workflows.slug, slug)).limit(1);
  if (workflow) await recordSkippedFiring(db, workflow);
}

/** Tear down what is running and build what the database now says. */
async function reload(first: boolean): Promise<void> {
  const reading = await readSchedules(db);
  const next = scheduleFingerprint(reading);
  if (!first && next === fingerprint) return;
  fingerprint = next;

  for (const job of jobs) job.stop();
  jobs = reading.due.map(schedule);

  scheduler.info(
    `${first ? "Worker scheduling" : "Schedule changed —"} ${jobs.length} workflow(s) from the database`,
    { scheduled: jobs.length, unusable: reading.unusable.length },
  );
  for (const job of jobs) {
    scheduler.info(`  ${job.name}: next run ${job.nextRun()?.toISOString() ?? "never"}`, {
      workflow: job.name ?? "unnamed",
      next_run: job.nextRun()?.toISOString() ?? "never",
    });
  }
  // Said out loud, every time. A schedule that exists and cannot run is the
  // exact failure this file was rewritten to end, and it must never again be
  // possible for one to sit in the database saying "Daily, 03:00" while
  // nothing anywhere reports that it will not happen.
  for (const { slug, reason } of reading.unusable) {
    scheduler.warn(`  ${slug}: scheduled but will not run — ${reason}`, { workflow: slug });
  }

  // The home screen's "NEXT UP" reads `nextRunAt`, and this process is the only
  // one that can know it.
  //
  // Both halves are written. The rules that WILL fire get their real next time;
  // the ones that cannot are cleared to null, because a schedule that will
  // never run must not sit in "NEXT UP" promising a time — and five of them
  // were, with times in the past, left over from the seed.
  await noteNextRuns(
    db,
    new Map([
      ...reading.due.map((entry, index): [string, Date | null] => [
        entry.scheduleId,
        jobs[index]?.nextRun() ?? null,
      ]),
      ...reading.unusable.map((entry): [string, Date | null] => [entry.scheduleId, null]),
    ]),
  );
}

await reload(true);
const oneOffFailed = (error: unknown) =>
  scheduler.error(`could not start a one-off run: ${error instanceof Error ? error.message : String(error)}`);
void fireOneOffRuns().catch(oneOffFailed);
const poll = setInterval(() => {
  try {
    void okfCapture.files.maintain().catch(() => scheduler.warn("OKF recovery needs attention; current memories preserved"));
    void reload(false).catch((error: unknown) => scheduler.error(`could not re-read schedules: ${error instanceof Error ? error.message : String(error)}`));
    void fireOneOffRuns().catch(oneOffFailed);
    if (workflows) {
      void releaseAnsweredPauses(workflows, db).catch((error: unknown) =>
        scheduler.error(`could not release answered subagents: ${error instanceof Error ? error.message : String(error)}`));
    }
  } catch (error) {
    // A bad read must not kill the worker: the jobs already built keep firing,
    // and the next tick tries again.
    scheduler.error(`could not re-read schedules: ${error instanceof Error ? error.message : String(error)}`);
  }
}, RELOAD_MS);

installShutdownHandler(async () => {
  // First: turns in flight save where they got to, and the next worker carries them on.
  await workflows?.close();
  await ingestionWorker.stop();
  clearInterval(retentionTimer);
  await stopEmailEmbeddings();
  await stopEmbeddings();
  clearInterval(poll);
  clearInterval(sourceTimer);
  clearInterval(reminderTimer);
  reminderAbort.abort();
  await reminderInFlight;
  clearInterval(financeTimer);
  financeAbort.abort();
  await financeInFlight;
  clearInterval(pipeTimer);
  pipeAbort.abort();
  await pipeInFlight;
  for (const job of jobs) job.stop();
  await shutdownTracing();
  await flushLogs();
  await shutdownLogging();
});

// What finished workflow runs left behind expires thirty days after they came
// to rest (./workflows/v2/retention.ts). Once at start and then daily.
async function sweep(): Promise<void> {
  try {
    const cleared = await sweepExpiredRuns(db);
    if (cleared) scheduler.info(`Cleared what ${cleared} finished workflow run(s) left behind`, { cleared });
    // Screening records age out on the same clock.
    const screened = await sweepScreeningEvents(db, new Date(), retentionDays());
    if (screened) scheduler.info(`Cleared ${screened} screening record(s) past retention`, { screened });
    const expiredPipes = await sweepExpiredPipeItems(db);
    if (expiredPipes) scheduler.info(`Cleared ${expiredPipes} expired ingestion pipe item(s)`, { expiredPipes });
  } catch (error) {
    scheduler.warn(`could not clear expired workflow runs: ${error instanceof Error ? error.message : String(error)}`);
  }
}
void sweep();
const retentionTimer = setInterval(sweep, 24 * 3600_000);
retentionTimer.unref();

// Background ingestion & prompt-injection scanning queue.
//
// Screens staged incoming items (iMessage, Email, and future sources) while
// chat, workflows, and external inference holds are idle, promoting clean items
// to internal stores and routing flagged items to the Screening page.
const ingestionWorker = startIngestionWorker(db, {
  screener: createRawSecurityScreener(loadRuntimeConfig()),
});

// Source classification is independent of user workflow schedules.
let sourceBusy = false;
const sourceTimer = setInterval(async () => {
  // A backlog consumer: it waits out a hold and picks up where it was.
  if (process.env.SOURCE_CONSUMER_ENABLED !== "true" || sourceBusy || await inferenceHeld(db)) return;
  sourceBusy = true;
  try { await consumeScreenshot(db); } catch { scheduler.warn("Source consumer unavailable; will retry"); } finally { sourceBusy = false; }
}, 15_000);
sourceTimer.unref();

// Dated reminders are individual schedules, independent of workflow cron rules.
// PUSHOVER_REMINDERS_ENABLED is the standing authorization for due-time sends.
const reminderAbort = new AbortController();
let reminderInFlight: Promise<unknown> | undefined;
function tickReminders() {
  if (reminderInFlight || reminderAbort.signal.aborted) return;
  reminderInFlight = deliverDueReminder(db, { signal: reminderAbort.signal })
    .then(result => {
      if (result) scheduler.info("Reminder push submission settled", { delivery_id: result.id, outcome: result.status, code: result.code });
    })
    .catch(() => scheduler.warn("Reminder push processing interrupted; internal reminders remain available"))
    .finally(() => { reminderInFlight = undefined; });
}
const reminderTimer = setInterval(tickReminders, REMINDER_POLL_MS);
reminderTimer.unref();
tickReminders();

// The money snapshot. SimpleFin's bridge expects 24 requests a day or fewer
// and refreshes from the institutions about daily, so the sync spends a few
// of them every six hours and every chat read is a local query that costs
// nothing. Unconfigured deployments skip quietly: SimpleFin has no public
// endpoint to fall back to, and the finance tools read an empty snapshot.
const financeAbort = new AbortController();
let financeInFlight: Promise<unknown> | undefined;
function tickFinance() {
  if (financeInFlight || financeAbort.signal.aborted) return;
  const { simplefin } = loadRuntimeConfig();
  if (!simplefin.baseUrl || !simplefin.token) return;
  financeInFlight = syncFinance(db, { signal: financeAbort.signal })
    .then(result => {
      if (result.status === "ok") scheduler.info("SimpleFin snapshot synced", { accounts: result.accounts, transactions: result.transactions });
      else scheduler.warn(`SimpleFin sync failed: ${result.message}`);
    })
    .catch(() => scheduler.warn("SimpleFin sync interrupted; the last snapshot stands"))
    .finally(() => { financeInFlight = undefined; });
}
const financeTimer = setInterval(tickFinance, 6 * 3600_000);
financeTimer.unref();
tickFinance();

// DB-configured external ingestion pipes (RSS/Atom, JSON APIs, standing search).
// Polling uses zero LLM slots, so it runs even during an inference hold;
// optional embedding of committed clean items waits until Studio inference is unheld.
const PIPE_POLL_MS = 60_000;
const pipeAbort = new AbortController();
let pipeInFlight: Promise<unknown> | undefined;
function tickPipes() {
  if (pipeInFlight || pipeAbort.signal.aborted) return;
  if (!loadRuntimeConfig().pipes.pollerEnabled) return;
  pipeInFlight = (async () => {
    for (let i = 0; i < 5 && !pipeAbort.signal.aborted; i++) {
      const outcome = await pollNextDuePipe(db, { signal: pipeAbort.signal });
      if (!outcome) break;
      if (outcome.status === "ok" && outcome.enqueued > 0) {
        scheduler.info(`Pipe "${outcome.slug}" enqueued ${outcome.enqueued} item(s)`, {
          pipe: outcome.slug,
          kind: outcome.kind,
          fetched: outcome.fetched,
          enqueued: outcome.enqueued,
        });
      }
    }
    if (!pipeAbort.signal.aborted && !(await inferenceHeld(db))) {
      await embedPendingPipeItems(db, { limit: 15 });
    }
  })()
    .catch(() => scheduler.warn("Ingestion pipe polling tick interrupted; will retry"))
    .finally(() => { pipeInFlight = undefined; });
}
const pipeTimer = setInterval(tickPipes, PIPE_POLL_MS);
pipeTimer.unref();
tickPipes();

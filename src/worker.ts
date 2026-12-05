import { installHistoryRuntime } from "./writeHistory/runtime";
import { consumeScreenshot } from "./sources/consumer";
import { deliverDueReminder, REMINDER_POLL_MS } from "./pushover/delivery";
import { knowledgeIndex, startEmbeddingWorker } from "./knowledgeSearch/runtime";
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
import { getDb } from "./db";
import * as s from "./db/schema";
import { recordSkippedFiring, supersedeStoppedRun } from "./workflows/v2/runs";
import { flushLogs, log, shutdownLogging, withLogContext } from "./core/logger";
import { installShutdownHandler } from "./core/shutdown";
import { NotRunnableError, hasRunInFlight, isSkillRun, nextQueuedRun, queueWorkflowRun, requestIfSkillRun, startQueuedRun, startWorkflowRun } from "./workflows/runner";
import { ensureBuiltinSkills } from "./db/skills";
import { useWorkflowRuntime } from "./workflows/v2/commands";
import { linkCatalogSkills } from "./workflows/v2/link";
import { sweepScreeningEvents } from "./db/queries/screening";
import { retentionDays, sweepExpiredRuns } from "./workflows/v2/retention";
import { createWorkflowRuntime, type WorkflowRuntime } from "./workflows/v2/runtime";
import { inferenceHeld, inferenceStatus } from "./workflows/inferenceHold";
import {
  noteFiring,
  noteNextRuns,
  readSchedules,
  scheduleFingerprint,
  type DueSchedule,
} from "./workflows/schedule";

const scheduler = log.child("scheduler");

/** How often to notice that a schedule changed. */
const RELOAD_MS = 30_000;
/** How soon queued work starts once an inference hold lifts. */
const DRAIN_MS = 5_000;

const db = getDb();
const okfCapture = installHistoryRuntime();
const stopEmbeddings = startEmbeddingWorker(knowledgeIndex(undefined, () => db),
  state => scheduler.warn(`Knowledge embedding worker: ${state}`));
let jobs: Cron[] = [];
let fingerprint = "";

// Workflows whose work is a skill.
//
// The skills they are defined by ship with the code, so they are seeded here:
// additive, never overwriting a row a person has edited, and a workflow already
// linked to a skill is left alone. A workflow skill nobody has edited is brought
// up to the text this build ships. This is the process that runs them, so it is the
// one that must find them there.
const seeded = ensureBuiltinSkills(db);
const linked = linkCatalogSkills(db);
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
// Guarded, because everything else this process does (schedules for the
// workflows still run by code, reminders, the source consumer) must not go
// down with it: a model route that cannot be built leaves skill-run workflows
// queued and says so, loudly, rather than restarting the worker in a loop.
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
    `The workflow queue did not start, so skill-run workflows will stay queued: ${error instanceof Error ? error.message : String(error)}`,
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
      // starts outlives that. `hasRunInFlight` is the real one.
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
        // A workflow whose work is a skill is queued for the subagent queue
        // above, which holds for chat and for a lent host on its own. One run
        // at a time: a firing that finds one still going is refused and noted
        // on that run.
        if (isSkillRun(db, entry.slug)) {
          try {
            // A run stopped and waiting on a person does not hold the schedule up.
            const [row] = db.select().from(s.workflows).where(eq(s.workflows.slug, entry.slug)).limit(1).all();
            const ended = row && workflows ? await supersedeStoppedRun(workflows, db, row) : undefined;
            if (ended) scheduler.warn(`[${entry.slug}] run ${ended} was stopped; ended it for this firing`, { workflow: entry.slug });
            const queued = requestIfSkillRun(db, entry.slug, entry.args, { trigger: "schedule" });
            noteFiring(db, entry.scheduleId, new Date(), self.nextRun());
            scheduler.info(`[${entry.slug}] queued run ${queued?.ordinal}`, { workflow: entry.slug, run_id: queued?.runId });
          } catch (error) {
            if (!(error instanceof NotRunnableError)) throw error;
            skippedFiring(entry.slug);
            scheduler.warn(`[${entry.slug}] firing skipped: ${error.message}`, { workflow: entry.slug });
          }
          return;
        }
        // The inference host is lent out (see inferenceHold.ts). The firing is
        // kept, not skipped: it waits in the queue and runs when the hold lifts.
        if (inferenceHeld(db)) {
          const queued = queueWorkflowRun(db, entry.slug, entry.args, { trigger: "schedule" });
          noteFiring(db, entry.scheduleId, new Date(), self.nextRun());
          scheduler.info(
            queued.coalesced
              ? `[${entry.slug}] inference on hold; run ${queued.ordinal} is already queued with these arguments`
              : `[${entry.slug}] inference on hold; queued run ${queued.ordinal}`,
            { workflow: entry.slug, run_id: queued.runId },
          );
          return;
        }
        // The run row is the guard, not the handler. `startWorkflowRun` opens
        // a row and returns; the work continues under its own span, so croner
        // sees this firing finish in milliseconds and would happily start
        // another on top of a job still going.
        if (hasRunInFlight(db, entry.slug)) {
          scheduler.warn(`[${entry.slug}] previous run still going, skipping this firing`, {
            workflow: entry.slug,
          });
          return;
        }
        const started = new Date();
        const run = startWorkflowRun(db, entry.slug, entry.args, { trigger: "schedule" });
        noteFiring(db, entry.scheduleId, started, self.nextRun());
        scheduler.info(`[${entry.slug}] started run ${run.ordinal}`, {
          workflow: entry.slug,
          run_id: run.runId,
        });
      });
    },
  );
}

/** Note a skipped firing on the run that was in its way, so the skip is on the record. */
function skippedFiring(slug: string): void {
  const [workflow] = db.select().from(s.workflows).where(eq(s.workflows.slug, slug)).limit(1).all();
  if (workflow) recordSkippedFiring(db, workflow);
}

/** Tear down what is running and build what the database now says. */
function reload(first: boolean): void {
  const reading = readSchedules(db);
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
  noteNextRuns(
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

reload(true);
const poll = setInterval(() => {
  try {
    void okfCapture.files.maintain().catch(() => scheduler.warn("OKF recovery needs attention; current memories preserved"));
    reload(false);
  } catch (error) {
    // A bad read must not kill the worker: the jobs already built keep firing,
    // and the next tick tries again.
    scheduler.error(`could not re-read schedules: ${error instanceof Error ? error.message : String(error)}`);
  }
}, RELOAD_MS);

installShutdownHandler(async () => {
  // First: turns in flight save where they got to, and the next worker carries them on.
  await workflows?.close();
  clearInterval(retentionTimer);
  await stopEmbeddings();
  clearInterval(poll);
  clearInterval(drainTimer);
  clearInterval(sourceTimer);
  clearInterval(reminderTimer);
  reminderAbort.abort();
  await reminderInFlight;
  for (const job of jobs) job.stop();
  await shutdownTracing();
  await flushLogs();
  await shutdownLogging();
});

// Queued runs, oldest first and one at a time, once no hold is live. One at a
// time because the queue is everything that piled up during an eval, and
// releasing all of it at once onto a host that just came back is its own load
// spike.
let draining = false;
let wasHeld = false;
async function drainQueue(): Promise<void> {
  if (draining) return;
  const held = inferenceHeld(db);
  if (held !== wasHeld) {
    const status = inferenceStatus(db);
    scheduler.info(
      held
        ? `Inference on hold (${status.holds.map((hold) => hold.holder).join(", ")}); scheduled runs will queue`
        : `Inference hold lifted; ${status.queued} queued run(s) to go`,
      { queued: status.queued },
    );
    wasHeld = held;
  }
  if (held) return;
  draining = true;
  try {
    for (let runId = nextQueuedRun(db); runId && !inferenceHeld(db); runId = nextQueuedRun(db)) {
      const started = startQueuedRun(db, runId);
      if (started) await started.settled;
    }
  } finally {
    draining = false;
  }
}
const drainTimer = setInterval(() => {
  void drainQueue().catch((error: unknown) =>
    scheduler.error(`could not drain the run queue: ${error instanceof Error ? error.message : String(error)}`));
}, DRAIN_MS);
drainTimer.unref();

// What finished workflow runs left behind expires thirty days after they came
// to rest (./workflows/v2/retention.ts). Once at start and then daily.
function sweep(): void {
  try {
    const cleared = sweepExpiredRuns(db);
    if (cleared) scheduler.info(`Cleared what ${cleared} finished workflow run(s) left behind`, { cleared });
    // Screening records age out on the same clock.
    const screened = sweepScreeningEvents(db, new Date(), retentionDays());
    if (screened) scheduler.info(`Cleared ${screened} screening record(s) past retention`, { screened });
  } catch (error) {
    scheduler.warn(`could not clear expired workflow runs: ${error instanceof Error ? error.message : String(error)}`);
  }
}
sweep();
const retentionTimer = setInterval(sweep, 24 * 3600_000);
retentionTimer.unref();

// Source classification is independent of user workflow schedules.
let sourceBusy = false;
const sourceTimer = setInterval(async () => {
  // A backlog consumer, so a hold needs no queue here: it picks up where it was.
  if (process.env.SOURCE_CONSUMER_ENABLED !== "true" || sourceBusy || inferenceHeld(db)) return;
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

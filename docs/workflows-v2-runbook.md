# Workflows v2 runbook: testing failure and recovery

How to make each failure happen on purpose, what you should see when it does,
and how the run recovers. It covers the first workflow on the new runtime,
screenshot ingestion. The design is in [workflows-v2-design.md](workflows-v2-design.md).

Every mode below was run with this rig against the real server and worker
processes before this was written, and the expected results are what those
runs showed. One table says where that is not so. The automated tests cover
the same ground with a scripted model; the last section lists them.

> **Starting this branch on a real database deletes every chat in it.**
> Migration `0018` removes all chat sessions, their checkpoints and their
> conversations the first time the server or worker starts; a workflow run's
> transcript is kept. The drill rig below uses its own database under
> `data/drill`, so drilling is safe. Before pointing this at `data/solenoid.db`
> or deploying it, take a copy if anything in the chats matters.

## The drill rig

`scripts/workflow-drill.ts` gives you a throwaway database, stand-in
screenshots and a stand-in model server that plays both skills. Nothing in a
drill reaches a real model, the Photos library, Tavily, Phoenix or your phone.

```sh
bun install
bun run scripts/workflow-drill.ts setup 6     # a fresh database with 6 screenshots
```

`setup` prints an `export` line. Paste it into every terminal you use, then:

| Terminal | Command | What it is |
|---|---|---|
| 1 | `bun run scripts/workflow-drill.ts model` | The stand-in model. Prints one line per model call. |
| 2 | `bun start` | The real server and worker, pointed at the drill. |
| 3 | drill commands, below | Where you cause things. |

Open the app at `http://localhost:3000`, go to Workflows, and open
**Screenshot ingestion**. The page re-reads itself while a run is going.

Three things to know before you start:

- **Build the web app first.** Port 3000 serves `web/dist`, which is not
  rebuilt by `bun start`: run `bun run build:web` after checking out this
  branch, or the Workflows screen is an older one that does not re-read itself.
  (Vite on port 5173 serves the source as it is.)

- **`setup` wipes the drill database.** Stop `bun start` first, run `setup`,
  then start it again. A server left running keeps writing to the deleted file.
- **Each drill uses up its screenshots.** A saved screenshot is skipped by the
  next run, so run `setup` again between drills that need something to do.

### Drill commands

| Command | What it does |
|---|---|
| `set ok` | Both skills behave. |
| `set slow` | Each subagent model call, and each chat reply, takes 20 seconds, so you have time to act on a run in flight. |
| `set down` | Every model call answers 503. |
| `set nonsense` | Each subagent answers with an outcome its skill does not allow. |
| `set lazy-parent` | The parent fetches over and over and never queues. |
| `status` | The latest run and each subagent's state, straight from the database. |
| `revoke` | Retires the workflow's `collections.write` rule, so a save has no answer. |
| `edit-skill` | Edits the subagent's skill, which bumps its revision. |
| `skill-off`, `skill-on` | Switches the subagent's skill off or on. |
| `drop <uuid>` | Removes one screenshot from the source store, for example `drop drill-003`. |

All are run as `bun run scripts/workflow-drill.ts <command>`. A mode change
takes effect at the next model call.

## What a healthy run looks like

Press **Run**, leave both dates blank, and confirm.

| Where | What you should see |
|---|---|
| Summary | The badge goes `queued`, then `running`. A meter fills as subagents finish, with a counts line under it such as `done 2 · running 2 · queued 2`. |
| Summary, at the end | The badge is `done`. "What changed" reads `ingest-screenshot: done 6.` and `ingest-screenshot outcome: saved 6.` |
| Trace | `screenshot-ingestion`, then `batch 1 · ingest-screenshot`, then one folded line `6 × ingest-screenshot  saved`. Under it, "What its subagents were given" lists the first references. Open one to see the image. |
| Logs | `Run 1 queued by you`, the parent's turn starting, `asleep until they finish`, `queued to hear the summary`, `Run 1 finished with 6 subagents`. |
| Terminal 1 | Subagent calls arrive two at a time, never three. |
| Collections | Six new films named `Drill film drill-00N`. |

Press **Run** again. The second run finds nothing new, queues no subagents and
finishes with "Nothing new in the window."

## Failure and recovery modes

Each mode says how to cause it, what you should see, and how it recovers.
"Status" means `bun run scripts/workflow-drill.ts status`.

### 1. A save with no permission answer pauses the subagents

| | |
|---|---|
| **Cause** | `set slow`, press **Run**, then within 20 seconds run `revoke`, then `set ok`. |
| **See** | Status shows every subagent `paused` with `paused on collections.write`. The badge is `needs you`. One panel reads "Screenshot ingestion wants to write to Collections: N waiting" with three buttons. Collections is unchanged. |
| **Recover** | **Allow for this run**: every paused subagent carries on from its checkpoint and saves. The run finishes `done`. Terminal 1 shows one more call per subagent (the answer), not a repeat of the save. |

Run the drill three times to try each button. The first was drilled by hand;
the other two are covered by `routes.test.ts` and were not.

| Button | Expected |
|---|---|
| Allow for this run | Subagents resume. The workflow's own rule stays unanswered, so the next run is refused until you set it. |
| Always allow for this workflow | Subagents resume, and "Default tool permissions" shows Collections as pre-approved. |
| Don't allow | Each waiting subagent fails with `not approved`. Nothing is saved. The parent is woken and retries them once; the retries are refused the save at once, without asking again, and answer `rejected`. The run finishes `done`. |

A second press of an answered button, for example from another tab, is refused
with "That has already been answered."

### 2. A pause nobody answers fails after the timeout

| | |
|---|---|
| **Cause** | Add `WORKFLOW_PAUSE_MINUTES=2` to the environment and restart `bun start`. Cause a pause as in mode 1, then wait. |
| **See** | After two minutes status shows each subagent `failed` with `not approved: nobody answered within 2 minutes`. The panel is gone. No answer counts as a no for the rest of the run: the parent's one retry is refused the save at once, without a second question, and those subagents answer `rejected`. The run finishes `done`. |
| **Recover** | Set the permission under "Default tool permissions" (that answers it; there is no separate approve), then run again. The screenshots are picked up because they were never saved. |

Without the variable the wait is one hour.

### 3. The model server goes away

| | |
|---|---|
| **Cause** | `set down`, then press **Run**. |
| **See** | The run stays `running`. Status shows the parent going back to `queued` with the server's error and `attempts 0`. The worker log has `[queue] model server unavailable; backing off`. Terminal 1 shows no successful calls. |
| **Recover** | `set ok`. Within the backoff (5 seconds at first, doubling to 5 minutes) one run is tried. When it succeeds the rest follow, and the run finishes `done`. No attempt was counted against anything. |

Try it mid-run too: `set slow`, **Run**, wait for two subagents to start, then
`set down`. The subagents in flight fail over to `queued` and resume from their
checkpoints after `set ok`.

### 4. The worker is killed

| | |
|---|---|
| **Cause** | `set slow`, press **Run**, wait until status shows two subagents `running`, then kill the worker hard: `pkill -9 -f src/worker.ts`. |
| **See** | Status still shows the two as `running`. Nothing is moving. |
| **Recover** | `set ok`, then `bun start` again: `bun start` brings the whole stack down when the worker dies, so it restarts the server too. Its log says `Took back 2 workflow run(s) left running by the last worker`. Both carry on, the queued ones follow, and the run finishes `done` with every attempt at 0 and no duplicate in Collections. |

### 5. The worker is killed after a subagent has saved

This is the case that could write twice, so check the count.

| | |
|---|---|
| **Cause** | `set slow`, press **Run**. Watch terminal 1. About 20 seconds in, the first two subagents log `step 0 -> collections_save_screenshot`: they save at that moment and then spend 20 seconds in their second call. Kill the worker inside that window: `pkill -9 -f src/worker.ts`. Status should show the two still `running` and "Saved to Collections: 2". |
| **See** | After `set ok` and `bun start`, the log says `Took back … ; 2 subagent(s) had made a change and were failed rather than carried on`. Status shows those two `failed` with "The worker restarted after this run had made a change." |
| **Recover** | The parent is woken, sees a failed list and queues it once more. The retried subagents ask for the same save and get the kept result back. Collections holds each screenshot exactly once. |

### 6. The worker is stopped cleanly

| | |
|---|---|
| **Cause** | `set slow`, press **Run**, then stop `bun start` with Ctrl-C while subagents are running. |
| **See** | Turns in flight save where they got to before the process exits. |
| **Recover** | `set ok` and `bun start`. The log says runs were taken back and none were failed, even for a subagent that had already saved: a clean stop leaves a checkpoint to carry on from. |

This is what a deploy does to a run in flight.

### 7. A subagent's answer does not fit its skill

| | |
|---|---|
| **Cause** | `set nonsense`, then press **Run**. |
| **See** | Each subagent is asked three times (the answer and two repairs), then fails with "The result failed its schema 3 times". Status shows `attempts 1`. The parent retries the failed list once; those fail too and show `attempts 2`. The run finishes `done` with the failures counted. |
| **Recover** | `set ok` and run again: the same screenshots succeed. |

Leave it on `nonsense` for a third run and each item reaches `attempts 3` and
state `dead`. A dead item is skipped by later runs, and the parent is told why,
until the skill changes. Run `edit-skill`, approve the workflow again, and the
next run takes those items up with attempts back at 0.

### 8. The parent runs out of steps

| | |
|---|---|
| **Cause** | `set lazy-parent`, then press **Run**. |
| **See** | The badge is `needs you`. A panel reads "This run stopped: it ran out of steps before finishing." with **Continue** and **Kill run**. **Continue** also appears beside Run. |
| **Recover** | `set ok`, then **Continue**. The parent gets a fresh budget and a message saying where things stand, and the run finishes. The stand-in parent has nothing more to say after being continued, so in a drill the run ends without queueing anything. |

If subagents were running when the parent stopped, they stop at their next step
and show `stopped`, and queued ones stay `queued` without being claimed.
**Continue** releases both.

### 9. Kill run

| | |
|---|---|
| **Cause** | `set slow`, press **Run**, then press **Kill run** while subagents are running. |
| **See** | The badge is `stopped`. Status shows the parent and every unfinished subagent `cancelled`. Subagents that had already finished stay `done` and what they saved stays saved. Within two seconds the worker abandons the calls it had in flight. |
| **Recover** | Nothing to recover. Run again and the unsaved screenshots are picked up. |

Kill run also works on a run that is paused on a question or stopped. An open
question is closed as "The run was cancelled before this was answered."

### 10. A skill is edited while its subagents are queued

| | |
|---|---|
| **Cause** | `setup 6`, `set slow`, press **Run**, then run `edit-skill` while the first two subagents are running. Then `set ok`. |
| **See** | The two in flight finish and save. The four still queued fail with `skill changed` and `attempts 0`. The parent's retry is refused: an edited skill is not queued under the old approval. The run finishes `done` with `done 2 · failed 4`. On Summary a panel reads "These skills need your approval before it runs." and the edited skill carries a `changed` badge. **Run** is refused with the reason. |
| **Recover** | Press **Approve these skills**, then **Run**. The four that failed are picked up. |

### 11. A skill is switched off

| | |
|---|---|
| **Cause** | As mode 10, with `skill-off` in place of `edit-skill`. |
| **See** | Queued subagents are `cancelled` with "the skill "ingest-screenshot" is switched off". The run finishes. The next **Run** is refused: "the skill ingest-screenshot is switched off". |
| **Recover** | `skill-on`, then run again. |

### 12. A screenshot disappears before its subagent starts

| | |
|---|---|
| **Cause** | `set slow`, press **Run**, then `drop drill-006` while the first two subagents are running. Then `set ok`. |
| **See** | That subagent fails with "photo:drill-006 is not in the collected screenshots any more". Terminal 1 shows no model call for it: it failed before any model time was spent. |
| **Recover** | None needed. The rest of the run is unaffected. |

### 13. A second run while one is going

| | |
|---|---|
| **Cause** | `set slow`, press **Run**, then call the API a second time: `curl -XPOST localhost:3000/api/workflows/screenshot-ingestion/run -H 'content-type: application/json' -d '{}'`. The screen greys **Run** out while a run is going. |
| **See** | The second is refused: "Run 1 is still going, and it runs one at a time". A scheduled firing in the same position is skipped and noted in the run's log. |

### 14. Chat goes first

| | |
|---|---|
| **Cause** | `set slow`, send any message in Chat, then press **Run** straight away. |
| **See** | The run stays `queued` for as long as the chat reply takes, about 20 seconds in `slow` mode, and starts when the reply arrives. Sent while a run is going, a chat message holds the next claims the same way: subagents in flight carry on to the end of their turn and queued ones are not claimed until the reply arrives. |

## Log monitoring

Service log monitoring runs as one agent holding the `logscan` tools. It
queues no subagents. The drill rig's stand-in model does not play this skill,
so these are checked by `src/workflows/v2/logMonitoring.test.ts` and by a dry
run against the real model: press **Run** with **Dry run** set, which drafts
incidents and changes nothing.

| What happens | What you should see | How it recovers |
|---|---|---|
| A clean scan | Done. One issue filed or linked per incident. The next scan starts where this one ended, less the overlap. | Nothing to recover. |
| The agent ends without `logs_finish_scan` | Done, but its account does not say the scan was finished. The scan window has not moved. | The next run takes the scan over and covers the same window. |
| `logs_finish_scan` is refused | A tool error naming what is missing: an unreviewed pattern, or an incident with no issue. | The agent fixes it and calls again in the same run. |
| A read or write fails mid-scan | The scan cannot be finished in this run, whatever the agent classifies. The window has not moved. | The next run covers the window again. An issue that was created is linked, not created twice. |
| The worker restarts mid-scan | The run carries on. The window is collected again and the same patterns come back under the same ids. | Nothing to do. |
| A tool result is flagged by screening | The run stops and reads **Needs you**, with a link to the Screening page for that run. The window has not moved. | Read what was flagged. If it is safe, **Release this text** on the Screening page and the next run reads it. If it is not, **Skip this scan window** moves the scan on without those logs being reviewed. Left alone, the next run tries the same window and stops again. |
| The screener cannot answer | The same stop, and the Screening page lists it as "Screener could not answer" with the error. | The next scheduled run tries again. |
| A scheduled firing finds the last run stopped | The stopped run is ended with a log line saying so, and the new one starts. | Nothing to do. A run that is going, or paused on a question, is not ended. |

Stopping on a flagged result is the skill's `onFlaggedOutput` setting
(`stop`). Set to `withhold`, the flagged result is kept from the model and
the run carries on, as screenshot ingestion does.

## iMessage extraction and memory reflection

Both run as a parent that fetches a list and queues one subagent per item,
like screenshot ingestion, and both are checked by tests
(`src/workflows/v2/messageExtraction.test.ts`,
`src/workflows/v2/memoryReflection.test.ts`). Neither has been run against the
real model yet; start with a narrow window.

| Workflow | What you should see | Notes |
|---|---|---|
| iMessage extraction | One `extract-conversation` subagent per conversation (or per fifty messages of a long one), then one `digest-conversations` subagent per twenty answers. The digest's answer on the run holds the action items and summaries. | Subagents are private: no trace spans. A failed subagent is not retried. Memory writes appear in Things I know with an "iMessage conversation with …" source. |
| Memory reflection | Up to five `reflect-memories` subagents, each ending `saved` or `kept_separate`. A saved one adds an overview under `overviews/` and a link in each source. | A save is refused if any quote is not verbatim from its source. Each run starts where the last one stopped. |

## The Screening page

**Screening**, under Automation, lists every time prompt-injection screening
withheld something, stopped a run on it, flagged the operator's own text, or
could not reach a verdict. Text that was allowed is not listed. Each row has
the verdict, score and filters, the run or chat it happened in, the tool call
when it was a tool's output, and the screened text on request. It is
read-only, rows age out with `WORKFLOW_RETENTION_DAYS`, and nothing on it is
shown to a model.

## Checkpoints

The checkpoint change is separate from workflows and affects chat. Check it
with the real app, not the drill. To try it without touching your own
database, run it on a copy with its schedules off:

```sh
sqlite3 -readonly data/solenoid.db ".backup /tmp/solenoid-copy.db"
sqlite3 /tmp/solenoid-copy.db "update workflow_schedules set enabled = 0"
DATABASE_URL=/tmp/solenoid-copy.db PUSHOVER_ENABLED=false bun start
```

and use `/tmp/solenoid-copy.db` in place of `data/solenoid.db` below.

| Check | Expected |
|---|---|
| Open Chat after migrating | Your previous chats are gone. This was the decision: they were test data. |
| Send a message that makes a write, and approve it | The approval works as before. |
| Send a message that makes a write, restart the server while the approval is open, then approve | The turn resumes and the write runs once. |
| A long conversation | Rows grow by about one message each, not by the whole conversation: `sqlite3 data/solenoid.db "select session_id, count(*), sum(length(transcript)+length(thread)) from chat_checkpoints group by 1 order by 3 desc limit 5"` |

## With a real model

The drill proves the machinery. To see the skills themselves work, keep the
drill's database and screenshots and use your own model settings:

1. Run `setup`, and export only `DATABASE_URL` and `SOURCE_ASSET_DIR` from
   what it prints. Leave your `.env` model settings as they are.
2. Start the app with `bun start` and do not start the stand-in model.
3. Press **Run**.

The stand-in screenshots are one transparent pixel, so a real model should
reject every one. That exercises the image path and the rejection path end to
end. For real screenshots, use a database that has collected some: on the Mini,
or a local replica made with `bun run source:catch-up`.

With a real model, searches go to Tavily and saves go to that database's
Collections.

## Reading a run

| Question | Where to look |
|---|---|
| What state is everything in? | `status`, or `select role, key, state, attempts, error from agent_runs where root_id = '<run id>'`. |
| Why is it waiting? | Summary. A paused write and a stopped run each have their own panel. |
| What did a subagent see? | Trace, "What its subagents were given". Only references are kept, never content. |
| What did the model do? | Phoenix, filtered by session id. The session id is the run id, and the parent and each subagent are separate traces under it. A run that resolved a private source has no traces at all. |
| Which keys are finished or dead? | `select * from agent_run_keys where workflow_id = '<workflow id>'`. |
| What will expire? | Subagent rows, lists, scratch text, kept write results and session checkpoints go 30 days after the run came to rest (`WORKFLOW_RETENTION_DAYS`). `agent_run_keys` is kept. |

## Known limits

- **The step cap is per turn.** A parent gets its skill's `maxSteps` each time
  it is woken, not once per run.
- **Guidance from chat is not passed on.** A run started from chat with
  guidance logs that the guidance was dropped. A skill takes parameters only.
- **One worker.** Recovery assumes a single worker process. Two workers on one
  database would each take back the other's runs at start.
- **The other workflows still run on the old path.** Only screenshot ingestion
  has moved.

## The automated tests

| Repository | File | Covers |
|---|---|---|
| `solenoid-engine` | `tests/harness/headless-queue.test.ts` | Every mode above with a scripted model, plus slots, dedupe, idempotency, reducers and state staging. |
| `solenoid-engine` | `tests/harness/session-suspend.test.ts` | Suspending at an interrupt or a step, and carrying a turn on. |
| `solenoid-engine` | `tests/harness/checkpoint-log.test.ts` | The log format, linear growth, old files. |
| `solenoid-security` | `tests/unattended.test.ts` | The permission table. |
| `Solenoid-Assistant` | `src/workflows/v2/runtime.test.ts` | Screenshot ingestion end to end on a real database and the real tools. |
| `Solenoid-Assistant` | `src/workflows/v2/routes.test.ts` | The same through the HTTP routes the screen uses. |
| `Solenoid-Assistant` | `src/workflows/v2/store.test.ts` | Claims, compare-and-set, retention. |
| `Solenoid-Assistant` | `src/db/chatCheckpointLog.test.ts` | The app's checkpoint log and the migration that deletes old chats. |
| `Solenoid-Assistant` | `web/src/app/workflowRun.render.test.tsx` | The run view drawn from a real run's payload. |

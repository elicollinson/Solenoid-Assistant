# Workflows v2: skills, subagents and references

Status: design agreed 2026-11-30. Built through the first workflow
(screenshot ingestion) on the branches `feat/workflows-v2` here and in
`solenoid-engine`, and `feat/unattended-permissions` in `solenoid-security`.
[What is built](#what-is-built) says which parts exist, and where the code
differs from what this document proposed. How to test the failure and recovery
paths is in [workflows-v2-runbook.md](workflows-v2-runbook.md).

The engine and the security package are consumed as pinned GitHub commits
(`package.json`), so an engine change lands by merging there and then moving
the pin here.

## What changes

Before v2 a workflow was a TypeScript function in `src/workflows/registry.ts`
that called `AssistantAgent.run`. It used the engine's agent loop but none of
its sessions, checkpoints or interrupts, so a write that needed permission could
not pause: the run was told "not done, carry on" and the held call was replayed
later by `src/workflows/deferred.ts`. Both files are gone.

In v2:

- A **skill** is the one definition of an agent task: instructions, tool set,
  the writes it may attempt, its inputs and its output.
- A **workflow** is a skill plus bound parameters plus a trigger.
- Every run is a **headless engine session** with checkpoints, so a run that
  needs permission pauses and resumes exactly as chat does.
- A workflow's parent agent fans work out by **queueing subagents**: one child
  session per item, two children in flight at a time.
- Content moves between agents **by reference**, never inline.

Goals: one runtime for chat and workflows; workflows that chat can create and
schedule; reuse of one skill across both. Non-goals: a second, model-free way to
declare fan-out; letting chat queue subagents (same tools, later).

## Where each piece lives

The rule: a piece goes in the engine if another app built on the engine would
benefit from it. If it is specific to Solenoid, it stays here.

| Piece | Home |
|---|---|
| Append-log checkpoints | `solenoid-engine` |
| Headless sessions; resuming a session with a summary message | `solenoid-engine` |
| Subagent queue, its scheduler, and the parent's tools (behind a store interface) | `solenoid-engine` |
| References, lists, the resolver hook, the scratch store interface | `solenoid-engine` |
| Skill fields: inputs, output, capabilities, child skills, step cap | `solenoid-engine` |
| Idempotency for write tools in headless runs | `solenoid-engine` |
| Pause on permission, batch approval, permission ceilings | `solenoid-security` |
| Drizzle tables behind those interfaces | this repo |
| Resolvers for photos, messages and memories; fetch tools that return lists | this repo |
| Schedules, Activity, the run view, converting the built-in workflows | this repo |

## Phase 0: append-log checkpoints

A prerequisite, shipped alone and proven against chat before anything else
depends on it.

**Today.** `CheckpointStore.save` takes a full snapshot. Each row of
`chat_checkpoints` holds the whole `transcript` and the whole `thread`
(`src/db/chatCheckpoints.ts`). The engine saves at turn start, after each step
that has tool calls, at each interrupt and at turn end, and nothing prunes. Only
the newest row per session is ever read: the engine's stores and
`src/db/queries/chat.ts` all select the latest `seq`.

**Change.** A checkpoint becomes a small record that says how the previous state
changed:

```ts
interface CheckpointRecord {
  sessionId: string; seq: number; kind: CheckpointKind;
  committed: boolean; turnStartSeq: number; pending?: PendingCheckpointState;
  transcript: { keep: number; add: ChatMessage[] };  // keep the first N, then add these
  thread:     { keep: number; add: Message[] };
  createdAt: string;
}
```

One shape covers a normal step (`keep` is the old length), a rewritten last
message (`keep` is one less) and a rollback to turn start (`keep` is the length
at turn start). Loading a session folds its records in `seq` order.

- `save(snapshot)` and `load()` keep their signatures, so `Session` does not
  change. A shared helper in the engine compares the snapshot with what is
  stored and produces the record.
- A store may squash a session's records into one at turn end.
- The engine's built-in SQLite store moves to this format. Its Supabase store is
  out of scope and stays on snapshots.
- In this repo: a migration replaces `chat_checkpoints` with the record table.
  Existing chat sessions, checkpoints and their conversations are **deleted, not
  converted**; current history is test data. The pull request must say so.
- The two reads in `src/db/queries/chat.ts` that take `transcript` and `thread`
  straight from the latest row go through the loader instead.

Done when: chat, approval resume and restart resume all pass their existing
tests on the new store, and a 50-step session's stored size grows linearly.

## Skills and grants

The `skills` row gains fields. Existing fields are unchanged.

```ts
interface SkillDefinition {
  slug; title; description; instructions; enabled; source;   // as today
  toolGroups: string[];      // the whole tool set when the skill runs unattended
  capabilities: string[];    // writes it may attempt, e.g. "collections.write"
  inputs: InputField[];
  output?: OutputField[];    // optional; enum fields are tallied for the parent
  maxSteps: number;          // the only limit; there is no time limit
  subagentSkills: string[];  // skills it may queue; empty for a child
  revision: number;          // incremented on every edit
}

type InputField =
  | { name; label; kind: "text" | "number" | "boolean"; required?; default?; help? }
  | { name; label; kind: "ref"; accepts: MediaKind[]; required? };
```

- **Parameters are plain values; content is a reference.** The boundary is the
  field's declared kind, never its size. There is no inline-content field.
- **Tool groups are a hard limit when unattended.** In chat a skill adds its
  groups to what chat already has. In a headless run the skill's groups are the
  entire tool set.
- **A skill declares; it never grants.** `capabilities` lists what the skill
  needs. Whether each is allowed is decided by grants.
- The list of valid group names in `src/tools/skills.ts` is derived from the
  tool group catalog instead of being kept by hand.

**Grants** stay in `workflow_permissions`, keyed by workflow, with the existing
global rows. Only the user changes them, through an approval. A skill invoked in
chat has no workflow and is governed by chat's approval as today.

**Workflows.** The `workflows` row gains `skillId` and the bound parameters. The
seven catalog workflows become rows of the same kind as chat-created ones.

**Approving a workflow** shows the whole tree: the parent skill and every skill
it may queue, each with its tool groups and capabilities. Rules:

- A workflow cannot be switched on while any capability in its tree has no
  explicit allow or deny.
- Editing any skill in the tree puts the workflow back to "needs approval"; the
  approval shows what changed.

## References

```ts
interface Reference     { kind: string; id: string; version?: string }
interface ListReference { kind: "list"; id: string; count: number }
interface Resolved {
  mediaType: string; text?: string; bytes?: Uint8Array;
  hash: string; size: number; private: boolean;
}
type Resolver = (ref: Reference) => Promise<Resolved>;
```

- **Kinds to start with:** `photo`, `message_range`, `memory`, `scratch`,
  `subagent_output`, `list`. The app registers one resolver per kind.
- **Fetch tools return a list reference**, with the count and a small sample.
  The parent never sees item content and never copies ids. Every item carries a
  stable key from its source.
- **The scratch store** gives a home to content that has none, such as text the
  parent wrote. Its id is the hash of the content. `reference_create` writes to
  it and returns a list.
- **The engine resolves references when a child loads**, before its first model
  call, and places the content in the opening message. Images and audio must be
  message content, and a missing or changed source fails the child before any
  model time is spent. Children have no tool for reading references.
- **Checkpoints store the reference, not the resolved content.** A resumed
  session resolves again.
- **Limits.** Each resolver enforces a size limit per media type. An item over
  the limit fails that child with a clear reason.
- **Private sources.** A resolver marks its result private. A private result
  runs the child under `privateSourceContext`, and scratch content created in a
  run that touched a private source is private too.

## The queue

`subagent_runs`: id, parent run, batch, skill slug and revision, key, input
(parameters and references), state, attempts, session id, output, error, paused
capability and time, trace and span ids, timestamps.

States: `queued`, `running`, `paused`, `stopped`, `done`, `failed`, `cancelled`,
`dead`.

- **All headless runs execute in the worker.** Manual runs move there from the
  server, so one limit governs everything.
- **Three slots, globally: two for children and one for parents.** At most two
  children are ever in flight, and a parent's turn never waits behind them. A
  sleeping parent holds no slot. Within each kind, order is first in, first out.
- **Chat goes first.** The existing inference hold (`src/workflows/inferenceHold.ts`)
  stops new claims; a child mid-call finishes that call.
- **Provider errors pause the queue.** A connection error, timeout or 5xx
  returns the child to `queued` without counting an attempt, and the queue backs
  off until a probe succeeds.
- **Attempts.** A task failure counts one. After three the item is `dead` and is
  skipped by later runs while the skill's revision is unchanged.
- **Worker restart.** The engine's existing rule applies: a session left running
  with no write in the turn goes back to `queued`; one with a write is `failed`
  and appears in the failed list.
- **State changes are compare-and-set**, so an approval and a cancel arriving
  together cannot both win.
- **Children write no Activity entries.** The parent run reports counts.

## The parent's tools

Injected by the runner into a top-level workflow session only. The group is not
in the tool group catalog, so no skill can list it and no child receives it.
Every tool is bound to the caller's run.

```ts
subagents_queue({ skill, items: ListReference, params?, group = 1, dedupe = "run" })
  → { batchId, queued, skipped, rejected: [{ key, reason }] }
subagents_status()            → counts by state, per batch
subagents_cancel({ batchId? }) → { cancelled }
reference_create({ items: [{ text }] }) → ListReference
workflow_state_get()          → { value }
workflow_state_set({ value }) → { staged: true }
```

- `skill` must be in the parent skill's `subagentSkills`.
- Each item is checked at queue time: the reference exists, its kind is accepted
  by the child skill's input, and `params` fit the child's parameter fields.
- `group` is how many items one child receives. The runner closes a group early
  if it would exceed the child's input limit. Order is preserved.
- The key defaults to the item's own key. `dedupe: "run"` skips keys already
  queued in this run. `dedupe: "workflow"` also skips keys that finished in an
  earlier run of this workflow.
- `workflow_state_set` is staged and commits only if the run ends `done`.

## Lifecycle

- A parent turn that ends with children live puts the parent to **sleep**. There
  is no wait tool.
- When every child of the run is `done`, `failed`, `cancelled` or `dead`, the
  parent is resumed with a summary:

  ```
  batch b1 · ingest-screenshot
    done 18 · failed 2
    tally: outcome → saved 12, rejected 6
    results: list (18)     failed: list (2)
  ```

- A parent turn that ends with no children live **finishes the run**.
- **Reduce** is queueing a reducer skill on the results list with a `group`.
  **Retry** is queueing the failed list, which holds the original inputs. The
  parent never reads child output; whoever holds the content does the write.
- **One active run per workflow.** A trigger that fires while one is active is
  skipped and recorded.
- **Parent reaches its step cap, or fails.** The run becomes `stopped`: running
  children stop at their next step, queued ones are held, and all keep their
  checkpoints. Continuing the run gives the parent a fresh budget and releases
  the children.
- **Cancel** cascades to children and dismisses open decisions.
- **Skill edited mid-batch.** Queued children fail with "skill changed". No
  earlier revisions are stored.
- **Skill disabled.** Its queued children are cancelled with that reason.
- **Output fails its schema.** Two retries inside the child, then `failed`.

## Permission at run time

For a write tool in a headless run:

| Situation | Result |
|---|---|
| Capability not declared by the skill | Refused; the child is told and continues |
| Declared, grant is allow | Runs |
| Declared, grant is deny | Refused |
| Declared, no answer yet | The child pauses at its checkpoint |

- A pause raises **one decision per capability per parent run**, with a count,
  and sends a push notification.
- The choices are: allow for this run, always allow for this workflow, deny.
  Allowing resumes every child paused on that capability; denying fails them.
- **A pause unanswered for one hour fails its children** as "not approved".
- A child's effective grants are the workflow's grants, limited to the
  capabilities the child skill declares.

**Idempotency.** In a headless run, every write tool call carries a key built
from the workflow, the child's key, the tool, its arguments and the call's
position among identical calls. The engine looks the key up before executing and
returns the stored result on a repeat. This makes a retried child safe.

## Schedules

- **Monthly:** `FREQ=MONTHLY;BYMONTHDAY=1..28|-1` with hour and minute.
  `-1` is the last day. Check that croner's last-day syntax behaves as expected.
- **One-off at a future time:** proposed as a `runAt` on `workflow_schedules`;
  built as its own table (see "What is built"). A time missed while the worker
  was down fires at the next start.
- Minutely, hourly, daily and weekly are unchanged.

## Tracing

- Each child is its own trace. Every span of the parent and its children carries
  `session.id` set to the parent run's id.
- A child's root span also carries the parent run, batch, skill and key.
- `subagent_runs` stores trace and span ids, as `workflow_runs` does today.
- A span at the start of each child records the reference as input and the
  resolved text, media type, size and hash as output. Text is capped at 16,000
  characters. Image and audio bytes are omitted, as in `src/core/tracing/spans.ts`.
- Private sources emit no spans, as today. The reference id and hash on the
  child's row are the only record.

## Run view

The existing screens and `web/src/kit` are the source of truth. Build from
current components and follow the kit README's four rules.

- **Summary tab:** the existing `Meter` for done over total, with a mono counts
  line beneath it.
- **Trace tab:** the existing `TraceTree`, with parent, batch and child as
  levels. Its states map directly: ok, running, failed, waiting, skipped.
  Children in the same state and outcome fold into one line with a count, the
  way Activity folds repeats.
- **Paused children:** the existing alert `Panel` with its "N waiting" `Badge`,
  one per capability, carrying the three choices.
- **Approval tree:** `ApprovalBubble` holding an indented list of skills, with
  tool groups as `Chip`s and capabilities as `Badge`s. Ungranted writes use the
  attention tone.
- **Resolved reference:** `Evidence` for text, with a mono line for kind, id,
  size and hash. An image needs a new `Evidence` variant, the one new component.
- **A stopped run** offers Continue beside Run.
- **Phone:** the same counts line and waiting badge in the workflow sheet.

## Retention

One setting, default 30 days. The clock starts when the parent run
reaches `done`, `failed`, `cancelled` or `stopped`, never at creation, so a
paused run cannot lose its inputs.

- **Expires:** scratch content, lists, child inputs and outputs, child rows, and
  the checkpoints of a stopped run.
- **Kept:** one small row per finished key (workflow, skill, key, outcome), so
  `dedupe: "workflow"` keeps working.
- A child's checkpoints are deleted when it finishes.

## Migration and conversion

- `workflow_permissions` rows carry over unchanged. The two stale `tavily.write`
  rows are deleted. Web search is a read since #91, so a skill is allowed to
  search by listing `tavily` in its tool groups.
- Workflows converted one at a time. `src/workflows/deferred.ts` and the code
  registry were removed once the last one moved, so a skill is the only way a
  workflow runs. Settled decisions stay as history; a deferred write still open
  from a code run can no longer be answered.
- **First: screenshot-ingestion.** A parent skill that fetches the window as a
  list of `photo` references, skipping screenshots already in Collections, and
  queues one child per screenshot. The child takes one image reference, holds
  the collections and search groups, declares `collections.write`, and returns
  an `outcome` of saved or rejected.
- Then screenshot-classification, message-extraction (with a reducer),
  okf-reflection and log-monitoring (both use `workflow_state`). Weather and
  safety classification are single skills with no children.

## The create-workflow skill

A built-in skill for making workflows from chat. It:

1. Drafts the parent and child skills, disabled.
2. Lists the tool groups and capabilities for each and asks for approval of the
   whole tree.
3. Runs a test on a small sample. Writes with no grant yet pause and show the
   real call, so approving the test is how the grant is made.
4. Creates the schedule and switches the workflow on.

## Build order

0. Append-log checkpoints: merged to the engine's `main`, then this repo pins
   that commit and runs its migration.
1. Skill fields, workflow-to-skill link, tree approval.
2. References: resolver hook, lists, scratch store, the first three resolvers.
3. Headless sessions and the queue in the worker, with pause, resume and
   restart handling. Manual runs move to the worker.
4. Parent tools, lifecycle, reduce, idempotency, tracing.
5. Run view.
6. Convert screenshot-ingestion end to end; then the rest; remove the old path.
7. Monthly and one-off schedules; the create-workflow skill.

## Open

- Whether the engine's Supabase store later moves to the record format.

## What is built

Build steps 0 to 7 are done.

| Step | State |
|---|---|
| 0. Append-log checkpoints | Done, in the engine's SQLite store and in `src/db/chatCheckpoints.ts`. Migration `0018` deletes existing chats. |
| 1. Skill fields, workflow link, tree approval | Done. `workflows.skill_id`, `params`, `approved_tree`. |
| 2. References | Done: `photo`, `message_range`, `memory_group`, `scratch`, `subagent_output` and lists. |
| 3. Headless sessions and the queue | Done. Runs of a skill-run workflow, manual or scheduled, are queued to the worker. |
| 4. Parent tools, lifecycle, idempotency, tracing, retention | Done. |
| 5. Run view | Done, on desktop and phone. |
| 6. Conversion | Screenshot ingestion, log monitoring, iMessage extraction and memory reflection run as skills. Screenshot classification, weather briefing and the prompt-injection screen are retired as workflows. The code registry, `deferred.ts` and the code runner are removed: a workflow with no skill behind it cannot be run. The `run_queue` table is left in place, unused. |
| 7. Monthly and one-off schedules, the create-workflow skill | Done. Monthly rules on one day (1 to 28, or the last day). One-off runs in `workflow_one_off_runs`. `create-workflow` is a chat skill over the `workflows` and `skills` tool groups. |

Where the code differs from the proposals above:

- **Log monitoring is one agent, not a parent with children.** Correlating
  services is the work and needs them in one conversation. Its guarantees are
  in the `logscan` tools and the scan's rows, not in `workflow_state`.
- **iMessage extraction has no separate grader.** The subagent that reads a
  conversation decides what is worth keeping and writes it, under stricter
  instructions. A long conversation is split into ranges of fifty messages;
  a later range is not given the earlier range's summary.
- **A failed extraction subagent is not retried**, because it may already have
  written to memory.
- **Memory reflection's reference is `memory_group`,** a set of memories, not
  one `memory`. The selection, the quote check and the write are the
  retired code workflow's, moved behind two tool groups.

- **A one-off run is its own row, not a schedule row.** `workflow_one_off_runs`
  holds the time, the arguments and the run it started; `workflow_schedules` is
  unchanged and `rrule` stays required. Everything that reads a schedule takes
  it to be the one repeating rule a workflow has. The worker checks every
  thirty seconds. A one-off whose time passes while another run is going, or
  while the workflow is paused, starts at the next chance and is not skipped.
- **A workflow can be made from chat.** `workflows_create` adds a row pointing
  at a saved skill; it is not in the catalog and `db:prune` keeps it because a
  skill is behind it. It runs only after `workflows_approve`, which takes the
  tree as the person was shown it and refuses if the tree has changed. Each
  declared write needs an allow or deny first, so permissions are gathered at
  creation and the test run does not pause on them.
- **A skill can cap calls to a tool group** (`toolBudgets`). A call past the
  cap is answered with the budget being spent and is not made. The count is
  kept by the worker, so a restart starts it again.
- **A rejected screenshot is not looked at again** while the ingest skill is
  at the revision that rejected it. This is read off finished subagent runs,
  so it lasts as long as runs are kept.
- **An answer that could not release its subagents is applied again by the
  worker**, which checks for runs paused on a write the run already has an
  answer for.
- **A person can release a screened text or skip a stuck log scan** from the
  Screening page. A released text is allowed by its hash without being
  screened again. No tool can do either.
- **A parent is told which subagents failed**: each key and error, up to ten
  per batch.

- **One table for parents and children.** `agent_runs` with a `role` column,
  not `subagent_runs`. A parent's row has the id of its `workflow_runs` row.
- **A parent has a `sleeping` state**, between its turn ending and its
  children coming to rest.
- **`workflow_runs.state` is unchanged.** It mirrors the parent coarsely:
  `running` while it runs or sleeps, `attention` while a write is paused or the
  run is stopped. Adding a state would have meant rebuilding that table, which
  cascades deletes when done inside a migration's transaction.
- **The step cap is per turn.** A parent gets `maxSteps` each time it is woken.
- **The server gives commands and the worker does the work.** Cancel, continue
  and an answer are conditional updates made by the server; the worker stops
  what it has in flight for a run that was moved on, within one tick.
- **A parent is always carried on after a restart**, even after it queued
  work. Its own tools are safe to repeat. A child killed after a write is
  failed, as proposed.
- **A clean stop is not a crash.** A worker asked to stop saves where each
  turn got to, and those runs carry on without being failed, write or not.
- **No probe.** After a model server failure the queue tries one run when its
  backoff ends, and that run's success reopens it.
- **An edited skill is not queued under the old approval**, even by a run
  already going. The parent's retry of "skill changed" failures is refused and
  the run finishes; it is run again after approval.
- **No answer is a no for the rest of the run.** When a pause times out, the
  capability is denied for that run, so a retry does not ask again.
- **Chat goes first through its own hold.** A chat turn takes a `chat:` row in
  `inference_holds`, which only the workflow queue reads.
- **Guidance from chat is not passed to a skill-run workflow.** It is logged
  as dropped.

Settings: `WORKFLOW_RETENTION_DAYS` (default 30) and `WORKFLOW_PAUSE_MINUTES`
(default 60, for testing the timeout).

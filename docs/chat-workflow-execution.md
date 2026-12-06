# One-off workflows from chat

Chat discovers workflows through the existing `workflows` tool group. A request
such as “Do a dry run of the log monitoring” follows
this contract:

1. Open `get_workflows_tools`, then `workflows_list({runnable:true})`. Rows include
   purpose, inputs, runnable/paused state, and schedule information.
2. Read the selected slug with `workflows_read`. Its `inputs` include descriptions,
   defaults and required fields. They are the parameters of the skill behind
   the workflow, and the request is validated against them.
3. Call `workflows_run` with structured arguments:

   ```json
   {
     "slug": "log-monitoring",
     "args": {"dryRun": true}
   }
   ```

   This is a **write tool**, subject to the chat's existing approval UI and absent
   from read-only tool groups. Required structured inputs must be supplied.
   The tool also accepts free-text `guidance`, but it is not passed to the run:
   the run's log says so. The tool never resumes a paused workflow.
4. A successful request returns `{slug, runId, ordinal, state, error}` with the
   state `queued`. The worker starts the run; the tool does not wait. Report the returned state;
   do not claim completion or repeat the start call to poll. Read
   `workflows_read_run({runId})` for the actual state, error, output and prose.
   Output uses the same serialized representation as the Workflows output pane.
   `workflows_read_runs` and `workflows_read_run_logs` remain available for history
   and diagnosis. A request for a workflow that is unknown, has no skill behind
   it, is paused, already has a run queued or going, or is given invalid
   arguments fails before a run is created; later failures are recorded on the run.

## Shared execution contract

Every request, from chat, the Run button or the schedule, goes through one
function. There is no chat switch statement or per-workflow dispatch map:

```ts
requestWorkflowRun(db, slug, args, {
  trigger: "manual",
  source: { kind: "chat", conversationId },
});
```

It writes the run as `queued` and returns. The worker's queue runs it as a
parent agent session on the workflow's skill (`docs/workflows-v2-design.md`).
The source is supplied by application code, not as a model-controlled tool
argument. Chat requests remain manual/user runs, and the run's log says it was
queued from chat. No migration or saved schedule/instruction mutation is
involved.

The initiating chat's approval and stream callbacks do not reach the run. The
workflow's own permissions govern its writes (`allow`, `deny`, or `ask`, which
pauses the run with a question), independently of approval to ask for the run.

A workflow runs one at a time: a request made while a run is queued or going is
refused. Stopping a run cancels the parent session and every subagent that has
not finished.

## Adding a workflow

Write its skill, add a catalog entry naming that skill, and sync the catalog.
The skill's parameters are the workflow's inputs.

## Verification

`src/workflows/chatExecution.test.ts` exercises discovery and dispatch for
every catalogued workflow, argument coercion, refused requests (invalid
arguments, unknown slug, no skill, paused, a run still going), and real chat
approval of `workflows_run`. `src/workflows/runner.test.ts` covers the request,
stop and continue entry points. Tests perform no external model requests or
external writes.

## Investigating logs and issues from chat

`workflows_read_run_logs` and `GET /api/runs/:runId/logs` share the run-log reader.
VictoriaLogs supplies internal agent/tool lines as well as runner bookkeeping.
Disabled, unreachable, failed, or initially empty stores produce an explicitly
labeled database fallback; that fallback cannot establish which internal calls
ran. Empty filtered or later VictoriaLogs pages stay empty rather than switching
sources. Cancellation stops the chat read; a VictoriaLogs timeout is labeled in
the fallback. The HTTP pane retains its 5,000 default / 20,000 maximum rows and
shows a note when more records exist.

Chat reads default to 100 records (maximum 500), oldest first, with `order: "desc"`
for recent evidence, level/search filters, `offset`, and optional ISO `from`/`to`.
Run defaults include a minute around the known execution. A window is at most
seven days; a longer run begins with its first window. Every response carries
source, scope, count, limit, order, truncation, and `nextOffset`. Reuse the returned
bounds/filters/order to page; narrow or advance the time window at the 100,000
row offset ceiling. `nextWindowFrom` identifies a later run window when the known
execution extends beyond the returned bounds. Pages are not snapshots: late ingestion can shift them.
A fallback source can change when VictoriaLogs recovers; restart pagination if
it does. Bounds describe coverage, not proof that ingestion captured everything.

`get_logs_tools` opens the optional, on-demand `logs_query` tool. It uses
`VICTORIALOGS_ENDPOINT` with the existing timeout and optional off switch; no API
key or new enable flag is required. Its default is the last hour, maximum seven
days, with exact stored `service`/`level` and literal message phrase search.
It queries only the read endpoint, independently of monitoring. Remove narrow
filters to retrieve surrounding context. Empty results and source errors differ.
Ordering is applied on the server before offset/limit using the documented
[LogsQL sort pipe](https://docs.victoriametrics.com/victorialogs/logsql/#sort-pipe).

`get_github_tools` opens `github_list_issues`, `github_read_issue`, and (in full
chat groups) `github_create_issue`. They use the workflow's
`LOG_MONITOR_GITHUB_TOKEN` and `LOG_MONITOR_GITHUB_REPOSITORY`, even when monitoring
is off. No scan, lease, evidence registry, second credential, or repository tool
argument is involved. List search terms match title/body within each fetched
page; follow `nextPage` even when no match is returned. Specific reads return
current status, URL and a body page with `nextBodyOffset`. API errors, rate-limit
headers and ambiguous create outcomes are explicit. POSTs are never retried
automatically. Creation requires the usual chat write approval and returns an
actual validated GitHub number/URL; read-only groups exclude it.

Diagnostic reads return original stored log text and the complete structured
record in `record`, including tool arguments, available results and invocation
guidance. Chat and the UI use the same records; the UI displays structured fields
alongside the log message. No diagnostic redaction or metadata allowlist is applied.
GitHub reads preserve original titles/bodies across pages; approved interactive
creates submit the supplied title/body unchanged. Ordinary chat write approval and
external-text instruction screening still apply. The existing scheduled incident
workflow keeps its established behavior independently of these diagnostic tools.

For the example “Run 2 called `logs_recent`, `github_find_issues`, then
`github_create_incident`,” retrieve the stored run lines, compare what they actually
show, and read `workflows_read_run` for the outcome. The invocation alone does
not establish that GitHub created anything: it may have linked an existing issue,
run in dry-run mode, failed, or never completed. Use the returned issue number
with `github_read_issue` to verify current state before claiming success. These
tools never create an incident just to test diagnostics.

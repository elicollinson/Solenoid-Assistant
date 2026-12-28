# DB efficiency review

This is the catalogue from the source review and the changes in this branch.
The review covered the DB connection/migration harness, raw helpers, schema and
migrations, query surfaces, mutations, checkpoint handling, skills, and the
workflow queue adapter. Findings below are source-confirmed; remaining items
are explicitly left for a follow-up rather than hidden.

## Fixed here

- **Workflow list read amplification** — `src/db/queries/workflows.ts`
  (`latestRuns`) loaded every run and deduplicated in JavaScript. It now uses
  PostgreSQL `DISTINCT ON`, backed by the new `workflow_runs_latest` index.
- **Workflow gate read amplification** — `openGates` loaded every open decision
  and counted in JavaScript. It now selects the oldest open decision per run
  and computes the count with a window aggregate; detail reads are scoped to
  the latest run. `activity_by_decision` supports the join.
- **Workflow execution N+1** — `loadWorkflow` used to issue separate step,
  prose, log, transcript, and agent-run queries for every execution. The new
  `loadRunDetails` batches those reads and reuses the queue store's `toRun`
  conversion, preserving trace, reference, and subagent formatting. Large ID
  lists use `src/db/_batch.ts` (`queryInChunks`, 500 parameters per query)
  instead of exceeding driver parameter limits.
- **List-wide related-row reads** — recommendation and reminder list queries
  now restrict narratives, actions, and open decisions to the IDs on that
  page, using bounded batches for large pages. Reminder metadata joins workflow
  names instead of querying once per link.
- **Screening repeat N+1** — `src/db/queries/screening.ts` (`repeatsOf`) now
  groups requested content hashes in bounded batches. The new
  `screening_events_hash` index supports both repeat and released lookups.
- **Checkpoint reconciliation N+1** — `src/db/chatCheckpoints.ts` now reads the
  latest checkpoint for all running sessions with bounded `DISTINCT ON` batches.
- **Built-in skill seeding N+1** — `src/db/skills.ts` preloads built-in rows in
  one query instead of selecting each slug separately.
- **Collection verification N+1** — `src/db/mutations/importCollections.ts`
  verifies source receipts in bounded `IN` batches. The per-record import
  path is still a follow-up (below).
- **Shared write round trips** — `src/db/mutations/_shared.ts` batches
  multi-paragraph narrative and attribute inserts after the existing delete,
  retaining ordinal and empty-value behavior.
- **Migration pool deadlock and lock leakage** — `src/db/index.ts`
  (`runMigrations`) now runs Drizzle migrations on the same reserved connection
  that holds the advisory lock. Previously a `max: 1` pool could wait for its
  only connection while that connection was reserved. Unlock failures now
  propagate and close the reserved connection instead of silently returning a
  session that may still hold the lock.
- **Reminder count correctness and efficiency** — `src/db/queries/home.ts`
  counts due reminders in SQL, uses the app's local-day semantics, and excludes
  rows closed by `completed_at`, matching `groupFor` instead of counting them.
- **Workflow-list skill N+1** — `loadWorkflows` now resolves skill presence for
  the whole list with bounded ID/slug batches instead of one skill lookup per
  workflow. The queue adapter also deduplicates rows that match both `root_id`
  and `id` across batches.

The three schema changes are in `drizzle/0004_db_efficiency.sql`:
`workflow_runs_latest`, `activity_by_decision`, and `screening_events_hash`.

## Remaining follow-ups

- `src/db/queries/activity.ts` (`liveActions`) still reads all open decisions
  and uninvoked actions to fold repeats. A SQL-side repeat/count strategy is
  needed before this can be bounded without changing folding semantics.
- `src/db/queries/chat.ts` (`loadConversations`) still asks for checkpoint
  tails one conversation at a time. Batch the recent checkpoint records, with
  a full-log fallback only for misses, before changing this path.
- `src/db/queries/_evidence.ts` (`evidenceFor`) resolves each citation through
  several source-specific queries. Batch source and related-row lookups by
  source ID while preserving conversation/screenshot/article precedence.
- `src/db/mutations/importCollections.ts` still checks receipts and existing
  items per record inside the import transaction. Preload both maps and update
  them as rows are inserted, including duplicate identities in one snapshot.
- `src/db/raw.ts` splits on every `?`; question marks in SQL strings, comments,
  dollar quotes, or JSON operators can be mistaken for parameters. This needs
  a lexer and focused tests, not a blind split replacement.
- `src/db/test.ts` interpolates schema names into cleanup SQL. Test schema
  names are currently generated safe, but parameterized identifier handling
  would make the harness robust to future naming changes.
- `loadWorkflow` still resolves each capability permission separately and
  repeats skill-tree lookups for `runnable`, inputs, and skill details. These
  are smaller than the execution fan-out and should be batched together with
  a permission-cache change.

## Local fixture and validation

`docker-compose.test.yml` provides an isolated Postgres 18 + pgvector server on
`127.0.0.1:55432`; `package.json` adds `db:test:up`, `db:test:down`, and
`db:test:local`. It uses pg18's required `/var/lib/postgresql` volume mount and
raises `max_connections` to 500 for the parallel suite. The README documents
the exact `TEST_DATABASE_URL` and test commands. Compose configuration
validation passes.

`bun run typecheck` passes for the server and web projects. The non-DB
`src/db/_batch.test.ts` suite passes (2 tests), including empty input, chunk
boundaries, ordering, and sequential execution; `src/db/schemaDoc.test.ts`
passes (7 tests). With the fixture running, `bun run db:test:local` passes:
**1846 tests across 145 files, 0 failures, 99029 expect() calls, 83.18s**.
The queue-store regression covers both the 500-ID chunk boundary and
microsecond ordering without duplicate children.

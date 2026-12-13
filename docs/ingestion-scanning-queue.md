# Ingestion & Prompt-Injection Scanning Queue

External content enters Solenoid Assistant through a staged PostgreSQL queue
(`ingestion_queue`) rather than writing untrusted text directly into internal
stores and indexes. A background worker in `solenoid-worker` scans queued items
with the configured prompt-injection screener while chat and workflows are idle,
promotes clean items to their internal store, and routes flagged items to the
**Screening** page for human review.

## Lifecycle

1. **Enqueue (`src/ingestion/enqueue.ts`)** — Incoming items are validated by
   their source adapter, hashed into a canonical `revision`, and upserted into
   `ingestion_queue` keyed by `(source_kind, external_id)`.
   - Unchanged revisions from periodic collector sweeps (e.g. every 15 minutes)
     are no-ops and never re-scan or overwrite human `released` decisions.
   - Items marked **exempt** by their adapter (`shouldScan() === false`, such as
     outgoing `isFromMe` iMessages or empty bodies) commit immediately in the
     same transaction without calling the screener or counting toward attack
     positive rates.
   - Edited items (same `external_id`, new `revision`) reset to `pending` so the
     new text is screened before replacing anything in internal stores.
2. **Pause/Resume Gate (`src/ingestion/gate.ts`)** — Before claiming each item,
   the worker checks PostgreSQL-backed signals across processes:
   1. `screener_disabled`: fails closed when `MODEL_ARMOR_ENABLED=false` so
      unscreened text is never auto-promoted as clean.
   2. `inference_hold`: pauses during any external hold in `inference_holds`.
   3. `workflow_running`: pauses while any `agent_runs` or `workflow_runs` row
      is `running`; resumes immediately once finished.
   4. `chat_active`: pauses while any typed or voice chat turn holds a live
      `chat:*` entry in `inference_holds` (auto-expires after 10 minutes if the
      server crashes).
   5. `chat_cooldown`: stays paused for `INGESTION_CHAT_IDLE_MS` (default 5
      minutes) after the latest released `chat:*` hold or user `chat_sessions`
      update, then resumes automatically.
3. **Background Scan (`src/ingestion/worker.ts`)** — Claims one ready row
   ordered newest-occurred first (`occurred_at DESC, enqueued_at ASC`) with
   `FOR UPDATE SKIP LOCKED` and a 5-minute crash-recovery lease so newly arrived
   live mail always scans ahead of historic backfill batches:
   - **`allow`**: commits via `adapter.commit()`, clears staged `payload` to
     avoid duplicating private text, marks `clean`, and appends a PII-free
     `clean` row to `ingestion_scan_events`.
   - **`quarantine` / `block`**: never commits (and removes any prior revision
     via `adapter.remove()`), writes a `screening_events` row with
     `source_kind`, `ingestion_item_id`, and `source_summary`, marks `flagged`
     (retaining `payload` for Release), and appends a `flagged` row to
     `ingestion_scan_events`.
   - **Errors / inconclusive**: logs an `error` event and retries with
     exponential backoff up to 5 attempts before marking `failed` and surfacing
     on the Screening page with **Retry scan** and **Release** actions.
4. **Human Review (`src/ingestion/actions.ts`, `web/src/app/ScreeningView.tsx`)**
   - **Release** atomically promotes the staged payload into its internal store
     and lets that exact text hash through future scans.
   - **Undo release** removes the promoted record via `adapter.remove()` and
     reverts the queue row to `flagged`.
   - **Retry scan** puts a `failed` item back into `pending` from attempt 0.

## Registered Sources (`src/ingestion/registry.ts`)

| Source | Mode | Entry Point | Policy |
| :--- | :--- | :--- | :--- |
| `imessage` | Active | `POST /api/sources/batch` (`kind: "messages"`) | Scans all incoming messages (including unknown senders); `isFromMe` and empty bodies are exempt. Commits to `source_records`. |
| `email` | Active | `POST /api/ingestion/enqueue` (`kind: "email"`) | Drops Junk/Trash mailboxes and `email_spam_rules` matches pre-queue; scans inbound emails (`subject` + `body`); outbound mail and drafts are exempt. Commits to `conversations`, `messages`, `email_messages`, `attachments`, Postgres FTS `search`, and non-bulk `email_search_chunks`. |
| `screenshot` | Stub (TODO) | Existing `source_candidates` / `src/sources/consumer.ts` | Pending image-based prompt-injection screening. |
| `finance` | Stub (TODO) | Existing `src/finance/sync.ts` | Planned for future SimpleFin transaction text (`description`, `payee`, `memo`) screening. |
| *(contacts)* | Exempt | `POST /api/sources/batch` (`kind: "contacts"`) | Never queued or scanned; writes directly to `source_records`. |

### Adding or Activating a Source
1. Implement `IngestionAdapter<TPayload>` in `src/ingestion/adapters/<kind>.ts`.
2. Register it (or flip `mode: "active"`) in `src/ingestion/registry.ts`.
3. Submit normalized items via `enqueueIngestionItems(kind, items, db)` or
   `POST /api/ingestion/enqueue` (authenticated with `SOURCE_INGEST_TOKEN`).

## Positive-Rate Telemetry (`ingestion_scan_events`)

`ingestion_scan_events` is append-only and stores **zero message content**.
For any time window (`24h`, `7d`, `30d`, `all`) per `source_kind`:

- **Scanned**: `clean + flagged` (excludes exempt items and screener errors)
- **Positive rate**: `flagged / scanned`
- **Released (FP)**: flagged events whose linked `screening_events` row is
  currently `resolution = 'released'`
- **Confirmed positive rate**: `(flagged - released) / scanned`

Exposed via `GET /api/screening` (`ingestion` payload) and
`GET /api/ingestion/status?window=30d`.

## Configuration

| Variable | Default | Meaning |
| :--- | :--- | :--- |
| `INGESTION_CHAT_IDLE_MS` | `300000` (5 min) | Idle cooldown after the latest chat activity before scanning resumes |
| `INGESTION_POLL_MS` | `5000` (5 s) | Poll interval when the queue is idle or paused |
| `INGESTION_ITEM_PACE_MS` | `250` (250 ms) | Brief pause between consecutive scanned items while draining |

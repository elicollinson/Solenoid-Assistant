# Email Integration Design & Mac Mini Collector Runbook

Multi-account email enters Solenoid Assistant through a headless Mac Mini IMAP
collector, passes through pre-queue Junk/Trash and spam-list filtering, drains
newest-first through `ingestion_queue` for prompt-injection screening, and lands
in PostgreSQL (`conversations` + `messages` + `email_messages` + `attachments`)
with full-text (`tsvector` + GIN) and local `pgvector` semantic search.

## Architecture

```text
  Email Providers (iCloud, Gmail, Fastmail, IMAP)
          │  TLS IMAP (read-only; app passwords in Mac Mini Keychain)
          ▼
  Mac Mini Collector (scripts/collect-email.ts, LaunchAgent every 10m)
    • Skips \Junk, \Trash, \Drafts, \NoSelect folders
    • Live UIDs first + chunked reverse-chronological historic backfill
    • MIME -> plain text, quoted-reply split, bulk detection, attachment metadata
    • POST /api/ingestion/enqueue (kind: "email") + POST /api/sources/emails/status
          │  HTTPS over Tailscale (bearer SOURCE_INGEST_TOKEN)
          ▼
  Solenoid Server & Worker
    1. Pre-queue filter: drops Junk/Trash + `email_spam_rules` matches (increments hit counts)
    2. `ingestion_queue`: newest `occurred_at DESC` first; pauses for chat/workflows/holds
       • Outbound & drafts commit immediately (exempt)
       • Inbound screened by prompt-injection screener; flagged -> Screening UI
    3. Commit: upserts `conversations` + `messages` + `email_messages` + `attachments`,
       indexes Postgres `search` (`tsvector` + GIN), stages non-bulk `email_search_chunks`
    4. Background embedding worker (oMLX Qwen3-Embedding-4B, pauses for chat/workflows/holds)
          │
          ├── Chat tool group (`email`): accounts, metadata-only thread index, hybrid search,
          │     thread reader (with `trusted`/`known`/`unknown` trust labels), spam list tools
          ├── Workflows v2 (`email-extraction`): metadata-only `email_threads_fetch` parent +
          │     isolated `extract-email-thread` & `digest-email-threads` subagents
          └── Web UI: Email freshness in `SourceStatus`, `EmailSpamListPanel` & one-click
                Block sender / Block domain on the Screening page
```

## Security, Trust, and Spam Filtering

- **Zero mail credentials in containers:** IMAP app passwords live only in the
  Mac Mini's login Keychain (`solenoid-email:<account-id>`). The collector holds
  only the write-only `SOURCE_INGEST_TOKEN`.
- **Junk & Trash excluded twice:** skipped at the IMAP folder level (`\Junk`,
  `\Trash`, `[Gmail]/Spam`, `[Gmail]/Trash`, `Deleted Messages`, etc.) and
  enforced again server-side in `emailAdapter.shouldDrop()`.
- **Exposed Spam List (`email_spam_rules`):** supports `address`, `domain`
  (matches subdomains too), and `subject` phrase rules. Enforced **before**
  `ingestion_queue` so blocked senders never burn screener quota or enter the
  database. Adding a rule blocks future incoming mail only and leaves
  already-ingested emails intact. Managed via:
  - Screening page (`EmailSpamListPanel` + one-click **Block sender** / **Block domain** on flagged email events)
  - HTTP API (`GET/POST/DELETE /api/email/spam-rules`)
  - Chat tools (`email_spam_list` read; `email_spam_add` & `email_spam_remove` approval-gated writes, automatically stripped in `readOnly` workflows)
- **Unknown senders allowed after screening:** every message returned by tools
  is labeled with its contact-resolved trust tier:
  - `trusted`: outbound mail sent by the operator
  - `known`: inbound sender present in the collected Contacts address book
  - `unknown`: non-contact sender (receipts, bookings, notifications, strangers)
    that passed spam filtering and prompt-injection screening

## Historic Backfill & Queue Priority

- `ingestion_queue` claims pending rows ordered by `occurred_at DESC, enqueued_at ASC`,
  so newly arrived live emails always scan ahead of historic backfill batches.
- The Mac Mini collector tracks per-mailbox `{ uidValidity, highestUid, backfillFloorUid, backfillComplete }`
  in `~/.solenoid-collector/email-state.json`. Every run pushes live UIDs first,
  then walks backwards by `EMAIL_BACKFILL_BATCH` (default 100 per mailbox per
  run) until `backfillComplete` reaches `true`.
- `Message-ID`-based `externalId` deduplication prevents duplicates when emails
  move between folders or appear in multiple views (e.g. `INBOX` + `[Gmail]/All Mail`).

## Mac Mini Setup

1. **Add each email account** (stores metadata in `~/.solenoid-collector/email-accounts.json`
   mode `0600` and the app-specific password in macOS Keychain):

   ```sh
   # iCloud Mail (generate an app-specific password at account.apple.com)
   bun run email:account add \
     --id icloud \
     --address you@icloud.com \
     --label "iCloud Mail" \
     --provider icloud \
     --host imap.mail.me.com \
     --username you@icloud.com

   # Gmail (optional; uses an IMAP app password, no Google OAuth app required)
   bun run email:account add \
     --id gmail-personal \
     --address you@gmail.com \
     --label "Personal Gmail" \
     --provider gmail \
     --host imap.gmail.com \
     --username you@gmail.com
   ```

2. **Verify IMAP login and folder selection** (confirms Junk/Trash/Drafts are skipped):

   ```sh
   bun run email:account test --id icloud
   ```

3. **Dry-run or run one manual collection** (requires `SOURCE_API_URL` and `SOURCE_INGEST_TOKEN` / `SOURCE_TOKEN_FILE`):

   ```sh
   bun run email:collect --dry-run
   bun run email:collect --backfill-batch 200
   ```

4. **Install the Mac Mini LaunchAgent** (runs every 10 minutes at login, zero Studio resources):

   ```sh
   cp deploy/host/com.solenoid.email-collector.plist ~/Library/LaunchAgents/
   launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.solenoid.email-collector.plist
   ```

Check sync progress on the **Workflows** page (`SourceStatus` bar), the
**Screening** page (queue depth, positive rates, and Spam List), or in chat via
`email_list_accounts`.

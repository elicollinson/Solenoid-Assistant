#!/usr/bin/env bun
// Headless multi-account IMAP collector for the Mac Mini.
//
// Reads account config from `~/.solenoid-collector/email-accounts.json`
// (passwords from macOS Keychain), syncs live mail first + a chunk of historic
// backfill per mailbox, and pushes normalized emails into Solenoid Assistant's
// background prompt-injection scanning queue (`POST /api/ingestion/enqueue`).
//
// Usage:
//   bun run email:collect
//   bun run email:collect --account icloud --backfill-batch 250
//   bun run email:collect --live-only
//   bun run email:collect --dry-run
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { Database } from "bun:sqlite";
import {
  createImapFlowAdapter,
  emailAccountsFileSchema,
  resolveAccountPassword,
  syncImapAccount,
  type EmailCollectorState,
  type EmailSyncSink,
} from "../src/email/imapCollector";
import type { EnqueueBatchResult } from "../src/ingestion/types";
import { sourceRequest } from "../src/sources/client";

function parseArgs(argv: readonly string[]) {
  let accountFilter: string | null = null;
  let backfillBatch = Number(process.env.EMAIL_BACKFILL_BATCH ?? 100);
  let liveBatch = Number(process.env.EMAIL_LIVE_BATCH ?? 200);
  let liveOnly = false;
  let dryRun = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--account" && argv[i + 1]) {
      accountFilter = argv[++i]!.toLowerCase();
    } else if (arg === "--backfill-batch" && argv[i + 1]) {
      backfillBatch = Number(argv[++i]);
    } else if (arg === "--live-batch" && argv[i + 1]) {
      liveBatch = Number(argv[++i]);
    } else if (arg === "--live-only") {
      liveOnly = true;
    } else if (arg === "--dry-run") {
      dryRun = true;
    }
  }
  if (!Number.isFinite(backfillBatch) || backfillBatch < 0) throw new Error("Invalid --backfill-batch");
  if (!Number.isFinite(liveBatch) || liveBatch < 1) throw new Error("Invalid --live-batch");
  return { accountFilter, backfillBatch, liveBatch, liveOnly, dryRun };
}

const opts = parseArgs(process.argv.slice(2));
const root = path.resolve(process.env.SOURCE_COLLECTOR_STATE ?? path.join(homedir(), ".solenoid-collector"));
await mkdir(root, { recursive: true, mode: 0o700 });

const lock = new Database(path.join(root, "email-collector-lock.db"));
lock.exec("PRAGMA busy_timeout=0; CREATE TABLE IF NOT EXISTS lock(id INTEGER PRIMARY KEY)");
try {
  lock.exec("BEGIN EXCLUSIVE");
} catch {
  console.log(JSON.stringify({ event: "email-collection-skipped", reason: "already_running" }));
  process.exit(0);
}

try {
  const token = (
    process.env.SOURCE_INGEST_TOKEN ??
    (process.env.SOURCE_TOKEN_FILE ? await readFile(process.env.SOURCE_TOKEN_FILE, "utf8") : "")
  ).trim();
  if (!opts.dryRun && !token) {
    throw new Error("Missing SOURCE_INGEST_TOKEN or SOURCE_TOKEN_FILE");
  }

  const accountsPath = process.env.EMAIL_ACCOUNTS_FILE ?? path.join(root, "email-accounts.json");
  let accountsRaw: string;
  try {
    accountsRaw = await readFile(accountsPath, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      console.log(JSON.stringify({ event: "email-collection-skipped", reason: "no_accounts_file", path: accountsPath }));
      process.exit(0);
    }
    throw err;
  }

  const { accounts } = emailAccountsFileSchema.parse(JSON.parse(accountsRaw));
  const enabled = accounts.filter(
    (a) => a.enabled && (!opts.accountFilter || a.id.toLowerCase() === opts.accountFilter),
  );
  if (enabled.length === 0) {
    console.log(JSON.stringify({ event: "email-collection-complete", accounts: 0 }));
    process.exit(0);
  }

  const statePath = path.join(root, "email-state.json");
  let state: EmailCollectorState = { accounts: {} };
  try {
    state = JSON.parse(await readFile(statePath, "utf8")) as EmailCollectorState;
    if (!state.accounts || typeof state.accounts !== "object") state = { accounts: {} };
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }

  const sink: EmailSyncSink = {
    async enqueue(items) {
      const resp = await sourceRequest(
        "/api/ingestion/enqueue",
        token,
        JSON.stringify({ kind: "email", items }),
        { "content-type": "application/json" },
      );
      return (await resp.json()) as EnqueueBatchResult;
    },
    async reportStatus(status) {
      await sourceRequest(
        "/api/sources/emails/status",
        token,
        JSON.stringify(status),
        { "content-type": "application/json" },
      );
    },
  };

  const results = [];
  let hadError = false;
  for (const account of enabled) {
    let password: string;
    try {
      password = await resolveAccountPassword(account);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      hadError = true;
      if (!opts.dryRun) {
        await sink.reportStatus({
          id: account.id.toLowerCase(),
          address: account.address,
          label: account.label,
          provider: account.provider,
          status: "error",
          error: message.slice(0, 500),
        }).catch(() => {});
      }
      results.push({ accountId: account.id, status: "error", error: message });
      continue;
    }

    const client = createImapFlowAdapter(account, password);
    const summary = await syncImapAccount(account, client, sink, state, {
      liveBatchSize: opts.liveBatch,
      backfillBatchSize: opts.backfillBatch,
      liveOnly: opts.liveOnly,
      dryRun: opts.dryRun,
    });
    if (summary.status === "error") hadError = true;
    results.push(summary);

    // Persist cursor state after each account so progress survives partial failures.
    if (!opts.dryRun) {
      await writeFile(statePath + ".tmp", JSON.stringify(state, null, 2), { mode: 0o600 });
      await rename(statePath + ".tmp", statePath);
    }
  }

  console.log(JSON.stringify({ event: "email-collection-complete", dryRun: opts.dryRun, results }));
  if (hadError) process.exit(1);
} finally {
  lock.exec("ROLLBACK");
  lock.close();
}

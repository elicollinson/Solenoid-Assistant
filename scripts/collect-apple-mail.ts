#!/usr/bin/env bun
// Local Apple Mail collector for macOS (Mac Mini).
//
// Reads all accounts synced into Apple Mail (`~/Library/Mail/V10` / `V11`)
// with zero mail passwords or Keychain entries (works with Google Advanced
// Protection Program and every other account configured in macOS Mail).
//
// Usage:
//   bun run email:collect:apple-mail --list-accounts
//   bun run email:collect:apple-mail --dry-run
//   bun run email:collect:apple-mail
//   bun run email:collect:apple-mail --account gmail --backfill-batch 250
//   bun run email:collect:apple-mail --live-only
import { Database } from "bun:sqlite";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import {
  appleMailOverridesFileSchema,
  discoverAppleMailAccounts,
  syncAppleMail,
  type AppleMailAccountOverride,
  type AppleMailCollectorState,
} from "../src/email/appleMailCollector";
import type { EmailSyncSink } from "../src/email/imapCollector";
import type { EnqueueBatchResult } from "../src/ingestion/types";
import { sourceRequest } from "../src/sources/client";

function parseArgs(argv: readonly string[]) {
  let accountFilter: string | null = null;
  let mailDir: string | undefined = process.env.APPLE_MAIL_DIR || undefined;
  let backfillBatch = Number(process.env.EMAIL_BACKFILL_BATCH ?? 100);
  let liveBatch = Number(process.env.EMAIL_LIVE_BATCH ?? 200);
  let liveOnly = false;
  let dryRun = false;
  let listAccounts = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--account" && argv[i + 1]) {
      accountFilter = argv[++i]!;
    } else if (arg === "--mail-dir" && argv[i + 1]) {
      mailDir = argv[++i]!;
    } else if (arg === "--backfill-batch" && argv[i + 1]) {
      backfillBatch = Number(argv[++i]);
    } else if (arg === "--live-batch" && argv[i + 1]) {
      liveBatch = Number(argv[++i]);
    } else if (arg === "--live-only") {
      liveOnly = true;
    } else if (arg === "--dry-run") {
      dryRun = true;
    } else if (arg === "--list-accounts") {
      listAccounts = true;
    } else if (arg === "--help" || arg === "-h") {
      console.log(`Usage:
  bun run email:collect:apple-mail --list-accounts
  bun run email:collect:apple-mail [--dry-run] [--live-only] [--account <filter>] [--backfill-batch 100] [--live-batch 200] [--mail-dir <path>]`);
      process.exit(0);
    }
  }
  if (!Number.isFinite(backfillBatch) || backfillBatch < 0) throw new Error("Invalid --backfill-batch");
  if (!Number.isFinite(liveBatch) || liveBatch < 1) throw new Error("Invalid --live-batch");
  return { accountFilter, mailDir, backfillBatch, liveBatch, liveOnly, dryRun, listAccounts };
}

async function loadOverrides(overridesPath: string): Promise<AppleMailAccountOverride[]> {
  try {
    const raw = await readFile(overridesPath, "utf8");
    return appleMailOverridesFileSchema.parse(JSON.parse(raw)).accounts;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw err;
  }
}

const opts = parseArgs(process.argv.slice(2));
if (process.platform !== "darwin" && !opts.mailDir) {
  throw new Error("Apple Mail collection requires macOS (or pass --mail-dir for a local Mail store)");
}

const root = path.resolve(process.env.SOURCE_COLLECTOR_STATE ?? path.join(homedir(), ".solenoid-collector"));
await mkdir(root, { recursive: true, mode: 0o700 });

const overridesPath = process.env.APPLE_MAIL_OVERRIDES_FILE ?? path.join(root, "apple-mail-accounts.json");
const overrides = await loadOverrides(overridesPath);

if (opts.listAccounts) {
  const { versionDir, accounts } = await discoverAppleMailAccounts({
    mailDir: opts.mailDir,
    overrides,
  });
  console.log(`Apple Mail store: ${versionDir}`);
  if (accounts.length === 0) {
    console.log("No active non-junk mailboxes discovered yet. Open Apple Mail and wait for initial sync.");
    process.exit(0);
  }
  for (const a of accounts) {
    console.log(
      `${a.id} (${a.enabled ? "enabled" : "disabled"}) — ${a.label} <${a.address}> · provider=${a.provider} · mailboxes=${a.mailboxes.length} · messages=${a.messageCount}`,
    );
  }
  process.exit(0);
}

const lock = new Database(path.join(root, "apple-mail-collector-lock.db"));
lock.exec("PRAGMA busy_timeout=0; CREATE TABLE IF NOT EXISTS lock(id INTEGER PRIMARY KEY)");
try {
  lock.exec("BEGIN EXCLUSIVE");
} catch {
  console.log(JSON.stringify({ event: "apple-mail-collection-skipped", reason: "already_running" }));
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

  const statePath = path.join(root, "apple-mail-state.json");
  let state: AppleMailCollectorState = { accounts: {} };
  try {
    state = JSON.parse(await readFile(statePath, "utf8")) as AppleMailCollectorState;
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

  const { versionDir, summaries } = await syncAppleMail(sink, state, {
    mailDir: opts.mailDir,
    overrides,
    accountFilter: opts.accountFilter,
    liveBatchSize: opts.liveBatch,
    backfillBatchSize: opts.backfillBatch,
    liveOnly: opts.liveOnly,
    dryRun: opts.dryRun,
  });

  if (!opts.dryRun) {
    await writeFile(statePath + ".tmp", JSON.stringify(state, null, 2), { mode: 0o600 });
    await rename(statePath + ".tmp", statePath);
  }

  const hadError = summaries.some((s) => s.status === "error");
  console.log(
    JSON.stringify({
      event: "apple-mail-collection-complete",
      versionDir,
      dryRun: opts.dryRun,
      results: summaries,
    }),
  );
  if (hadError) process.exit(1);
} finally {
  lock.exec("ROLLBACK");
  lock.close();
}

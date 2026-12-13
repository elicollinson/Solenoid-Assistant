// Multi-account headless IMAP collector for the Mac Mini.
//
// Reads account metadata from `~/.solenoid-collector/email-accounts.json` and
// passwords from macOS Keychain (never stored in JSON or Docker containers).
// For each enabled account:
//   1. Lists mailboxes and skips Junk, Spam, Trash, Drafts, and \NoSelect folders.
//   2. Plans live incremental UIDs (above `highestUid`) first, followed by a
//      chunk of historic backfill UIDs (walking downwards from `backfillFloorUid`)
//      so recent mail arrives immediately while history percolates through
//      Solenoid's background prompt-injection scanning queue.
//   3. Normalizes each raw RFC 5322 message via `parseRawEmailToIngest` and
//      POSTs batches to `POST /api/ingestion/enqueue` (`kind: "email"`).
//   4. Reports per-account freshness and errors to `POST /api/sources/emails/status`.
import { ImapFlow } from "imapflow";
import { z } from "zod";
import type { EmailIngestPayload } from "../ingestion/adapters/email";
import type { EnqueueBatchResult } from "../ingestion/types";
import type { EmailAccountStatusInput } from "./accounts";
import { parseRawEmailToIngest } from "./mime";
import { isJunkMailbox } from "./spam";

export const imapAccountConfigSchema = z.object({
  id: z.string().trim().min(1).max(128).regex(/^[a-z0-9][a-z0-9._-]*$/i, "Account id must be a slug"),
  address: z.string().trim().email(),
  aliases: z.array(z.string().trim().email()).default([]),
  label: z.string().trim().min(1).max(200),
  provider: z.string().trim().min(1).max(128).default("imap"),
  host: z.string().trim().min(1).max(256),
  port: z.number().int().min(1).max(65535).default(993),
  secure: z.boolean().default(true),
  username: z.string().trim().min(1).max(320),
  /** macOS Keychain service name; defaults to `solenoid-email:<id>`. */
  keychainService: z.string().trim().min(1).max(256).optional(),
  /** Optional explicit mailbox allowlist. Omit to sync all non-junk/non-draft folders. */
  mailboxes: z.array(z.string().trim().min(1)).optional(),
  enabled: z.boolean().default(true),
});

export type ImapAccountConfig = z.infer<typeof imapAccountConfigSchema>;

export const emailAccountsFileSchema = z.object({
  accounts: z.array(imapAccountConfigSchema).default([]),
});

export interface MailboxCursor {
  uidValidity: number;
  highestUid: number;
  backfillFloorUid: number;
  backfillComplete: boolean;
  earliestAt?: string;
  latestAt?: string;
  syncedCount: number;
}

export interface EmailCollectorState {
  accounts: Record<string, Record<string, MailboxCursor>>;
}

export interface MailboxInfo {
  path: string;
  specialUse?: string | null;
  flags?: readonly string[];
}

export interface FetchedImapMessage {
  uid: number;
  source: Buffer | Uint8Array;
  internalDate?: Date;
  flags?: readonly string[];
  labels?: readonly string[];
}

/** Narrow IMAP client contract so the collector is fully unit-testable without a live server. */
export interface ImapClientAdapter {
  connect(): Promise<void>;
  close(): Promise<void>;
  listMailboxes(): Promise<MailboxInfo[]>;
  openMailbox(path: string): Promise<{ uidValidity: number; allUids: number[]; release(): void }>;
  fetchUids(uids: readonly number[]): Promise<FetchedImapMessage[]>;
}

/** Determine which mailboxes to sync: skips Junk, Spam, Trash, Drafts, and \NoSelect. */
export function selectMailboxesToSync(
  available: readonly MailboxInfo[],
  allowlist?: readonly string[],
): MailboxInfo[] {
  const allow = allowlist?.length ? new Set(allowlist.map((m) => m.toLowerCase())) : null;
  const selected: MailboxInfo[] = [];

  for (const box of available) {
    const flags = new Set((box.flags ?? []).map((f) => f.toLowerCase()));
    if (flags.has("\\noselect") || flags.has("\\nonexistent")) continue;

    const special = box.specialUse?.trim().toLowerCase() ?? "";
    if (special === "\\junk" || special === "\\trash" || special === "\\drafts") continue;
    if (isJunkMailbox(box.path, box.flags ?? [], box.specialUse)) continue;
    if (box.path.trim().toLowerCase() === "drafts" || box.path.trim().toLowerCase() === "[gmail]/drafts") continue;

    if (allow && !allow.has(box.path.toLowerCase())) continue;
    selected.push(box);
  }

  // Prioritize INBOX first, then Sent, then everything else alphabetically so
  // fresh mail is always synced before deep archive folders.
  return selected.sort((a, b) => {
    const rank = (m: MailboxInfo) => {
      if (m.path.toUpperCase() === "INBOX" || m.specialUse?.toLowerCase() === "\\inbox") return 0;
      if (m.specialUse?.toLowerCase() === "\\sent") return 1;
      return 2;
    };
    return rank(a) - rank(b) || a.path.localeCompare(b.path);
  });
}

export interface SyncPlan {
  liveUids: number[];
  backfillUids: number[];
  nextCursor: MailboxCursor;
}

/**
 * Pure UID range planner supporting both live incremental sync and chunked
 * reverse-chronological historic backfill.
 *
 * `allUids` is the sorted ascending list of UIDs currently present in the mailbox.
 */
export function planMailboxSync(
  allUids: readonly number[],
  uidValidity: number,
  previous: MailboxCursor | undefined,
  options: { liveBatchSize?: number; backfillBatchSize?: number; liveOnly?: boolean } = {},
): SyncPlan {
  const liveCap = Math.max(1, options.liveBatchSize ?? 200);
  const backfillCap = Math.max(0, options.liveOnly ? 0 : (options.backfillBatchSize ?? 100));

  const sorted = [...allUids].sort((a, b) => a - b);
  if (sorted.length === 0) {
    return {
      liveUids: [],
      backfillUids: [],
      nextCursor: {
        uidValidity,
        highestUid: previous?.uidValidity === uidValidity ? previous.highestUid : 0,
        backfillFloorUid: 0,
        backfillComplete: true,
        earliestAt: previous?.earliestAt,
        latestAt: previous?.latestAt,
        syncedCount: previous?.uidValidity === uidValidity ? previous.syncedCount : 0,
      },
    };
  }

  const lowestUid = sorted[0]!;
  const maxUid = sorted.at(-1)!;

  // First run or UIDVALIDITY reset: fetch the newest `liveCap` UIDs right away,
  // and record `backfillFloorUid` so subsequent ticks walk backwards to `lowestUid`.
  if (!previous || previous.uidValidity !== uidValidity || previous.highestUid === 0) {
    const initial = sorted.slice(-liveCap).reverse(); // newest first
    const floor = initial.at(-1)!;
    return {
      liveUids: initial,
      backfillUids: [],
      nextCursor: {
        uidValidity,
        highestUid: maxUid,
        backfillFloorUid: floor,
        backfillComplete: floor <= lowestUid,
        syncedCount: initial.length,
      },
    };
  }

  // Incremental live pass: anything strictly newer than `highestUid`.
  const newer = sorted.filter((u) => u > previous.highestUid);
  const liveUids = newer.slice(-liveCap).reverse();
  const nextHighest = liveUids.length > 0 ? Math.max(previous.highestUid, liveUids[0]!) : previous.highestUid;

  // Historic backfill pass: walk backwards below `backfillFloorUid`.
  let backfillUids: number[] = [];
  let nextFloor = previous.backfillFloorUid;
  let backfillComplete = previous.backfillComplete;

  if (!backfillComplete && backfillCap > 0) {
    const older = sorted.filter((u) => u < previous.backfillFloorUid);
    if (older.length === 0) {
      backfillComplete = true;
    } else {
      backfillUids = older.slice(-backfillCap).reverse(); // newest-of-the-old first
      nextFloor = backfillUids.at(-1)!;
      backfillComplete = nextFloor <= lowestUid;
    }
  }

  return {
    liveUids,
    backfillUids,
    nextCursor: {
      uidValidity,
      highestUid: nextHighest,
      backfillFloorUid: nextFloor,
      backfillComplete,
      earliestAt: previous.earliestAt,
      latestAt: previous.latestAt,
      syncedCount: previous.syncedCount + liveUids.length + backfillUids.length,
    },
  };
}

/** Build a real ImapFlow-backed adapter for production Mac Mini runs. */
export function createImapFlowAdapter(account: ImapAccountConfig, password: string): ImapClientAdapter {
  const client = new ImapFlow({
    host: account.host,
    port: account.port,
    secure: account.secure,
    auth: { user: account.username, pass: password },
    logger: false,
  });

  return {
    async connect() {
      await client.connect();
    },
    async close() {
      try {
        await client.logout();
      } catch {
        client.close();
      }
    },
    async listMailboxes() {
      const list = await client.list();
      return list.map((m) => ({
        path: m.path,
        specialUse: m.specialUse ?? null,
        flags: m.flags ? [...m.flags] : [],
      }));
    },
    async openMailbox(path: string) {
      const lock = await client.getMailboxLock(path, { readOnly: true });
      try {
        const mb = client.mailbox;
        const uidValidity = Number(mb && typeof mb === "object" && "uidValidity" in mb ? mb.uidValidity : 0);
        const searchResult = await client.search({ all: true }, { uid: true });
        const allUids = Array.isArray(searchResult) ? searchResult : [];
        return {
          uidValidity,
          allUids,
          release: () => lock.release(),
        };
      } catch (err) {
        lock.release();
        throw err;
      }
    },
    async fetchUids(uids: readonly number[]) {
      if (uids.length === 0) return [];
      const fetched: FetchedImapMessage[] = [];
      // Fetch in bounded UID chunks so no single IMAP command grows too large.
      for (let offset = 0; offset < uids.length; offset += 50) {
        const chunk = uids.slice(offset, offset + 50);
        const seq = chunk.join(",");
        for await (const msg of client.fetch(
          seq,
          { uid: true, flags: true, internalDate: true, labels: true, source: true },
          { uid: true },
        )) {
          if (!msg.source) continue;
          fetched.push({
            uid: msg.uid,
            source: msg.source,
            internalDate: msg.internalDate instanceof Date ? msg.internalDate : undefined,
            flags: msg.flags ? [...msg.flags] : [],
            labels: msg.labels ? [...msg.labels] : [],
          });
        }
      }
      return fetched;
    },
  };
}

/** Read an account's IMAP password from env override or macOS Keychain. */
export async function resolveAccountPassword(account: ImapAccountConfig): Promise<string> {
  const envKey = `SOLENOID_EMAIL_PASSWORD_${account.id.toUpperCase().replace(/[^A-Z0-9]/g, "_")}`;
  const fromEnv = process.env[envKey]?.trim();
  if (fromEnv) return fromEnv;

  if (process.platform !== "darwin") {
    throw new Error(`Missing password for account "${account.id}": set ${envKey} on non-macOS hosts`);
  }
  const service = account.keychainService ?? `solenoid-email:${account.id}`;
  const proc = Bun.spawn(
    ["security", "find-generic-password", "-s", service, "-a", account.username, "-w"],
    { stdout: "pipe", stderr: "pipe" },
  );
  const [stdout, exitCode] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
  if (exitCode !== 0 || !stdout.trim()) {
    throw new Error(
      `No Keychain password found for account "${account.id}" (service "${service}", account "${account.username}"). Run: bun run email:account add ...`,
    );
  }
  return stdout.trim();
}

export interface EmailSyncSink {
  enqueue(items: readonly EmailIngestPayload[]): Promise<EnqueueBatchResult>;
  reportStatus(status: EmailAccountStatusInput): Promise<void>;
}

export interface SyncAccountOptions {
  liveBatchSize?: number;
  backfillBatchSize?: number;
  liveOnly?: boolean;
  dryRun?: boolean;
  batchSize?: number;
}

export interface SyncAccountSummary {
  accountId: string;
  status: "ok" | "error";
  mailboxesSynced: number;
  fetched: number;
  enqueued: number;
  exempt: number;
  filtered: number;
  deduplicated: number;
  backfillComplete: boolean;
  error?: string;
}

export async function syncImapAccount(
  account: ImapAccountConfig,
  client: ImapClientAdapter,
  sink: EmailSyncSink,
  state: EmailCollectorState,
  options: SyncAccountOptions = {},
): Promise<SyncAccountSummary> {
  const accountId = account.id.toLowerCase();
  const batchSize = Math.min(500, Math.max(1, options.batchSize ?? 100));
  const accountCursors = (state.accounts[accountId] ??= {});

  let mailboxesSynced = 0;
  let fetched = 0;
  let enqueued = 0;
  let exempt = 0;
  let filtered = 0;
  let deduplicated = 0;

  try {
    await client.connect();
    const allBoxes = await client.listMailboxes();
    const targetBoxes = selectMailboxesToSync(allBoxes, account.mailboxes);
    const addresses = [account.address, ...account.aliases];

    for (const box of targetBoxes) {
      const opened = await client.openMailbox(box.path);
      try {
        const plan = planMailboxSync(opened.allUids, opened.uidValidity, accountCursors[box.path], {
          liveBatchSize: options.liveBatchSize,
          backfillBatchSize: options.backfillBatchSize,
          liveOnly: options.liveOnly,
        });

        const toFetch = [...plan.liveUids, ...plan.backfillUids];
        let earliestAt = plan.nextCursor.earliestAt;
        let latestAt = plan.nextCursor.latestAt;

        if (toFetch.length > 0) {
          const rawMessages = await client.fetchUids(toFetch);
          const payloads: EmailIngestPayload[] = [];
          for (const raw of rawMessages) {
            const payload = await parseRawEmailToIngest(raw.source, {
              account: accountId,
              accountAddresses: addresses,
              provider: account.provider,
              mailbox: box.path,
              specialUse: box.specialUse,
              uidValidity: opened.uidValidity,
              uid: raw.uid,
              internalDate: raw.internalDate,
              flags: raw.flags,
              labels: raw.labels,
            });
            payloads.push(payload);
            if (!earliestAt || payload.sentAt < earliestAt) earliestAt = payload.sentAt;
            if (!latestAt || payload.sentAt > latestAt) latestAt = payload.sentAt;
          }

          fetched += payloads.length;
          if (!options.dryRun) {
            for (let offset = 0; offset < payloads.length; offset += batchSize) {
              const res = await sink.enqueue(payloads.slice(offset, offset + batchSize));
              enqueued += res.enqueued;
              exempt += res.exempt;
              filtered += res.filtered ?? 0;
              deduplicated += res.deduplicated;
            }
          }
        }

        if (!options.dryRun) {
          accountCursors[box.path] = {
            ...plan.nextCursor,
            earliestAt,
            latestAt,
          };
        }
        mailboxesSynced += 1;
      } finally {
        opened.release();
      }
    }

    const cursors = Object.values(accountCursors);
    const totalSynced = cursors.reduce((sum, c) => sum + c.syncedCount, 0);
    const backfillComplete = cursors.length > 0 && cursors.every((c) => c.backfillComplete);
    const coverageFrom = cursors.map((c) => c.earliestAt).filter(Boolean).sort()[0] ?? null;
    const coverageTo = cursors.map((c) => c.latestAt).filter(Boolean).sort().at(-1) ?? null;

    if (!options.dryRun) {
      await sink.reportStatus({
        id: accountId,
        address: account.address,
        label: account.label,
        provider: account.provider,
        status: "ok",
        messageCount: totalSynced,
        coverageFrom,
        coverageTo,
        backfillComplete,
      });
    }

    return {
      accountId,
      status: "ok",
      mailboxesSynced,
      fetched,
      enqueued,
      exempt,
      filtered,
      deduplicated,
      backfillComplete,
    };
  } catch (error) {
    const rawMsg = error instanceof Error ? error.message : String(error);
    const sanitized = (rawMsg.split("\n")[0] ?? rawMsg).slice(0, 500);
    if (!options.dryRun) {
      try {
        await sink.reportStatus({
          id: accountId,
          address: account.address,
          label: account.label,
          provider: account.provider,
          status: "error",
          error: sanitized,
        });
      } catch {
        // Status reporting failure must not mask the original sync error.
      }
    }
    return {
      accountId,
      status: "error",
      mailboxesSynced,
      fetched,
      enqueued,
      exempt,
      filtered,
      deduplicated,
      backfillComplete: false,
      error: sanitized,
    };
  } finally {
    await client.close();
  }
}

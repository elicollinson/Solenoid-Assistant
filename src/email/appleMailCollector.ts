// Local Apple Mail collector for macOS (Mac Mini).
//
// Reads Apple Mail's local on-disk store (`~/Library/Mail/V10` / `V11` / `V9`)
// so accounts protected by Google Advanced Protection Program (which disables
// both App Passwords and unverified OAuth apps) and every other account signed
// into macOS Mail sync automatically with zero mail passwords or Keychain entries.
//
// How it works:
//   1. Resolves the latest `~/Library/Mail/V<n>` directory and copies
//      `MailData/Envelope Index` (+ `-wal` / `-shm`) into a temporary snapshot
//      so we never contend with a running Mail.app process.
//   2. Discovers all non-Junk/Spam/Trash/Drafts mailboxes and groups them by
//      Apple Mail account UUID, inferring each account's email address & label
//      from macOS Accounts (`Accounts4.sqlite`, if readable) or from Sent/Inbox
//      rows in `Envelope Index`.
//   3. Scans `.mbox` bundles once to locate `<ROWID>.emlx` / `<ROWID>.partial.emlx`
//      files across any macOS digit-sharding depth.
//   4. Plans live incremental messages (above `highestRowId`) first, followed by
//      a chunk of reverse-chronological historic backfill (walking downwards
//      from `backfillFloorRowId`) so fresh mail lands immediately while history
//      percolates through Solenoid's background prompt-injection scanning queue.
//   5. Strips the `.emlx` byte-length header and trailing Apple plist, normalizes
//      via `parseRawEmailToIngest`, POSTs to `POST /api/ingestion/enqueue`, and
//      reports per-account freshness to `POST /api/sources/emails/status`.
import { Database } from "bun:sqlite";
import { copyFile, mkdtemp, readdir, readFile, rm, stat } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { z } from "zod";
import type { EmailIngestPayload } from "../ingestion/adapters/email";
import type { EmailSyncSink, SyncAccountOptions, SyncAccountSummary } from "./imapCollector";
import { parseRawEmailToIngest } from "./mime";
import { extractEmailAddress, isJunkMailbox } from "./spam";

const SKIPPED_MAILBOX_LEAVES = new Set([
  "drafts",
  "draft",
  "outbox",
  "notes",
  "recovered messages",
  "synced notes",
]);

const SENT_MAILBOX_LEAVES = new Set([
  "sent",
  "sent messages",
  "sent mail",
  "sent items",
  "sent emails",
]);

export class AppleMailPermissionError extends Error {
  constructor(targetPath: string, cause?: unknown) {
    super(
      `Cannot read Apple Mail store at ${targetPath} (permission denied). ` +
        `Grant Full Disk Access to Terminal or your LaunchAgent binary in ` +
        `System Settings -> Privacy & Security -> Full Disk Access.`,
      { cause },
    );
    this.name = "AppleMailPermissionError";
  }
}

export const appleMailAccountOverrideSchema = z.object({
  /** Matches account id, Apple Mail UUID, or email address (case-insensitive substring). */
  match: z.string().trim().min(1).max(256),
  label: z.string().trim().min(1).max(200).optional(),
  address: z.string().trim().min(3).max(320).optional(),
  aliases: z.array(z.string().trim().min(3).max(320)).default([]),
  enabled: z.boolean().default(true),
});

export type AppleMailAccountOverride = z.infer<typeof appleMailAccountOverrideSchema>;

export const appleMailOverridesFileSchema = z.object({
  accounts: z.array(appleMailAccountOverrideSchema).default([]),
});

export interface AppleMailBackfillCursor {
  dateSec: number;
  rowId: number;
}

export interface AppleMailAccountCursor {
  highestRowId: number;
  /** Oldest `(dateSec, rowId)` already covered by initial sync / historic backfill. */
  backfillCursor?: AppleMailBackfillCursor;
  backfillComplete: boolean;
  earliestAt?: string;
  latestAt?: string;
  syncedCount: number;
}

export interface AppleMailCollectorState {
  accounts: Record<string, AppleMailAccountCursor>;
}

export interface ParsedAppleMailboxUrl {
  scheme: string;
  accountKey: string;
  mailboxName: string;
  embeddedAddress: string | null;
}

export interface DiscoveredAppleMailAccount {
  id: string;
  accountKey: string;
  scheme: string;
  address: string;
  aliases: string[];
  label: string;
  provider: string;
  mailboxes: string[];
  messageCount: number;
  enabled: boolean;
}

export interface AppleMailSyncPlan {
  liveRowIds: number[];
  backfillRowIds: number[];
  nextCursor: AppleMailAccountCursor;
}

export interface AppleMailSyncSummary extends SyncAccountSummary {
  address: string;
  label: string;
  provider: string;
  missingEmlx: number;
}

export interface EmlxLocation {
  filePath: string;
  partial: boolean;
}

function isPermissionError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const code = "code" in err ? String((err as { code?: unknown }).code ?? "") : "";
  const msg = err instanceof Error ? err.message : String(err);
  return (
    code === "EPERM" ||
    code === "EACCES" ||
    code === "SQLITE_CANTOPEN" ||
    msg.includes("Operation not permitted") ||
    msg.includes("permission denied")
  );
}

function safeDecodeURIComponent(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/** Convert an arbitrary string into a lowercase slug matching `emailAccountStatusSchema`. */
export function sanitizeAccountSlug(raw: string): string {
  const lower = raw.trim().toLowerCase();
  const out: string[] = [];
  let prevDash = false;
  for (let i = 0; i < lower.length && out.length < 64; i++) {
    const code = lower.charCodeAt(i);
    const ok = (code >= 97 && code <= 122) || (code >= 48 && code <= 57) || code === 46 || code === 95;
    if (ok) {
      out.push(lower[i]!);
      prevDash = false;
    } else if (!prevDash && out.length > 0) {
      out.push("-");
      prevDash = true;
    }
  }
  while (out.length > 0 && out.at(-1) === "-") out.pop();
  return out.length > 0 ? out.join("") : "account";
}

/** Parse an Apple Mail `mailboxes.url` value into scheme, account key, and mailbox path. */
export function parseAppleMailMailboxUrl(rawUrl: string): ParsedAppleMailboxUrl | null {
  const trimmed = rawUrl.trim();
  const sep = trimmed.indexOf("://");
  if (sep <= 0) return null;

  const scheme = trimmed.slice(0, sep).toLowerCase();
  const rest = trimmed.slice(sep + 3);
  const slash = rest.indexOf("/");
  if (slash < 0) return null;

  const rawAuthority = safeDecodeURIComponent(rest.slice(0, slash)).trim();
  const rawPath = rest.slice(slash + 1);
  const mailboxName = rawPath
    .split("/")
    .map((seg) => safeDecodeURIComponent(seg))
    .filter((seg) => seg.length > 0)
    .join("/");

  if (!mailboxName) return null;

  // Handle `local:///Archive` (empty authority) vs `imap://<UUID>/INBOX` vs `imap://user@host/INBOX`.
  if (scheme === "local" || !rawAuthority) {
    return {
      scheme,
      accountKey: "local",
      mailboxName,
      embeddedAddress: null,
    };
  }

  let embeddedAddress: string | null = null;
  if (rawAuthority.includes("@")) {
    const candidate = extractEmailAddress(rawAuthority.split(":")[0] ?? rawAuthority);
    if (candidate.includes("@") && candidate.includes(".")) embeddedAddress = candidate;
  }

  return {
    scheme,
    accountKey: rawAuthority,
    mailboxName,
    embeddedAddress,
  };
}

/** Whether an Apple Mail mailbox should be excluded (Junk, Spam, Trash, Drafts, Outbox, Notes). */
export function isSkippedAppleMailbox(mailboxName: string): boolean {
  if (isJunkMailbox(mailboxName)) return true;
  const segments = mailboxName
    .split("/")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  for (const seg of segments) {
    const clean = seg.endsWith(".mbox") ? seg.slice(0, -5) : seg;
    if (SKIPPED_MAILBOX_LEAVES.has(clean)) return true;
    if (isJunkMailbox(clean)) return true;
  }
  return false;
}

/** Whether a mailbox name represents a Sent folder (used to infer account owner address & outbound mail). */
export function isSentAppleMailbox(mailboxName: string): boolean {
  const leaf = mailboxName
    .split("/")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean)
    .at(-1);
  if (!leaf) return false;
  const clean = leaf.endsWith(".mbox") ? leaf.slice(0, -5) : leaf;
  return SENT_MAILBOX_LEAVES.has(clean);
}

/** Infer provider hint from account email address, mailbox hierarchy, and URL scheme. */
export function inferAppleMailProvider(
  address: string,
  mailboxes: readonly string[],
  scheme: string,
): string {
  const lowerAddr = address.toLowerCase();
  if (
    lowerAddr.endsWith("@gmail.com") ||
    lowerAddr.endsWith("@googlemail.com") ||
    mailboxes.some((m) => m.toLowerCase().startsWith("[gmail]/") || m.toLowerCase().startsWith("[google mail]/"))
  ) {
    return "gmail";
  }
  if (lowerAddr.endsWith("@icloud.com") || lowerAddr.endsWith("@me.com") || lowerAddr.endsWith("@mac.com")) {
    return "icloud";
  }
  if (lowerAddr.endsWith("@fastmail.com") || lowerAddr.endsWith("@fastmail.fm") || lowerAddr.endsWith("@fastmail.net")) {
    return "fastmail";
  }
  if (scheme === "ews") return "exchange";
  return "apple-mail";
}

/**
 * Extract raw RFC 5322 bytes from an Apple Mail `.emlx` (or `.partial.emlx`) file.
 *
 * Format:
 *   Line 1: ASCII byte length of the raw MIME message (terminated by `\n` or `\r\n`)
 *   Bytes [line1End .. line1End + byteLength]: raw RFC 5322 email
 *   Remainder: Apple XML plist metadata
 */
export function parseEmlxBuffer(raw: Buffer | Uint8Array): Buffer {
  const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
  if (buf.length === 0) return buf;

  const nl = buf.indexOf(0x0a);
  if (nl > 0 && nl <= 32) {
    const firstLine = buf.subarray(0, nl).toString("ascii").trim();
    let allDigits = firstLine.length > 0;
    for (let i = 0; i < firstLine.length; i++) {
      const c = firstLine.charCodeAt(i);
      if (c < 48 || c > 57) {
        allDigits = false;
        break;
      }
    }
    if (allDigits) {
      const declaredLen = Number.parseInt(firstLine, 10);
      const start = nl + 1;
      if (Number.isFinite(declaredLen) && declaredLen > 0) {
        if (start + declaredLen <= buf.length) {
          return buf.subarray(start, start + declaredLen);
        }
        // Truncated file (e.g. `.partial.emlx` with header larger than payload): strip trailing plist if present.
        const rest = buf.subarray(start);
        const xmlIdx = rest.indexOf("<?xml");
        const doctypeIdx = rest.indexOf("<!DOCTYPE plist");
        const cut = xmlIdx >= 0 ? xmlIdx : doctypeIdx;
        return cut >= 0 ? rest.subarray(0, cut) : rest;
      }
    }
  }

  // Fallback if buffer is already plain RFC 5322 or has trailing plist without length line.
  const xmlIdx = buf.indexOf("<?xml");
  const doctypeIdx = buf.indexOf("<!DOCTYPE plist");
  const cut = xmlIdx >= 0 ? xmlIdx : doctypeIdx;
  return cut >= 0 ? buf.subarray(0, cut) : buf;
}

/** Resolve the latest Apple Mail `V<n>` directory containing `MailData/Envelope Index`. */
export async function resolveAppleMailVersionDir(
  mailRoot: string = path.join(homedir(), "Library", "Mail"),
): Promise<{ versionDir: string; envelopeIndexPath: string }> {
  const resolvedRoot = path.resolve(mailRoot);

  // Direct version dir (e.g. `/path/to/V10` passed in tests or via env).
  const directIndex = path.join(resolvedRoot, "MailData", "Envelope Index");
  try {
    await stat(directIndex);
    return { versionDir: resolvedRoot, envelopeIndexPath: directIndex };
  } catch (err) {
    if (isPermissionError(err)) throw new AppleMailPermissionError(directIndex, err);
  }

  let entries;
  try {
    entries = await readdir(resolvedRoot, { withFileTypes: true });
  } catch (err) {
    if (isPermissionError(err)) throw new AppleMailPermissionError(resolvedRoot, err);
    throw new Error(`Apple Mail directory not found at ${resolvedRoot}: ${err instanceof Error ? err.message : String(err)}`);
  }

  const versionDirs: Array<{ version: number; dir: string }> = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
    if (!entry.name.startsWith("V") && !entry.name.startsWith("v")) continue;
    const numStr = entry.name.slice(1);
    if (!numStr || !/^[0-9]+$/.test(numStr)) continue;
    versionDirs.push({ version: Number.parseInt(numStr, 10), dir: path.join(resolvedRoot, entry.name) });
  }
  versionDirs.sort((a, b) => b.version - a.version);

  for (const candidate of versionDirs) {
    const idxPath = path.join(candidate.dir, "MailData", "Envelope Index");
    try {
      await stat(idxPath);
      return { versionDir: candidate.dir, envelopeIndexPath: idxPath };
    } catch (err) {
      if (isPermissionError(err)) throw new AppleMailPermissionError(idxPath, err);
    }
  }

  throw new Error(
    `No Apple Mail Envelope Index found under ${resolvedRoot}. Open Apple Mail at least once so it syncs your accounts.`,
  );
}

/** Parse `<ROWID>.emlx` or `<ROWID>.partial.emlx` filename into `{ rowId, partial }`. */
export function parseEmlxFilename(filename: string): { rowId: number; partial: boolean } | null {
  let stem: string;
  let partial = false;
  if (filename.endsWith(".partial.emlx")) {
    stem = filename.slice(0, -".partial.emlx".length);
    partial = true;
  } else if (filename.endsWith(".emlx")) {
    stem = filename.slice(0, -".emlx".length);
  } else {
    return null;
  }
  if (!stem || !/^[0-9]+$/.test(stem)) return null;
  const rowId = Number.parseInt(stem, 10);
  if (!Number.isSafeInteger(rowId) || rowId <= 0) return null;
  return { rowId, partial };
}

/**
 * Walk an Apple Mail `V<n>` directory to index every `.emlx` file by message `ROWID`.
 * Skips `MailData`, symlinks, and Junk/Spam/Trash/Drafts `.mbox` bundles.
 */
export async function scanEmlxFiles(versionDir: string): Promise<Map<number, EmlxLocation>> {
  const index = new Map<number, EmlxLocation>();
  const stack: string[] = [versionDir];

  while (stack.length > 0) {
    const current = stack.pop()!;
    let entries;
    try {
      entries = await readdir(current, { withFileTypes: true });
    } catch (err) {
      if (isPermissionError(err)) throw new AppleMailPermissionError(current, err);
      continue;
    }

    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const name = entry.name;
      if (name.startsWith(".")) continue;

      const fullPath = path.join(current, name);
      if (entry.isDirectory()) {
        if (current === versionDir && name === "MailData") continue;
        if (name.endsWith(".mbox")) {
          const cleanName = name.slice(0, -5);
          if (isSkippedAppleMailbox(cleanName)) continue;
        }
        // Skip attachment cache folders inside `.mbox` bundles.
        if (name === "Attachments") continue;
        stack.push(fullPath);
        continue;
      }

      if (!entry.isFile()) continue;
      const parsed = parseEmlxFilename(name);
      if (!parsed) continue;
      const existing = index.get(parsed.rowId);
      // Prefer complete `.emlx` over `.partial.emlx` if both exist on disk.
      if (!existing || (existing.partial && !parsed.partial)) {
        index.set(parsed.rowId, { filePath: fullPath, partial: parsed.partial });
      }
    }
  }

  return index;
}

/**
 * Best-effort read of macOS `~/Library/Accounts/Accounts4.sqlite` to map Apple
 * Mail account UUIDs to their configured email address and display label.
 */
export async function readMacOsAccountDirectory(
  accountsDbPath: string = path.join(homedir(), "Library", "Accounts", "Accounts4.sqlite"),
): Promise<Map<string, { address: string | null; label: string | null }>> {
  const map = new Map<string, { address: string | null; label: string | null }>();
  let snapDir: string | null = null;
  let db: Database | null = null;
  try {
    await stat(accountsDbPath);
    snapDir = await mkdtemp(path.join(tmpdir(), "solenoid-accounts-snap-"));
    const snapDb = path.join(snapDir, "Accounts4.sqlite");
    await copyFile(accountsDbPath, snapDb);
    for (const suffix of ["-wal", "-shm"]) {
      try {
        await copyFile(`${accountsDbPath}${suffix}`, `${snapDb}${suffix}`);
      } catch {
        // Optional WAL/SHM sidecars.
      }
    }
    db = new Database(snapDb, { readonly: true });
    const cols = new Set(
      (db.query("PRAGMA table_info(ZACCOUNT)").all() as Array<{ name: string }>).map((c) => c.name.toUpperCase()),
    );
    const hasParent = cols.has("ZPARENTACCOUNT") && cols.has("Z_PK");
    const rows = (
      hasParent
        ? db
            .query(
              `SELECT
                 child.ZIDENTIFIER AS id,
                 COALESCE(NULLIF(TRIM(child.ZUSERNAME), ''), NULLIF(TRIM(parent.ZUSERNAME), '')) AS username,
                 COALESCE(NULLIF(TRIM(child.ZACCOUNTDESCRIPTION), ''), NULLIF(TRIM(parent.ZACCOUNTDESCRIPTION), '')) AS label
               FROM ZACCOUNT child
               LEFT JOIN ZACCOUNT parent ON parent.Z_PK = child.ZPARENTACCOUNT
               WHERE child.ZIDENTIFIER IS NOT NULL`,
            )
            .all()
        : db
            .query(
              `SELECT ZIDENTIFIER AS id, ZUSERNAME AS username, ZACCOUNTDESCRIPTION AS label
               FROM ZACCOUNT
               WHERE ZIDENTIFIER IS NOT NULL`,
            )
            .all()
    ) as Array<{ id: string | null; username: string | null; label: string | null }>;
    for (const row of rows) {
      if (!row.id) continue;
      const username = row.username?.trim() ?? "";
      const address = username.includes("@") && username.includes(".") ? extractEmailAddress(username) : null;
      const label = row.label?.trim() || null;
      map.set(row.id.toUpperCase(), { address, label });
    }
  } catch {
    // Optional enrichment only; Envelope Index inference works without Accounts4.sqlite.
  } finally {
    db?.close();
    if (snapDir) await rm(snapDir, { recursive: true, force: true }).catch(() => {});
  }
  return map;
}

export interface AppleMailMessageStub {
  rowId: number;
  dateSec: number;
}

function compareByRecencyDesc(a: AppleMailMessageStub, b: AppleMailMessageStub): number {
  return b.dateSec - a.dateSec || b.rowId - a.rowId;
}

function isBeforeCursor(msg: AppleMailMessageStub, cursor: AppleMailBackfillCursor): boolean {
  return msg.dateSec < cursor.dateSec || (msg.dateSec === cursor.dateSec && msg.rowId < cursor.rowId);
}

/**
 * Pure sync planner supporting live incremental capture (via monotonic `ROWID`)
 * and true reverse-chronological historic backfill (via `(dateSec, rowId)`),
 * so fresh emails always land first even when Apple Mail imported older folders
 * with higher SQLite ROWIDs.
 */
export function planAppleMailSync(
  messages: readonly AppleMailMessageStub[],
  previous: AppleMailAccountCursor | undefined,
  options: { liveBatchSize?: number; backfillBatchSize?: number; liveOnly?: boolean } = {},
): AppleMailSyncPlan {
  const liveCap = Math.max(1, options.liveBatchSize ?? 200);
  const backfillCap = Math.max(0, options.liveOnly ? 0 : (options.backfillBatchSize ?? 100));

  if (messages.length === 0) {
    return {
      liveRowIds: [],
      backfillRowIds: [],
      nextCursor: {
        highestRowId: previous?.highestRowId ?? 0,
        backfillCursor: previous?.backfillCursor,
        backfillComplete: true,
        earliestAt: previous?.earliestAt,
        latestAt: previous?.latestAt,
        syncedCount: previous?.syncedCount ?? 0,
      },
    };
  }

  let maxRowId = 0;
  for (const m of messages) {
    if (m.rowId > maxRowId) maxRowId = m.rowId;
  }

  // First run: grab the newest `liveCap` messages by actual email timestamp,
  // record `highestRowId` for future live arrivals, and set `backfillCursor`
  // to walk backwards chronologically on subsequent runs.
  if (!previous || previous.highestRowId === 0) {
    const byRecency = [...messages].sort(compareByRecencyDesc);
    const initial = byRecency.slice(0, liveCap);
    const tail = initial.at(-1)!;
    return {
      liveRowIds: initial.map((m) => m.rowId),
      backfillRowIds: [],
      nextCursor: {
        highestRowId: maxRowId,
        backfillCursor: { dateSec: tail.dateSec, rowId: tail.rowId },
        backfillComplete: initial.length >= byRecency.length,
        syncedCount: initial.length,
      },
    };
  }

  // Incremental live pass: rows inserted into Envelope Index since the last tick.
  // If more than `liveCap` new rows arrived at once, advance monotonically by
  // ROWID so no new row is ever skipped, while still emitting newest-first.
  const newerByRowId = messages.filter((m) => m.rowId > previous.highestRowId).sort((a, b) => a.rowId - b.rowId);
  const liveChunk = newerByRowId.slice(0, liveCap);
  const nextHighest = liveChunk.length > 0 ? liveChunk.at(-1)!.rowId : previous.highestRowId;
  const liveRowIds = [...liveChunk].sort(compareByRecencyDesc).map((m) => m.rowId);

  // Historic backfill pass: walk backwards chronologically over rows <= previous.highestRowId.
  let backfillRowIds: number[] = [];
  let nextBackfillCursor = previous.backfillCursor;
  let backfillComplete = previous.backfillComplete;

  if (!backfillComplete && backfillCap > 0 && previous.backfillCursor) {
    const older = messages
      .filter((m) => m.rowId <= previous.highestRowId && isBeforeCursor(m, previous.backfillCursor!))
      .sort(compareByRecencyDesc);
    if (older.length === 0) {
      backfillComplete = true;
    } else {
      const chunk = older.slice(0, backfillCap);
      backfillRowIds = chunk.map((m) => m.rowId);
      const tail = chunk.at(-1)!;
      nextBackfillCursor = { dateSec: tail.dateSec, rowId: tail.rowId };
      backfillComplete = chunk.length >= older.length;
    }
  }

  return {
    liveRowIds,
    backfillRowIds,
    nextCursor: {
      highestRowId: nextHighest,
      backfillCursor: nextBackfillCursor,
      backfillComplete,
      earliestAt: previous.earliestAt,
      latestAt: previous.latestAt,
      syncedCount: previous.syncedCount + liveRowIds.length + backfillRowIds.length,
    },
  };
}

interface EnvelopeMessageRow {
  rowId: number;
  mailboxId: number;
  dateReceived: number | null;
  dateSent: number | null;
  read: number | null;
  flagged: number | null;
  senderAddress: string | null;
}

interface MailboxMeta {
  rowId: number;
  url: string;
  scheme: string;
  accountKey: string;
  accountId: string;
  mailboxName: string;
  embeddedAddress: string | null;
  isSent: boolean;
}

interface EnvelopeSnapshot {
  db: Database;
  cleanup: () => Promise<void>;
}

async function openEnvelopeSnapshot(envelopeIndexPath: string): Promise<EnvelopeSnapshot> {
  const snapDir = await mkdtemp(path.join(tmpdir(), "solenoid-apple-mail-snap-"));
  const snapPath = path.join(snapDir, "Envelope Index");
  try {
    await copyFile(envelopeIndexPath, snapPath);
    for (const suffix of ["-wal", "-shm"]) {
      try {
        await copyFile(`${envelopeIndexPath}${suffix}`, `${snapPath}${suffix}`);
      } catch {
        // Optional WAL/SHM sidecars.
      }
    }
    const db = new Database(snapPath, { readonly: true });
    return {
      db,
      cleanup: async () => {
        db.close();
        await rm(snapDir, { recursive: true, force: true }).catch(() => {});
      },
    };
  } catch (err) {
    await rm(snapDir, { recursive: true, force: true }).catch(() => {});
    if (isPermissionError(err)) throw new AppleMailPermissionError(envelopeIndexPath, err);
    throw err;
  }
}

function loadActiveMailboxes(db: Database): Map<number, MailboxMeta> {
  const rows = db.query("SELECT ROWID AS rowId, url FROM mailboxes WHERE url IS NOT NULL").all() as Array<{
    rowId: number;
    url: string;
  }>;

  const map = new Map<number, MailboxMeta>();
  for (const row of rows) {
    const parsed = parseAppleMailMailboxUrl(row.url);
    if (!parsed) continue;
    if (isSkippedAppleMailbox(parsed.mailboxName)) continue;

    const accountId =
      parsed.accountKey === "local" ? "apple-local" : `apple-${sanitizeAccountSlug(parsed.accountKey)}`;

    map.set(row.rowId, {
      rowId: row.rowId,
      url: row.url,
      scheme: parsed.scheme,
      accountKey: parsed.accountKey,
      accountId,
      mailboxName: parsed.mailboxName,
      embeddedAddress: parsed.embeddedAddress,
      isSent: isSentAppleMailbox(parsed.mailboxName),
    });
  }
  return map;
}

function getMessageColumns(db: Database): Set<string> {
  const rows = db.query("PRAGMA table_info(messages)").all() as Array<{ name: string }>;
  return new Set(rows.map((r) => r.name.toLowerCase()));
}

const QUERY_MESSAGES_FULL = `
  SELECT
    m.ROWID AS rowId,
    m.mailbox AS mailboxId,
    m.date_received AS dateReceived,
    m.date_sent AS dateSent,
    m.read AS read,
    m.flagged AS flagged,
    a.address AS senderAddress
  FROM messages m
  LEFT JOIN addresses a ON a.ROWID = m.sender
  WHERE m.mailbox = ?
    AND COALESCE(m.deleted, 0) = 0
  ORDER BY m.ROWID ASC
`;

const QUERY_MESSAGES_NO_DELETED = `
  SELECT
    m.ROWID AS rowId,
    m.mailbox AS mailboxId,
    m.date_received AS dateReceived,
    m.date_sent AS dateSent,
    m.read AS read,
    m.flagged AS flagged,
    a.address AS senderAddress
  FROM messages m
  LEFT JOIN addresses a ON a.ROWID = m.sender
  WHERE m.mailbox = ?
  ORDER BY m.ROWID ASC
`;

const QUERY_MESSAGES_MINIMAL = `
  SELECT
    m.ROWID AS rowId,
    m.mailbox AS mailboxId,
    NULL AS dateReceived,
    NULL AS dateSent,
    NULL AS read,
    NULL AS flagged,
    NULL AS senderAddress
  FROM messages m
  WHERE m.mailbox = ?
  ORDER BY m.ROWID ASC
`;

const QUERY_RECIPIENT_SAMPLE = `
  SELECT a.address AS address
  FROM messages m
  INNER JOIN recipients r ON r.message = m.ROWID
  INNER JOIN addresses a ON a.ROWID = r.address
  WHERE m.mailbox = ?
    AND COALESCE(r.type, 0) = 0
    AND a.address IS NOT NULL
  ORDER BY m.ROWID DESC
  LIMIT 200
`;

function queryAccountMessages(db: Database, mailboxIds: readonly number[]): EnvelopeMessageRow[] {
  if (mailboxIds.length === 0) return [];
  const cols = getMessageColumns(db);
  const hasStandardCols =
    cols.has("date_received") &&
    cols.has("date_sent") &&
    cols.has("read") &&
    cols.has("flagged") &&
    cols.has("sender") &&
    Boolean(db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'addresses'").get());

  const stmt = hasStandardCols
    ? db.query(cols.has("deleted") ? QUERY_MESSAGES_FULL : QUERY_MESSAGES_NO_DELETED)
    : db.query(QUERY_MESSAGES_MINIMAL);

  const out: EnvelopeMessageRow[] = [];
  for (const mailboxId of mailboxIds) {
    const rows = stmt.all(mailboxId) as EnvelopeMessageRow[];
    for (const row of rows) out.push(row);
  }
  out.sort((a, b) => a.rowId - b.rowId);
  return out;
}

function mostFrequentAddress(
  addresses: readonly string[],
  preferredDomains: readonly string[] = [],
): string | null {
  const counts = new Map<string, number>();
  for (const raw of addresses) {
    const addr = extractEmailAddress(raw);
    if (!addr.includes("@") || !addr.includes(".")) continue;
    counts.set(addr, (counts.get(addr) ?? 0) + 1);
  }

  const pickBest = (predicate?: (addr: string) => boolean): string | null => {
    let best: string | null = null;
    let bestCount = 0;
    for (const [addr, count] of counts) {
      if (predicate && !predicate(addr)) continue;
      if (count > bestCount || (count === bestCount && best !== null && addr.localeCompare(best) < 0)) {
        best = addr;
        bestCount = count;
      }
    }
    return best;
  };

  if (preferredDomains.length > 0) {
    const domainSet = new Set(preferredDomains.map((d) => d.toLowerCase()));
    const preferred = pickBest((addr) => {
      const at = addr.lastIndexOf("@");
      return at > 0 && domainSet.has(addr.slice(at + 1).toLowerCase());
    });
    if (preferred) return preferred;
  }

  return pickBest();
}

function inferRecipientAddress(
  db: Database,
  mailboxIds: readonly number[],
  preferredDomains: readonly string[] = [],
): string | null {
  if (mailboxIds.length === 0) return null;
  const hasRecipients = Boolean(
    db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'recipients'").get(),
  );
  const hasAddresses = Boolean(
    db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'addresses'").get(),
  );
  if (!hasRecipients || !hasAddresses) return null;

  const stmt = db.query(QUERY_RECIPIENT_SAMPLE);
  const collected: string[] = [];
  for (const mailboxId of mailboxIds) {
    const rows = stmt.all(mailboxId) as Array<{ address: string }>;
    for (const r of rows) collected.push(r.address);
    if (collected.length >= 200) break;
  }

  return mostFrequentAddress(collected, preferredDomains);
}

function findMatchingOverride(
  account: { id: string; accountKey: string; address: string },
  overrides: readonly AppleMailAccountOverride[],
): AppleMailAccountOverride | undefined {
  const needles = [account.id.toLowerCase(), account.accountKey.toLowerCase(), account.address.toLowerCase()];
  return overrides.find((o) => {
    const m = o.match.toLowerCase();
    return needles.some((n) => n === m || n.includes(m));
  });
}

function buildDiscoveredAccounts(
  db: Database,
  mailboxes: Map<number, MailboxMeta>,
  macOsAccounts: Map<string, { address: string | null; label: string | null }>,
  overrides: readonly AppleMailAccountOverride[],
): Array<{
  account: DiscoveredAppleMailAccount;
  mailboxIds: number[];
  messages: EnvelopeMessageRow[];
}> {
  const byAccount = new Map<string, MailboxMeta[]>();
  for (const box of mailboxes.values()) {
    const list = byAccount.get(box.accountId) ?? [];
    list.push(box);
    byAccount.set(box.accountId, list);
  }

  const results: Array<{
    account: DiscoveredAppleMailAccount;
    mailboxIds: number[];
    messages: EnvelopeMessageRow[];
  }> = [];

  for (const [accountId, boxes] of byAccount) {
    const first = boxes[0]!;
    const mailboxIds = boxes.map((b) => b.rowId);
    const messages = queryAccountMessages(db, mailboxIds);
    const sentBoxIds = new Set(boxes.filter((b) => b.isSent).map((b) => b.rowId));

    const macMeta = macOsAccounts.get(first.accountKey.toUpperCase());
    const sentSenders = messages
      .filter((m) => sentBoxIds.has(m.mailboxId) && m.senderAddress)
      .map((m) => m.senderAddress!);

    const mailboxNames = [...new Set(boxes.map((b) => b.mailboxName))].sort();
    const isGmailByFolder = mailboxNames.some(
      (m) => m.toLowerCase().startsWith("[gmail]/") || m.toLowerCase().startsWith("[google mail]/"),
    );
    const preferredDomains = isGmailByFolder ? ["gmail.com", "googlemail.com"] : [];

    const nonSentBoxIds = boxes
      .filter((b) => !b.isSent)
      .sort((a, b) => {
        const rank = (name: string) => (name.toUpperCase() === "INBOX" ? 0 : 1);
        return rank(a.mailboxName) - rank(b.mailboxName) || a.mailboxName.localeCompare(b.mailboxName);
      })
      .map((b) => b.rowId);

    const inferredAddress =
      macMeta?.address ??
      boxes.find((b) => b.embeddedAddress)?.embeddedAddress ??
      mostFrequentAddress(sentSenders, preferredDomains) ??
      inferRecipientAddress(db, nonSentBoxIds, preferredDomains) ??
      (first.accountKey === "local" ? "local@apple-mail.local" : `${accountId}@apple-mail.local`);

    const provider = inferAppleMailProvider(inferredAddress, mailboxNames, first.scheme);
    const override = findMatchingOverride(
      { id: accountId, accountKey: first.accountKey, address: inferredAddress },
      overrides,
    );

    const address = (override?.address ?? inferredAddress).toLowerCase();
    const defaultLabel =
      macMeta?.label ??
      (first.accountKey === "local"
        ? "On My Mac"
        : `${provider === "gmail" ? "Gmail" : provider === "icloud" ? "iCloud" : "Apple Mail"} (${address})`);

    results.push({
      account: {
        id: accountId,
        accountKey: first.accountKey,
        scheme: first.scheme,
        address,
        aliases: override?.aliases ?? [],
        label: override?.label ?? defaultLabel,
        provider,
        mailboxes: mailboxNames,
        messageCount: messages.length,
        enabled: override?.enabled ?? true,
      },
      mailboxIds,
      messages,
    });
  }

  return results.sort((a, b) => a.account.id.localeCompare(b.account.id));
}

export interface DiscoverAppleMailOptions {
  mailDir?: string;
  accountsDbPath?: string;
  overrides?: readonly AppleMailAccountOverride[];
}

/** Discover all accounts and message counts in Apple Mail without pushing anything. */
export async function discoverAppleMailAccounts(
  options: DiscoverAppleMailOptions = {},
): Promise<{ versionDir: string; accounts: DiscoveredAppleMailAccount[] }> {
  const { versionDir, envelopeIndexPath } = await resolveAppleMailVersionDir(options.mailDir);
  const macOsAccounts = await readMacOsAccountDirectory(options.accountsDbPath);
  const snapshot = await openEnvelopeSnapshot(envelopeIndexPath);
  try {
    const mailboxes = loadActiveMailboxes(snapshot.db);
    const discovered = buildDiscoveredAccounts(snapshot.db, mailboxes, macOsAccounts, options.overrides ?? []);
    return {
      versionDir,
      accounts: discovered.map((d) => d.account),
    };
  } finally {
    await snapshot.cleanup();
  }
}

export interface SyncAppleMailOptions extends SyncAccountOptions, DiscoverAppleMailOptions {
  /** Optional filter matching account id, email address, or label (case-insensitive substring). */
  accountFilter?: string | null;
}

/**
 * Sync all enabled Apple Mail accounts into Solenoid's scanning queue.
 * Live messages are prioritized ahead of reverse-chronological historic backfill.
 */
export async function syncAppleMail(
  sink: EmailSyncSink,
  state: AppleMailCollectorState,
  options: SyncAppleMailOptions = {},
): Promise<{ versionDir: string; summaries: AppleMailSyncSummary[] }> {
  const { versionDir, envelopeIndexPath } = await resolveAppleMailVersionDir(options.mailDir);
  const [macOsAccounts, emlxMap] = await Promise.all([
    readMacOsAccountDirectory(options.accountsDbPath),
    scanEmlxFiles(versionDir),
  ]);

  const snapshot = await openEnvelopeSnapshot(envelopeIndexPath);
  const summaries: AppleMailSyncSummary[] = [];

  try {
    const mailboxes = loadActiveMailboxes(snapshot.db);
    const discovered = buildDiscoveredAccounts(snapshot.db, mailboxes, macOsAccounts, options.overrides ?? []);
    const filter = options.accountFilter?.trim().toLowerCase() || null;
    const batchSize = Math.min(500, Math.max(1, options.batchSize ?? 100));

    for (const entry of discovered) {
      const { account, messages } = entry;
      if (!account.enabled) continue;
      if (
        filter &&
        !account.id.toLowerCase().includes(filter) &&
        !account.address.toLowerCase().includes(filter) &&
        !account.label.toLowerCase().includes(filter)
      ) {
        continue;
      }

      const byRowId = new Map<number, EnvelopeMessageRow>();
      for (const m of messages) byRowId.set(m.rowId, m);

      const plan = planAppleMailSync(
        messages.map((m) => ({
          rowId: m.rowId,
          dateSec: Number.isFinite(m.dateReceived ?? m.dateSent) ? Number(m.dateReceived ?? m.dateSent ?? 0) : 0,
        })),
        state.accounts[account.id],
        {
          liveBatchSize: options.liveBatchSize,
          backfillBatchSize: options.backfillBatchSize,
          liveOnly: options.liveOnly,
        },
      );

      let fetched = 0;
      let enqueued = 0;
      let exempt = 0;
      let filtered = 0;
      let deduplicated = 0;
      let missingEmlx = 0;
      let earliestAt = plan.nextCursor.earliestAt;
      let latestAt = plan.nextCursor.latestAt;
      const accountAddresses = [account.address, ...account.aliases];

      try {
        const targetRowIds = [...plan.liveRowIds, ...plan.backfillRowIds];
        const pendingPayloads: EmailIngestPayload[] = [];

        const flushBatch = async () => {
          if (pendingPayloads.length === 0) return;
          const batch = pendingPayloads.splice(0, pendingPayloads.length);
          if (options.dryRun) return;
          const res = await sink.enqueue(batch);
          enqueued += res.enqueued;
          exempt += res.exempt;
          filtered += res.filtered ?? 0;
          deduplicated += res.deduplicated;
        };

        for (const rowId of targetRowIds) {
          const loc = emlxMap.get(rowId);
          if (!loc) {
            missingEmlx++;
            continue;
          }
          const row = byRowId.get(rowId);
          const box = row ? mailboxes.get(row.mailboxId) : undefined;
          if (!row || !box) continue;

          let rawEmlx: Buffer;
          try {
            rawEmlx = await readFile(loc.filePath);
          } catch {
            missingEmlx++;
            continue;
          }

          const rawRfc5322 = parseEmlxBuffer(rawEmlx);
          if (rawRfc5322.length === 0) {
            missingEmlx++;
            continue;
          }

          const flags: string[] = [];
          if (row.read === 1) flags.push("\\Seen");
          if (row.flagged === 1) flags.push("\\Flagged");

          const epochSec = row.dateReceived ?? row.dateSent;
          const internalDate =
            epochSec !== null && Number.isFinite(epochSec) && epochSec > 0 ? new Date(epochSec * 1000) : undefined;

          // If this message lives in the account's Sent mailbox, include its sender
          // address as an account address so outbound messages sent via aliases are
          // still marked `isFromMe: true`.
          const effectiveAddresses =
            box.isSent && row.senderAddress
              ? [...accountAddresses, extractEmailAddress(row.senderAddress)]
              : accountAddresses;

          const payload = await parseRawEmailToIngest(rawRfc5322, {
            account: account.id,
            accountAddresses: effectiveAddresses,
            provider: account.provider,
            mailbox: box.mailboxName,
            uidValidity: row.mailboxId,
            uid: rowId,
            internalDate,
            flags,
          });

          fetched++;
          if (!earliestAt || payload.sentAt < earliestAt) earliestAt = payload.sentAt;
          if (!latestAt || payload.sentAt > latestAt) latestAt = payload.sentAt;
          pendingPayloads.push(payload);

          if (pendingPayloads.length >= batchSize) {
            await flushBatch();
          }
        }

        await flushBatch();

        const nextCursor: AppleMailAccountCursor = {
          ...plan.nextCursor,
          earliestAt,
          latestAt,
        };
        if (!options.dryRun) {
          state.accounts[account.id] = nextCursor;
          await sink.reportStatus({
            id: account.id,
            address: account.address,
            label: account.label,
            provider: account.provider,
            status: "ok",
            messageCount: nextCursor.syncedCount,
            coverageFrom: earliestAt ?? null,
            coverageTo: latestAt ?? null,
            backfillComplete: nextCursor.backfillComplete,
          });
        }

        summaries.push({
          accountId: account.id,
          address: account.address,
          label: account.label,
          provider: account.provider,
          status: "ok",
          mailboxesSynced: account.mailboxes.length,
          fetched,
          enqueued,
          exempt,
          filtered,
          deduplicated,
          missingEmlx,
          backfillComplete: nextCursor.backfillComplete,
        });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        if (!options.dryRun) {
          await sink
            .reportStatus({
              id: account.id,
              address: account.address,
              label: account.label,
              provider: account.provider,
              status: "error",
              error: message.slice(0, 500),
            })
            .catch(() => {});
        }
        summaries.push({
          accountId: account.id,
          address: account.address,
          label: account.label,
          provider: account.provider,
          status: "error",
          mailboxesSynced: account.mailboxes.length,
          fetched,
          enqueued,
          exempt,
          filtered,
          deduplicated,
          missingEmlx,
          backfillComplete: state.accounts[account.id]?.backfillComplete ?? false,
          error: message,
        });
      }
    }
  } finally {
    await snapshot.cleanup();
  }

  return { versionDir, summaries };
}

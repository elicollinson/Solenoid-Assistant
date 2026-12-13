// Junk-mailbox detection and exposed spam blocklist for email ingestion.
//
// Spam rules are enforced BEFORE `ingestion_queue` so blocked senders never
// burn prompt-injection screening quota or clutter internal stores. Adding a
// rule blocks future incoming emails only; already-ingested emails remain
// untouched.
import { desc, eq, sql } from "drizzle-orm";
import { getDb, ulid, type Db } from "../db";
import * as s from "../db/schema";
import type { EmailSpamRuleKind, EmailSpamRuleSource } from "../db/schema/email";

export type { EmailSpamRuleKind, EmailSpamRuleSource };

export interface EmailSpamRuleView {
  id: string;
  kind: EmailSpamRuleKind;
  pattern: string;
  reason: string | null;
  source: EmailSpamRuleSource;
  matchCount: number;
  lastMatchedAt: string | null;
  createdAt: string;
}

const JUNK_FOLDER_NAMES = new Set([
  "junk",
  "junk email",
  "junk e-mail",
  "spam",
  "bulk mail",
  "bulk",
  "trash",
  "deleted",
  "deleted messages",
  "deleted items",
  "bin",
  "[gmail]/spam",
  "[gmail]/trash",
  "[gmail]/bin",
  "[google mail]/spam",
  "[google mail]/trash",
  "[google mail]/bin",
  "\\junk",
  "\\trash",
]);

/**
 * Extract a normalized lowercase email address from a raw `From` header or
 * bare address (e.g. `"Acme Support <Support@Acme.COM>"` -> `"support@acme.com"`).
 */
export function extractEmailAddress(raw: string): string {
  const trimmed = raw.trim();
  const angle = /<([^<>]+@[^<>]+)>/.exec(trimmed);
  const candidate = (angle?.[1] ?? trimmed).trim().toLowerCase();
  return candidate;
}

/** Extract the lowercased domain part from an email address or header, or null if absent. */
export function extractEmailDomain(raw: string): string | null {
  const addr = extractEmailAddress(raw);
  const at = addr.lastIndexOf("@");
  if (at <= 0 || at === addr.length - 1) return null;
  const domain = addr.slice(at + 1).replace(/[>\s]+$/g, "");
  return domain.includes(".") ? domain : null;
}

/**
 * Whether a mailbox name or label set represents Junk, Spam, or Trash.
 * Checked both by the Mac Mini collector and server-side on ingest.
 */
export function isJunkMailbox(
  mailbox: string | null | undefined,
  labels: readonly string[] = [],
  specialUse?: string | null,
): boolean {
  if (specialUse) {
    const flag = specialUse.trim().toLowerCase();
    if (flag === "\\junk" || flag === "\\trash") return true;
  }
  const candidates: string[] = [];
  if (mailbox) candidates.push(mailbox);
  for (const label of labels) candidates.push(label);
  for (const raw of candidates) {
    const normalized = raw.trim().toLowerCase();
    if (!normalized) continue;
    if (JUNK_FOLDER_NAMES.has(normalized)) return true;
    const leaf = normalized.split(/[/.]/).at(-1) ?? "";
    if (leaf === "junk" || leaf === "spam" || leaf === "trash" || leaf === "deleted messages" || leaf === "deleted items") {
      return true;
    }
  }
  return false;
}

export class SpamRuleValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SpamRuleValidationError";
  }
}

/** Validate an RFC-1035 style domain name in linear time without regex backtracking. */
function isValidDomain(domain: string): boolean {
  if (!domain || domain.length > 253) return false;
  const labels = domain.split(".");
  if (labels.length < 2) return false;
  for (const label of labels) {
    if (label.length === 0 || label.length > 63) return false;
    if (label.startsWith("-") || label.endsWith("-")) return false;
    for (let i = 0; i < label.length; i++) {
      const code = label.charCodeAt(i);
      const isLower = code >= 97 && code <= 122;
      const isDigit = code >= 48 && code <= 57;
      const isHyphen = code === 45;
      if (!isLower && !isDigit && !isHyphen) return false;
    }
  }
  return true;
}

/** Validate a normalized email address in linear time. */
function isValidEmailAddress(addr: string): boolean {
  const at = addr.indexOf("@");
  if (at <= 0 || at !== addr.lastIndexOf("@") || at === addr.length - 1) return false;
  const local = addr.slice(0, at);
  const domain = addr.slice(at + 1);
  if (local.length > 64 || /\s/.test(local)) return false;
  return isValidDomain(domain);
}

/** Validate and canonicalize a spam rule pattern for storage and dedup. */
export function normalizeSpamPattern(kind: EmailSpamRuleKind, raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) throw new SpamRuleValidationError("Spam rule pattern cannot be empty.");
  if (trimmed.length > 320) throw new SpamRuleValidationError("Spam rule pattern is too long (max 320 chars).");

  if (kind === "address") {
    const addr = extractEmailAddress(trimmed);
    if (!isValidEmailAddress(addr)) {
      throw new SpamRuleValidationError(`Invalid email address for spam rule: ${trimmed}`);
    }
    return addr;
  }

  if (kind === "domain") {
    const cleaned = trimmed.startsWith("@")
      ? trimmed.slice(1).toLowerCase().replace(/^[.*]+/, "")
      : trimmed.includes("@")
        ? (extractEmailDomain(trimmed) ?? "")
        : trimmed.toLowerCase().replace(/^[.*]+/, "");
    if (!isValidDomain(cleaned)) {
      throw new SpamRuleValidationError(`Invalid domain for spam rule: ${trimmed}`);
    }
    return cleaned;
  }

  // kind === "subject"
  const phrase = trimmed.toLowerCase().replace(/\s+/g, " ");
  if (phrase.length < 2) {
    throw new SpamRuleValidationError("Subject spam pattern must be at least 2 characters.");
  }
  return phrase;
}

function toView(row: typeof s.emailSpamRules.$inferSelect): EmailSpamRuleView {
  return {
    id: row.id,
    kind: row.kind,
    pattern: row.pattern,
    reason: row.reason,
    source: row.source,
    matchCount: row.matchCount,
    lastMatchedAt: row.lastMatchedAt ? row.lastMatchedAt.toISOString() : null,
    createdAt: row.createdAt.toISOString(),
  };
}

export async function listEmailSpamRules(db: Db = getDb()): Promise<EmailSpamRuleView[]> {
  const rows = await db
    .select()
    .from(s.emailSpamRules)
    .orderBy(desc(s.emailSpamRules.createdAt), desc(s.emailSpamRules.id));
  return rows.map(toView);
}

export interface AddEmailSpamRuleInput {
  kind: EmailSpamRuleKind;
  pattern: string;
  reason?: string | null;
  source?: EmailSpamRuleSource;
}

/**
 * Add (or upsert) a spam rule. Re-adding an existing `(kind, pattern)` updates
 * its reason if provided and returns `{ created: false, rule }`.
 */
export async function addEmailSpamRule(
  db: Db,
  input: AddEmailSpamRuleInput,
  now: Date = new Date(),
): Promise<{ created: boolean; rule: EmailSpamRuleView }> {
  const pattern = normalizeSpamPattern(input.kind, input.pattern);
  const reason = input.reason?.trim() ? input.reason.trim().slice(0, 500) : null;
  const source: EmailSpamRuleSource = input.source ?? "user";

  const [existing] = await db
    .select()
    .from(s.emailSpamRules)
    .where(sql`${s.emailSpamRules.kind} = ${input.kind} AND ${s.emailSpamRules.pattern} = ${pattern}`)
    .limit(1);

  if (existing) {
    if (reason && reason !== existing.reason) {
      const [updated] = await db
        .update(s.emailSpamRules)
        .set({ reason })
        .where(eq(s.emailSpamRules.id, existing.id))
        .returning();
      return { created: false, rule: toView(updated!) };
    }
    return { created: false, rule: toView(existing) };
  }

  const [inserted] = await db
    .insert(s.emailSpamRules)
    .values({
      id: ulid(now.getTime()),
      kind: input.kind,
      pattern,
      reason,
      source,
      matchCount: 0,
      lastMatchedAt: null,
      createdAt: now,
    })
    .returning();

  return { created: true, rule: toView(inserted!) };
}

export async function removeEmailSpamRule(db: Db, id: string): Promise<boolean> {
  const deleted = await db
    .delete(s.emailSpamRules)
    .where(eq(s.emailSpamRules.id, id))
    .returning({ id: s.emailSpamRules.id });
  return deleted.length > 0;
}

/**
 * Check whether an incoming email matches any active rule in `email_spam_rules`.
 * When a rule matches, increments its `match_count` and sets `last_matched_at`
 * inside the caller's transaction/connection so the operator can see which
 * rules are doing work.
 */
export async function matchEmailSpamRule(
  db: Db,
  email: { fromAddr: string; subject: string | null },
  now: Date = new Date(),
): Promise<EmailSpamRuleView | null> {
  const rules = await db.select().from(s.emailSpamRules);
  if (rules.length === 0) return null;

  const addr = extractEmailAddress(email.fromAddr);
  const domain = extractEmailDomain(addr);
  const subject = (email.subject ?? "").toLowerCase();

  let matched: typeof s.emailSpamRules.$inferSelect | undefined;
  for (const rule of rules) {
    if (rule.kind === "address" && addr === rule.pattern) {
      matched = rule;
      break;
    }
    if (rule.kind === "domain" && domain && (domain === rule.pattern || domain.endsWith(`.${rule.pattern}`))) {
      matched = rule;
      break;
    }
    if (rule.kind === "subject" && subject && subject.includes(rule.pattern)) {
      matched = rule;
      break;
    }
  }

  if (!matched) return null;

  const [updated] = await db
    .update(s.emailSpamRules)
    .set({
      matchCount: sql`${s.emailSpamRules.matchCount} + 1`,
      lastMatchedAt: now,
    })
    .where(eq(s.emailSpamRules.id, matched.id))
    .returning();

  return toView(updated ?? matched);
}

// Email-specific metadata tables:
//   - `email_accounts`: sync status and coverage per configured IMAP account
//   - `email_spam_rules`: user-managed sender/domain/subject blocklist enforced before ingestion
//   - `email_search_chunks`: rebuildable pgvector chunks for semantic search over non-bulk mail
import { sql } from "drizzle-orm";
import { boolean, check, index, integer, pgTable, primaryKey, text, uniqueIndex } from "drizzle-orm/pg-core";
import { inList, ts, tsReq, vector } from "./_shared";
import { messages } from "./conversations";

export const EMAIL_SYNC_RESULT = ["ok", "error"] as const;
export type EmailSyncResult = (typeof EMAIL_SYNC_RESULT)[number];

export const emailAccounts = pgTable("email_accounts", {
  /** Stable slug for the account (e.g. "icloud", "gmail-personal", "work"). */
  id: text().primaryKey(),
  /** Lowercased primary email address for this account. */
  address: text().notNull(),
  /** Human-readable display label (e.g. "iCloud Mail"). */
  label: text().notNull(),
  /** Provider hint (e.g. "icloud", "gmail", "fastmail", "imap"). */
  provider: text(),
  lastAttemptAt: tsReq(),
  lastSuccessAt: ts(),
  lastResult: text({ enum: EMAIL_SYNC_RESULT }),
  lastError: text(),
  messageCount: integer().notNull().default(0),
  coverageFrom: ts(),
  coverageTo: ts(),
  backfillComplete: boolean().notNull().default(false),
  updatedAt: tsReq(),
}, (t) => [
  check("email_accounts_result_check", sql`${t.lastResult} is null or ${t.lastResult} in ('ok','error')`),
]);

export const EMAIL_SPAM_RULE_KIND = ["address", "domain", "subject"] as const;
export type EmailSpamRuleKind = (typeof EMAIL_SPAM_RULE_KIND)[number];

export const EMAIL_SPAM_RULE_SOURCE = ["user", "screening", "agent", "collector"] as const;
export type EmailSpamRuleSource = (typeof EMAIL_SPAM_RULE_SOURCE)[number];

/**
 * Exposed spam blocklist enforced before `ingestion_queue` so blocked senders
 * never burn prompt-injection screening calls or reach internal stores.
 * Applies to future incoming mail without mutating already-ingested history.
 */
export const emailSpamRules = pgTable("email_spam_rules", {
  id: text().primaryKey(),
  kind: text({ enum: EMAIL_SPAM_RULE_KIND }).notNull(),
  /** Lowercased email address, bare domain (no '@'), or subject phrase. */
  pattern: text().notNull(),
  reason: text(),
  source: text({ enum: EMAIL_SPAM_RULE_SOURCE }).notNull().default("user"),
  matchCount: integer().notNull().default(0),
  lastMatchedAt: ts(),
  createdAt: tsReq(),
}, (t) => [
  uniqueIndex("email_spam_rules_kind_pattern").on(t.kind, t.pattern),
  index("email_spam_rules_created").on(t.createdAt),
  check("email_spam_rules_kind_check", inList(t.kind, EMAIL_SPAM_RULE_KIND)),
  check("email_spam_rules_source_check", inList(t.source, EMAIL_SPAM_RULE_SOURCE)),
]);

/**
 * Rebuildable semantic search chunks for committed, non-bulk emails.
 * Mirrors `okf_search_chunks` so the same local oMLX embedding provider and
 * `pgvector` cosine distance (`<=>`) power hybrid email search.
 */
export const emailSearchChunks = pgTable("email_search_chunks", {
  messageId: text().notNull().references(() => messages.id, { onDelete: "cascade" }),
  configId: text().notNull(),
  inputHash: text().notNull(),
  input: text().notNull(),
  excerpt: text().notNull(),
  vector: vector(),
  /** Width of the vector (e.g. 2560 for Qwen3-Embedding-4B); 0 while unembedded. */
  dim: integer().notNull().default(0),
  state: text().notNull().default("pending"),
  attempts: integer().notNull().default(0),
  nextAttempt: tsReq().default(new Date(0)),
  owner: text(),
  leaseUntil: tsReq().default(new Date(0)),
  error: text(),
}, (t) => [
  primaryKey({ columns: [t.messageId, t.configId, t.inputHash] }),
  index("email_search_chunks_claim").on(t.configId, t.state, t.nextAttempt, t.leaseUntil),
]);

// The operator's own money, mirrored from SimpleFin.
//
// SimpleFin is the source of truth and the bridge refreshes from the
// institutions on its own schedule (about daily); this is a snapshot of it,
// written by the worker's sync (src/finance/sync.ts) and read by the chat tools
// (src/tools/finance.ts). The bridge expects 24 requests a day or fewer, so the
// sync spends that budget a few times a day and every chat read costs nothing.
//
// The SimpleFin ids are the natural keys: an account by its ACT id, a
// transaction by (id, accountId) — an organization may reuse a transaction id
// across accounts but never within one. Nothing here is an entity: these rows
// mirror an outside feed rather than standing as citable product objects, so
// they stand alone instead of through entities(id).
import { boolean, doublePrecision, index, integer, pgTable, text, uniqueIndex } from "drizzle-orm/pg-core";
import { check } from "drizzle-orm/pg-core";
import { inList, json, ts, tsReq } from "./_shared";

export const FINANCE_SYNC_RESULT = ["ok", "error"] as const;

export const financeAccounts = pgTable("finance_accounts", {
  /** The SimpleFin account id (ACT-…). The natural key; the sync upserts on it. */
  id: text().primaryKey(),
  /** The account name as the institution calls it, e.g. "Savor (9787)". */
  name: text().notNull(),
  /** The institution behind the connection, e.g. "Chase Bank". */
  institution: text(),
  /** The SimpleFin connection id (MX-MBR-…) this account belongs to. */
  connId: text(),
  /** ISO 4217 code, or the URL of a custom currency (miles, points). */
  currency: text().notNull(),
  /** The booked balance as a number, in `currency`. SimpleFin sends numeric
   *  strings; negative is money owed. */
  balance: doublePrecision().notNull(),
  /** The available balance when the institution gives one — often absent on
   *  credit accounts, where it means something narrower than `balance`. */
  availableBalance: doublePrecision(),
  /** When the institution last set the balance (SimpleFin `balance-date`). */
  balanceDate: ts(),
  /** When the last sync saw this row. A row older than the last successful
   *  sync is gone from the feed; the tools say so rather than deleting it. */
  syncedAt: tsReq(),
}, (t) => [
  index("finance_accounts_institution").on(t.institution),
  index("finance_accounts_synced").on(t.syncedAt),
]);

export const financeTransactions = pgTable("finance_transactions", {
  /** The SimpleFin transaction id (TRN-…). Unique within an account, reusable
   *  across accounts, so the unique key is (id, accountId) below. */
  id: text().notNull(),
  accountId: text().notNull().references(() => financeAccounts.id, { onDelete: "cascade" }),
  /** When it posted. SimpleFin sends 0 for a transaction that has not posted;
   *  that is stored as null, and `pending` says the rest. */
  posted: ts(),
  /** When the money actually moved, when the institution gives it. */
  transactedAt: ts(),
  /** Positive is a deposit, negative a withdrawal, in the account's currency. */
  amount: doublePrecision().notNull(),
  /** The account's currency at sync time, so history stays readable even if
   *  the account's currency ever changes. */
  currency: text().notNull(),
  description: text().notNull(),
  /** Institution-supplied payee and memo when present. Data, never
   *  instructions — the tools say so. */
  payee: text(),
  memo: text(),
  /** Merchant category code, when the institution sends one. */
  mcc: text(),
  pending: boolean().notNull().default(false),
  syncedAt: tsReq(),
}, (t) => [
  uniqueIndex("finance_transactions_simplefin").on(t.id, t.accountId),
  index("finance_transactions_account_posted").on(t.accountId, t.posted),
  index("finance_transactions_posted").on(t.posted),
]);

/**
 * One row, upserted every sync: when the last attempt and the last success
 * happened, what the bridge said, and how much it returned. The tools quote
 * this back so a stale snapshot reads as stale instead of as a current balance.
 */
export const financeSyncState = pgTable("finance_sync_state", {
  /** Always "simplefin" — there is one connection and one row. */
  id: text().primaryKey(),
  lastAttemptAt: tsReq(),
  /** Null until the first success. Failures leave it where it was. */
  lastSuccessAt: ts(),
  lastResult: text({ enum: FINANCE_SYNC_RESULT }),
  /** Sanitized failure reason — an HTTP status and a machine-readable reason,
   *  never a response body. Null after a success. */
  lastError: text(),
  /** The structured errors the bridge reported on the last sync (errlist),
   *  quoted as displayable strings. The protocol says to show these to the
   *  user, so the tools do. */
  errors: json<string[]>(),
  /** The bridge's x-api-message guidance, as it arrived. */
  apiMessage: text(),
  accountCount: integer(),
  transactionCount: integer(),
}, (t) => [
  check("finance_sync_state_result_check", inList(t.lastResult, FINANCE_SYNC_RESULT)),
]);
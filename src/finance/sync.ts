// Snapshot SimpleFin into the database.
//
// The worker calls this on a timer (six hours) and once at boot;
// scripts/finance-sync.ts runs it by hand. The bridge expects 24 requests a
// day or fewer and refreshes from the institutions about daily, so a few
// syncs a day is the whole budget — and every chat read after that is a local
// query that costs nothing.
//
// The sync is additive and idempotent: rows upsert on the SimpleFin natural
// keys, so re-reading the same window moves nothing. Accounts the
// feed stops returning are NOT deleted — an institution can have a bad day —
// their `syncedAt` simply falls behind the last success, and the tools say
// which rows that means. A failed sync leaves the previous snapshot exactly
// as it was and records why, sanitized, in the sync state row.
import type { Db } from "../db";
import * as s from "../db/schema";
import { fetchSimpleFinAccountSet, type SimpleFinAccountSet } from "./simplefin";

/** The one sync-state row's id. */
export const FINANCE_SYNC_ID = "simplefin";

export interface FinanceSyncResult {
  status: "ok" | "error";
  accounts: number;
  transactions: number;
  /** Displayable errlist strings from the last successful read. */
  errors: string[];
  apiMessage: string | null;
  /** Sanitized failure reason, when status is "error". */
  message?: string;
}

export async function syncFinance(db: Db, options: { signal?: AbortSignal; now?: Date } = {}): Promise<FinanceSyncResult> {
  const now = options.now ?? new Date();
  let set: SimpleFinAccountSet;
  try {
    set = await fetchSimpleFinAccountSet({ signal: options.signal, now });
  } catch (error) {
    // The message is already sanitized at the source (status + fixed reason,
    // never a body). Record it against the attempt, keep lastSuccessAt where
    // it was, and let the caller decide how loud to be.
    const message = error instanceof Error ? error.message : String(error);
    try {
      await recordFailure(db, now, message);
    } catch {
      // The state write itself failed; nothing more this process can do.
    }
    return { status: "error", accounts: 0, transactions: 0, errors: [], apiMessage: null, message };
  }

  let transactionCount = 0;
  await db.transaction(async (t) => {
    for (const account of set.accounts) {
      await t.insert(s.financeAccounts).values({
        id: account.id,
        name: account.name,
        institution: account.institution,
        connId: account.connId,
        currency: account.currency,
        balance: account.balance,
        availableBalance: account.availableBalance,
        balanceDate: account.balanceDate,
        syncedAt: set.syncedAt,
      }).onConflictDoUpdate({
        target: s.financeAccounts.id,
        set: {
          name: account.name,
          institution: account.institution,
          connId: account.connId,
          currency: account.currency,
          balance: account.balance,
          availableBalance: account.availableBalance,
          balanceDate: account.balanceDate,
          syncedAt: set.syncedAt,
        },
      });
      for (const txn of account.transactions) {
        transactionCount += 1;
        await t.insert(s.financeTransactions).values({
          id: txn.id,
          accountId: account.id,
          posted: txn.postedAt,
          transactedAt: txn.transactedAt,
          amount: txn.amount,
          currency: account.currency,
          description: txn.description,
          payee: txn.payee,
          memo: txn.memo,
          mcc: txn.mcc,
          pending: txn.pending,
          syncedAt: set.syncedAt,
        }).onConflictDoUpdate({
          // The transaction id is unique within an account but an
          // organization may reuse it across accounts, so the key is the pair.
          target: [s.financeTransactions.id, s.financeTransactions.accountId],
          set: {
            posted: txn.postedAt,
            transactedAt: txn.transactedAt,
            amount: txn.amount,
            currency: account.currency,
            description: txn.description,
            payee: txn.payee,
            memo: txn.memo,
            mcc: txn.mcc,
            pending: txn.pending,
            syncedAt: set.syncedAt,
          },
        });
      }
    }
    await t.insert(s.financeSyncState).values({
      id: FINANCE_SYNC_ID,
      lastAttemptAt: now,
      lastSuccessAt: now,
      lastResult: "ok",
      lastError: null,
      errors: set.errors,
      apiMessage: set.apiMessage,
      accountCount: set.accounts.length,
      transactionCount,
    }).onConflictDoUpdate({
      target: s.financeSyncState.id,
      set: {
        lastAttemptAt: now,
        lastSuccessAt: now,
        lastResult: "ok",
        lastError: null,
        errors: set.errors,
        apiMessage: set.apiMessage,
        accountCount: set.accounts.length,
        transactionCount,
      },
    });
  });
  return { status: "ok", accounts: set.accounts.length, transactions: transactionCount, errors: set.errors, apiMessage: set.apiMessage };
}

/** A failed attempt, recorded without touching the last success or the data. */
async function recordFailure(db: Db, now: Date, message: string): Promise<void> {
  await db.insert(s.financeSyncState).values({
    id: FINANCE_SYNC_ID,
    lastAttemptAt: now,
    lastResult: "error",
    lastError: message,
    errors: [],
  }).onConflictDoUpdate({
    target: s.financeSyncState.id,
    set: { lastAttemptAt: now, lastResult: "error", lastError: message },
  });
}
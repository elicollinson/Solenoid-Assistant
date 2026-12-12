// The finance group, exercised the way an agent reaches it.
//
// What matters here is that the tools read the SNAPSHOT, not the bridge: every
// payload says when it was taken, a failed sync leaves the data alone and is
// said plainly, and an account the feed stopped returning is marked stale
// rather than quietly dropped. The sync itself (src/finance/sync.ts) and the
// wire parser (src/finance/simplefin.test.ts) have their own coverage.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { Db } from "../db";
import { createTestDb } from "../db/test";
import * as s from "../db/schema";
import type { AgentTool } from "../core/tools";
import { readOnly, renderBriefing, type ToolGroup } from "../core/toolGroups";
import { financeGroup } from "./finance";
import { FINANCE_SYNC_ID } from "../finance/sync";

let teardown: () => Promise<void>;
let db: Db;
let group: ToolGroup;

/** Written out rather than derived, so a tool that quietly changes kind has to
 *  be changed here too. Both are reads: the snapshot is local, and the proxy
 *  route behind the sync is a GET. */
const KINDS: Record<string, "read" | "write"> = {
  finance_accounts: "read",
  finance_transactions: "read",
};

const tool = (name: string): AgentTool => {
  const found = group.tools.find((t) => t.definition.function.name === name);
  if (!found) throw new Error(`no tool named ${name}`);
  return found;
};

async function call(name: string, args: unknown): Promise<unknown> {
  const t = tool(name);
  return t.execute(t.schema.parse(args));
}

const SNAPSHOT = new Date("2026-06-01T12:00:00Z");
const EARLIER = new Date("2026-05-28T09:00:00Z");

const account = async (id: string, over: Record<string, unknown> = {}) => {
  await db.insert(s.financeAccounts).values({
    id,
    name: over.name as string ?? id,
    institution: (over.institution as string) ?? "Chase Bank",
    connId: "MX-MBR-1",
    currency: "USD",
    balance: (over.balance as number) ?? 100.23,
    availableBalance: (over.availableBalance as number | null) ?? null,
    balanceDate: (over.balanceDate as Date) ?? SNAPSHOT,
    syncedAt: (over.syncedAt as Date) ?? SNAPSHOT,
  });
};

const txn = (accountId: string, id: string, at: Date, amount: number, over: Record<string, unknown> = {}) =>
  db.insert(s.financeTransactions).values({
    id,
    accountId,
    posted: (over.posted as Date | null) ?? at,
    transactedAt: (over.transactedAt as Date | null) ?? at,
    amount,
    currency: "USD",
    description: (over.description as string) ?? `Transaction ${id}`,
    payee: (over.payee as string | null) ?? null,
    pending: (over.pending as boolean) ?? false,
    syncedAt: SNAPSHOT,
  });

const snapshot = async (over: Record<string, unknown> = {}) => {
  await db.insert(s.financeSyncState).values({
    id: FINANCE_SYNC_ID,
    lastAttemptAt: SNAPSHOT,
    lastSuccessAt: "lastSuccessAt" in over ? (over.lastSuccessAt as Date | null) : SNAPSHOT,
    lastResult: (over.lastResult as "ok" | "error") ?? "ok",
    lastError: (over.lastError as string | null) ?? null,
    errors: (over.errors as string[]) ?? [],
    apiMessage: (over.apiMessage as string | null) ?? null,
    accountCount: (over.accountCount as number) ?? 1,
    transactionCount: (over.transactionCount as number) ?? 1,
  });
};

beforeEach(async () => {
  const test = await createTestDb("finance");
  teardown = test.teardown;
  db = test.db;
  group = financeGroup({ db });
});

afterEach(async () => {
  await teardown();
});

describe("the group", () => {
  test("is well formed, and every tool is a read", () => {
    expect(group.name).toBe("finance");
    expect(group.tools.map((t) => t.definition.function.name)).toEqual(Object.keys(KINDS));
    for (const t of group.tools) expect(t.kind).toBe(KINDS[t.definition.function.name]!);
    // Nothing here can move money, so a read-only session keeps everything.
    expect(readOnly(group).tools).toHaveLength(group.tools.length);
  });

  test("the briefing says what the data is for and how fresh it is", () => {
    const briefing = renderBriefing(group);
    expect(briefing).toContain("finance_accounts");
    expect(briefing).toContain("finance_transactions");
    expect(briefing.toLowerCase()).toContain("snapshot");
  });
});

describe("what comes back", () => {
  test("before the first sync, the tools say so rather than answering empty", async () => {
    const accounts = await call("finance_accounts", {}) as { count: number; note: string };
    expect(accounts.count).toBe(0);
    expect(accounts.note).toContain("has not run");

    await snapshot({ lastSuccessAt: null, lastResult: "error", lastError: "SimpleFin request failed (403); reason=forbidden" });
    const afterFailure = await call("finance_accounts", {}) as { note: string };
    expect(afterFailure.note).toContain("403");
    // The sanitized reason is the only thing that comes back — never a body.
    expect(afterFailure.note).not.toContain("http");
  });

  test("accounts come back with their balances, and staleness is said", async () => {
    await snapshot();
    await account("ACT-1", { name: "Savor (9787)", balance: -2399.26 });
    await account("ACT-2", { name: "Gone from the feed", syncedAt: EARLIER });

    const result = await call("finance_accounts", {}) as {
      count: number;
      syncedAt: string | null;
      accounts: { id: string; balance: number; stale: boolean }[];
    };
    expect(result.count).toBe(2);
    expect(result.syncedAt).toBe(SNAPSHOT.toISOString());
    const byId = new Map(result.accounts.map((a) => [a.id, a]));
    expect(byId.get("ACT-1")).toMatchObject({ balance: -2399.26, stale: false });
    // Older than the last success: the feed stopped returning it, and the row
    // stands with its last balance rather than disappearing.
    expect(byId.get("ACT-2")?.stale).toBe(true);
  });

  test("transactions come back newest first, filterable and capped", async () => {
    await snapshot();
    await account("ACT-1", { name: "Savor (9787)" });
    await account("ACT-2", { name: "Other", institution: "SoFi" });
    await txn("ACT-1", "TRN-1", new Date("2026-05-01T10:00:00Z"), -26.65, { description: "Amazon.com*H52ZH0DX3", payee: "Amazon" });
    await txn("ACT-1", "TRN-2", new Date("2026-05-15T10:00:00Z"), -70.1, { description: "PP*DOORDASH", pending: true, posted: null });
    await txn("ACT-2", "TRN-3", new Date("2026-05-20T10:00:00Z"), 500, { description: "Paycheck" });

    const all = await call("finance_transactions", {}) as { count: number; transactions: { id: string; accountName: string; pending: boolean }[] };
    expect(all.count).toBe(3);
    // Newest first, and every row says which account it belongs to.
    expect(all.transactions.map((t) => t.id)).toEqual(["TRN-3", "TRN-2", "TRN-1"]);
    expect(all.transactions[1]).toMatchObject({ accountName: "Savor (9787)", pending: true });

    const oneAccount = await call("finance_transactions", { accountId: "ACT-1" }) as { count: number; transactions: { id: string }[] };
    expect(oneAccount.transactions.map((t) => t.id)).toEqual(["TRN-2", "TRN-1"]);

    const windowed = await call("finance_transactions", { since: "2026-05-10", until: "2026-05-31" }) as { count: number; transactions: { id: string }[] };
    expect(windowed.transactions.map((t) => t.id)).toEqual(["TRN-3", "TRN-2"]);

    const capped = await call("finance_transactions", { limit: 2 }) as { count: number; transactions: { id: string }[] };
    expect(capped.count).toBe(2);
    expect(capped.transactions.map((t) => t.id)).toEqual(["TRN-3", "TRN-2"]);
  });

  test("a date-only until includes that whole day", async () => {
    await snapshot();
    await account("ACT-1", { name: "Savor (9787)" });
    await txn("ACT-1", "TRN-1", new Date("2026-05-30T10:00:00Z"), -5);
    await txn("ACT-1", "TRN-2", new Date("2026-05-31T23:30:00Z"), -6);
    await txn("ACT-1", "TRN-3", new Date("2026-06-01T00:30:00Z"), -7);

    const result = await call("finance_transactions", { until: "2026-05-31" }) as { transactions: { id: string }[] };
    // "until 2026-05-31" is the whole day, not the midnight that starts it.
    expect(result.transactions.map((t) => t.id)).toEqual(["TRN-2", "TRN-1"]);
  });

  test("a date that is not a date is refused by name", async () => {
    await snapshot();
    await account("ACT-1");
    await expect(call("finance_transactions", { since: "last tuesday" })).rejects.toThrow(/since is not a date/);
    await expect(call("finance_transactions", { until: "nope" })).rejects.toThrow(/until is not a date/);
  });

  test("the bridge's own errors ride along on every payload", async () => {
    await snapshot({ errors: ["con.auth: Authentication required"], apiMessage: "Provide a 'start-date' parameter" });
    await account("ACT-1");
    const result = await call("finance_accounts", {}) as { errors: string[]; apiMessage: string | null };
    expect(result.errors).toEqual(["con.auth: Authentication required"]);
    expect(result.apiMessage).toBe("Provide a 'start-date' parameter");
  });

  test("the transaction cap is bounded so a long history cannot fill a context window", () => {
    expect(tool("finance_transactions").schema.parse({})).toMatchObject({ limit: 50 });
    expect(() => tool("finance_transactions").schema.parse({ limit: 500 })).toThrow();
  });
});
// SimpleFin as app code: one GET through a credential proxy, normalized money
// strings, and the refusal that never carries the response text.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { readOnly } from "../core/toolGroups";
import type { AgentTool } from "../core/tools";
import { financeGroup } from "./finance";

const KEY = "test-caller-token-not-a-real-key";
const ENV = ["SIMPLEFIN_TOKEN", "SIMPLEFIN_BASE_URL"] as const;
const originalFetch = globalThis.fetch;
let env: Record<string, string | undefined>;
let requests: { url: string; method: string; authorization: string | null; accept: string | null; redirect: unknown }[];

function mockFetch(fn: () => Response | Promise<Response>) {
  globalThis.fetch = (async (url: any, init: RequestInit = {}) => {
    requests.push({ url: String(url), method: init.method ?? "GET", authorization: new Headers(init.headers).get("authorization"), accept: new Headers(init.headers).get("accept"), redirect: init.redirect });
    init.signal?.throwIfAborted();
    return fn();
  }) as typeof fetch;
}
async function call(name: string, args: unknown, signal?: AbortSignal): Promise<any> {
  const tool = named(financeGroup().tools, name);
  return tool.execute(tool.schema.parse(args), { signal });
}
const named = (tools: readonly AgentTool[], name: string) => tools.find(t => t.definition.function.name === name)!;

const simplefinPage = {
  errors: ["Alloy state is stale"],
  accounts: [
    { id: "acct-1", name: "Checking ...1234", org: { domain: "alloy.com", name: "Alloy", url: "https://alloy.com" },
      balance: "-1,234.56 USD", "available-balance": "-1,284.56 USD", limit: null,
      transactions: [
        { id: "txn-1", "transacted-at": "2025-06-02T00:00:00.000Z", "posted-at": "2025-06-03T00:00:00.000Z", amount: "-42.00 USD", description: "COFFEE SHOP", pending: false },
        { id: "txn-2", "transacted-at": "2025-06-05T00:00:00.000Z", "posted-at": null, amount: "2,500.00 USD", description: "PAYROLL", pending: false },
        { id: "txn-3", "transacted-at": "2025-06-08T00:00:00.000Z", "posted-at": null, amount: "-12.34 USD", description: "HOLD", pending: true },
      ] },
    { id: "acct-2", name: "Savings ...9999", org: null, balance: "10000 EUR", "available-balance": null, limit: "50.00 EUR",
      transactions: [] },
  ],
};

beforeEach(() => {
  env = Object.fromEntries(ENV.map(k => [k, process.env[k]]));
  process.env.SIMPLEFIN_TOKEN = KEY;
  process.env.SIMPLEFIN_BASE_URL = "http://proxy.test:8787/simplefin";
  requests = [];
});
afterEach(() => {
  globalThis.fetch = originalFetch;
  for (const [k, v] of Object.entries(env)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
});

describe("the group", () => {
  test("is two reads, so its read-only form is the group itself", () => {
    const group = financeGroup();
    expect(group.tools.map(t => [t.definition.function.name, t.kind])).toEqual([["finance_accounts", "read"], ["finance_transactions", "read"]]);
    expect(readOnly(group).tools).toHaveLength(2);
  });
});

describe("finance_accounts", () => {
  test("GETs the route root with the caller token as a Bearer header and nowhere else", async () => {
    mockFetch(() => Response.json(simplefinPage));
    const result = await call("finance_accounts", {});

    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({ url: "http://proxy.test:8787/simplefin/", method: "GET", authorization: `Bearer ${KEY}`, accept: "application/json", redirect: "error" });
    expect(requests[0]!.url).not.toContain(KEY);

    expect(result).toMatchObject({ source: "simplefin", count: 2, errors: ["Alloy state is stale"] });
    expect(result.accounts[0]).toMatchObject({ id: "acct-1", name: "Checking ...1234", institution: "Alloy",
      balance: { amount: -1234.56, currency: "USD", raw: "-1,234.56 USD" },
      availableBalance: { amount: -1284.56, currency: "USD" }, limit: null,
      transactionCount: 3, newestTransactionAt: "2025-06-08T00:00:00.000Z" });
    expect(result.accounts[1]).toMatchObject({ id: "acct-2", institution: null, balance: { amount: 10000, currency: "EUR" }, limit: { amount: 50, currency: "EUR" }, transactionCount: 0 });
  });

  test("sends nothing without a token or a base URL", async () => {
    mockFetch(() => Response.json(simplefinPage));
    delete process.env.SIMPLEFIN_TOKEN;
    await expect(call("finance_accounts", {})).rejects.toThrow("SIMPLEFIN_TOKEN is required; no request was sent");

    process.env.SIMPLEFIN_TOKEN = KEY;
    delete process.env.SIMPLEFIN_BASE_URL;
    await expect(call("finance_transactions", {})).rejects.toThrow(/SIMPLEFIN_BASE_URL is required.*no request was sent/);
    expect(requests).toHaveLength(0);
  });

  test("a refusal is an error carrying the status and a fixed reason, never the response text", async () => {
    mockFetch(() => Response.json({ error: "not_allowlisted" }, { status: 403 }));
    await expect(call("finance_accounts", {})).rejects.toThrow("SimpleFin request failed (403); reason=not_allowlisted");

    mockFetch(() => Response.json({ detail: { error: `Unauthorized: invalid key ${KEY}` } }, { status: 401, headers: { "retry-after": "30" } }));
    const error = await call("finance_accounts", {}).catch(e => e as Error);
    expect(error.message).toBe("SimpleFin request failed (401); reason=unknown; retry-after=30");

    mockFetch(() => new Response("<html>secret remote details</html>", { status: 502 }));
    await expect(call("finance_accounts", {})).rejects.toThrow("(502); reason=unknown");
    mockFetch(() => Response.json({ unexpected: true }));
    await expect(call("finance_accounts", {})).rejects.toThrow("Invalid SimpleFin response");
  });

  test("an aborted call sends nothing", async () => {
    mockFetch(() => Response.json(simplefinPage));
    await expect(call("finance_accounts", {}, AbortSignal.abort())).rejects.toThrow();
    expect(requests).toHaveLength(0);
  });
});

describe("finance_transactions", () => {
  test("answers newest first, with parsed amounts and pending marked", async () => {
    mockFetch(() => Response.json(simplefinPage));
    const result = await call("finance_transactions", {});

    expect(requests[0]).toMatchObject({ url: "http://proxy.test:8787/simplefin/", authorization: `Bearer ${KEY}` });
    expect(result.count).toBe(3);
    expect(result.transactions.map((t: any) => t.id)).toEqual(["txn-3", "txn-2", "txn-1"]);
    expect(result.transactions[0]).toMatchObject({ id: "txn-3", accountId: "acct-1", accountName: "Checking ...1234", amount: -12.34, currency: "USD", description: "HOLD", pending: true, transactedAt: "2025-06-08T00:00:00.000Z" });
  });

  test("filters by account, by date window, and by limit", async () => {
    mockFetch(() => Response.json(simplefinPage));
    const byAccount = await call("finance_transactions", { accountId: "acct-2" });
    expect(byAccount.count).toBe(0);

    const windowed = await call("finance_transactions", { accountId: "acct-1", since: "2025-06-03", until: "2025-06-05" });
    expect(windowed.transactions.map((t: any) => t.id)).toEqual(["txn-2"]);

    const capped = await call("finance_transactions", { limit: 2 });
    expect(capped.count).toBe(2);
    expect(capped.transactions.map((t: any) => t.id)).toEqual(["txn-3", "txn-2"]);

    await expect(call("finance_transactions", { since: "not a date" })).rejects.toThrow("since is not a date");
    await expect(call("finance_transactions", { until: "not a date" })).rejects.toThrow("until is not a date");
  });

  test("an unparseable transaction date cannot pass a window", async () => {
    mockFetch(() => Response.json({ errors: [], accounts: [{ id: "a", name: "A", balance: "1.00 USD", transactions: [
      { id: "t1", "transacted-at": "someday", amount: "-1.00 USD", description: "x" },
      { id: "t2", "transacted-at": "2025-06-01T00:00:00.000Z", amount: "-1.00 USD", description: "y" },
    ] }] }));
    const result = await call("finance_transactions", { since: "2025-01-01" });
    expect(result.transactions.map((t: any) => t.id)).toEqual(["t2"]);
  });

  test("bad arguments never reach the network", () => {
    const tool = named(financeGroup().tools, "finance_transactions");
    expect(() => tool.schema.parse({ limit: 0 })).toThrow();
    expect(() => tool.schema.parse({ limit: 201 })).toThrow();
    mockFetch(() => Response.json(simplefinPage));
    expect(requests).toHaveLength(0);
  });
});
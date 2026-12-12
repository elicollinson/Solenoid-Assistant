// The SimpleFin wire parser, against the shape the bridge actually sends.
//
// These are pure functions over the protocol's account set — no network, no
// database. The fixture is the live response shape (v2): numeric-string
// balances, epoch-second dates, errlist entries, the deprecated errors array,
// and x-api-message guidance. What matters is that a malformed row is skipped
// and SAID, never that the whole sync fails over one bad institution.
import { describe, expect, test } from "bun:test";
import { parseAccountSet } from "./simplefin";

const SYNCED_AT = new Date("2026-06-01T12:00:00Z");

/** The bridge's account set, with one malformed transaction on purpose. */
const ACCOUNT_SET = {
  errlist: [{ code: "con.auth", msg: "Authentication required", conn_id: "MX-MBR-1" }],
  connections: [
    { conn_id: "MX-MBR-1", name: "Chase Bank", org_id: "mx.chase", org_name: "Chase Bank", org_url: "https://www.chase.com", sfin_url: "https://beta-bridge.simplefin.org/simplefin" },
  ],
  accounts: [
    {
      id: "ACT-1",
      name: "Savings",
      conn_id: "MX-MBR-1",
      currency: "USD",
      balance: "100.23",
      "available-balance": "75.23",
      "balance-date": 978366153,
      transactions: [
        { id: "TRN-1", posted: 793090572, amount: "-33.43", description: "Uncle Frank's Bait Shop", payee: "Frank", memo: "", transacted_at: 793090500, mcc: "5941" },
        // Pending: posted is 0, which means "not yet", not 1970.
        { id: "TRN-2", posted: 0, amount: "-10.00", description: "Pending thing", pending: true },
        // Malformed: an amount no number can come from.
        { id: "TRN-BAD", posted: 793090572, amount: "not-a-number", description: "Bad row" },
      ],
    },
    // Malformed: no parseable balance at all.
    { id: "ACT-BAD", name: "Broken", conn_id: "MX-MBR-1", currency: "USD", balance: null, transactions: [] },
  ],
  "x-api-message": ["Provide a 'start-date' parameter to receive transactions prior to yesterday"],
};

describe("parseAccountSet", () => {
  test("the account set comes back normalized, with the institution resolved", () => {
    const set = parseAccountSet(ACCOUNT_SET, SYNCED_AT);
    expect(set.accounts).toHaveLength(1);
    const account = set.accounts[0]!;
    expect(account).toMatchObject({
      id: "ACT-1",
      name: "Savings",
      connId: "MX-MBR-1",
      institution: "Chase Bank",
      currency: "USD",
      balance: 100.23,
      availableBalance: 75.23,
    });
    expect(account.balanceDate?.toISOString()).toBe(new Date(978366153 * 1000).toISOString());
    expect(set.syncedAt).toEqual(SYNCED_AT);
  });

  test("transactions carry their dates and amounts; pending posts with no date", () => {
    const set = parseAccountSet(ACCOUNT_SET, SYNCED_AT);
    const [posted, pending] = set.accounts[0]!.transactions;
    expect(posted!).toMatchObject({ id: "TRN-1", amount: -33.43, payee: "Frank", mcc: "5941", pending: false });
    expect(posted!.postedAt?.toISOString()).toBe(new Date(793090572 * 1000).toISOString());
    expect(pending!).toMatchObject({ id: "TRN-2", amount: -10, pending: true });
    // Epoch 0 is "has not posted", never January 1970.
    expect(pending!.postedAt).toBeNull();
  });

  test("malformed rows are skipped and said, never fatal", () => {
    const set = parseAccountSet(ACCOUNT_SET, SYNCED_AT);
    expect(set.accounts[0]!.transactions.map((t) => t.id)).toEqual(["TRN-1", "TRN-2"]);
    expect(set.errors).toContain("skipped transaction TRN-BAD on account ACT-1: no parseable amount");
    expect(set.errors).toContain("skipped account ACT-BAD: no parseable balance");
  });

  test("the bridge's errors are displayable strings, in both the new and old shape", () => {
    const set = parseAccountSet(ACCOUNT_SET, SYNCED_AT);
    expect(set.errors).toContain("con.auth: Authentication required");
    const legacy = parseAccountSet({ accounts: [], errors: ["Something said in words"], errlist: [] }, SYNCED_AT);
    expect(legacy.errors).toContain("Something said in words");
  });

  test("x-api-message guidance comes through as one sentence", () => {
    const set = parseAccountSet(ACCOUNT_SET, SYNCED_AT);
    expect(set.apiMessage).toBe("Provide a 'start-date' parameter to receive transactions prior to yesterday");
    expect(parseAccountSet({ accounts: [] }, SYNCED_AT).apiMessage).toBeNull();
  });

  test("a custom currency passes through as the URL it is", () => {
    const set = parseAccountSet({
      accounts: [{ id: "ACT-MILES", name: "Award miles", conn_id: "C-1", currency: "https://www.example.com/flight-miles", balance: "50000.00", transactions: [] }],
    }, SYNCED_AT);
    expect(set.accounts[0]!.currency).toBe("https://www.example.com/flight-miles");
    expect(set.accounts[0]!.balance).toBe(50000);
  });

  test("a response that is not an account set is refused", () => {
    expect(() => parseAccountSet(null, SYNCED_AT)).toThrow("Invalid SimpleFin response");
    expect(() => parseAccountSet({ accounts: "no" }, SYNCED_AT)).toThrow("Invalid SimpleFin response");
  });
});
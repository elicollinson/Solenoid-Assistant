// The SimpleFin wire, as credproxy sees it.
//
// One GET: {SIMPLEFIN_BASE_URL}/accounts?version=2&start-date=…&pending=1,
// with the credproxy caller token as Bearer. The real SimpleFin credentials
// are not here and cannot be: credproxy injects Basic auth from its Keychain
// and the upstream is the bridge, so this process holds only the proxy's
// caller token. SIMPLEFIN_BASE_URL unset means unconfigured — there is no
// public SimpleFin endpoint to fall back to, and an unconfigured deployment
// must be refused by name rather than guessed at.
//
// The protocol (simplefin.org/protocol.html, v2): the account set carries
// `errlist` (structured errors the protocol says to show the user),
// `connections` (one per institution login, keyed by conn_id) and `accounts`
// whose balances are numeric strings and whose transactions carry epoch-second
// dates. A pending transaction posts with epoch 0. An institution may send a
// custom currency — a URL naming miles or points — so currency is text, not
// an enum.
import { loadRuntimeConfig } from "../core/config";

const text = (value: unknown): string => (typeof value === "string" ? value : "");
const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);

// The bridge allows 90 days per request but recommends 45 — and its span check
// counts a 45-day window as exceeding 45, tripping the "exceeds recommended
// range of 45 days" advisory on every sync (gen.api, seen 2026-12-12). Stay
// one under. The DB accumulates history across syncs, so nothing is lost.
const MAX_WINDOW_DAYS = 44;

export interface SimpleFinTransaction {
  id: string;
  /** Epoch 0 ("not yet posted") arrives as null. */
  postedAt: Date | null;
  transactedAt: Date | null;
  /** Positive is a deposit; the sign is the institution's. */
  amount: number;
  description: string;
  payee: string | null;
  memo: string | null;
  mcc: string | null;
  pending: boolean;
}

export interface SimpleFinAccount {
  id: string;
  name: string;
  connId: string;
  /** The connection's institution name, resolved from `connections`. */
  institution: string | null;
  /** ISO 4217, or the URL of a custom currency (miles, points). */
  currency: string;
  balance: number;
  availableBalance: number | null;
  balanceDate: Date | null;
  transactions: SimpleFinTransaction[];
}

export interface SimpleFinAccountSet {
  accounts: SimpleFinAccount[];
  /** Displayable error strings from `errlist` (and the deprecated `errors`).
   *  The protocol says to show these to the user; the tools do. */
  errors: string[];
  /** The bridge's x-api-message guidance, as it arrived. */
  apiMessage: string | null;
  syncedAt: Date;
}

/** Epoch seconds to a Date; 0 and absent are "no date", not 1970. */
function epoch(value: unknown): Date | null {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? new Date(value * 1000) : null;
}

/** A numeric string ("100.23", "-33293.43") to a finite number, or null. */
function amount(value: unknown): number | null {
  const parsed = typeof value === "string" || typeof value === "number" ? Number(value) : Number.NaN;
  return Number.isFinite(parsed) ? parsed : null;
}

/**
 * The account set, validated and normalized. Pure, so the shape is testable
 * without a network: malformed rows are skipped and said so in `errors`
 * rather than failing the whole sync over one bad institution.
 */
export function parseAccountSet(value: unknown, syncedAt: Date): SimpleFinAccountSet {
  if (!record(value) || !Array.isArray(value.accounts)) throw new Error("Invalid SimpleFin response");
  const errors: string[] = [];
  const institutionByConn = new Map<string, string | null>();
  for (const connection of Array.isArray(value.connections) ? value.connections : []) {
    if (record(connection) && text(connection.conn_id)) institutionByConn.set(text(connection.conn_id), text(connection.org_name) || text(connection.name) || null);
  }
  for (const error of Array.isArray(value.errlist) ? value.errlist : []) {
    if (record(error) && text(error.msg)) errors.push(`${text(error.code) || "error"}: ${text(error.msg)}`);
  }
  for (const error of Array.isArray(value.errors) ? value.errors : []) {
    if (text(error)) errors.push(error);
  }
  const apiMessages = (Array.isArray(value["x-api-message"]) ? value["x-api-message"] : [value["x-api-message"]])
    .filter((m): m is string => text(m).length > 0);

  const accounts: SimpleFinAccount[] = [];
  for (const raw of value.accounts) {
    if (!record(raw) || !text(raw.id)) continue;
    const id = text(raw.id);
    const balance = amount(raw.balance);
    if (balance === null) {
      errors.push(`skipped account ${id}: no parseable balance`);
      continue;
    }
    const connId = text(raw.conn_id);
    const transactions: SimpleFinTransaction[] = [];
    for (const rawTxn of Array.isArray(raw.transactions) ? raw.transactions : []) {
      if (!record(rawTxn) || !text(rawTxn.id)) continue;
      const txnAmount = amount(rawTxn.amount);
      if (txnAmount === null) {
        errors.push(`skipped transaction ${text(rawTxn.id)} on account ${id}: no parseable amount`);
        continue;
      }
      transactions.push({
        id: text(rawTxn.id),
        postedAt: epoch(rawTxn.posted),
        transactedAt: epoch(rawTxn.transacted_at),
        amount: txnAmount,
        description: text(rawTxn.description).slice(0, 500),
        payee: text(rawTxn.payee) || null,
        memo: text(rawTxn.memo) || null,
        mcc: rawTxn.mcc == null ? null : text(rawTxn.mcc) || null,
        pending: rawTxn.pending === true,
      });
    }
    accounts.push({
      id,
      name: text(raw.name) || id,
      connId,
      institution: institutionByConn.get(connId) ?? null,
      currency: text(raw.currency) || "USD",
      balance,
      availableBalance: raw["available-balance"] == null ? null : amount(raw["available-balance"]),
      balanceDate: epoch(raw["balance-date"]),
      transactions,
    });
  }
  return { accounts, errors, apiMessage: apiMessages.length ? apiMessages.join(" ") : null, syncedAt };
}

/**
 * One GET to the credproxy route, or to SimpleFin directly if a deployment
 * ever points the base URL at the bridge itself.
 *
 * The caller token goes in the Authorization header and nowhere else: never
 * the URL, an error or a log. A failure carries the status and at most a short
 * machine-readable reason, never the response text — a proxy refusal is fixed
 * and safe to show, anything else is not.
 */
export async function fetchSimpleFinAccountSet(options: { signal?: AbortSignal; now?: Date } = {}): Promise<SimpleFinAccountSet> {
  options.signal?.throwIfAborted();
  const { token, baseUrl } = loadRuntimeConfig().simplefin;
  if (!baseUrl) throw new Error("SIMPLEFIN_BASE_URL is required — SimpleFin is reached through a credential-proxy route; no request was sent");
  if (!token) throw new Error("SIMPLEFIN_TOKEN is required; no request was sent");
  const now = options.now ?? new Date();
  // The bridge wants a start-date to send history older than yesterday. The
  // sync re-reads that window every time and upserts, so the database
  // accumulates history past the window.
  const start = Math.floor((now.getTime() - MAX_WINDOW_DAYS * 86_400_000) / 1000);
  const response = await fetch(`${baseUrl}/accounts?version=2&pending=1&start-date=${start}`, {
    method: "GET",
    redirect: "error",
    headers: { Accept: "application/json", Authorization: `Bearer ${token}` },
    signal: AbortSignal.any([AbortSignal.timeout(60000), ...(options.signal ? [options.signal] : [])]),
  });
  if (!response.ok) {
    // A credential proxy refuses with {"error": "<fixed_reason>"}; that token
    // is safe to show. Anything else is not. 403 here usually means the
    // connection was revoked or the credentials are wrong.
    const refusal: unknown = await response.json().catch(() => null);
    const reason = record(refusal) && typeof refusal.error === "string" && /^[a-z_]{1,40}$/.test(refusal.error) ? refusal.error : "unknown";
    throw new Error(`SimpleFin request failed (${response.status}); reason=${reason}`);
  }
  const value: unknown = await response.json().catch(() => null);
  return parseAccountSet(value, now);
}
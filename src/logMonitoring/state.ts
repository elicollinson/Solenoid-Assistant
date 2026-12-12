import { randomUUID } from "node:crypto";
import type { Db } from "../db";
import { rawAll, rawGet, rawRun } from "../db/raw";

export interface IncidentState { status: string; issueNumber: number | null; issueUrl: string | null }

const toMs = (value: unknown): number | null => {
  if (value == null) return null;
  if (value instanceof Date) return value.getTime();
  const d = new Date(String(value));
  return Number.isNaN(d.getTime()) ? null : d.getTime();
};

export class MonitorState {
  /**
   * `leaseMs` is how long a lease lasts without being renewed. The code
   * workflow renews on a timer and keeps it short; a skill run renews at each
   * tool call, with a model turn between them, and asks for longer. `clock`
   * is the time every lease check reads, so a test can hold it still.
   */
  constructor(readonly db: Db, readonly scope: string, readonly leaseMs = 120000, private readonly clock: () => number = Date.now) {}
  /**
   * Take the lease, or keep it. With `owner` given the call is re-entrant: the
   * same owner asking again renews, which is how a run that was stopped and
   * carried on, or a worker that restarted, picks its own scan back up.
   */
  async acquire(now: number, owner: string = randomUUID()) {
    return await this.db.transaction(async (tx) => {
      await rawRun(tx, "INSERT INTO log_monitor_scans(scope) VALUES(?) ON CONFLICT (scope) DO NOTHING", [this.scope]);
      const before = await rawGet<{ owner: string | null }>(tx, "SELECT owner FROM log_monitor_scans WHERE scope=?", [this.scope]);
      const leaseUntil = new Date(now + this.leaseMs);
      const rows = await rawAll<{ scope: string }>(tx, "UPDATE log_monitor_scans SET owner=?,lease_until=? WHERE scope=? AND (lease_until<=? OR owner=?) RETURNING scope", [owner, leaseUntil, this.scope, new Date(now), owner]);
      if (!rows.length) throw new Error("Another log scan holds the lease");
      // A failure belongs to the scan that had it. Another owner starts clean.
      if (before?.owner !== owner) await rawRun(tx, "UPDATE log_monitor_scans SET pending_failure=NULL WHERE scope=?", [this.scope]);
      const row = await rawGet<{ completed_to: string | null }>(tx, "SELECT completed_to FROM log_monitor_scans WHERE scope=?", [this.scope]);
      return { owner, completedTo: toMs(row?.completed_to) };
    });
  }
  /** Who holds the lease now, if anyone does. */
  async holder(now: number): Promise<string | null> {
    const row = await rawGet<{ owner: string | null }>(this.db, "SELECT owner FROM log_monitor_scans WHERE scope=? AND lease_until>?", [this.scope, new Date(now)]);
    return row?.owner ?? null;
  }
  /** The window this owner's scan was given, if it has opened one. */
  async pending(owner: string): Promise<{ fromTime: number; toTime: number } | null> {
    const row = await rawGet<{ fromTime: string | null; toTime: string | null }>(this.db, "SELECT pending_from AS \"fromTime\",pending_to AS \"toTime\" FROM log_monitor_scans WHERE scope=? AND owner=?", [this.scope, owner]);
    const from = toMs(row?.fromTime), to = toMs(row?.toTime);
    return from !== null && to !== null ? { fromTime: from, toTime: to } : null;
  }
  /** Mark this owner's scan as having had a failed read or write. Kept in the row so a restart does not forget it. */
  async fail(owner: string, now = this.clock()) {
    await rawRun(this.db, "UPDATE log_monitor_scans SET pending_failure=? WHERE scope=? AND owner=?", [new Date(now), this.scope, owner]);
  }
  async failed(owner: string): Promise<boolean> {
    const row = await rawGet<{ at: string | null }>(this.db, "SELECT pending_failure AS at FROM log_monitor_scans WHERE scope=? AND owner=?", [this.scope, owner]);
    return toMs(row?.at) != null;
  }
  async window(owner: string, from: number, to: number): Promise<{ fromTime: number; toTime: number }> {
    await rawRun(this.db, "UPDATE log_monitor_scans SET pending_from=COALESCE(pending_from,?),pending_to=COALESCE(pending_to,?) WHERE scope=? AND owner=?", [new Date(from), new Date(to), this.scope, owner]);
    const row = await rawGet<{ fromTime: string; toTime: string }>(this.db, "SELECT pending_from AS \"fromTime\",pending_to AS \"toTime\" FROM log_monitor_scans WHERE scope=? AND owner=?", [this.scope, owner]);
    return { fromTime: toMs(row?.fromTime) ?? from, toTime: toMs(row?.toTime) ?? to };
  }
  async unresolved(): Promise<number> {
    const row = await rawGet<{ n: string }>(this.db, "SELECT COUNT(*) AS n FROM log_monitor_incidents WHERE scope=? AND status='posting'", [this.scope]);
    return Number(row?.n ?? 0);
  }
  async renew(owner: string, now = this.clock()) {
    const rows = await rawAll<{ scope: string }>(this.db, "UPDATE log_monitor_scans SET lease_until=? WHERE scope=? AND owner=? AND lease_until>? RETURNING scope", [new Date(now + this.leaseMs), this.scope, owner, new Date(now)]);
    if (!rows.length) throw new Error("Log scan lease lost");
  }
  async complete(owner: string, to: number, now = this.clock()) {
    const rows = await rawAll<{ scope: string }>(this.db, "UPDATE log_monitor_scans SET completed_to=GREATEST(COALESCE(completed_to, '1970-01-01'::timestamptz),?),owner=NULL,lease_until='1970-01-01'::timestamptz,pending_from=NULL,pending_to=NULL,pending_failure=NULL WHERE scope=? AND owner=? AND lease_until>? RETURNING scope", [new Date(to), this.scope, owner, new Date(now)]);
    if (!rows.length) throw new Error("Log scan lease lost before checkpoint");
  }
  async release(owner: string) {
    await rawRun(this.db, "UPDATE log_monitor_scans SET owner=NULL,lease_until='1970-01-01'::timestamptz WHERE scope=? AND owner=?", [this.scope, owner]);
  }
  async incident(id: string): Promise<IncidentState | null> {
    return await rawGet<IncidentState>(this.db, "SELECT status,issue_number AS \"issueNumber\",issue_url AS \"issueUrl\" FROM log_monitor_incidents WHERE scope=? AND fingerprint=?", [this.scope, id]);
  }
  async reserve(ids: string[]) {
    // Committed before the HTTP request. A crash leaves 'posting', never an
    // automatic retry of a request that may already have created an issue.
    await this.db.transaction(async (tx) => {
      for (const id of ids) await rawRun(tx, "INSERT INTO log_monitor_incidents(scope,fingerprint,status) VALUES(?,?,'posting') ON CONFLICT (scope,fingerprint) DO NOTHING", [this.scope, id]);
    });
  }
  async link(ids: string[], issue: { number: number; url: string }) {
    await this.db.transaction(async (tx) => {
      for (const id of ids) await rawRun(tx, "INSERT INTO log_monitor_incidents(scope,fingerprint,status,issue_number,issue_url) VALUES(?,?,'linked',?,?) ON CONFLICT(scope,fingerprint) DO UPDATE SET status='linked',issue_number=excluded.issue_number,issue_url=excluded.issue_url", [this.scope, id, issue.number, issue.url]);
    });
  }
}

/**
 * Move every log scan past the window it is stuck on, by a person's say-so.
 *
 * A scan that stops on flagged text keeps its window, and the next scan reads
 * the same window and stops on the same text. This marks the window as done
 * without it having been reviewed. Refused while a scan holds the lease.
 */
export async function skipPendingWindows(db: Db, now = Date.now()): Promise<Array<{ from: number; to: number }>> {
  return await db.transaction(async (tx) => {
    const rows = await rawAll<{ scope: string; fromTime: string; toTime: string; lease: string }>(tx, "SELECT scope, pending_from AS \"fromTime\", pending_to AS \"toTime\", lease_until AS lease FROM log_monitor_scans WHERE pending_to IS NOT NULL");
    if (rows.some((row) => (toMs(row.lease) ?? 0) > now)) throw new Error("A log scan is running. Try again when it has stopped.");
    for (const row of rows) {
      await rawRun(tx, "UPDATE log_monitor_scans SET completed_to=GREATEST(COALESCE(completed_to, '1970-01-01'::timestamptz),?),owner=NULL,lease_until='1970-01-01'::timestamptz,pending_from=NULL,pending_to=NULL,pending_failure=NULL WHERE scope=?", [new Date(toMs(row.toTime) ?? now), row.scope]);
    }
    return rows.map((row) => ({ from: toMs(row.fromTime) ?? now, to: toMs(row.toTime) ?? now }));
  });
}

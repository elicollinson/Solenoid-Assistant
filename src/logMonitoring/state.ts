import { randomUUID } from "node:crypto";
import type { Db } from "../db";

export interface IncidentState { status: string; issueNumber: number | null; issueUrl: string | null }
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
  acquire(now: number, owner: string = randomUUID()) {
    return this.db.$client.transaction(() => {
      this.db.$client.query("INSERT OR IGNORE INTO log_monitor_scans(scope) VALUES(?)").run(this.scope);
      const before = this.db.$client.query("SELECT owner FROM log_monitor_scans WHERE scope=?").get(this.scope) as { owner: string | null };
      const result = this.db.$client.query("UPDATE log_monitor_scans SET owner=?,lease_until=? WHERE scope=? AND (lease_until<=? OR owner=?)")
        .run(owner, now + this.leaseMs, this.scope, now, owner);
      if (!result.changes) throw new Error("Another log scan holds the lease");
      // A failure belongs to the scan that had it. Another owner starts clean.
      if (before.owner !== owner) this.db.$client.query("UPDATE log_monitor_scans SET pending_failure=NULL WHERE scope=?").run(this.scope);
      const row = this.db.$client.query("SELECT completed_to FROM log_monitor_scans WHERE scope=?").get(this.scope) as { completed_to: number | null };
      return { owner, completedTo: row.completed_to };
    }).immediate();
  }
  /** Who holds the lease now, if anyone does. */
  holder(now: number): string | null {
    const row = this.db.$client.query("SELECT owner FROM log_monitor_scans WHERE scope=? AND lease_until>?").get(this.scope, now) as { owner: string | null } | null;
    return row?.owner ?? null;
  }
  /** The window this owner's scan was given, if it has opened one. */
  pending(owner: string): { fromTime: number; toTime: number } | null {
    const row = this.db.$client.query("SELECT pending_from AS fromTime,pending_to AS toTime FROM log_monitor_scans WHERE scope=? AND owner=?").get(this.scope, owner) as { fromTime: number | null; toTime: number | null } | null;
    return row && row.fromTime !== null && row.toTime !== null ? { fromTime: row.fromTime, toTime: row.toTime } : null;
  }
  /** Mark this owner's scan as having had a failed read or write. Kept in the row so a restart does not forget it. */
  fail(owner: string, now = this.clock()) {
    this.db.$client.query("UPDATE log_monitor_scans SET pending_failure=? WHERE scope=? AND owner=?").run(now, this.scope, owner);
  }
  failed(owner: string): boolean {
    const row = this.db.$client.query("SELECT pending_failure AS at FROM log_monitor_scans WHERE scope=? AND owner=?").get(this.scope, owner) as { at: number | null } | null;
    return row?.at != null;
  }
  window(owner: string, from: number, to: number) {
    this.db.$client.query("UPDATE log_monitor_scans SET pending_from=COALESCE(pending_from,?),pending_to=COALESCE(pending_to,?) WHERE scope=? AND owner=?").run(from, to, this.scope, owner);
    return this.db.$client.query("SELECT pending_from AS fromTime,pending_to AS toTime FROM log_monitor_scans WHERE scope=? AND owner=?").get(this.scope, owner) as { fromTime: number; toTime: number };
  }
  unresolved(): number {
    return (this.db.$client.query("SELECT COUNT(*) AS n FROM log_monitor_incidents WHERE scope=? AND status='posting'").get(this.scope) as { n: number }).n;
  }
  renew(owner: string, now = this.clock()) {
    const result = this.db.$client.query("UPDATE log_monitor_scans SET lease_until=? WHERE scope=? AND owner=? AND lease_until>?")
      .run(now + this.leaseMs, this.scope, owner, now);
    if (!result.changes) throw new Error("Log scan lease lost");
  }
  complete(owner: string, to: number, now = this.clock()) {
    const result = this.db.$client.query("UPDATE log_monitor_scans SET completed_to=MAX(COALESCE(completed_to,0),?),owner=NULL,lease_until=0,pending_from=NULL,pending_to=NULL,pending_failure=NULL WHERE scope=? AND owner=? AND lease_until>?")
      .run(to, this.scope, owner, now);
    if (!result.changes) throw new Error("Log scan lease lost before checkpoint");
  }
  release(owner: string) {
    this.db.$client.query("UPDATE log_monitor_scans SET owner=NULL,lease_until=0 WHERE scope=? AND owner=?").run(this.scope, owner);
  }
  incident(id: string): IncidentState | null {
    return this.db.$client.query("SELECT status,issue_number AS issueNumber,issue_url AS issueUrl FROM log_monitor_incidents WHERE scope=? AND fingerprint=?")
      .get(this.scope, id) as IncidentState | null;
  }
  reserve(ids: string[]) {
    // Committed before the HTTP request. A crash leaves 'posting', never an
    // automatic retry of a request that may already have created an issue.
    this.db.$client.transaction(() => {
      for (const id of ids) this.db.$client.query("INSERT INTO log_monitor_incidents(scope,fingerprint,status) VALUES(?,?,'posting')").run(this.scope, id);
    }).immediate();
  }
  link(ids: string[], issue: { number: number; url: string }) {
    this.db.$client.transaction(() => {
      for (const id of ids) this.db.$client.query("INSERT INTO log_monitor_incidents(scope,fingerprint,status,issue_number,issue_url) VALUES(?,?,'linked',?,?) ON CONFLICT(scope,fingerprint) DO UPDATE SET status='linked',issue_number=excluded.issue_number,issue_url=excluded.issue_url")
        .run(this.scope, id, issue.number, issue.url);
    }).immediate();
  }
}

/**
 * Move every log scan past the window it is stuck on, by a person's say-so.
 *
 * A scan that stops on flagged text keeps its window, and the next scan reads
 * the same window and stops on the same text. This marks the window as done
 * without it having been reviewed. Refused while a scan holds the lease.
 */
export function skipPendingWindows(db: Db, now = Date.now()): Array<{ from: number; to: number }> {
  return db.$client.transaction(() => {
    const rows = db.$client
      .query("SELECT scope, pending_from AS fromTime, pending_to AS toTime, lease_until AS lease FROM log_monitor_scans WHERE pending_to IS NOT NULL")
      .all() as Array<{ scope: string; fromTime: number; toTime: number; lease: number }>;
    if (rows.some((row) => row.lease > now)) throw new Error("A log scan is running. Try again when it has stopped.");
    for (const row of rows) {
      db.$client
        .query("UPDATE log_monitor_scans SET completed_to=MAX(COALESCE(completed_to,0),?),owner=NULL,lease_until=0,pending_from=NULL,pending_to=NULL,pending_failure=NULL WHERE scope=?")
        .run(row.toTime, row.scope);
    }
    return rows.map((row) => ({ from: row.fromTime, to: row.toTime }));
  }).immediate();
}

import { createHash, randomUUID } from "node:crypto";
import type { Db } from "../db";
import { canonicalBundleRoot } from "../okf/bundle";
import { rawGet, rawRun } from "../db/raw";

export const hash = (value: string) => createHash("sha256").update(value).digest("hex");
export class HistoryConflict extends Error {}
export class HistoryUnavailable extends Error {}
export interface HistoryRow { id: string; tool: string; actor: string; execution: string; inverseOf: string | null }
/** A pid we cannot signal (EPERM) still counts as alive; only ESRCH proves it is gone. */
export function isAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code !== "ESRCH"; }
}

/** Internal OKF write journal, not an application activity log or review queue.
 * After-images make interrupted multi-file writes recoverable without rerunning
 * a model. Before-images support the existing OKF tool surface's guarded undo.
 */
export class WriteHistory {
  constructor(readonly db: Db, readonly now = () => Date.now()) {}
  async begin(tool: string, actor: string, inverseOf?: string): Promise<string> {
    const id = randomUUID();
    const created = new Date(this.now());
    const expires = new Date(this.now() + 30 * 86400_000);
    await rawRun(this.db, "INSERT INTO okf_writes(id,tool,actor,execution,created_at,expires_at,inverse_of) VALUES(?,?,?,'preparing',?,?,?)",
      [id, tool, actor, created, expires, inverseOf ?? null]);
    return id;
  }
  async get(id: string): Promise<HistoryRow | null> {
    return rawGet<HistoryRow>(this.db, 'SELECT id,tool,actor,execution,inverse_of AS "inverseOf" FROM okf_writes WHERE id=?', [id]);
  }
  async outcome(id: string, state: string): Promise<void> { await rawRun(this.db, "UPDATE okf_writes SET execution=? WHERE id=?", [state, id]); }
  async capture(id: string, value: unknown): Promise<void> {
    const data = JSON.stringify(value);
    if (Buffer.byteLength(data) > 2 * 1024 * 1024) throw new HistoryUnavailable("Change exceeds the 2 MiB capture budget");
    await rawRun(this.db, "UPDATE okf_writes SET payload=?,digest=?,version=1 WHERE id=?", [data, hash(data), id]);
  }
  async payload<T>(id: string, recovery = false): Promise<T> {
    const row = await rawGet<{ payload: string | null; digest: string; version: number; expires_at: Date }>(this.db,
      "SELECT payload,digest,version,expires_at FROM okf_writes WHERE id=?", [id]);
    if (!row?.payload || (!recovery && new Date(row.expires_at).getTime() <= this.now())) throw new HistoryUnavailable("Undo data is unavailable or expired");
    if (row.version !== 1 || hash(row.payload) !== row.digest) throw new HistoryUnavailable("Saved change failed its version or integrity check");
    return JSON.parse(row.payload) as T;
  }
  /** Cross-process writers cannot steal a live owner's lock. A dead owner's lock
   * is taken only by explicit recovery (`recovering`). */
  async lock(resource: string, owner: string, recovering = false): Promise<void> {
    await this.db.transaction(async (tx) => {
      const held = await rawGet<{ owner: string; pid: number }>(tx, "SELECT owner,pid FROM okf_write_locks WHERE resource=?", [resource]);
      if (held) {
        if (!recovering || isAlive(held.pid)) throw new HistoryConflict("Bundle is locked; wait for its writer or recover after it stops");
        await rawRun(tx, "DELETE FROM okf_write_locks WHERE resource=?", [resource]);
      }
      await rawRun(tx, "INSERT INTO okf_write_locks(resource,owner,pid,acquired_at) VALUES(?,?,?,?)",
        [resource, owner, process.pid, new Date(this.now())]);
    });
  }
  async unlock(resource: string, owner: string): Promise<void> {
    await rawRun(this.db, "DELETE FROM okf_write_locks WHERE resource=? AND owner=?", [resource, owner]);
  }
  async prune(): Promise<void> {
    await rawRun(this.db, "DELETE FROM okf_writes WHERE expires_at<? AND execution IN ('committed','no_effect') AND refresh_pending=false", [new Date(this.now())]);
  }
}
export async function hasPendingFileWrite(db: Db, root: string): Promise<boolean> {
  return !!(await rawGet(db, `SELECT 1 FROM okf_write_locks l JOIN okf_writes o ON o.id=l.owner
    WHERE l.resource=? AND o.execution!='committed' LIMIT 1`, [canonicalBundleRoot(root)]));
}

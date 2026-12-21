import { join } from "node:path";
import { readdir, stat } from "node:fs/promises";
import type { Db } from "../index";
import { reindexOkf, type ReindexResult } from "./reindex";

// Tools and the worker write OKF files, while UI queries read the Postgres
// projection. Refresh on list/detail reads so a deployment or later write never
// requires a manual db:index-okf. But a read must not pay for a full pass every
// time: the bundle is fingerprinted (every file's name, size and mtime) and an
// unchanged fingerprint skips the reindex. The TTL is a backstop for projection
// drift the fingerprint cannot see — a dropped table, a hand-edited database —
// and forces a fresh pass anyway once it expires. The write path passes
// `force`, so a committed write is never left stale by the fingerprint.
// Concurrent requests share one pass.

/** How long an unchanged fingerprint may skip the reindex before the TTL
 *  backstop forces a fresh pass regardless. */
export const REFRESH_MAX_AGE_MS = 10 * 60 * 1000;

/** Names, sizes and mtimes of every file under the bundle root: a deploy, a
 *  worker write, or a hand edit all change this. Cheap — syscalls, no reads. */
async function bundleFingerprint(root: string): Promise<string> {
  const parts: string[] = [];
  const walk = async (dir: string, prefix: string): Promise<void> => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) await walk(join(dir, entry.name), relative);
      else {
        const info = await stat(join(dir, entry.name));
        parts.push(`${relative}:${info.size}:${info.mtimeMs}`);
      }
    }
  };
  await walk(root, "");
  return parts.sort().join("\n");
}

export function createKnowledgeRefresh(root = join(import.meta.dir, "../../../okf"), maxAgeMs = REFRESH_MAX_AGE_MS) {
  const running = new WeakMap<Db, Promise<unknown>>();
  const done = new WeakMap<Db, { fingerprint: string; at: number; result: ReindexResult }>();
  return (db: Db, options: { force?: boolean } = {}): Promise<unknown> => {
    const pending = running.get(db);
    if (pending) return pending;
    const refresh = (async () => {
      if (!(await stat(root)).isDirectory()) throw new Error("Knowledge store unavailable");
      const fingerprint = await bundleFingerprint(root);
      const last = done.get(db);
      if (!options.force && last && last.fingerprint === fingerprint && Date.now() - last.at < maxAgeMs) {
        return last.result;
      }
      const result = await reindexOkf(db, { root });
      if (result.problems.length) throw new Error("Some knowledge records could not be indexed");
      done.set(db, { fingerprint, at: Date.now(), result });
      return result;
    })().finally(() => running.delete(db));
    running.set(db, refresh);
    return refresh;
  };
}

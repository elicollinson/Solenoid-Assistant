// Where workflow runs, their lists and their kept results live.
//
// The engine's queue is written against four small interfaces; these are their
// SQLite forms, so a run survives the worker and both processes see the same
// rows. The server gives commands (cancel, continue, an answer) and the worker
// does the work, so every change of a run's state is one conditional UPDATE:
// whichever process gets there first wins, and the other is told it did not.
import {
  SCRATCH_KIND,
  contentHash,
  type HeadlessRun,
  type IdempotencyStore,
  type KeyRecord,
  type ListItem,
  type ListReference,
  type ListStore,
  type NewList,
  type NewRun,
  type QueueStore,
  type Reference,
  type RunFilter,
  type RunPatch,
  type RunRole,
  type RunState,
  type ScratchEntry,
  type ScratchStore,
} from "@elicollinson/solenoid-engine";
import { and, asc, eq, inArray, or, sql, type SQL } from "drizzle-orm";
import { rawGet } from "../../db/raw";
import { queryInChunks } from "../../db/_batch";
import { ulid, type Db } from "../../db";
import * as s from "../../db/schema";

type Row = typeof s.agentRuns.$inferSelect;

const iso = (at: Date | null): string | undefined => at?.toISOString();

export function toRun(row: Row): HeadlessRun {
  return {
    id: row.id,
    role: row.role,
    rootId: row.rootId,
    scope: row.workflowId,
    ...(row.batchId ? { batchId: row.batchId } : {}),
    skill: row.skill,
    skillRevision: row.skillRevision,
    key: row.key,
    params: row.params,
    items: row.items,
    state: row.state,
    attempts: row.attempts,
    ...(row.sessionId ? { sessionId: row.sessionId } : {}),
    ...(row.resume ? { resume: row.resume } : {}),
    ...(row.output !== null && row.output !== undefined ? { output: row.output } : {}),
    ...(row.error ? { error: row.error } : {}),
    ...(row.pause ? { pause: row.pause } : {}),
    ...(row.private ? { private: true } : {}),
    ...(row.reported ? { reported: true } : {}),
    ...(row.worker ? { worker: row.worker } : {}),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    ...(row.startedAt ? { startedAt: iso(row.startedAt) } : {}),
    ...(row.endedAt ? { endedAt: iso(row.endedAt) } : {}),
  };
}

export class DrizzleQueueStore implements QueueStore {
  constructor(
    private readonly db: Db,
    private readonly now: () => Date = () => new Date(),
  ) {}

  async insert(runs: readonly NewRun[]): Promise<void> {
    if (!runs.length) return;
    const at = this.now();
    // Runs queued together share the clock's reading, and the lists and the
    // claim are first in, first out. SQLite broke the tie on rowid; here each
    // run of one insert sits a microsecond after the one before it, which
    // orders them in the column and reads back as the same millisecond.
    const base = at.toISOString();
    await this.db.transaction(async (tx) => {
      for (const [i, run] of runs.entries()) {
        const queuedAt = i === 0 ? at : sql<Date>`${base}::timestamptz + ${i} * interval '1 microsecond'`;
        await tx.insert(s.agentRuns)
          .values({
            id: run.id,
            role: run.role,
            rootId: run.rootId,
            workflowId: run.scope,
            batchId: run.batchId ?? null,
            skill: run.skill,
            skillRevision: run.skillRevision,
            key: run.key,
            params: run.params,
            items: [...run.items],
            state: "queued",
            attempts: run.attempts ?? 0,
            createdAt: queuedAt,
            updatedAt: at,
          })
          ;
      }
    });
  }

  async get(id: string): Promise<HeadlessRun | undefined> {
    const row = (await this.db.select().from(s.agentRuns).where(eq(s.agentRuns.id, id)).limit(1))[0];
    return row ? toRun(row) : undefined;
  }

  async list(filter: RunFilter): Promise<HeadlessRun[]> {
    const where: SQL[] = [];
    if (filter.rootId !== undefined) where.push(eq(s.agentRuns.rootId, filter.rootId));
    if (filter.role !== undefined) where.push(eq(s.agentRuns.role, filter.role));
    if (filter.batchId !== undefined) where.push(eq(s.agentRuns.batchId, filter.batchId));
    if (filter.skill !== undefined) where.push(eq(s.agentRuns.skill, filter.skill));
    if (filter.states !== undefined) {
      if (!filter.states.length) return [];
      where.push(inArray(s.agentRuns.state, [...filter.states]));
    }
    return (await this.db
      .select()
      .from(s.agentRuns)
      .where(where.length ? and(...where) : undefined)
      .orderBy(asc(s.agentRuns.createdAt), asc(s.agentRuns.id))
      )
      .map(toRun);
  }

  async parentAndChildren(runIds: readonly string[]): Promise<Map<string, { parent: HeadlessRun; children: HeadlessRun[] }>> {
    const found = new Map<string, { parent: HeadlessRun; children: HeadlessRun[] }>();
    const ids = [...new Set(runIds)];
    if (!ids.length) return found;
    const rowsById = new Map<string, { row: Row; createdAtKey: string }>();
    for (const result of await queryInChunks(ids, (chunk) => this.db
      .select({
        row: s.agentRuns,
        // Date.getTime() drops the microsecond offsets used by insert().
        createdAtKey: sql<string>`to_char((${s.agentRuns.createdAt} at time zone 'UTC'), 'YYYY-MM-DD HH24:MI:SS.US')`,
      })
      .from(s.agentRuns)
      .where(or(inArray(s.agentRuns.rootId, [...chunk]), inArray(s.agentRuns.id, [...chunk]))))) {
      // A child can match through root_id in one chunk and id in another.
      rowsById.set(result.row.id, result);
    }
    const rows = [...rowsById.values()];
    // Preserve the store's SQL order, including microsecond timestamps.
    rows.sort((a, b) => a.createdAtKey.localeCompare(b.createdAtKey) || a.row.id.localeCompare(b.row.id));
    const byRoot = new Map<string, HeadlessRun[]>();
    const byId = new Map<string, HeadlessRun>();
    for (const { row } of rows) {
      const run = toRun(row);
      byId.set(run.id, run);
      const list = byRoot.get(run.rootId) ?? [];
      list.push(run);
      byRoot.set(run.rootId, list);
    }
    for (const runId of ids) {
      const parent = byId.get(runId);
      if (parent) found.set(runId, {
        parent,
        children: (byRoot.get(runId) ?? []).filter((run) => run.role === "child"),
      });
    }
    return found;
  }

  /**
   * One statement, so two workers (or one worker's two ticks) cannot take the
   * same run. A child is taken only while its parent is in a state that lets
   * its children run: a stopped run's queued children wait where they are.
   */
  async claim(role: RunRole, worker: string): Promise<HeadlessRun | undefined> {
    const at = this.now();
    const open = role === "child"
      ? `AND EXISTS (SELECT 1 FROM agent_runs p WHERE p.id = c.root_id
           AND p.state IN ('queued', 'running', 'sleeping', 'paused'))`
      : "";
    const claimed = await rawGet<{ id: string }>(
      this.db,
      `UPDATE agent_runs
          SET state = 'running', worker = ?, started_at = COALESCE(started_at, ?), updated_at = ?
        WHERE state = 'queued' AND id = (
          SELECT c.id FROM agent_runs c
           WHERE c.role = ? AND c.state = 'queued' ${open}
           ORDER BY c.created_at, c.id LIMIT 1)
        RETURNING id`,
      [worker, at, at, role],
    );
    return claimed ? await this.get(claimed.id) : undefined;
  }

  async update(id: string, from: readonly RunState[] | undefined, patch: RunPatch): Promise<boolean> {
    if (from && !from.length) return false;
    const set: Partial<typeof s.agentRuns.$inferInsert> = { updatedAt: this.now() };
    if (patch.state !== undefined) set.state = patch.state;
    if (patch.attempts !== undefined) set.attempts = patch.attempts;
    if (patch.sessionId !== undefined) set.sessionId = patch.sessionId;
    if (patch.output !== undefined) set.output = patch.output;
    if (patch.private !== undefined) set.private = patch.private;
    if (patch.reported !== undefined) set.reported = patch.reported;
    if (patch.startedAt !== undefined) set.startedAt = new Date(patch.startedAt);
    if (patch.endedAt !== undefined) set.endedAt = new Date(patch.endedAt);
    if (patch.error !== undefined) set.error = patch.error;
    if (patch.resume !== undefined) set.resume = patch.resume;
    if (patch.pause !== undefined) set.pause = patch.pause;
    if (patch.worker !== undefined) set.worker = patch.worker;
    const changed = await this.db
      .update(s.agentRuns)
      .set(set)
      .where(and(eq(s.agentRuns.id, id), from ? inArray(s.agentRuns.state, [...from]) : undefined))
      .returning({ id: s.agentRuns.id })
      ;
    return changed.length > 0;
  }

  async key(scope: string, skill: string, key: string): Promise<KeyRecord | undefined> {
    const row = (await this.db
      .select()
      .from(s.agentRunKeys)
      .where(and(eq(s.agentRunKeys.workflowId, scope), eq(s.agentRunKeys.skill, skill), eq(s.agentRunKeys.key, key)))
      .limit(1))[0];
    return row
      ? {
          scope: row.workflowId,
          skill: row.skill,
          key: row.key,
          outcome: row.outcome,
          attempts: row.attempts,
          revision: row.revision,
          updatedAt: row.updatedAt.toISOString(),
        }
      : undefined;
  }

  async putKey(record: KeyRecord): Promise<void> {
    const values = {
      workflowId: record.scope,
      skill: record.skill,
      key: record.key,
      outcome: record.outcome,
      attempts: record.attempts,
      revision: record.revision,
      updatedAt: new Date(record.updatedAt),
    };
    await this.db
      .insert(s.agentRunKeys)
      .values(values)
      .onConflictDoUpdate({
        target: [s.agentRunKeys.workflowId, s.agentRunKeys.skill, s.agentRunKeys.key],
        set: { outcome: values.outcome, attempts: values.attempts, revision: values.revision, updatedAt: values.updatedAt },
      })
      ;
  }

  async state(scope: string): Promise<unknown> {
    return (await this.db.select().from(s.workflowState).where(eq(s.workflowState.workflowId, scope)).limit(1))[0]?.value;
  }

  async stagedState(rootId: string): Promise<{ value: unknown } | undefined> {
    return (await this.db
      .select({ staged: s.agentRuns.stagedState })
      .from(s.agentRuns)
      .where(eq(s.agentRuns.id, rootId))
      .limit(1))[0]?.staged ?? undefined;
  }

  async stageState(rootId: string, value: unknown): Promise<void> {
    await this.db.update(s.agentRuns).set({ stagedState: { value }, updatedAt: this.now() }).where(eq(s.agentRuns.id, rootId));
  }

  async commitState(rootId: string, scope: string): Promise<void> {
    await this.db.transaction(async (tx) => {
      const staged = (await tx
        .select({ staged: s.agentRuns.stagedState })
        .from(s.agentRuns)
        .where(eq(s.agentRuns.id, rootId))
        .limit(1))[0]?.staged;
      if (!staged) return;
      const at = this.now();
      await tx.insert(s.workflowState)
        .values({ workflowId: scope, value: staged.value, updatedAt: at })
        .onConflictDoUpdate({ target: s.workflowState.workflowId, set: { value: staged.value, updatedAt: at } })
        ;
      await tx.update(s.agentRuns).set({ stagedState: null }).where(eq(s.agentRuns.id, rootId));
    });
  }
}

export class DrizzleListStore implements ListStore {
  constructor(private readonly db: Db) {}

  async create(list: NewList): Promise<ListReference> {
    const id = ulid();
    const items: ListItem[] = list.items.map((item) => ({ key: item.key, ref: item.ref }));
    await this.db
      .insert(s.referenceLists)
      .values({
        id,
        rootId: list.rootId ?? null,
        items,
        count: items.length,
        private: Boolean(list.private),
        createdAt: new Date(),
      })
      ;
    return { kind: "list", id, count: items.length };
  }

  async read(id: string): Promise<ListItem[] | undefined> {
    return (await this.db.select({ items: s.referenceLists.items }).from(s.referenceLists).where(eq(s.referenceLists.id, id)).limit(1))[0]?.items;
  }
}

export class DrizzleScratchStore implements ScratchStore {
  constructor(private readonly db: Db) {}

  async put(entry: ScratchEntry & { rootId?: string }): Promise<Reference> {
    const id = contentHash(entry.text);
    await this.db
      .insert(s.scratchContent)
      .values({ id, rootId: entry.rootId ?? null, text: entry.text, private: entry.private, createdAt: new Date() })
      // The same text written twice is one row. Once private it stays private,
      // and it is kept for as long as the newest run that wrote it.
      .onConflictDoUpdate({
        target: s.scratchContent.id,
        set: {
          private: sql`(${s.scratchContent.private} OR excluded.private)`,
          rootId: sql`coalesce(excluded.root_id, ${s.scratchContent.rootId})`,
        },
      })
      ;
    return { kind: SCRATCH_KIND, id };
  }

  async get(id: string): Promise<ScratchEntry | undefined> {
    const row = (await this.db.select().from(s.scratchContent).where(eq(s.scratchContent.id, id)).limit(1))[0];
    return row ? { text: row.text, private: row.private } : undefined;
  }
}

export class DrizzleIdempotencyStore implements IdempotencyStore {
  constructor(private readonly db: Db) {}

  async get(key: string): Promise<{ result: unknown } | undefined> {
    const row = (await this.db.select({ result: s.toolIdempotency.result }).from(s.toolIdempotency).where(eq(s.toolIdempotency.key, key)).limit(1))[0];
    return row ? { result: row.result } : undefined;
  }

  async put(key: string, entry: { result: unknown; tool: string; rootId: string }): Promise<void> {
    await this.db
      .insert(s.toolIdempotency)
      .values({ key, rootId: entry.rootId, tool: entry.tool, result: entry.result ?? null, createdAt: new Date() })
      .onConflictDoNothing({ target: s.toolIdempotency.key })
      ;
  }
}

/** A parent run's answers for itself alone: capability to allow or deny. */
export async function runGrants(db: Db, rootId: string): Promise<Record<string, "allow" | "deny">> {
  return (await db.select({ grants: s.agentRuns.grants }).from(s.agentRuns).where(eq(s.agentRuns.id, rootId)).limit(1))[0]?.grants ?? {};
}

export async function setRunGrant(db: Db, rootId: string, capability: string, mode: "allow" | "deny"): Promise<void> {
  await db.transaction(async (tx) => {
    const grants = (await tx.select({ grants: s.agentRuns.grants }).from(s.agentRuns).where(eq(s.agentRuns.id, rootId)).limit(1))[0]?.grants ?? {};
    await tx.update(s.agentRuns).set({ grants: { ...grants, [capability]: mode } }).where(eq(s.agentRuns.id, rootId));
  });
}

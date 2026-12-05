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
import { and, asc, eq, inArray, sql, type SQL } from "drizzle-orm";
import { ulid, type Db } from "../../db";
import * as s from "../../db/schema";

type Row = typeof s.agentRuns.$inferSelect;

const iso = (at: Date | null): string | undefined => at?.toISOString();

function toRun(row: Row): HeadlessRun {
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

  insert(runs: readonly NewRun[]): void {
    if (!runs.length) return;
    const at = this.now();
    this.db.transaction((tx) => {
      for (const run of runs) {
        tx.insert(s.agentRuns)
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
            createdAt: at,
            updatedAt: at,
          })
          .run();
      }
    });
  }

  get(id: string): HeadlessRun | undefined {
    const row = this.db.select().from(s.agentRuns).where(eq(s.agentRuns.id, id)).get();
    return row ? toRun(row) : undefined;
  }

  list(filter: RunFilter): HeadlessRun[] {
    const where: SQL[] = [];
    if (filter.rootId !== undefined) where.push(eq(s.agentRuns.rootId, filter.rootId));
    if (filter.role !== undefined) where.push(eq(s.agentRuns.role, filter.role));
    if (filter.batchId !== undefined) where.push(eq(s.agentRuns.batchId, filter.batchId));
    if (filter.skill !== undefined) where.push(eq(s.agentRuns.skill, filter.skill));
    if (filter.states !== undefined) {
      if (!filter.states.length) return [];
      where.push(inArray(s.agentRuns.state, [...filter.states]));
    }
    return this.db
      .select()
      .from(s.agentRuns)
      .where(where.length ? and(...where) : undefined)
      .orderBy(asc(s.agentRuns.createdAt), sql`rowid`)
      .all()
      .map(toRun);
  }

  /**
   * One statement, so two workers (or one worker's two ticks) cannot take the
   * same run. A child is taken only while its parent is in a state that lets
   * its children run: a stopped run's queued children wait where they are.
   */
  claim(role: RunRole, worker: string): HeadlessRun | undefined {
    const at = this.now().getTime();
    const open = role === "child"
      ? `AND EXISTS (SELECT 1 FROM agent_runs p WHERE p.id = c.root_id
           AND p.state IN ('queued', 'running', 'sleeping', 'paused'))`
      : "";
    const claimed = this.db.$client
      .query<{ id: string }, [string, number, number, string]>(
        `UPDATE agent_runs
            SET state = 'running', worker = ?1, started_at = COALESCE(started_at, ?2), updated_at = ?3
          WHERE state = 'queued' AND id = (
            SELECT c.id FROM agent_runs c
             WHERE c.role = ?4 AND c.state = 'queued' ${open}
             ORDER BY c.created_at, c.rowid LIMIT 1)
        RETURNING id`,
      )
      .get(worker, at, at, role);
    return claimed ? this.get(claimed.id) : undefined;
  }

  update(id: string, from: readonly RunState[] | undefined, patch: RunPatch): boolean {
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
    const changed = this.db
      .update(s.agentRuns)
      .set(set)
      .where(and(eq(s.agentRuns.id, id), from ? inArray(s.agentRuns.state, [...from]) : undefined))
      .returning({ id: s.agentRuns.id })
      .all();
    return changed.length > 0;
  }

  key(scope: string, skill: string, key: string): KeyRecord | undefined {
    const row = this.db
      .select()
      .from(s.agentRunKeys)
      .where(and(eq(s.agentRunKeys.workflowId, scope), eq(s.agentRunKeys.skill, skill), eq(s.agentRunKeys.key, key)))
      .get();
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

  putKey(record: KeyRecord): void {
    const values = {
      workflowId: record.scope,
      skill: record.skill,
      key: record.key,
      outcome: record.outcome,
      attempts: record.attempts,
      revision: record.revision,
      updatedAt: new Date(record.updatedAt),
    };
    this.db
      .insert(s.agentRunKeys)
      .values(values)
      .onConflictDoUpdate({
        target: [s.agentRunKeys.workflowId, s.agentRunKeys.skill, s.agentRunKeys.key],
        set: { outcome: values.outcome, attempts: values.attempts, revision: values.revision, updatedAt: values.updatedAt },
      })
      .run();
  }

  state(scope: string): unknown {
    return this.db.select().from(s.workflowState).where(eq(s.workflowState.workflowId, scope)).get()?.value;
  }

  stagedState(rootId: string): { value: unknown } | undefined {
    return this.db
      .select({ staged: s.agentRuns.stagedState })
      .from(s.agentRuns)
      .where(eq(s.agentRuns.id, rootId))
      .get()?.staged ?? undefined;
  }

  stageState(rootId: string, value: unknown): void {
    this.db.update(s.agentRuns).set({ stagedState: { value }, updatedAt: this.now() }).where(eq(s.agentRuns.id, rootId)).run();
  }

  commitState(rootId: string, scope: string): void {
    this.db.transaction((tx) => {
      const staged = tx
        .select({ staged: s.agentRuns.stagedState })
        .from(s.agentRuns)
        .where(eq(s.agentRuns.id, rootId))
        .get()?.staged;
      if (!staged) return;
      const at = this.now();
      tx.insert(s.workflowState)
        .values({ workflowId: scope, value: staged.value, updatedAt: at })
        .onConflictDoUpdate({ target: s.workflowState.workflowId, set: { value: staged.value, updatedAt: at } })
        .run();
      tx.update(s.agentRuns).set({ stagedState: null }).where(eq(s.agentRuns.id, rootId)).run();
    });
  }
}

export class DrizzleListStore implements ListStore {
  constructor(private readonly db: Db) {}

  create(list: NewList): ListReference {
    const id = ulid();
    const items: ListItem[] = list.items.map((item) => ({ key: item.key, ref: item.ref }));
    this.db
      .insert(s.referenceLists)
      .values({
        id,
        rootId: list.rootId ?? null,
        items,
        count: items.length,
        private: Boolean(list.private),
        createdAt: new Date(),
      })
      .run();
    return { kind: "list", id, count: items.length };
  }

  read(id: string): ListItem[] | undefined {
    return this.db.select({ items: s.referenceLists.items }).from(s.referenceLists).where(eq(s.referenceLists.id, id)).get()?.items;
  }
}

export class DrizzleScratchStore implements ScratchStore {
  constructor(private readonly db: Db) {}

  put(entry: ScratchEntry & { rootId?: string }): Reference {
    const id = contentHash(entry.text);
    this.db
      .insert(s.scratchContent)
      .values({ id, rootId: entry.rootId ?? null, text: entry.text, private: entry.private, createdAt: new Date() })
      // The same text written twice is one row. Once private it stays private,
      // and it is kept for as long as the newest run that wrote it.
      .onConflictDoUpdate({
        target: s.scratchContent.id,
        set: {
          private: sql`max(${s.scratchContent.private}, excluded.private)`,
          rootId: sql`coalesce(excluded.root_id, ${s.scratchContent.rootId})`,
        },
      })
      .run();
    return { kind: SCRATCH_KIND, id };
  }

  get(id: string): ScratchEntry | undefined {
    const row = this.db.select().from(s.scratchContent).where(eq(s.scratchContent.id, id)).get();
    return row ? { text: row.text, private: row.private } : undefined;
  }
}

export class DrizzleIdempotencyStore implements IdempotencyStore {
  constructor(private readonly db: Db) {}

  get(key: string): { result: unknown } | undefined {
    const row = this.db.select({ result: s.toolIdempotency.result }).from(s.toolIdempotency).where(eq(s.toolIdempotency.key, key)).get();
    return row ? { result: row.result } : undefined;
  }

  put(key: string, entry: { result: unknown; tool: string; rootId: string }): void {
    this.db
      .insert(s.toolIdempotency)
      .values({ key, rootId: entry.rootId, tool: entry.tool, result: entry.result ?? null, createdAt: new Date() })
      .onConflictDoNothing({ target: s.toolIdempotency.key })
      .run();
  }
}

/** A parent run's answers for itself alone: capability to allow or deny. */
export function runGrants(db: Db, rootId: string): Record<string, "allow" | "deny"> {
  return db.select({ grants: s.agentRuns.grants }).from(s.agentRuns).where(eq(s.agentRuns.id, rootId)).get()?.grants ?? {};
}

export function setRunGrant(db: Db, rootId: string, capability: string, mode: "allow" | "deny"): void {
  db.transaction((tx) => {
    const grants = tx.select({ grants: s.agentRuns.grants }).from(s.agentRuns).where(eq(s.agentRuns.id, rootId)).get()?.grants ?? {};
    tx.update(s.agentRuns).set({ grants: { ...grants, [capability]: mode } }).where(eq(s.agentRuns.id, rootId)).run();
  });
}

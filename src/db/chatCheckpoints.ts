import { and, asc, desc, eq, inArray, isNull, or, sql } from "drizzle-orm";
import type { Message } from "@ag-ui/core";
import {
  CheckpointFolds,
  SOLENOID_METADATA_KEY,
  deriveSessionTitle,
  foldBackwards,
  foldRecords,
  parseFolded,
  type ChatMessage,
  type CheckpointRecord,
  type CheckpointStore,
  type LoadedSession,
  type ReconciledSession,
  type SaveCheckpointInput,
  type SavedCheckpointMeta,
  type SessionSummary,
} from "@elicollinson/solenoid-engine";
import {
  AlreadySettledError,
  ApprovalNotFoundError,
  type ApprovalChoice,
  type ApprovalExecutionOutcome,
  type ApprovalFact,
  type ApprovalOutcome,
  type ApprovalRecord,
  type ApprovalStatus,
  type ApprovalStore,
  type CreateApprovalInput,
  type SettleApprovalInput,
} from "@elicollinson/solenoid-security";
import { ulid, type Db } from "./index";
import * as s from "./schema";
import { clearSlot, narrate, touch, writePairs, type Tx } from "./mutations/_shared";
import { queryInChunks } from "./_batch";
import { nextApprovalRef } from "./mutations/chat";

/** Metadata label under `attributes` (`group_slot = 'meta'`) holding lossless approval details. */
export const APPROVAL_META_LABEL = "approval_meta";

export interface StoredApprovalMeta {
  mode: "blocking" | "deferred";
  tool: string;
  capability: string;
  args: unknown;
  argsDigest: string;
  scope?: Record<string, unknown>;
  expiresAt?: string;
  outcome?: ApprovalOutcome | null;
  settledAt?: string;
  execution?: ApprovalExecutionOutcome;
}

type DbLike = Db | Tx;

function toSessionSummary(row: typeof s.chatSessions.$inferSelect): SessionSummary {
  return {
    id: row.id,
    ...(row.parentId ? { parentId: row.parentId } : {}),
    title: row.title,
    status: row.status,
    originDeviceId: row.originDeviceId,
    originDeviceName: row.originDeviceName,
    lastDeviceId: row.lastDeviceId,
    lastDeviceName: row.lastDeviceName,
    lastSeq: row.lastSeq,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

/** The latest row's own fields, with the session's lists as folded from every row. */
function toCheckpointRecord(
  row: typeof s.chatCheckpoints.$inferSelect,
  lists: SessionLists,
): CheckpointRecord {
  return {
    sessionId: row.sessionId,
    seq: row.seq,
    kind: row.kind,
    deviceId: row.deviceId,
    deviceName: row.deviceName,
    committed: Boolean(row.committed),
    turnStartSeq: row.turnStartSeq,
    transcript: lists.transcript,
    thread: lists.thread,
    ...(row.pending != null ? { pending: row.pending } : {}),
    createdAt: row.createdAt,
  };
}

/** A session's two lists as they stand. */
export interface SessionLists {
  transcript: ChatMessage[];
  thread: Message[];
}

/** A session's stored records, oldest first. */
async function storedRecords(conn: DbLike, sessionId: string) {
  return await conn
    .select({ transcript: s.chatCheckpoints.transcript, thread: s.chatCheckpoints.thread })
    .from(s.chatCheckpoints)
    .where(eq(s.chatCheckpoints.sessionId, sessionId))
    .orderBy(asc(s.chatCheckpoints.seq));
}

/**
 * A session's transcript and thread, folded from its checkpoint records.
 *
 * The one way to read them. A row holds a change, so taking `transcript` or
 * `thread` off the newest row gives the last step alone, not the conversation.
 */
export async function loadSessionLists(db: DbLike, sessionId: string): Promise<SessionLists> {
  const folded = foldRecords(await storedRecords(db, sessionId));
  return {
    transcript: parseFolded<ChatMessage>(folded.transcript),
    thread: parseFolded<Message>(folded.thread),
  };
}

/** How many of a session's newest records are read first when only its tail is wanted. */
const TAIL_RECORDS = 12;

/**
 * The newest element of one of a session's lists that `wanted` accepts.
 *
 * Read from the end: the conversation list wants the last thing said in each
 * of thirty conversations, which is in the last record or two of each, and
 * folding thirty whole logs to find it would be the cost this format removed.
 */
export async function findInSessionTail<T, R>(
  db: DbLike,
  sessionId: string,
  list: "transcript" | "thread",
  wanted: (element: T) => R | undefined,
): Promise<R | undefined> {
  const column = list === "transcript" ? s.chatCheckpoints.transcript : s.chatCheckpoints.thread;
  const newest = async (limit?: number) => {
    const query = db
      .select({ stored: column })
      .from(s.chatCheckpoints)
      .where(eq(s.chatCheckpoints.sessionId, sessionId))
      .orderBy(desc(s.chatCheckpoints.seq));
    return (await (limit ? query.limit(limit) : query)).map((row) => row.stored);
  };
  const search = (records: unknown[]): R | undefined => {
    for (const element of foldBackwards<T>(records)) {
      const found = wanted(element);
      if (found !== undefined) return found;
    }
    return undefined;
  };
  const recent = await newest(TAIL_RECORDS);
  // Fewer than asked for is the whole log; otherwise look further only on a miss.
  return search(recent) ?? (recent.length < TAIL_RECORDS ? undefined : search(await newest()));
}

async function extractVoiceMetadata(
  input: Pick<SaveCheckpointInput, "transcript" | "thread">,
): Promise<{ voiceDetected: boolean; model?: string }> {
  let voiceDetected = false;
  let model: string | undefined;

  const inspect = async (items: readonly unknown[]) => {
    for (const item of items) {
      if (!item || typeof item !== "object") continue;
      const metadata = (item as { metadata?: unknown }).metadata;
      if (!metadata || typeof metadata !== "object") continue;
      const solenoid = (metadata as Record<string, unknown>)[SOLENOID_METADATA_KEY];
      if (!solenoid || typeof solenoid !== "object") continue;
      const rec = solenoid as { source?: unknown; model?: unknown };
      if (rec.source === "voice") {
        voiceDetected = true;
        if (typeof rec.model === "string" && rec.model.trim()) {
          model = rec.model.trim();
        }
      }
    }
  };

  await inspect(input.thread);
  await inspect(input.transcript);
  return { voiceDetected, ...(model ? { model } : {}) };
}

/**
 * Drizzle-backed implementation of `solenoid-engine`'s `CheckpointStore` persisted
 * inside `data/solenoid.db` (`STRICT` tables `chat_sessions` & `chat_checkpoints`).
 */
export class DrizzleCheckpointStore implements CheckpointStore {
  /** Each session's lists as last saved, so a save is compared with memory rather than re-read. */
  private readonly folds = new CheckpointFolds();

  constructor(readonly db: Db) {}

  async save(input: SaveCheckpointInput): Promise<SavedCheckpointMeta> {
    const nowDate = new Date();
    const now = nowDate.toISOString();

    const write = async (tx: Tx): Promise<SavedCheckpointMeta> => {
      const existing = await tx
        .select({
          lastSeq: s.chatSessions.lastSeq,
          title: s.chatSessions.title,
        })
        .from(s.chatSessions)
        .where(eq(s.chatSessions.id, input.sessionId))
        .limit(1).then((rows) => rows[0]);

      const lastSeq = existing?.lastSeq ?? 0;
      const seq = lastSeq + 1;
      const turnStartSeq = input.turnStartSeq ?? seq;
      // The server and the worker are separate processes over one file: the
      // fold is stamped with the seq it stands at, and re-read when that is
      // not the stored one.
      const stored = await storedRecords(tx, input.sessionId);
      const delta = this.folds.delta(input.sessionId, lastSeq, input, () => stored);
      const title =
        input.title ??
        (existing?.title && existing.title !== "Untitled session"
          ? existing.title
          : deriveSessionTitle(input.transcript));

      await tx.insert(s.chatSessions)
        .values({
          id: input.sessionId,
          parentId: input.parentId ?? null,
          title,
          status: input.status,
          originDeviceId: input.device.id,
          originDeviceName: input.device.name,
          lastDeviceId: input.device.id,
          lastDeviceName: input.device.name,
          lastSeq: seq,
          createdAt: now,
          updatedAt: now,
        })
        .onConflictDoUpdate({
          target: s.chatSessions.id,
          set: {
            title,
            status: input.status,
            lastDeviceId: input.device.id,
            lastDeviceName: input.device.name,
            lastSeq: seq,
            updatedAt: now,
          },
        })

      await tx.insert(s.chatCheckpoints)
        .values({
          sessionId: input.sessionId,
          seq,
          kind: input.kind,
          deviceId: input.device.id,
          deviceName: input.device.name,
          committed: Boolean(input.committed),
          turnStartSeq,
          transcript: delta.transcript,
          thread: delta.thread,
          pending: input.pending ?? null,
          createdAt: now,
        })

      // Keep lightweight `conversations` metadata in sync for top-level chat sessions.
      if (!input.parentId) {
        const conv = await tx
          .select({
            id: s.conversations.id,
            title: s.conversations.title,
            model: s.conversations.model,
            voiceInvoked: s.conversations.voiceInvoked,
          })
          .from(s.conversations)
          .where(eq(s.conversations.id, input.sessionId))
          .limit(1).then((rows) => rows[0]);

        if (conv) {
          const { voiceDetected, model: voiceModel } = await extractVoiceMetadata(input);
          const derivedTitle =
            input.title ?? (title && title !== "Untitled session" ? title : null);

          const patch: Partial<typeof s.conversations.$inferInsert> = {
            lastMessageAt: nowDate,
          };
          if (!conv.title && derivedTitle) {
            patch.title = derivedTitle;
          }
          if (voiceDetected && !conv.voiceInvoked) {
            patch.voiceInvoked = true;
          }
          if (voiceModel && !conv.model) {
            patch.model = voiceModel;
          }

          await tx.update(s.conversations)
            .set(patch)
            .where(eq(s.conversations.id, input.sessionId))

          await touch(tx, input.sessionId, nowDate);
        }
      }

      return { seq, turnStartSeq };
    };

    try {
      return await this.db.transaction(write);
    } catch (error) {
      // The delta was worked out against memory the failed write never reached.
      this.folds.forget(input.sessionId);
      throw error;
    }
  }

  async load(sessionIdOrPrefix: string): Promise<LoadedSession | undefined> {
    const key = sessionIdOrPrefix.trim();
    if (!key) return Promise.resolve(undefined);

    let sessionRow = await this.db
      .select()
      .from(s.chatSessions)
      .where(eq(s.chatSessions.id, key))
      .limit(1).then((rows) => rows[0]);

    if (!sessionRow) {
      const matches = await this.db
        .select()
        .from(s.chatSessions)
        .where(sql`substr(${s.chatSessions.id}, 1, ${key.length}) = ${key}`)
        .orderBy(desc(s.chatSessions.updatedAt))
        .limit(2);

      if (matches.length > 1) {
        return Promise.reject(
          new Error(
            `Session prefix "${key}" is ambiguous (${matches.map((m) => m.id.slice(0, 8)).join(", ")})`,
          ),
        );
      }
      sessionRow = matches[0];
    }

    if (!sessionRow) return undefined;
    return await this.loadCheckpointForRow(sessionRow);
  }

  async loadLatest(): Promise<LoadedSession | undefined> {
    const row = await this.db
      .select()
      .from(s.chatSessions)
      .where(isNull(s.chatSessions.parentId))
      .orderBy(desc(s.chatSessions.updatedAt))
      .limit(1).then((rows) => rows[0]);

    if (!row) return undefined;
    return await this.loadCheckpointForRow(row);
  }

  private async loadCheckpointForRow(
    sessionRow: typeof s.chatSessions.$inferSelect,
  ): Promise<LoadedSession | undefined> {
    const cpRow = await this.db
      .select()
      .from(s.chatCheckpoints)
      .where(eq(s.chatCheckpoints.sessionId, sessionRow.id))
      .orderBy(desc(s.chatCheckpoints.seq))
      .limit(1).then((rows) => rows[0]);

    if (!cpRow) return undefined;
    return {
      session: toSessionSummary(sessionRow),
      checkpoint: toCheckpointRecord(cpRow, await loadSessionLists(this.db, sessionRow.id)),
    };
  }

  async list(limit = 20): Promise<SessionSummary[]> {
    const rows = await this.db
      .select()
      .from(s.chatSessions)
      .where(isNull(s.chatSessions.parentId))
      .orderBy(desc(s.chatSessions.updatedAt))
      .limit(limit);

    return rows.map(toSessionSummary);
  }

  async renameDevice(deviceId: string, newName: string, oldName?: string): Promise<number> {
    const trimmed = newName.trim();
    const prev = oldName?.trim() || null;

    const affected = await this.db.transaction(async (tx): Promise<number> => {
      const originCond = prev
        ? or(eq(s.chatSessions.originDeviceId, deviceId), eq(s.chatSessions.originDeviceName, prev))
        : eq(s.chatSessions.originDeviceId, deviceId);
      const lastCond = prev
        ? or(eq(s.chatSessions.lastDeviceId, deviceId), eq(s.chatSessions.lastDeviceName, prev))
        : eq(s.chatSessions.lastDeviceId, deviceId);
      const cpCond = prev
        ? or(eq(s.chatCheckpoints.deviceId, deviceId), eq(s.chatCheckpoints.deviceName, prev))
        : eq(s.chatCheckpoints.deviceId, deviceId);

      const countRow = await tx
        .select({ n: sql<number>`count(*)::int` })
        .from(s.chatSessions)
        .where(or(originCond, lastCond))
        .limit(1).then((rows) => rows[0]);

      await tx.update(s.chatSessions)
        .set({ originDeviceName: trimmed })
        .where(originCond);

      await tx.update(s.chatSessions)
        .set({ lastDeviceName: trimmed })
        .where(lastCond);

      await tx.update(s.chatCheckpoints)
        .set({ deviceName: trimmed })
        .where(cpCond);

      return countRow?.n ?? 0;
    });

    return Promise.resolve(affected);
  }

  async reconcileOrphaned(): Promise<ReconciledSession[]> {
    const now = new Date().toISOString();

    // Immediate: this reads then writes, and a deferred transaction's upgrade
    // to a write lock fails with SQLITE_BUSY at once instead of waiting out
    // busy_timeout while the worker takes back its own runs at the same boot.
    const reconciled = await this.db.transaction(async (tx): Promise<ReconciledSession[]> => {
      // Sessions of workflow agent runs are the worker's: its take-back reads
      // their status and checkpoint to decide whether a child that already
      // wrote is failed rather than carried on. Rewriting them here first
      // would turn that guard off.
      const running = await tx
        .select({ id: s.chatSessions.id, status: s.chatSessions.status })
        .from(s.chatSessions)
        .where(
          and(
            eq(s.chatSessions.status, "running"),
            sql`not exists (select 1 from ${s.agentRuns} where ${s.agentRuns.sessionId} = ${s.chatSessions.id})`,
          ),
        )

      const latestBySession = new Map<string, boolean | null>();
      const runningIds = [...new Set(running.map((row) => row.id))];
      if (runningIds.length) {
        const latest = await queryInChunks(runningIds, (chunk) => tx
          .selectDistinctOn([s.chatCheckpoints.sessionId], {
            sessionId: s.chatCheckpoints.sessionId,
            committed: s.chatCheckpoints.committed,
          })
          .from(s.chatCheckpoints)
          .where(inArray(s.chatCheckpoints.sessionId, [...chunk]))
          .orderBy(s.chatCheckpoints.sessionId, desc(s.chatCheckpoints.seq)));
        for (const row of latest) latestBySession.set(row.sessionId, row.committed);
      }

      const results: ReconciledSession[] = [];
      for (const row of running) {
        const committed = Boolean(latestBySession.get(row.id));
        const newStatus = committed ? "failed" : "idle";
        const reason = committed
          ? "Session was left running after a crash with committed work that may have executed; marked failed to avoid replaying side effects."
          : "Session was left running after an interruption before any write committed; safely marked idle.";

        await tx.update(s.chatSessions)
          .set({ status: newStatus, updatedAt: now })
          .where(eq(s.chatSessions.id, row.id))

        results.push({
          sessionId: row.id,
          previousStatus: row.status,
          newStatus,
          committed,
          reason,
        });
      }

      return results;
    });

    return reconciled;
  }

  async delete(sessionId: string): Promise<void> {
    await this.db.delete(s.chatSessions).where(eq(s.chatSessions.id, sessionId));
    this.folds.forget(sessionId);
  }

  /** Bytes a session's checkpoints occupy, for measuring how storage grows. */
  async storedBytes(sessionId: string): Promise<number> {
    const row = await this.db
      .select({ bytes: sql<number>`sum(octet_length(${s.chatCheckpoints.transcript}::text) + octet_length(${s.chatCheckpoints.thread}::text))` })
      .from(s.chatCheckpoints)
      .where(eq(s.chatCheckpoints.sessionId, sessionId))
      .limit(1).then((rows) => rows[0]);
    return Number(row?.bytes ?? 0);
  }

  close(): Promise<void> {
    return Promise.resolve();
  }
}

// ---------------------------------------------------------------------------
// DrizzleApprovalStore
// ---------------------------------------------------------------------------

export function parseApprovalMeta(raw: string | undefined | null): StoredApprovalMeta | undefined {
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object") return undefined;
    return parsed as StoredApprovalMeta;
  } catch {
    return undefined;
  }
}

async function readApprovalMeta(conn: DbLike, decisionId: string): Promise<StoredApprovalMeta | undefined> {
  const row = await conn
    .select({ value: s.attributes.value })
    .from(s.attributes)
    .where(
      and(
        eq(s.attributes.subjectId, decisionId),
        eq(s.attributes.groupSlot, "meta"),
        eq(s.attributes.label, APPROVAL_META_LABEL),
      ),
    )
    .limit(1).then((rows) => rows[0]);
  return parseApprovalMeta(row?.value);
}

async function writeApprovalMeta(tx: Tx, decisionId: string, meta: StoredApprovalMeta): Promise<void> {
  const encoded = JSON.stringify(meta);
  const existing = await tx
    .select({ id: s.attributes.id })
    .from(s.attributes)
    .where(
      and(
        eq(s.attributes.subjectId, decisionId),
        eq(s.attributes.groupSlot, "meta"),
        eq(s.attributes.label, APPROVAL_META_LABEL),
      ),
    )
    .limit(1).then((rows) => rows[0]);

  if (existing) {
    await tx.update(s.attributes)
      .set({ value: encoded })
      .where(eq(s.attributes.id, existing.id));

    return;
  }

  const maxOrd = await tx
    .select({ ordinal: s.attributes.ordinal })
    .from(s.attributes)
    .where(and(eq(s.attributes.subjectId, decisionId), eq(s.attributes.groupSlot, "meta")))
    .orderBy(desc(s.attributes.ordinal))
    .limit(1).then((rows) => rows[0]);

  await tx.insert(s.attributes)
    .values({
      id: ulid(),
      subjectId: decisionId,
      groupSlot: "meta",
      ordinal: (maxOrd?.ordinal ?? 0) + 1,
      label: APPROVAL_META_LABEL,
      value: encoded,
    });

}

async function resolveStatusAndOutcome(
  decision: typeof s.decisions.$inferSelect,
  meta: StoredApprovalMeta | undefined,
  choices: readonly ApprovalChoice[],
): Promise<{ status: ApprovalStatus; outcome: ApprovalOutcome | null }> {
  if (decision.state === "open") {
    return { status: "open", outcome: null };
  }
  if (decision.state === "expired") {
    return { status: "expired", outcome: "expired" };
  }
  if (decision.state === "superseded") {
    return { status: "superseded", outcome: null };
  }
  if (decision.state === "dismissed") {
    return { status: "declined", outcome: "declined" };
  }
  // decision.state === "resolved"
  if (meta?.outcome) {
    return { status: meta.outcome, outcome: meta.outcome };
  }
  const chosen = decision.chosenActionId
    ? choices.find((c) => c.id === decision.chosenActionId)
    : undefined;
  const inferred: ApprovalOutcome = chosen?.approves ? "approved" : "declined";
  return { status: inferred, outcome: inferred };
}

async function loadApprovalRecord(conn: DbLike, approvalId: string): Promise<ApprovalRecord | undefined> {
  const decision = await conn
    .select()
    .from(s.decisions)
    .where(eq(s.decisions.id, approvalId))
    .limit(1).then((rows) => rows[0]);
  if (!decision) return undefined;

  const actionRows = await conn
    .select()
    .from(s.actions)
    .where(eq(s.actions.decisionId, approvalId))
    .orderBy(asc(s.actions.ordinal))

  const attrs = await conn
    .select({
      groupSlot: s.attributes.groupSlot,
      label: s.attributes.label,
      value: s.attributes.value,
      ordinal: s.attributes.ordinal,
    })
    .from(s.attributes)
    .where(eq(s.attributes.subjectId, approvalId))
    .orderBy(asc(s.attributes.ordinal))

  const proseRows = await conn
    .select({
      slot: s.narratives.slot,
      text: s.narratives.text,
      ordinal: s.narratives.ordinal,
    })
    .from(s.narratives)
    .where(eq(s.narratives.subjectId, approvalId))
    .orderBy(asc(s.narratives.ordinal))

  const ref = attrs.find((a) => a.groupSlot === "meta" && a.label === "ref")?.value ?? "";
  const meta = parseApprovalMeta(
    attrs.find((a) => a.groupSlot === "meta" && a.label === APPROVAL_META_LABEL)?.value,
  );
  const facts: ApprovalFact[] = attrs
    .filter((a) => a.groupSlot === "effect")
    .map((a) => [a.label, a.value] as const);

  const choices: ApprovalChoice[] = actionRows.map((row) => {
    const effect = row.effect as { approves?: unknown };
    return {
      id: row.id,
      label: row.label,
      stance: row.stance,
      approves: effect.approves === true || row.effectKind === "tool_call",
    };
  });

  const firstToolAction = actionRows.find(
    (a) => typeof (a.effect as { tool?: unknown }).tool === "string",
  );
  const firstEffect = (firstToolAction?.effect ?? {}) as {
    tool?: unknown;
    args?: unknown;
    argsDigest?: unknown;
    capability?: unknown;
  };

  const holdLines = proseRows.filter((p) => p.slot === "restraint").map((p) => p.text);
  const outcomeLines = proseRows.filter((p) => p.slot === "outcome").map((p) => p.text);

  const { status, outcome } = await resolveStatusAndOutcome(decision, meta, choices);
  const mode = meta?.mode ?? (decision.blocking ? "blocking" : "deferred");
  const expiresAt = meta?.expiresAt ?? decision.dueAt?.toISOString();
  const settledAt = meta?.settledAt ?? decision.resolvedAt?.toISOString();

  return {
    id: decision.id,
    ref,
    mode,
    status,
    tool: meta?.tool ?? (typeof firstEffect.tool === "string" ? firstEffect.tool : ""),
    capability:
      meta?.capability ?? (typeof firstEffect.capability === "string" ? firstEffect.capability : ""),
    args: meta !== undefined ? meta.args : firstEffect.args,
    argsDigest:
      meta?.argsDigest ?? (typeof firstEffect.argsDigest === "string" ? firstEffect.argsDigest : ""),
    title: decision.title,
    why: decision.body ?? null,
    hold: holdLines.length ? holdLines.join(" ") : null,
    facts,
    choices,
    chosenId: decision.chosenActionId ?? null,
    outcome,
    settledNote: outcomeLines.length ? outcomeLines.join(" ") : null,
    ...(meta?.execution !== undefined ? { execution: meta.execution } : {}),
    ...(meta?.scope !== undefined ? { scope: meta.scope } : {}),
    createdAt: decision.openedAt.toISOString(),
    ...(expiresAt !== undefined ? { expiresAt } : {}),
    ...(settledAt !== undefined ? { settledAt } : {}),
  };
}

async function resolveEntityId(tx: Tx, candidate: unknown): Promise<string | null> {
  if (typeof candidate !== "string" || !candidate.trim()) return null;
  const exists = await tx
    .select({ id: s.entities.id })
    .from(s.entities)
    .where(eq(s.entities.id, candidate))
    .limit(1).then((rows) => rows[0]);
  return exists ? candidate : null;
}

async function resolveWorkflowId(tx: Tx, candidate: unknown): Promise<string | null> {
  if (typeof candidate !== "string" || !candidate.trim()) return null;
  const exists = await tx
    .select({ id: s.workflows.id })
    .from(s.workflows)
    .where(eq(s.workflows.id, candidate))
    .limit(1).then((rows) => rows[0]);
  return exists ? candidate : null;
}

async function resolveRunId(tx: Tx, candidate: unknown): Promise<string | null> {
  if (typeof candidate !== "string" || !candidate.trim()) return null;
  const exists = await tx
    .select({ id: s.workflowRuns.id })
    .from(s.workflowRuns)
    .where(eq(s.workflowRuns.id, candidate))
    .limit(1).then((rows) => rows[0]);
  return exists ? candidate : null;
}

/**
 * Drizzle-backed implementation of `solenoid-security`'s `ApprovalStore`, persisting
 * blocking and deferred approvals into `decisions`, `actions`, and `activity_items`
 * so Chat, Activity feed, and nav rail waiting counts stay strictly in sync.
 */
export class DrizzleApprovalStore implements ApprovalStore {
  constructor(readonly db: Db) {}

  async create(input: CreateApprovalInput): Promise<ApprovalRecord> {
    const now = new Date();
    return await this.db.transaction(async (tx): Promise<ApprovalRecord> => {
      const decisionId = ulid(now.getTime());
      const subjectId =
        (await resolveEntityId(tx, input.scope?.conversationId)) ??
        (await resolveEntityId(tx, input.scope?.runId)) ??
        (await resolveEntityId(tx, input.scope?.subjectId));
      const ref = await nextApprovalRef(tx, now);

      await tx.insert(s.entities)
        .values({ id: decisionId, kind: "decision", createdAt: now, updatedAt: now })

      await tx.insert(s.decisions)
        .values({
          id: decisionId,
          subjectId,
          title: input.title,
          ...(input.why ? { body: input.why } : {}),
          state: "open",
          blocking: input.mode === "blocking",
          openedAt: now,
          ...(input.expiresAt ? { dueAt: new Date(input.expiresAt) } : {}),
        })

      await writePairs(tx, decisionId, "effect", input.facts);
      if (input.hold?.trim()) {
        await narrate(tx, decisionId, "restraint", input.hold.trim(), now);
      }

      const meta: StoredApprovalMeta = {
        mode: input.mode,
        tool: input.tool,
        capability: input.capability,
        args: input.args,
        argsDigest: input.argsDigest,
        ...(input.scope !== undefined ? { scope: { ...input.scope } } : {}),
        ...(input.expiresAt !== undefined ? { expiresAt: input.expiresAt } : {}),
        outcome: null,
      };

      await tx.insert(s.attributes)
        .values([
          {
            id: ulid(now.getTime()),
            subjectId: decisionId,
            groupSlot: "meta",
            ordinal: 0,
            label: "ref",
            value: ref,
          },
          {
            id: ulid(now.getTime()),
            subjectId: decisionId,
            groupSlot: "meta",
            ordinal: 1,
            label: APPROVAL_META_LABEL,
            value: JSON.stringify(meta),
          },
        ])

      let actionSubjectId = decisionId;

      if (input.mode === "deferred") {
        const activityId = ulid(now.getTime());
        const workflowId = await resolveWorkflowId(tx, input.scope?.workflowId);
        const runId = await resolveRunId(tx, input.scope?.runId);

        await tx.insert(s.entities)
          .values({ id: activityId, kind: "activity_item", createdAt: now, updatedAt: now })

        await tx.insert(s.activityItems)
          .values({
            id: activityId,
            occurredAt: now,
            state: "attention",
            title: input.title,
            badge: input.capability,
            prominence: "prominent",
            framed: true,
            sourceId: subjectId,
            ...(workflowId ? { workflowId } : {}),
            ...(runId ? { runId } : {}),
            decisionId,
          })

        const accountText = input.why?.trim() || input.hold?.trim() || input.title;
        if (accountText) {
          await narrate(tx, activityId, "account", accountText, now);
        }

        // Actions hang off the activity_item so loadHome() renders live buttons on the card.
        actionSubjectId = activityId;
      }

      const choices: ApprovalChoice[] = await Promise.all(input.choices.map(async (choice, ordinal) => {
        const choiceId = choice.id || ulid(now.getTime());
        const isDeferredApprove = input.mode === "deferred" && choice.approves;

        await tx.insert(s.actions)
          .values({
            id: choiceId,
            subjectId: actionSubjectId,
            decisionId,
            ordinal,
            label: choice.label,
            stance: choice.stance,
            effectKind: isDeferredApprove ? "tool_call" : "resolve",
            effect: isDeferredApprove
              ? {
                  tool: input.tool,
                  args: input.args,
                  approves: true,
                  argsDigest: input.argsDigest,
                  capability: input.capability,
                }
              : {
                  approves: choice.approves,
                  tool: input.tool,
                  argsDigest: input.argsDigest,
                  capability: input.capability,
                },
            destructive: choice.stance === "danger",
            createdAt: now,
          })

        return {
          id: choiceId,
          label: choice.label,
          stance: choice.stance,
          approves: choice.approves,
        };
      }));

      return {
        id: decisionId,
        ref,
        mode: input.mode,
        status: "open",
        tool: input.tool,
        capability: input.capability,
        args: input.args,
        argsDigest: input.argsDigest,
        title: input.title,
        why: input.why,
        hold: input.hold,
        facts: [...input.facts],
        choices,
        chosenId: null,
        outcome: null,
        settledNote: null,
        ...(input.scope !== undefined ? { scope: { ...input.scope } } : {}),
        createdAt: now.toISOString(),
        ...(input.expiresAt !== undefined ? { expiresAt: input.expiresAt } : {}),
      };
    });
  }

  async get(approvalId: string): Promise<ApprovalRecord | undefined> {
    return await loadApprovalRecord(this.db, approvalId);
  }

  async findByChoiceId(choiceId: string): Promise<{ record: ApprovalRecord; choice: ApprovalChoice } | undefined> {
    const actionRow = await this.db
      .select({ decisionId: s.actions.decisionId })
      .from(s.actions)
      .where(eq(s.actions.id, choiceId))
      .limit(1).then((rows) => rows[0]);

    if (!actionRow?.decisionId) return undefined;
    const record = await loadApprovalRecord(this.db, actionRow.decisionId);
    if (!record) return undefined;

    const choice = record.choices.find((c) => c.id === choiceId);
    if (!choice) return undefined;
    return { record, choice };
  }

  async settle(input: SettleApprovalInput): Promise<ApprovalRecord> {
    const settleAt = input.now ?? new Date();

    return await this.db.transaction(async (tx): Promise<ApprovalRecord> => {
      // Row lock: two answers to one decision must queue here, so the second
      // sees the first's settlement instead of both reading "open".
      const decision = await tx
        .select()
        .from(s.decisions)
        .where(eq(s.decisions.id, input.approvalId))
        .limit(1)
        .for("update")
        .then((rows) => rows[0]);

      if (!decision) {
        throw new ApprovalNotFoundError(input.approvalId);
      }

      if (decision.state !== "open") {
        const existingRecord = await loadApprovalRecord(tx, input.approvalId);
        throw new AlreadySettledError(
          decision.id,
          existingRecord?.status ?? (decision.state === "expired" ? "expired" : "declined"),
        );
      }

      const nextState = input.outcome === "expired" ? "expired" : "resolved";
      const resolvedBy = input.outcome === "expired" ? "timeout" : "user";

      await tx.update(s.decisions)
        .set({
          state: nextState,
          resolvedAt: settleAt,
          resolvedBy,
          chosenActionId: input.chosenId ?? null,
        })
        .where(and(eq(s.decisions.id, input.approvalId), eq(s.decisions.state, "open")))

      if (input.chosenId) {
        await tx.update(s.actions)
          .set({
            invokedAt: settleAt,
            invokedBy: "user",
            invokeState: "ok",
          })
          .where(eq(s.actions.id, input.chosenId))
      }

      if (input.settledNote?.trim()) {
        await clearSlot(tx, input.approvalId, "outcome");
        await narrate(tx, input.approvalId, "outcome", input.settledNote.trim(), settleAt, 0);
      }

      const existingMeta = await readApprovalMeta(tx, input.approvalId);
      if (existingMeta) {
        await writeApprovalMeta(tx, input.approvalId, {
          ...existingMeta,
          outcome: input.outcome,
          settledAt: settleAt.toISOString(),
        });
      }

      await tx.update(s.activityItems)
        .set({
          state: input.outcome === "approved" ? "done" : "idle",
          prominence: "quiet",
          framed: false,
        })
        .where(eq(s.activityItems.decisionId, input.approvalId))

      await touch(tx, input.approvalId, settleAt);

      const updated = await loadApprovalRecord(tx, input.approvalId);
      if (!updated) throw new ApprovalNotFoundError(input.approvalId);
      return updated;
    });
  }

  async recordExecution(
    approvalId: string,
    execution: ApprovalExecutionOutcome,
    note?: string,
  ): Promise<ApprovalRecord> {
    const now = new Date();

    return await this.db.transaction(async (tx): Promise<ApprovalRecord> => {
      const decision = await tx
        .select()
        .from(s.decisions)
        .where(eq(s.decisions.id, approvalId))
        .limit(1).then((rows) => rows[0]);

      if (!decision) {
        throw new ApprovalNotFoundError(approvalId);
      }

      const trimmedNote = note?.trim();
      if (trimmedNote) {
        const lastOutcome = await tx
          .select({ ordinal: s.narratives.ordinal })
          .from(s.narratives)
          .where(and(eq(s.narratives.subjectId, approvalId), eq(s.narratives.slot, "outcome")))
          .orderBy(desc(s.narratives.ordinal))
          .limit(1).then((rows) => rows[0]);

        await narrate(tx, approvalId, "outcome", trimmedNote, now, (lastOutcome?.ordinal ?? -1) + 1);
      }

      const existingMeta = await readApprovalMeta(tx, approvalId);
      if (existingMeta) {
        await writeApprovalMeta(tx, approvalId, {
          ...existingMeta,
          execution: { ...execution },
        });
      }

      if (decision.chosenActionId) {
        await tx.update(s.actions)
          .set({
            invokeState: execution.status === "failed" ? "failed" : "ok",
            invokeResult: execution as unknown as Record<string, unknown>,
            invokeError: execution.error ?? null,
          })
          .where(eq(s.actions.id, decision.chosenActionId))
      }

      await tx.update(s.activityItems)
        .set({
          state: execution.status === "failed" ? "failed" : "done",
          prominence: "quiet",
          framed: false,
        })
        .where(eq(s.activityItems.decisionId, approvalId))

      await touch(tx, approvalId, now);

      const updated = await loadApprovalRecord(tx, approvalId);
      if (!updated) throw new ApprovalNotFoundError(approvalId);
      return updated;
    });
  }
}

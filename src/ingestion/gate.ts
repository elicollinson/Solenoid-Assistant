// Pause/resume gate for the background ingestion scanning queue.
//
// All signals are read from PostgreSQL because `solenoid-server` (chat) and
// `solenoid-worker` (workflows + scanning queue) are separate processes.
//
// Priority order:
//   1. Screener disabled (`MODEL_ARMOR_ENABLED=false`) -> fail closed.
//   2. External inference hold (`inference_holds`, non-`chat:*`) -> paused.
//   3. Any running workflow (`agent_runs` or `workflow_runs` with state='running') -> paused.
//   4. Active chat turn (`inference_holds` live `chat:*`, with 10m crash TTL) -> paused.
//   5. Chat idle cooldown (default 5m after the latest released `chat:*` hold or
//      user `chat_sessions.updated_at`) -> paused until `resumeAt`.
//
// Escape hatches:
//   - A crashed server cannot wedge scanning forever because `chat:*` holds
//     auto-expire after `CHAT_HOLD_MINUTES` (10m).
//   - A user who walks away from a `waiting_approval` bubble has already
//     released the turn's `chat:*` hold; scanning resumes once `chatIdleMs`
//     elapses after `updated_at`, and re-pauses immediately if they return.
import { and, eq, gt, isNotNull, isNull, like, ne, sql } from "drizzle-orm";
import type { Db } from "../db";
import * as s from "../db/schema";
import { chatBusy, inferenceHeld } from "../workflows/inferenceHold";
import type { GateStatus } from "./types";

/** Default idle window after the latest chat activity before scanning resumes (5 minutes). */
export const DEFAULT_CHAT_IDLE_MS = 5 * 60_000;

export function configuredChatIdleMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.INGESTION_CHAT_IDLE_MS;
  if (!raw) return DEFAULT_CHAT_IDLE_MS;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= 0 ? Math.floor(parsed) : DEFAULT_CHAT_IDLE_MS;
}

export interface CheckGateOptions {
  now?: Date;
  chatIdleMs?: number;
  /** Pass `false` when no screener is configured (e.g. `MODEL_ARMOR_ENABLED=false`). */
  screenerAvailable?: boolean;
}

/** Inspect whether background ingestion scanning should currently pause. */
export async function checkIngestionGate(
  db: Db,
  options: CheckGateOptions = {},
): Promise<GateStatus> {
  const now = options.now ?? new Date();
  const chatIdleMs = options.chatIdleMs ?? configuredChatIdleMs();

  if (options.screenerAvailable === false) {
    return {
      paused: true,
      reason: "screener_disabled",
      resumeAt: null,
      detail: "Prompt-injection screening is disabled; queued items remain pending.",
    };
  }

  if (await inferenceHeld(db, now)) {
    const [nextExpiry] = await db
      .select({ until: sql<Date | null>`max(${s.inferenceHolds.expiresAt})` })
      .from(s.inferenceHolds)
      .where(
        and(
          isNull(s.inferenceHolds.releasedAt),
          gt(s.inferenceHolds.expiresAt, now),
          sql`${s.inferenceHolds.holder} NOT LIKE 'chat:%'`,
        ),
      );
    return {
      paused: true,
      reason: "inference_hold",
      resumeAt: nextExpiry?.until ? new Date(nextExpiry.until).toISOString() : null,
      detail: "Paused while an external inference hold is active.",
    };
  }

  const [runningAgent] = await db
    .select({ id: s.agentRuns.id })
    .from(s.agentRuns)
    .where(eq(s.agentRuns.state, "running"))
    .limit(1);
  if (runningAgent) {
    return {
      paused: true,
      reason: "workflow_running",
      resumeAt: null,
      detail: "Paused while a workflow run is active.",
    };
  }

  const [runningWorkflow] = await db
    .select({ id: s.workflowRuns.id })
    .from(s.workflowRuns)
    .where(eq(s.workflowRuns.state, "running"))
    .limit(1);
  if (runningWorkflow) {
    return {
      paused: true,
      reason: "workflow_running",
      resumeAt: null,
      detail: "Paused while a workflow run is active.",
    };
  }

  if (await chatBusy(db, now)) {
    const [chatExpiry] = await db
      .select({ until: sql<Date | null>`max(${s.inferenceHolds.expiresAt})` })
      .from(s.inferenceHolds)
      .where(
        and(
          isNull(s.inferenceHolds.releasedAt),
          gt(s.inferenceHolds.expiresAt, now),
          like(s.inferenceHolds.holder, "chat:%"),
        ),
      );
    return {
      paused: true,
      reason: "chat_active",
      resumeAt: chatExpiry?.until ? new Date(chatExpiry.until).toISOString() : null,
      detail: "Paused while a chat turn is active.",
    };
  }

  if (chatIdleMs > 0) {
    const [lastHold] = await db
      .select({ latest: sql<Date | string | null>`max(${s.inferenceHolds.releasedAt})` })
      .from(s.inferenceHolds)
      .where(
        and(
          like(s.inferenceHolds.holder, "chat:%"),
          isNotNull(s.inferenceHolds.releasedAt),
        ),
      );

    // User chat sessions (excludes worker-owned workflow sessions).
    const [lastSession] = await db
      .select({ latest: sql<string | null>`max(${s.chatSessions.updatedAt})` })
      .from(s.chatSessions)
      .where(
        and(
          ne(s.chatSessions.lastDeviceId, "solenoid-worker"),
          isNull(s.chatSessions.parentId),
        ),
      );

    const holdMs = lastHold?.latest ? new Date(lastHold.latest).getTime() : 0;
    const sessionMs = lastSession?.latest ? Date.parse(lastSession.latest) : 0;
    const lastChatMs = Math.max(
      Number.isFinite(holdMs) ? holdMs : 0,
      Number.isFinite(sessionMs) ? sessionMs : 0,
    );

    if (lastChatMs > 0 && now.getTime() < lastChatMs + chatIdleMs) {
      const resumeAt = new Date(lastChatMs + chatIdleMs);
      const remainingSec = Math.max(1, Math.ceil((resumeAt.getTime() - now.getTime()) / 1_000));
      const remainingMin = Math.ceil(remainingSec / 60);
      return {
        paused: true,
        reason: "chat_cooldown",
        resumeAt: resumeAt.toISOString(),
        detail: `Paused after recent chat activity; resumes in ~${remainingMin}m.`,
      };
    }
  }

  return {
    paused: false,
    reason: null,
    resumeAt: null,
    detail: null,
  };
}

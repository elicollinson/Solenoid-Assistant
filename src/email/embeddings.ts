// Background pgvector embedding worker for committed, non-bulk emails.
//
// Uses the same local oMLX embedding provider as OKF (`Qwen3-Embedding-4B`),
// claims one chunk per tick with `FOR UPDATE SKIP LOCKED` ordered by newest
// email first (`messages.sent_at DESC`), and yields to active chat, workflows,
// and external inference holds via `checkIngestionGate` so the Studio stays
// responsive for interactive turns.
import { randomUUID } from "node:crypto";
import { log } from "../core/logger";
import type { Db } from "../db";
import { rawAll, rawGet, rawRun } from "../db/raw";
import { checkIngestionGate, configuredChatIdleMs } from "../ingestion/gate";
import {
  EmbeddingError,
  configId,
  embeddingConfig,
  embeddingProvider,
  encode,
  formatInput,
  isLocal,
  maxInputBytes,
  missingSetup,
  normalize,
  type EmbeddingConfig,
  type EmbeddingProvider,
} from "../knowledgeSearch/embedding";
import { isoDate } from "../okf/trust";

const EPOCH = new Date(0);
const DEFAULT_POLL_MS = 5_000;
const LEASE_MS = 60_000;
const MAX_ATTEMPTS = 4;

type ClaimedChunk = {
  message_id: string;
  config_id: string;
  input_hash: string;
  input: string;
  attempts: number;
};

export interface EmailEmbeddingStatus {
  enabled: boolean;
  configId: string;
  ready: number;
  pending: number;
  failed: number;
}

export async function emailEmbeddingStatus(
  db: Db,
  config: EmbeddingConfig = embeddingConfig(),
): Promise<EmailEmbeddingStatus> {
  const cid = configId(config);
  const rows = await rawAll<{ state: string; count: number }>(
    db,
    `SELECT state, count(*)::int AS count FROM email_search_chunks WHERE config_id = ? GROUP BY state`,
    [cid],
  );
  let ready = 0;
  let pending = 0;
  let failed = 0;
  for (const row of rows) {
    if (row.state === "ready") ready += row.count;
    else if (row.state === "failed") failed += row.count;
    else pending += row.count;
  }
  return { enabled: config.enabled, configId: cid, ready, pending, failed };
}

export interface ProcessEmailChunkOptions {
  config?: EmbeddingConfig;
  provider?: EmbeddingProvider;
  now?: () => Date;
  bypassGate?: boolean;
  chatIdleMs?: number;
}

async function reserveBudget(db: Db, config: EmbeddingConfig, input: string, now: Date): Promise<void> {
  const bytes = Buffer.byteLength(formatInput(config, input, "document"));
  const missing = missingSetup(config);
  if (missing) throw new EmbeddingError(missing);
  if (bytes > maxInputBytes(config)) throw new EmbeddingError("input_too_large");
  if (isLocal(config)) return;
  const day = isoDate(now);
  const allowed = await db.transaction(async (tx) => {
    await rawRun(tx, "INSERT INTO okf_embedding_usage(day, reserved_tokens) VALUES (?, 0) ON CONFLICT DO NOTHING", [day]);
    const rows = await rawAll<{ reserved_tokens: number }>(
      tx,
      `UPDATE okf_embedding_usage SET reserved_tokens = reserved_tokens + ?
       WHERE day = ? AND reserved_tokens + ? <= ? RETURNING reserved_tokens`,
      [bytes, day, bytes, config.dailyTokens],
    );
    return rows.length > 0;
  });
  if (!allowed) throw new EmbeddingError("daily_budget_exhausted");
}

/**
 * Claim and embed a single pending email chunk (newest email first).
 * Returns a status code: `"disabled"`, `"paused"`, `"idle"`, `"ready"`,
 * `"superseded"`, or an `EmbeddingError` code.
 */
export async function processOneEmailChunk(
  db: Db,
  options: ProcessEmailChunkOptions = {},
): Promise<string> {
  let config: EmbeddingConfig;
  try {
    config = options.config ?? embeddingConfig();
  } catch {
    return "invalid_config";
  }
  if (!config.enabled) return "disabled";
  const missing = missingSetup(config);
  if (missing) return missing;

  const nowFn = options.now ?? (() => new Date());
  const now = nowFn();

  if (!options.bypassGate) {
    // Check chat, workflow, and external inference holds (ignoring screener state).
    const gate = await checkIngestionGate(db, {
      now,
      chatIdleMs: options.chatIdleMs ?? configuredChatIdleMs(),
      screenerAvailable: true,
    });
    if (gate.paused) return `paused:${gate.reason ?? "busy"}`;
  }

  const cid = configId(config);
  const owner = randomUUID();
  const provider = options.provider ?? embeddingProvider(config);

  const job = await db.transaction(async (tx) => {
    const candidate = await rawGet<ClaimedChunk>(
      tx,
      `SELECT c.message_id, c.config_id, c.input_hash, c.input, c.attempts
       FROM email_search_chunks c
       JOIN messages m ON m.id = c.message_id
       WHERE c.config_id = ?
         AND ((c.state IN ('pending', 'retry') AND c.next_attempt <= ?)
           OR (c.state = 'running' AND c.lease_until <= ?))
       ORDER BY m.sent_at DESC, c.next_attempt ASC, c.message_id ASC
       LIMIT 1
       FOR UPDATE OF c SKIP LOCKED`,
      [cid, now, now],
    );
    if (!candidate) return undefined;
    await rawRun(
      tx,
      `UPDATE email_search_chunks
       SET state = 'running', owner = ?, lease_until = ?, attempts = attempts + 1
       WHERE message_id = ? AND config_id = ? AND input_hash = ?`,
      [owner, new Date(now.getTime() + LEASE_MS), candidate.message_id, cid, candidate.input_hash],
    );
    return candidate;
  });

  if (!job) return "idle";

  try {
    await reserveBudget(db, config, job.input, now);
    const vector = normalize(await provider.embed(job.input, "document"), config.dimensions);
    const wrote = await rawAll<{ one: number }>(
      db,
      `UPDATE email_search_chunks
       SET vector = ?::vector, dim = ?, state = 'ready', owner = NULL, lease_until = ?, error = NULL
       WHERE message_id = ? AND config_id = ? AND input_hash = ? AND owner = ?
       RETURNING 1 AS one`,
      [encode(vector), vector.length, EPOCH, job.message_id, cid, job.input_hash, owner],
    );
    return wrote.length > 0 ? "ready" : "superseded";
  } catch (error) {
    const safe = error instanceof EmbeddingError ? error : new EmbeddingError("index_unavailable", true);
    const budget = safe.code === "daily_budget_exhausted";
    const retry = budget || (safe.retryable && job.attempts + 1 < MAX_ATTEMPTS);
    const doneAt = nowFn();
    const nextAttempt = budget
      ? new Date(Date.parse(isoDate(doneAt)) + 86_400_000)
      : new Date(doneAt.getTime() + Math.min(300_000, 1_000 * 2 ** (job.attempts + 1)));
    await rawRun(
      db,
      `UPDATE email_search_chunks
       SET state = ?, error = ?, next_attempt = ?, owner = NULL, lease_until = ?, attempts = attempts - ?
       WHERE message_id = ? AND config_id = ? AND input_hash = ? AND owner = ?`,
      [retry ? "retry" : "failed", safe.code, nextAttempt, EPOCH, budget ? 1 : 0, job.message_id, cid, job.input_hash, owner],
    );
    return safe.code;
  }
}

export interface EmailEmbeddingWorkerOptions {
  pollMs?: number;
  config?: EmbeddingConfig;
  provider?: EmbeddingProvider;
  now?: () => Date;
  onProblem?: (state: string) => void;
}

export function startEmailEmbeddingWorker(
  db: Db,
  options: EmailEmbeddingWorkerOptions = {},
): () => Promise<void> {
  const workerLog = log.child("email-embeddings");
  const pollMs = options.pollMs ?? DEFAULT_POLL_MS;
  let stopped = false;
  let inFlight: Promise<void> | undefined;
  let lastProblem = "";

  const tick = () => {
    if (stopped || inFlight) return;
    inFlight = processOneEmailChunk(db, {
      config: options.config,
      provider: options.provider,
      now: options.now,
    })
      .then((state) => {
        if (state === "ready" || state === "idle" || state === "disabled" || state === "superseded" || state.startsWith("paused:")) {
          lastProblem = "";
          return;
        }
        if (state !== lastProblem) {
          lastProblem = state;
          if (options.onProblem) options.onProblem(state);
          else workerLog.warn(`Email embedding worker: ${state}`);
        }
      })
      .catch(() => {
        if (lastProblem !== "worker_error") {
          lastProblem = "worker_error";
          if (options.onProblem) options.onProblem("worker_error");
          else workerLog.warn("Email embedding worker interrupted; will retry");
        }
      })
      .finally(() => {
        inFlight = undefined;
      });
  };

  const timer = setInterval(tick, pollMs);
  timer.unref?.();
  tick();

  return async () => {
    stopped = true;
    clearInterval(timer);
    await inFlight;
  };
}

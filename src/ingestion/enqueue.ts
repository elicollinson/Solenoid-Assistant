// Staged registration, deduplication, and inventory reconciliation for the
// ingestion and scanning queue.
import { and, eq, gte, inArray, lte, ne } from "drizzle-orm";
import { getDb, ulid, type Db } from "../db";
import * as s from "../db/schema";
import { StubAdapterError } from "./adapters/screenshot";
import { getIngestionAdapter } from "./registry";
import {
  contentHashOf,
  payloadRevisionOf,
  type EnqueueBatchResult,
  type IngestionSourceKind,
} from "./types";

const EPOCH = new Date(0);

/**
 * Register a batch of incoming items for `kind` into `ingestion_queue`.
 *
 * - Validates every item before opening the transaction.
 * - Deduplicates against `(source_kind, external_id, revision)` so periodic
 *   re-scans from host collectors (e.g. every 15 minutes) are no-ops and never
 *   re-scan unchanged items or clobber a human Release decision.
 * - Items marked exempt by their adapter (`shouldScan() === false`, such as
 *   outgoing `isFromMe` iMessages or empty bodies) are committed immediately
 *   in the same transaction without touching the screener or skewing attack
 *   positive-rate metrics.
 * - Edited items (same `external_id`, new `revision`) are reset to `pending`
 *   so the new content is screened before reaching internal stores.
 */
export async function enqueueIngestionItems(
  kind: IngestionSourceKind,
  rawItems: readonly unknown[],
  db: Db = getDb(),
  options: { now?: Date } = {},
): Promise<EnqueueBatchResult> {
  const adapter = getIngestionAdapter(kind);
  if (adapter.mode === "stub") {
    throw new StubAdapterError(adapter.kind, adapter.notes);
  }

  const parsed = rawItems.map((raw) => adapter.parsePayload(raw));
  const now = options.now ?? new Date();

  let enqueued = 0;
  let exempt = 0;
  let deduplicated = 0;
  let updated = 0;
  let filtered = 0;

  if (parsed.length === 0) {
    return { kind, received: 0, enqueued, exempt, deduplicated, updated };
  }

  await db.transaction(async (tx) => {
    const txDb = tx as unknown as Db;

    for (const payload of parsed) {
      if (adapter.shouldDrop) {
        const drop = await adapter.shouldDrop(txDb, payload, now);
        if (drop.drop) {
          filtered += 1;
          continue;
        }
      }
      const externalId = adapter.externalIdOf(payload);
      const occurredAt = adapter.occurredAtOf(payload);
      const revision = payloadRevisionOf(payload);
      const scanDecision = adapter.shouldScan(payload);
      const contentHash = scanDecision.scan
        ? contentHashOf(adapter.extractScreenableText(payload))
        : null;

      const [existing] = await tx
        .select()
        .from(s.ingestionQueue)
        .where(
          and(
            eq(s.ingestionQueue.sourceKind, kind),
            eq(s.ingestionQueue.externalId, externalId),
          ),
        )
        .for("update")
        .limit(1);

      if (existing && existing.revision === revision && existing.status !== "deleted") {
        deduplicated += 1;
        continue;
      }

      if (!scanDecision.scan) {
        await adapter.commit(txDb, payload);
        if (existing) {
          await tx
            .update(s.ingestionQueue)
            .set({
              revision,
              contentHash: null,
              occurredAt,
              status: "exempt",
              exemptReason: scanDecision.reason,
              payload: null,
              screeningEventId: null,
              attempts: 0,
              nextRetryAt: EPOCH,
              leaseUntil: EPOCH,
              lastError: null,
              promotedAt: now,
              updatedAt: now,
            })
            .where(eq(s.ingestionQueue.id, existing.id));
          updated += 1;
        } else {
          await tx.insert(s.ingestionQueue).values({
            id: ulid(now.getTime()),
            sourceKind: kind,
            externalId,
            revision,
            contentHash: null,
            occurredAt,
            status: "exempt",
            exemptReason: scanDecision.reason,
            payload: null,
            screeningEventId: null,
            attempts: 0,
            nextRetryAt: EPOCH,
            leaseUntil: EPOCH,
            lastError: null,
            enqueuedAt: now,
            scannedAt: null,
            promotedAt: now,
            updatedAt: now,
          });
        }
        exempt += 1;
        continue;
      }

      if (existing) {
        await tx
          .update(s.ingestionQueue)
          .set({
            revision,
            contentHash,
            occurredAt,
            status: "pending",
            exemptReason: null,
            payload: payload as Record<string, unknown>,
            screeningEventId: null,
            attempts: 0,
            nextRetryAt: EPOCH,
            leaseUntil: EPOCH,
            lastError: null,
            enqueuedAt: now,
            scannedAt: null,
            updatedAt: now,
          })
          .where(eq(s.ingestionQueue.id, existing.id));
        updated += 1;
      } else {
        await tx.insert(s.ingestionQueue).values({
          id: ulid(now.getTime()),
          sourceKind: kind,
          externalId,
          revision,
          contentHash,
          occurredAt,
          status: "pending",
          exemptReason: null,
          payload: payload as Record<string, unknown>,
          screeningEventId: null,
          attempts: 0,
          nextRetryAt: EPOCH,
          leaseUntil: EPOCH,
          lastError: null,
          enqueuedAt: now,
          scannedAt: null,
          promotedAt: null,
          updatedAt: now,
        });
      }
      enqueued += 1;
    }
  });

  return {
    kind,
    received: parsed.length,
    enqueued,
    exempt,
    deduplicated,
    updated,
    ...(filtered > 0 ? { filtered } : {}),
  };
}

/**
 * Mark queue rows in `[from, to]` that disappeared from the upstream inventory
 * as `deleted` (and drop their staged payloads) so the worker does not scan
 * upstream-deleted items. Historical `ingestion_scan_events` are preserved.
 */
export async function reconcileIngestionInventory(
  kind: IngestionSourceKind,
  liveExternalIds: ReadonlySet<string>,
  from: Date,
  to: Date,
  db: Db = getDb(),
  now: Date = new Date(),
): Promise<number> {
  const rows = await db
    .select({
      id: s.ingestionQueue.id,
      externalId: s.ingestionQueue.externalId,
    })
    .from(s.ingestionQueue)
    .where(
      and(
        eq(s.ingestionQueue.sourceKind, kind),
        ne(s.ingestionQueue.status, "deleted"),
        gte(s.ingestionQueue.occurredAt, from),
        lte(s.ingestionQueue.occurredAt, to),
      ),
    );

  const missingIds = rows
    .filter((row) => !liveExternalIds.has(row.externalId))
    .map((row) => row.id);

  if (missingIds.length === 0) return 0;

  await db
    .update(s.ingestionQueue)
    .set({
      status: "deleted",
      payload: null,
      leaseUntil: EPOCH,
      updatedAt: now,
    })
    .where(inArray(s.ingestionQueue.id, missingIds));

  return missingIds.length;
}

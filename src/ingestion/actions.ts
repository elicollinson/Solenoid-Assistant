// Human review actions that bridge `screening_events` and `ingestion_queue`:
//   - Release-to-ingest: promotes a flagged/failed item's staged payload into its store.
//   - Undo release: removes the promoted item from its store and restores `flagged`.
//   - Retry scan: resets a failed item back to `pending` for another scan attempt.
import { eq } from "drizzle-orm";
import type { Db } from "../db";
import * as s from "../db/schema";
import { getIngestionAdapter } from "./registry";

const EPOCH = new Date(0);

export class IngestionActionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "IngestionActionError";
  }
}

/**
 * Promote a staged ingestion item after a person has inspected and released
 * its Screening record. Runs inside the caller's transaction so the Screening
 * resolution and internal-store write commit atomically.
 */
export async function releaseIngestionItem(
  db: Db,
  itemId: string,
  now: Date = new Date(),
): Promise<string> {
  const [item] = await db
    .select()
    .from(s.ingestionQueue)
    .where(eq(s.ingestionQueue.id, itemId))
    .for("update")
    .limit(1);

  if (!item) {
    throw new IngestionActionError("The queued ingestion item no longer exists.");
  }
  if (item.status === "deleted") {
    throw new IngestionActionError("This item was deleted upstream and cannot be ingested.");
  }
  if (item.status === "clean" || item.status === "exempt" || item.status === "released") {
    const adapter = getIngestionAdapter(item.sourceKind);
    return `Already ingested into ${adapter.label}.`;
  }
  if (!item.payload) {
    throw new IngestionActionError("The staged payload for this item is no longer available.");
  }

  const adapter = getIngestionAdapter(item.sourceKind);
  const parsed = adapter.parsePayload(item.payload);
  await adapter.commit(db, parsed);

  await db
    .update(s.ingestionQueue)
    .set({
      status: "released",
      leaseUntil: EPOCH,
      lastError: null,
      promotedAt: now,
      updatedAt: now,
    })
    .where(eq(s.ingestionQueue.id, item.id));

  return `Released and ingested into ${adapter.label}.`;
}

/**
 * Revert a human release on an ingestion item: removes it from its internal
 * store (when the adapter supports `remove`) and marks the queue item `flagged`
 * again so it stays withheld.
 */
export async function unreleaseIngestionItem(
  db: Db,
  itemId: string,
  now: Date = new Date(),
): Promise<void> {
  const [item] = await db
    .select()
    .from(s.ingestionQueue)
    .where(eq(s.ingestionQueue.id, itemId))
    .for("update")
    .limit(1);

  if (!item || item.status !== "released") return;

  const adapter = getIngestionAdapter(item.sourceKind);
  if (adapter.remove) {
    await adapter.remove(db, item.externalId, item.occurredAt);
  }

  await db
    .update(s.ingestionQueue)
    .set({
      status: "flagged",
      promotedAt: null,
      updatedAt: now,
    })
    .where(eq(s.ingestionQueue.id, item.id));
}

/**
 * Put a failed ingestion item back into `pending` so the background worker
 * attempts scanning it again from attempt 0.
 */
export async function retryIngestionItem(
  db: Db,
  itemId: string,
  now: Date = new Date(),
): Promise<string> {
  const [item] = await db
    .select()
    .from(s.ingestionQueue)
    .where(eq(s.ingestionQueue.id, itemId))
    .for("update")
    .limit(1);

  if (!item) {
    throw new IngestionActionError("The queued ingestion item no longer exists.");
  }
  if (item.status === "deleted") {
    throw new IngestionActionError("This item was deleted upstream and cannot be retried.");
  }
  if (item.status !== "failed") {
    throw new IngestionActionError(`Only failed items can be retried (current status: ${item.status}).`);
  }
  if (!item.payload) {
    throw new IngestionActionError("The staged payload for this item is no longer available.");
  }

  await db
    .update(s.ingestionQueue)
    .set({
      status: "pending",
      attempts: 0,
      nextRetryAt: EPOCH,
      leaseUntil: EPOCH,
      lastError: null,
      updatedAt: now,
    })
    .where(eq(s.ingestionQueue.id, item.id));

  const adapter = getIngestionAdapter(item.sourceKind);
  return `Re-queued for ${adapter.label} prompt-injection screening.`;
}

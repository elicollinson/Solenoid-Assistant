import { and, eq } from "drizzle-orm";
import { ulid, type Db } from "../index";
import * as s from "../schema";
import type { ClassificationResult, ContentCard } from "../../prompts";
import { webUrl, type Collection } from "../../shared/collections";

export interface ExtractedCollectionInput {
  uuid: string; filename: string; date: string; path: string;
  classification: ClassificationResult; contentCard: ContentCard; collection: Collection;
}
export interface LocalIngestionResult { status: "created" | "updated"; itemId: string }
export async function collectionSourceExists(db: Db, uuid: string): Promise<boolean> {
  return !!((await db.select({ id: s.collectionSources.id }).from(s.collectionSources).where(eq(s.collectionSources.screenshotUuid, uuid)))[0]);
}
function identity(card: ContentCard): string {
  const url = webUrl(card.url);
  if (url) { const parsed = new URL(url); parsed.hash = ""; return `url:${parsed.href}`; }
  return `name:${card.name.normalize("NFKC").trim().replace(/\s+/g, " ").toLowerCase()}`;
}
/** Item and its processing receipt commit together. Retrying never loses provenance. */
export async function saveExtractedCollectionItem(db: Db, input: ExtractedCollectionInput, now = new Date()): Promise<LocalIngestionResult> {
  if (!input.contentCard.name.trim()) throw new Error("An extracted item needs a name");
  return await db.transaction(async (tx) => {
    const existingSource = (await tx.select().from(s.collectionSources).where(eq(s.collectionSources.screenshotUuid, input.uuid)))[0];
    if (existingSource) return { status: "updated", itemId: existingSource.itemId };
    const key = identity(input.contentCard);
    const existing = (await tx.select().from(s.collectionItems).where(and(eq(s.collectionItems.collection, input.collection), eq(s.collectionItems.identity, key))))[0];
    const itemId = existing?.id ?? ulid();
    if (!existing) await tx.insert(s.collectionItems).values({
      id: itemId, collection: input.collection, identity: key, ...input.contentCard,
      createdAt: now, updatedAt: now,
    });
    // Preserve user edits and archive decisions when another screenshot matches.
    const photo = (await tx.select().from(s.sourceRecords).where(and(eq(s.sourceRecords.kind, "photos"), eq(s.sourceRecords.id, input.uuid))))[0];
    const payload = photo?.payload ? JSON.parse(photo.payload) : null;
    await tx.insert(s.collectionSources).values({
      id: ulid(), itemId, screenshotUuid: input.uuid, filename: input.filename,
      capturedAt: input.date, path: input.path, assetHash: typeof payload?.hash === "string" ? payload.hash : null,
      classification: input.classification, contentCard: input.contentCard, savedAt: now,
    });
    return { status: existing ? "updated" : "created", itemId };
  });
}
export async function editCollectionItem(db: Db, id: string, patch: { name?: string; description?: string; notes?: string; archived?: boolean }): Promise<boolean> {
  if (patch.name !== undefined && !patch.name.trim()) throw new Error("An item needs a name");
  const rows = await db.update(s.collectionItems).set({ ...patch, ...(patch.name !== undefined ? { name: patch.name.trim() } : {}), updatedAt: new Date() }).where(eq(s.collectionItems.id, id)).returning({ id: s.collectionItems.id });
  return rows.length > 0;
}
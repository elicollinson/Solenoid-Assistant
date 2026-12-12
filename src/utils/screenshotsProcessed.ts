import { getDb } from "../db";
/**
 * Preserves historical screenshot ingestion receipts from before Collections.
 *
 * Prevents duplicate processing when `/screenshots/ingest` is called multiple
 * times with overlapping time windows. The runtime reads Postgres; an explicit directory supports historical JSON files.
 */

import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { z } from "zod";
import { rawAll, rawRun } from "../db/raw";

const FILENAME = "processed.json";

/** Zod schema for a single processed-entry record. */
export const processedEntrySchema = z.object({
  classification: z.string(),
  name: z.string(),
  ingestedAt: z.string(),
});

export type ProcessedEntry = z.infer<typeof processedEntrySchema>;

/** Zod schema for the on-disk processed map (UUID → entry). */
export const processedMapSchema = z.record(z.string(), processedEntrySchema);

export type ProcessedMap = z.infer<typeof processedMapSchema>;

/** Load the processed map from disk. A missing file is an empty state; corrupt
 * state fails loudly so a later run cannot silently re-ingest everything. */
export async function loadProcessed(dir?: string): Promise<ProcessedMap> {
  if (dir === undefined) {
    const rows = await rawAll<{ id: string; payload: string }>(getDb(), "SELECT id,payload FROM source_processed");
    return Object.fromEntries(rows.map(r => [r.id, processedEntrySchema.parse(JSON.parse(r.payload))]));
  }
  const filePath = path.join(dir, FILENAME);
  try {
    const data = await readFile(filePath, "utf8");
    let raw: unknown;
    try { raw = JSON.parse(data.trim()); }
    catch (error) {
      throw new Error(`Processed screenshot state is not valid JSON at ${filePath}: ${error instanceof Error ? error.message : String(error)}`);
    }
    const parsed = processedMapSchema.safeParse(raw);
    if (!parsed.success) throw new Error(`Processed screenshot state has an invalid shape at ${filePath}: ${parsed.error.message}`);
    return parsed.data;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw error;
  }
}

/** Persist the processed map atomically in the destination directory. */
export async function saveProcessed(map: ProcessedMap, dir?: string): Promise<void> {
  if (dir === undefined) {
    const parsed = processedMapSchema.parse(map);
    const db = getDb();
    await db.transaction(async (tx) => {
      for (const [id, value] of Object.entries(parsed)) {
        await rawRun(tx, "INSERT INTO source_processed(id,payload) VALUES(?,?) ON CONFLICT(id) DO UPDATE SET payload=excluded.payload", [id, JSON.stringify(value)]);
      }
    });
    return;
  }
  await mkdir(dir, { recursive: true });
  const filePath = path.join(dir, FILENAME);
  const temporaryPath = path.join(dir, `.${FILENAME}.${process.pid}.${randomUUID()}.tmp`);
  await writeFile(temporaryPath, `${JSON.stringify(map, null, 2)}\n`, "utf8");
  await rename(temporaryPath, filePath);
}

/** Check whether a screenshot UUID has already been ingested. */
export function isAlreadyIngested(map: ProcessedMap, uuid: string): boolean {
  return !!map[uuid];
}

/** Record that a screenshot was successfully ingested. */
export function markAsIngested(map: ProcessedMap, uuid: string, classification: string, name: string): void {
  map[uuid] = { classification, name, ingestedAt: new Date().toISOString() };
}

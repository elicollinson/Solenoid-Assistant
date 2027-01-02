// Retention sweep for expired `pipe_items`.
import { lte } from "drizzle-orm";
import type { Db } from "../db";
import * as s from "../db/schema";

export async function sweepExpiredPipeItems(db: Db, now: Date = new Date()): Promise<number> {
  const deleted = await db
    .delete(s.pipeItems)
    .where(lte(s.pipeItems.expiresAt, now))
    .returning({ id: s.pipeItems.id });
  return deleted.length;
}

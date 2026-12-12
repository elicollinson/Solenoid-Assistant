import { boolean, integer, pgTable, text, index } from "drizzle-orm/pg-core";
import { tsReq } from "./_shared";

// Internal, recoverable OKF writes. No cross-domain audit or proposal queue.
export const okfWrites = pgTable("okf_writes", {
  id: text().primaryKey(), tool: text().notNull(), actor: text().notNull(), execution: text().notNull(),
  version: integer().notNull().default(1), payload: text(), digest: text(), inverseOf: text(),
  createdAt: tsReq(), expiresAt: tsReq(), refreshPending: boolean().notNull().default(false),
}, t => [index("okf_writes_expiry").on(t.expiresAt)]);
export const okfWriteLocks = pgTable("okf_write_locks", {
  resource: text().primaryKey(), owner: text().notNull(), pid: integer().notNull(), acquiredAt: tsReq(),
});
export const dreamCheckpoints = pgTable("dream_checkpoints", {
  root: text().primaryKey(), cursor: integer().notNull().default(0),
});

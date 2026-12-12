import { boolean, pgTable, text, integer, bigserial, primaryKey, index, timestamp } from "drizzle-orm/pg-core";
export const sourceRecords = pgTable(
  "source_records",
  {
    kind: text().notNull(),
    id: text().notNull(),
    payload: text(),
    occurred: timestamp({ withTimezone: true, mode: "date" }).notNull(),
    revision: text().notNull(),
    deleted: boolean().notNull().default(false),
    seq: integer().notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.kind, t.id] }),
    index("source_records_seq").on(t.seq),
  ],
);
export const sourceChanges = pgTable("source_changes", {
  seq: bigserial({ mode: "number" }).primaryKey(),
  kind: text().notNull(),
  id: text().notNull(),
  payload: text(),
  occurred: timestamp({ withTimezone: true, mode: "date" }).notNull(),
  revision: text().notNull(),
  deleted: boolean().notNull(),
});
export const sourceStatus = pgTable("source_status", {
  kind: text().primaryKey().notNull(),
  collectedAt: timestamp({ withTimezone: true, mode: "date" }).notNull(),
  coverageFrom: timestamp({ withTimezone: true, mode: "date" }).notNull(),
  coverageTo: timestamp({ withTimezone: true, mode: "date" }).notNull(),
});
export const sourceMeta = pgTable("source_meta", {
  key: text().primaryKey().notNull(),
  value: text().notNull(),
});
export const sourceCandidates = pgTable("source_candidates", {
  hash: text().primaryKey().notNull(),
  extension: text().notNull(),
  status: text().notNull().default("pending"),
  createdAt: timestamp({ withTimezone: true, mode: "date" }).notNull(),
  attempts: integer().notNull().default(0),
  retryAt: timestamp({ withTimezone: true, mode: "date" }).notNull().default(new Date(0)),
  leaseUntil: timestamp({ withTimezone: true, mode: "date" }).notNull().default(new Date(0)),
  classification: text(),
});
export const sourcePhotoCandidates = pgTable("source_photo_candidates", {
  id: text().primaryKey().notNull(),
  hash: text().notNull(),
  payload: text().notNull(),
});
export const sourceProcessed = pgTable("source_processed", {
  id: text().primaryKey().notNull(),
  payload: text().notNull(),
});

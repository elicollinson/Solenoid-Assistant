import { integer, primaryKey, pgTable, text, timestamp } from "drizzle-orm/pg-core";
import { vector } from "./_shared";

// Rebuildable search data, scoped by bundle root. Never authoritative memory.
export const okfSearchScopes = pgTable("okf_search_scopes", {
  scope: text().primaryKey(),
  initializedAt: timestamp({ withTimezone: true, mode: "date" }).notNull(),
});
export const okfSearchDocuments = pgTable("okf_search_documents", {
  scope: text().notNull(),
  conceptId: text().notNull(),
  sourceHash: text().notNull(),
  approvedConfig: text(),
  title: text().notNull(),
  header: text().notNull(),
  body: text().notNull(),
  frontmatter: text().notNull(),
}, t => [primaryKey({ columns: [t.scope, t.conceptId] })]);
export const okfSearchChunks = pgTable("okf_search_chunks", {
  scope: text().notNull(),
  conceptId: text().notNull(),
  configId: text().notNull(),
  inputHash: text().notNull(),
  input: text().notNull(),
  excerpt: text().notNull(),
  vector: vector(),
  /** Width of the vector (768, 1536, 3072, ...); 0 when the row is unembedded. */
  dim: integer().notNull().default(0),
  state: text().notNull().default("pending"),
  attempts: integer().notNull().default(0),
  nextAttempt: timestamp({ withTimezone: true, mode: "date" }).notNull().default(new Date(0)),
  owner: text(),
  leaseUntil: timestamp({ withTimezone: true, mode: "date" }).notNull().default(new Date(0)),
  error: text(),
}, t => [primaryKey({ columns: [t.scope, t.conceptId, t.configId, t.inputHash] })]);
export const okfEmbeddingUsage = pgTable("okf_embedding_usage", {
  // One shared daily cap across server, worker, roots, and model versions.
  day: text().primaryKey(),
  reservedTokens: integer().notNull(),
});

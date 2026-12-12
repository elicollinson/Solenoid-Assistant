// Recall.
//
// The FTS5 table `search` is created in a custom migration — drizzle-kit
// cannot express a virtual table. It is not an external-content table: the
// content spans many tables, so the app writes it on commit. Declared here as
// an existing view so queries against it are typed.
import { integer, pgTable, pgView, text, uniqueIndex, boolean, timestamp } from "drizzle-orm/pg-core";
import { tsReq, vector } from "./_shared";
import { entityRef } from "./entities";

export const embeddings = pgTable("embeddings", {
  id: text().primaryKey(),
  subjectId: entityRef(),
  chunkOrdinal: integer().notNull().default(0),
  chunkText: text(),
  /** Skip re-embedding text that has not changed. */
  textSha256: text().notNull(),
  model: text().notNull(),
  dim: integer().notNull(),
  /** Untyped pgvector column; see docs/okf-semantic-search-setup.md. */
  vector: vector(),
  createdAt: tsReq(),
}, (t) => [
  uniqueIndex("embeddings_chunk").on(t.subjectId, t.chunkOrdinal, t.model),
]);

/* ── Views. Created in the custom migration; declared `.existing()` so
      drizzle-kit does not try to generate them but queries stay typed. ── */

// The `search` table is created by the baseline migration with only the five
// app-facing columns. The generated tsvector column + GIN index are added by
// the custom SQL after it (drizzle-kit cannot express generated columns).
export const search = pgTable("search", {
  title: text(),
  body: text(),
  subjectId: text("subject_id"),
  kind: text(),
  occurredAt: timestamp("occurred_at", { withTimezone: true, mode: "date" }),
});

/** Open decisions, blocking first. The NEEDS YOU chip and the aside. */
export const vNeedsYou = pgView("v_needs_you", {
  decisionId: text("decision_id").notNull(),
  title: text().notNull(),
  body: text(),
  blocking: boolean().notNull(),
  openedAt: timestamp("opened_at", { withTimezone: true, mode: "date" }).notNull(),
  dueAt: timestamp("due_at", { withTimezone: true, mode: "date" }),
  subjectId: text("subject_id"),
  subjectKind: text("subject_kind"),
}).existing();

/** The stats block: [["Runs","14"],["Clean runs","11"],["Median","18m 40s"]]. */
export const vWorkflowStats = pgView("v_workflow_stats", {
  workflowId: text("workflow_id").notNull(),
  runs: integer().notNull(),
  cleanRuns: integer("clean_runs"),
  lastStartedAt: timestamp("last_started_at", { withTimezone: true, mode: "date" }),
  meanDurationMs: integer("mean_duration_ms"),
  medianDurationMs: integer("median_duration_ms"),
}).existing();

/** "reads: 31 times · lastRead Today 06:12" */
export const vOkfReads = pgView("v_okf_reads", {
  okfUri: text("okf_uri").notNull(),
  readCount: integer("read_count").notNull(),
  lastReadAt: timestamp("last_read_at", { withTimezone: true, mode: "date" }),
}).existing();

/** The evidence list under any object, joined to its source kind. */
export const vEvidence = pgView("v_evidence", {
  id: text().notNull(),
  subjectId: text("subject_id").notNull(),
  ordinal: integer().notNull(),
  why: text(),
  pinKind: text("pin_kind").notNull(),
  pinQuote: text("pin_quote"),
  sourceId: text("source_id").notNull(),
  sourceKind: text("source_kind").notNull(),
}).existing();

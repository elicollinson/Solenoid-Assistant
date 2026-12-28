// What prompt-injection screening withheld, stopped, or could not judge.
//
// Screening decides in a moment and leaves nothing behind but a log line, so
// a person had no way to see what was kept from a model or why a run stopped
// on it. Each row here is one of those moments, with the text that was
// screened: kept so a person can read it and judge the screener, never so a
// model can. Nothing in the app hands `content` back to an agent.
//
// A person who has read an event can release it. The exact text, by its hash,
// is then let through without being screened again. That is the only way a
// row here changes what a run sees.
//
// A screen that allowed the text writes no row. A row's run and session are
// plain ids, not references, so the record outlives the run it was about.
import { sql } from "drizzle-orm";
import { check, index, integer, pgTable, text, doublePrecision } from "drizzle-orm/pg-core";
import { inList, json, ts, tsReq } from "./_shared";

/**
 * - quarantined: the text was withheld from the model and the run went on.
 * - blocked: the screener refused it and the run stopped.
 * - observed: the operator's own text was flagged; noted, and let through.
 * - error: the screener could not reach a verdict, and the run stopped.
 */
export const SCREENING_OUTCOME = ["quarantined", "blocked", "observed", "error"] as const;
export type ScreeningOutcome = (typeof SCREENING_OUTCOME)[number];

/**
 * What a person did about an event after reading it.
 * - released: the text is safe. The same text is let through from then on.
 * - skipped: a log scan was moved past the window this text was in.
 */
export const SCREENING_RESOLUTION = ["released", "skipped"] as const;
export type ScreeningResolution = (typeof SCREENING_RESOLUTION)[number];

export const screeningEvents = pgTable("screening_events", {
  id: text().primaryKey(),
  at: tsReq(),
  outcome: text({ enum: SCREENING_OUTCOME }).notNull(),
  /** Where in a turn the text was: "tool_output", "input", ... */
  boundary: text(),
  /** Whose text it was taken to be: "external", "operator", ... */
  origin: text(),
  /** The screener's label for it: MALICIOUS, CONTENT_BLOCKED, INCONCLUSIVE. */
  label: text(),
  /** Its score for a prompt injection, 0 to 1. Null when it gave none. */
  score: doublePrecision(),
  /** The filters that matched, as the provider names them. */
  filters: json<string[]>(),
  provider: text(),
  /** Why the screener could not answer, for an `error`. */
  error: text(),
  /** The text that was screened, cut to MAX_SCREENED_CHARS. For a person to read. */
  content: text().notNull(),
  /** How long the text was before it was cut. */
  contentChars: integer().notNull(),
  /** sha256 of the whole text, so the same text flagged twice can be seen to be the same. */
  contentHash: text().notNull(),
  /** The tool whose output this was, when the caller said. */
  tool: text(),
  toolArgs: json<unknown>(),
  service: text(),
  component: text(),
  /** The workflow run it happened in, if it was one. */
  runId: text(),
  workflow: text(),
  /** The chat session it happened in, if it was one. */
  sessionId: text(),
  /** Ingestion source kind when this screen came from the background ingestion queue (null for live runtime screens). */
  sourceKind: text(),
  /** Plain id of the `ingestion_queue` row this event belongs to, if any. */
  ingestionItemId: text(),
  /** Safe human-readable metadata for an ingestion item (e.g. "iMessage from +15551234567"). */
  sourceSummary: text(),
  /** What a person did about it, if anything. Only a person sets this. */
  resolution: text({ enum: SCREENING_RESOLUTION }),
  resolvedAt: ts(),
  /** What the resolution did, in words: the window a skip moved past. */
  resolutionNote: text(),
}, (t) => [
  index("screening_events_released").on(t.contentHash).where(sql`${t.resolution} = 'released'`),
  index("screening_events_hash").on(t.contentHash),
  index("screening_events_at").on(t.at),
  index("screening_events_run").on(t.runId),
  index("screening_events_source_kind").on(t.sourceKind, t.at),
  index("screening_events_ingestion_item").on(t.ingestionItemId),
  check("screening_events_outcome", inList(t.outcome, SCREENING_OUTCOME)),
  check("screening_events_score", sql`${t.score} is null or (${t.score} >= 0 and ${t.score} <= 1)`),
]);

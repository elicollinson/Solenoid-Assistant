// What the Screening page draws: one row per time screening withheld, stopped
// or could not judge something.
export const SCREENING_OUTCOMES = ["quarantined", "blocked", "observed", "error"] as const;
export type ScreeningOutcomeName = (typeof SCREENING_OUTCOMES)[number];

/** What each outcome meant for the run, in the words the page uses. */
export const SCREENING_OUTCOME_LABELS: Record<ScreeningOutcomeName, string> = {
  quarantined: "Withheld",
  blocked: "Stopped the run",
  observed: "Flagged, let through",
  error: "Screener could not answer",
};

export interface ScreeningEvent {
  id: string;
  /** ISO time. */
  at: string;
  outcome: ScreeningOutcomeName;
  boundary: string | null;
  origin: string | null;
  label: string | null;
  score: number | null;
  filters: string[];
  provider: string | null;
  error: string | null;
  tool: string | null;
  /** The tool call's arguments, as JSON text. */
  toolArgs: string | null;
  service: string | null;
  runId: string | null;
  workflow: string | null;
  sessionId: string | null;
  /** How long the screened text was. */
  contentChars: number;
  /** How many other rows hold exactly this text. */
  repeats: number;
  /** What a person did about it: released the text, or skipped the log scan past it. */
  resolution: "released" | "skipped" | null;
  /** ISO time of that. */
  resolvedAt: string | null;
  resolutionNote: string | null;
  /** True when this exact text has been released, here or on another row holding it. */
  textReleased: boolean;
}

export interface ScreeningPayload {
  total: number;
  /** Rows per outcome, across everything kept, whatever the filter. */
  counts: Record<ScreeningOutcomeName, number>;
  events: ScreeningEvent[];
}

/** One event with the text that was screened. For a person to read: never given to a model. */
export interface ScreeningDetail extends ScreeningEvent {
  content: string;
  /** True when the text was longer than what was kept. */
  cut: boolean;
}

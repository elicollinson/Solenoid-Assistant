// What the Screening page draws: one row per time screening withheld, stopped
// or could not judge something, plus the ingestion scanning queue's status and
// per-input-type attack positive rates.
export const SCREENING_OUTCOMES = ["quarantined", "blocked", "observed", "error"] as const;
export type ScreeningOutcomeName = (typeof SCREENING_OUTCOMES)[number];

/** What each outcome meant for the run, in the words the page uses. */
export const SCREENING_OUTCOME_LABELS: Record<ScreeningOutcomeName, string> = {
  quarantined: "Withheld",
  blocked: "Stopped the run",
  observed: "Flagged, let through",
  error: "Screener could not answer",
};

export const INGESTION_SOURCE_NAMES = ["imessage", "email", "screenshot", "finance", "pipe"] as const;
export type IngestionSourceName = (typeof INGESTION_SOURCE_NAMES)[number];

export const SCREENING_SOURCE_FILTERS = ["runtime", ...INGESTION_SOURCE_NAMES] as const;
export type ScreeningSourceFilter = (typeof SCREENING_SOURCE_FILTERS)[number];

export const SCREENING_SOURCE_LABELS: Record<ScreeningSourceFilter, string> = {
  runtime: "Chat & Workflows",
  imessage: "iMessage",
  email: "Email",
  screenshot: "Screenshots",
  finance: "Financial data",
  pipe: "Ingestion pipes",
};

export const SCREENING_WINDOWS = ["24h", "7d", "30d", "all"] as const;
export type ScreeningWindow = (typeof SCREENING_WINDOWS)[number];

export const SCREENING_WINDOW_LABELS: Record<ScreeningWindow, string> = {
  "24h": "Last 24 hours",
  "7d": "Last 7 days",
  "30d": "Last 30 days",
  all: "All time",
};

export type IngestionPauseReason =
  | "screener_disabled"
  | "inference_hold"
  | "workflow_running"
  | "chat_active"
  | "chat_cooldown";

export interface IngestionGateView {
  paused: boolean;
  reason: IngestionPauseReason | null;
  resumeAt: string | null;
  detail: string | null;
}

export interface IngestionSourceMetricsView {
  sourceKind: IngestionSourceName;
  label: string;
  mode: "active" | "stub";
  notes: string;
  queue: {
    pending: number;
    scanning: number;
    flagged: number;
    failed: number;
    clean: number;
    released: number;
    exempt: number;
  };
  window: {
    scanned: number;
    clean: number;
    flagged: number;
    released: number;
    errors: number;
    positiveRate: number | null;
    confirmedPositiveRate: number | null;
  };
}

export interface IngestionOverviewView {
  window: ScreeningWindow;
  gate: IngestionGateView;
  totals: {
    pending: number;
    scanning: number;
    flagged: number;
    failed: number;
    scanned: number;
    flaggedEvents: number;
    released: number;
    errors: number;
    positiveRate: number | null;
    confirmedPositiveRate: number | null;
  };
  bySource: IngestionSourceMetricsView[];
}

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
  /** Ingestion source kind when screened by the background queue; null for runtime screens. */
  sourceKind: IngestionSourceName | null;
  /** Linked `ingestion_queue.id` when screened by the background queue. */
  ingestionItemId: string | null;
  /** Safe metadata summary for a queued ingestion item. */
  sourceSummary: string | null;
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
  /** Live background ingestion queue state and per-source attack positive rates. */
  ingestion: IngestionOverviewView;
}

/** One event with the text that was screened. For a person to read: never given to a model. */
export interface ScreeningDetail extends ScreeningEvent {
  content: string;
  /** True when the text was longer than what was kept. */
  cut: boolean;
}

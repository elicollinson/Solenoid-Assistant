// The wire shape of GET /api/home: the rail, the header and the aside. The
// feed's entries are typed here too, but arrive from GET /api/activity
// (./activity.ts), a page at a time.
//
// Pure types and nothing else: both halves of the repo compile against this
// file, and the browser half has no Bun types, so anything imported here would
// have to typecheck under DOM as well. src/db/queries/home.ts builds the
// payload; web/src/app/api.ts consumes it.

/** The four Bauhaus states plus the quiet fifth. Mirrors STATE in the schema. */
export type HomeState = "attention" | "running" | "done" | "failed" | "idle";
export type HomeStance = "affirm" | "neutral" | "quiet" | "danger" | "bare";
export type HomeSignal = "amber" | "green" | "rust" | "info";

export interface HomeAction {
  id: string;
  /** The agent's own words. Never "Submit", "Confirm", "OK". */
  label: string;
  stance: HomeStance;
  effectKind: string;
  effect: unknown;
  decisionId?: string | null;
}

export interface HomeToolCall {
  name: string;
  arg: string | null;
  duration: string | null;
}

export interface HomeFeedItem {
  id: string;
  state: HomeState;
  title: string;
  badge: string | null;
  time: string;
  framed: boolean;
  prominent: boolean;
  account: string | null;
  toolSummary: string | null;
  /** The run behind the entry, when there is one. Its calls are not sent with
   *  the feed: GET /api/activity/:id/tool-calls reads them when the strip is
   *  opened. One run can make a thousand calls and narrate each in its own
   *  entry, and carrying every call on every entry made the feed grow with the
   *  square of the run. */
  hasToolCalls: boolean;
  progress: { value: number; total: number } | null;
  decisionId: string | null;
  actions: HomeAction[];
}

export interface HomeRailItem {
  label: string;
  count: number | null;
  dot: HomeSignal | null;
}

export interface HomePayload {
  header: { greeting: string; lede: string };
  rail: {
    groups: { label: string; items: HomeRailItem[] }[];
    agent: { line: string; running: number };
  };
  aside: {
    waiting: { id: string; title: string }[];
    nextUp: { time: string; what: string }[];
    worthALook: { id: string; body: string; actions: HomeAction[] } | null;
  };
}

/** GET /api/activity/:id/tool-calls */
export interface HomeToolCallsPayload {
  calls: HomeToolCall[];
  /** How many more the run made than are listed; read them in its trace. */
  more: number;
}

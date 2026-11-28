import { useEffect, useRef, useState } from "react";
import { ActivityItem, Button, Chip, Meter, SectionRule, ToolCalls } from "../kit";
import {
  dismissActivityRepeat,
  useActivityRepeat,
  type ActivityEntry,
  type ActivityFilter,
  type ActivityRepeat,
  type HomeAction,
  type HomeFeedItem,
  type HomePayload,
  type HomeState,
  type Paged,
  useActivityToolCalls,
} from "./api";

/** The chips, and what each asks the server for. The filtering happens there:
 *  a page holds fifty entries, and a filter applied here would only see those. */
const FILTERS: readonly { label: string; filter: ActivityFilter }[] = [
  { label: "All", filter: "all" },
  { label: "Needs you", filter: "needs-you" },
  { label: "Running", filter: "running" },
];

/** A gate settled in this browser drops out of the filter that asked for it,
 *  without waiting for a re-read. */
function matchesFilter(filter: ActivityFilter, state: HomeState): boolean {
  switch (filter) {
    case "all": return true;
    case "needs-you": return state === "attention";
    case "running": return state === "running";
  }
}

/** Consecutive entries under the same day heading, as the screen draws them. */
export function bySection(entries: readonly ActivityEntry[]): { label: string; entries: ActivityEntry[] }[] {
  const out: { label: string; entries: ActivityEntry[] }[] = [];
  for (const entry of entries) {
    const last = out.at(-1);
    if (last?.label === entry.section) last.entries.push(entry);
    else out.push({ label: entry.section, entries: [entry] });
  }
  return out;
}

const STANCE_TO_VARIANT: Record<HomeAction["stance"], "affirm" | "quiet" | "bare" | "danger"> = {
  affirm: "affirm",
  neutral: "quiet",
  quiet: "quiet",
  bare: "bare",
  danger: "danger",
};

const PROSE = {
  margin: 0,
  font: "var(--text-body)",
  color: "var(--text-2)",
  textWrap: "pretty",
  maxWidth: "var(--measure)",
  // Prose breaks on spaces and needs nothing else. An account that turns out to
  // hold a long id or url has no space to break on, and without this it draws
  // straight through the measure and out of a frame that clips rather than
  // scrolls. Invisible for anything actually written as prose.
  overflowWrap: "anywhere",
} as const;

/* An action that resolves a decision reads as a button; one that is a plain
   affordance reads as a mono link. That is the actions table's own distinction,
   not a styling choice: a button commits, a link only navigates. */
function LinkRow({ actions, onInvoke }: { actions: HomeFeedItem["actions"]; onInvoke: (a: HomeAction) => void }) {
  return (
    <div style={{ display: "flex", gap: "var(--sp-6)", font: "var(--text-mono-control)", letterSpacing: "0.06em", textTransform: "uppercase" }}>
      {actions.map((a, i) => (
        <a
          key={a.id}
          href="#"
          onClick={(e) => {
            e.preventDefault();
            onInvoke(a);
          }}
          style={{ color: a.stance === "danger" ? "var(--danger-text)" : i === 0 ? "var(--accent-quiet)" : "var(--text-3)" }}
        >
          {a.label}
        </a>
      ))}
    </div>
  );
}

export function ActivityView({
  header,
  feed,
  filter,
  onFilter,
  resolved,
  onInvoke,
  onDismissed,
}: {
  header: HomePayload["header"];
  feed: Paged;
  filter: ActivityFilter;
  onFilter: (filter: ActivityFilter) => void;
  resolved: ReadonlySet<string>;
  onInvoke: (action: HomeAction, item?: HomeFeedItem) => void;
  /** A repeat was dismissed: the feed and the rail's count should re-read. */
  onDismissed?: () => void;
}) {
  const visible = bySection(feed.entries.filter((e) => matchesFilter(filter, effectiveState(e.item, resolved)))).filter(
    (section) => section.entries.length > 0,
  );

  return (
    <main style={{ display: "flex", flexDirection: "column", minHeight: 0 }}>
      <header
        style={{
          display: "flex",
          alignItems: "flex-end",
          justifyContent: "space-between",
          gap: "var(--sp-9)",
          padding: "var(--sp-9) var(--sp-10) 18px",
          borderBottom: "var(--border)",
        }}
      >
        <div style={{ display: "flex", flexDirection: "column", gap: "var(--sp-2)" }}>
          <h1 style={{ margin: 0, font: "var(--text-display)", letterSpacing: "var(--tracking-display)", color: "var(--text-1)" }}>
            {header.greeting}
          </h1>
          <p style={{ margin: 0, font: "var(--text-body)", color: "var(--text-3)" }}>{header.lede}</p>
        </div>
        <div style={{ display: "flex", gap: "var(--sp-2)", flexShrink: 0 }}>
          {FILTERS.map((f) => (
            <Chip key={f.filter} selected={filter === f.filter} onClick={() => onFilter(f.filter)}>
              {f.label}
            </Chip>
          ))}
        </div>
      </header>

      <div style={{ flex: 1, minHeight: 0, overflow: "auto", display: "flex", flexDirection: "column", padding: "0 var(--sp-10) var(--sp-10)" }}>
        {feed.status === "loading" ? (
          <p style={{ ...PROSE, paddingTop: "var(--sp-9)", color: "var(--text-3)" }}>Reading what I did…</p>
        ) : visible.length === 0 && feed.status === "ready" ? (
          // Two different empties, and only one of them is about the filter:
          // a feed with nothing in it at all is a new database or a pruned one,
          // and telling someone to try another filter would send them looking
          // for entries that do not exist under any of them.
          <p style={{ ...PROSE, paddingTop: "var(--sp-9)", color: "var(--text-3)" }}>
            {filter === "all"
              ? "Nothing has happened yet. This fills in as I run things for you."
              : "Nothing here under that filter."}
          </p>
        ) : (
          visible.map((section, s) => (
            // Keyed by position as well as label: a day can recur lower down
            // when a page boundary falls between two of its entries' neighbours.
            <div key={`${s}:${section.label}`} style={{ display: "flex", flexDirection: "column" }}>
              <SectionRule label={section.label} />
              {section.entries.map((entry, i) => (
                <FeedEntry
                  key={entry.item.id}
                  item={entry.item}
                  repeat={entry.repeat}
                  resolved={entry.item.decisionId != null && resolved.has(entry.item.decisionId)}
                  onInvoke={onInvoke}
                  onDismissed={onDismissed}
                  style={i === 0 ? undefined : { marginTop: "var(--sp-6)" }}
                />
              ))}
            </div>
          ))
        )}

        {feed.status === "error" ? (
          <p role="alert" style={{ ...PROSE, paddingTop: "var(--sp-6)", color: "var(--danger-text)" }}>
            I couldn't read the feed — {feed.message}.
          </p>
        ) : null}

        <Older paged={feed} />
      </div>
    </main>
  );
}

/**
 * The foot of a paged list: reads the next page when it scrolls into view,
 * and is a button too, for a browser without IntersectionObserver or anyone
 * who would rather ask.
 */
function Older({ paged, label = "Show older" }: { paged: Paged; label?: string }) {
  const foot = useRef<HTMLDivElement | null>(null);
  const { hasMore, loadMore, loadingMore } = paged;

  useEffect(() => {
    const el = foot.current;
    if (!el || !hasMore || typeof IntersectionObserver === "undefined") return;
    const watcher = new IntersectionObserver((seen) => {
      if (seen.some((e) => e.isIntersecting)) loadMore();
    }, { rootMargin: "400px 0px" });
    watcher.observe(el);
    return () => watcher.disconnect();
  }, [hasMore, loadMore]);

  if (!hasMore) return null;
  return (
    <div ref={foot} style={{ display: "flex", justifyContent: "center", paddingTop: "var(--sp-8)" }}>
      <Button variant="bare" size="sm" onClick={loadMore} disabled={loadingMore}>
        {loadingMore ? "Reading…" : label}
      </Button>
    </div>
  );
}

/**
 * The line under a repeat: how many, over what stretch, and the two things
 * you can do with them — look, or clear them all at once.
 */
function RepeatRow({
  repeat,
  onInvoke,
  onDismissed,
}: {
  repeat: ActivityRepeat;
  onInvoke: (action: HomeAction, item?: HomeFeedItem) => void;
  onDismissed?: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [dismissing, setDismissing] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const members = useActivityRepeat(open ? repeat : null);
  // The newest is already drawn above this line.
  const rest = members.entries.slice(1);
  const link = { font: "var(--text-mono-control)", letterSpacing: "0.06em", textTransform: "uppercase" } as const;

  const dismiss = () => {
    setDismissing(true);
    setFailure(null);
    dismissActivityRepeat(repeat)
      .then(() => onDismissed?.())
      .catch((error: unknown) => setFailure(error instanceof Error ? error.message : String(error)))
      .finally(() => setDismissing(false));
  };

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: "var(--sp-4)" }}>
      <div style={{ display: "flex", flexWrap: "wrap", alignItems: "baseline", gap: "var(--sp-6)" }}>
        <span style={{ font: "var(--text-mono)", color: "var(--text-3)" }}>
          ×{repeat.count} · {repeat.span}
        </span>
        <a
          href="#"
          onClick={(e) => {
            e.preventDefault();
            setOpen((o) => !o);
          }}
          style={{ ...link, color: "var(--accent-quiet)" }}
        >
          {open ? "Hide them" : `Show all ${repeat.count}`}
        </a>
        <a
          href="#"
          aria-disabled={dismissing}
          onClick={(e) => {
            e.preventDefault();
            if (!dismissing) dismiss();
          }}
          style={{ ...link, color: "var(--text-3)" }}
        >
          {dismissing ? "Dismissing…" : `Dismiss all ${repeat.count}`}
        </a>
      </div>
      {failure ? <span role="alert" style={{ font: "var(--text-body-sm)", color: "var(--danger-text)" }}>Not dismissed: {failure}</span> : null}
      {open ? (
        <div style={{ display: "flex", flexDirection: "column", gap: "var(--sp-3)", paddingLeft: "var(--sp-6)", borderLeft: "var(--border)" }}>
          {members.status === "loading" ? <span style={{ font: "var(--text-mono)", color: "var(--text-3)" }}>Reading…</span> : null}
          {members.status === "error" ? <span role="alert" style={{ font: "var(--text-body-sm)", color: "var(--danger-text)" }}>{members.message}</span> : null}
          {rest.map((entry) => (
            <div key={entry.item.id} style={{ display: "flex", gap: "var(--sp-5)", alignItems: "baseline" }}>
              <span style={{ font: "var(--text-mono)", color: "var(--text-3)", flexShrink: 0 }}>
                {entry.section} · {entry.item.time}
              </span>
              {entry.item.account ? <span style={{ ...PROSE, font: "var(--text-body-sm)" }}>{entry.item.account}</span> : null}
              {entry.item.actions.length ? <LinkRow actions={entry.item.actions} onInvoke={(a) => onInvoke(a, entry.item)} /> : null}
            </div>
          ))}
          <Older paged={members} label="Show more" />
        </div>
      ) : null}
    </div>
  );
}

/** A locally resolved gate reads as done, exactly as it does in the design. */
function effectiveState(item: HomeFeedItem, resolved: ReadonlySet<string>): HomeState {
  return item.decisionId && resolved.has(item.decisionId) ? "done" : item.state;
}

function FeedEntry({
  item,
  repeat = null,
  resolved,
  onInvoke: invokeAction,
  onDismissed,
  style,
}: {
  item: HomeFeedItem;
  repeat?: ActivityRepeat | null;
  resolved: boolean;
  onInvoke: (a: HomeAction, item?: HomeFeedItem) => void;
  onDismissed?: () => void;
  style?: React.CSSProperties;
}) {
  // The entry travels with the click: the feed is paged, so nothing upstream
  // can search a whole payload for the entry a button belongs to.
  const onInvoke = (a: HomeAction) => invokeAction(a, item);
  const state = resolved ? "done" : item.state;
  const gate = item.decisionId != null;

  const footer = resolved ? (
    // Nothing writes yet, so say so in mono rather than claiming the send.
    <span style={{ font: "var(--text-mono)", color: "var(--text-3)" }}>resolved locally · no write path yet</span>
  ) : item.actions.length === 0 ? null : gate ? (
    <>
      {item.actions.map((a) => (
        <Button key={a.id} variant={STANCE_TO_VARIANT[a.stance]} onClick={() => onInvoke(a)}>
          {a.label}
        </Button>
      ))}
    </>
  ) : (
    <LinkRow actions={item.actions} onInvoke={onInvoke} />
  );

  return (
    <ActivityItem
      state={state}
      title={item.title}
      badge={resolved ? null : item.badge}
      time={item.time}
      framed={item.framed}
      footer={footer}
      style={style}
    >
      <>
        {item.account ? <p style={PROSE}>{item.account}</p> : null}
        {item.progress ? <Meter value={item.progress.value} total={item.progress.total} /> : null}
        {/* The strip appears only when the agent wrote a line for it. Every run
            carries tool calls — the workflow's trace is the place to read them
            all — but the feed shows them under a summary or not at all. */}
        {item.toolSummary ? <EntryToolCalls item={item} /> : null}
        {repeat ? <RepeatRow repeat={repeat} onInvoke={invokeAction} onDismissed={onDismissed} /> : null}
      </>
    </ActivityItem>
  );
}

/** The strip, with its calls read the first time it is opened. */
function EntryToolCalls({ item }: { item: HomeFeedItem }) {
  const [asked, setAsked] = useState(false);
  const calls = useActivityToolCalls(asked && item.hasToolCalls ? item.id : null);
  const note = !item.hasToolCalls
    ? null
    : calls.status === "loading"
      ? "Reading…"
      : calls.status === "error"
        ? `Couldn't read them — ${calls.message}.`
        : calls.data.more
          ? `…and ${calls.data.more} more in the workflow's trace`
          : null;
  return (
    <ToolCalls
      summary={item.toolSummary}
      calls={calls.status === "ready" ? calls.data.calls : []}
      onOpenChange={(open) => open && setAsked(true)}
      note={note}
    />
  );
}

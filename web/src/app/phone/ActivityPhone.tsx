// Activity at 390px — the design's phone option 3b.
//
// The desktop draws this as cards in a three-column frame. Neither survives the
// width: the borders and surface tints that read as structure on a 1240px
// canvas read as noise here, and the aside has nowhere to go. So the cards give
// way to one hairline down the page with the status marks sitting on it, and
// the aside is deleted rather than folded — everything it held was already the
// top of this feed.
//
// At most two entries are prominent. The server decides which, because "the two
// things waiting on you" is a fact about the feed and not about the frame it is
// drawn in; `prominence` is a column.
import { useState } from "react";
import { Button, Meter, SectionRule, TimelineFeed, TimelineItem } from "../../kit";
import { dismissActivityRepeat, type ActivityRepeat, type HomeAction, type HomeFeedItem, type HomePayload, type Paged } from "../api";
import { bySection } from "../ActivityView";
import { PhoneBody, PhoneTitle } from "./chrome";

const STANCE_TO_VARIANT: Record<HomeAction["stance"], "affirm" | "quiet" | "bare" | "danger"> = {
  affirm: "affirm",
  neutral: "quiet",
  quiet: "quiet",
  bare: "bare",
  danger: "danger",
};

/**
 * The lede, split where the count begins.
 *
 * The server writes it as one string in two halves — what I did, then what is
 * still stopped on you. The design sets the second half in amber, which needs
 * them apart. Splitting on the first full stop is the same seam `recount` uses
 * to rewrite that half when you settle something in the browser.
 */
function halves(lede: string): [string, string] {
  const stop = lede.indexOf(".");
  if (stop === -1) return [lede, ""];
  return [lede.slice(0, stop + 1), lede.slice(stop + 1).trim()];
}

export function ActivityPhone({
  home,
  feed,
  resolved,
  onInvoke,
  onDismissed,
}: {
  home: HomePayload;
  feed: Paged;
  resolved: ReadonlySet<string>;
  onInvoke: (action: HomeAction, item?: HomeFeedItem) => void;
  onDismissed?: () => void;
}) {
  const [did, waiting] = halves(home.header.lede);

  return (
    <>
      <PhoneTitle title={home.header.greeting} />
      <div style={{ display: "flex", flexDirection: "column", gap: "var(--sp-2)", padding: "0 var(--gutter-phone) var(--sp-8)", flexShrink: 0 }}>
        <p style={{ margin: 0, font: "var(--text-phone-lede)", color: "var(--text-2)", textWrap: "pretty" }}>
          {did}
          {waiting ? (
            <>
              <br />
              <span style={{ color: "var(--signal-amber-text)", fontWeight: 500 }}>{waiting}</span>
            </>
          ) : null}
        </p>
      </div>

      <PhoneBody>
        {feed.status === "loading" ? <p style={NOTE}>Reading what I did…</p> : null}
        {feed.status === "ready" && feed.entries.length === 0 ? (
          <p style={NOTE}>Nothing has happened yet. This fills in as I run things for you.</p>
        ) : null}
        {bySection(feed.entries).map((section, i) => (
          <div key={`${i}:${section.label}`} style={{ display: "flex", flexDirection: "column" }}>
            <SectionRule label={section.label} style={{ padding: "var(--sp-6) 0 var(--sp-8)" }} />
            <TimelineFeed>
              {section.entries.map(({ item, repeat }) => (
                <Entry
                  key={item.id}
                  item={item}
                  repeat={repeat}
                  settled={item.decisionId != null && resolved.has(item.decisionId)}
                  onInvoke={(a) => onInvoke(a, item)}
                  onDismissed={onDismissed}
                />
              ))}
            </TimelineFeed>
          </div>
        ))}
        {feed.status === "error" ? <p role="alert" style={{ ...NOTE, color: "var(--danger-text)" }}>I couldn't read the feed — {feed.message}.</p> : null}
        {feed.hasMore ? (
          <Button variant="quiet" size="touch" onClick={feed.loadMore} disabled={feed.loadingMore} style={{ width: "100%", marginTop: "var(--sp-6)" }}>
            {feed.loadingMore ? "Reading…" : "Show older"}
          </Button>
        ) : null}
      </PhoneBody>
    </>
  );
}

/**
 * One line of the feed.
 *
 * Settling a gate here has to turn the entry done and take its buttons away, or
 * the phone goes on offering an answer to something already answered — the same
 * bargain the desktop feed strikes, and for the same reason: nothing writes to
 * the database yet, so the click is the whole of what changes.
 */
function Entry({
  item,
  repeat,
  settled,
  onInvoke,
  onDismissed,
}: {
  item: HomeFeedItem;
  repeat: ActivityRepeat | null;
  settled: boolean;
  onInvoke: (action: HomeAction) => void;
  onDismissed?: () => void;
}) {
  const state = settled ? "done" : item.state;
  const prominent = item.prominent && !settled;

  return (
    <TimelineItem
      state={state}
      prominent={prominent}
      title={item.title}
      time={item.time}
      // `actions` is the kit's slot for "a wrapping row under the body", which
      // is where the design puts both the buttons and a running item's meter.
      // The meter goes here rather than in `children` because children is a
      // <p>: a div inside it is invalid markup. The meter wins when both could
      // apply: the design draws a running entry as a quiet line with its
      // progress, even when the feed marks it prominent, and the desktop's
      // Open / Pause / Trace row is three half-buttons at this width.
      actions={
        item.state === "running" && item.progress ? (
          <Meter value={item.progress.value} total={item.progress.total} style={{ width: 180, maxWidth: "100%" }} />
        ) : prominent && item.actions.length ? (
          item.actions.map((a) => (
            <Button key={a.id} variant={STANCE_TO_VARIANT[a.stance]} size="touch" onClick={() => onInvoke(a)}>
              {a.label}
            </Button>
          ))
        ) : item.progress ? (
          <Meter value={item.progress.value} total={item.progress.total} style={{ width: 180, maxWidth: "100%" }} />
        ) : repeat ? (
          <Repeat repeat={repeat} onDismissed={onDismissed} />
        ) : null
      }
    >
      {item.account}
    </TimelineItem>
  );
}

const NOTE = { margin: 0, padding: "var(--sp-6) 0", font: "var(--text-phone-note)", color: "var(--text-3)" } as const;

/** The same message, back to back: how many and when, and one button to clear them. */
function Repeat({ repeat, onDismissed }: { repeat: ActivityRepeat; onDismissed?: () => void }) {
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  return (
    <>
      <span style={{ font: "var(--text-mono)", color: "var(--text-3)" }}>
        ×{repeat.count} · {repeat.span}
      </span>
      <Button
        variant="quiet"
        size="touch"
        disabled={busy}
        onClick={() => {
          setBusy(true);
          setFailure(null);
          dismissActivityRepeat(repeat)
            .then(() => onDismissed?.())
            .catch((error: unknown) => setFailure(error instanceof Error ? error.message : String(error)))
            .finally(() => setBusy(false));
        }}
      >
        {busy ? "Dismissing…" : `Dismiss all ${repeat.count}`}
      </Button>
      {failure ? <span role="alert" style={{ color: "var(--danger-text)" }}>Not dismissed: {failure}</span> : null}
    </>
  );
}

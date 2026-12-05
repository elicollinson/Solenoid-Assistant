import { useState, type CSSProperties } from "react";
import { Button, MonoLabel } from "../kit";
import { useScreening, useScreeningEvent } from "./api";
import {
  SCREENING_OUTCOMES,
  SCREENING_OUTCOME_LABELS,
  type ScreeningEvent,
  type ScreeningOutcomeName,
} from "../../../src/shared/screening";

/* What prompt-injection screening withheld, stopped a run on, or could not
   judge. Read-only: the page exists so a person can look at what the screener
   caught and decide whether it was right. The text shown here was kept from a
   model and is drawn as plain text, never as markup or links. */

const PAGE = 30;

const field: CSSProperties = {
  boxSizing: "border-box",
  padding: "var(--sp-3) var(--sp-4)",
  background: "var(--surface-raised)",
  color: "var(--text-1)",
  border: "var(--border-strong)",
  borderRadius: "var(--radius-control)",
  font: "var(--text-body-sm)",
};

const screened: CSSProperties = {
  margin: 0,
  padding: "var(--sp-4)",
  background: "var(--surface-panel)",
  border: "var(--border)",
  font: "var(--text-mono-control)",
  color: "var(--text-2)",
  whiteSpace: "pre-wrap",
  overflowWrap: "anywhere",
  maxHeight: "28rem",
  overflow: "auto",
};

const when = (iso: string) => new Date(iso).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });

/** Where it happened, in a few words. */
function whereOf(event: ScreeningEvent): string {
  if (event.workflow) return `workflow ${event.workflow}`;
  if (event.sessionId) return "chat";
  return event.service ?? "unknown";
}

/** Why, in the screener's own terms. */
function whyOf(event: ScreeningEvent): string {
  if (event.outcome === "error") return event.error ?? "The screener gave no reason.";
  const parts = [
    event.label,
    event.score === null ? null : `score ${event.score.toFixed(2)}`,
    event.filters.length ? `filters: ${event.filters.join(", ")}` : null,
    event.provider,
  ].filter(Boolean);
  return parts.length ? parts.join(" · ") : "The screener gave no detail.";
}

export function ScreeningView({ run, onAll }: { run: string | null; onAll: () => void }) {
  const [outcome, setOutcome] = useState<"" | ScreeningOutcomeName>("");
  const [offset, setOffset] = useState(0);
  const [nonce, setNonce] = useState(0);
  const [open, setOpen] = useState<string | null>(null);
  const query = new URLSearchParams({
    limit: String(PAGE),
    offset: String(offset),
    ...(outcome ? { outcome } : {}),
    ...(run ? { run } : {}),
  });
  const result = useScreening(query.toString(), nonce);

  return (
    <main style={{ gridColumn: "2 / span 2", display: "flex", flexDirection: "column", minHeight: 0 }}>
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
        <div style={{ display: "flex", flexDirection: "column", gap: "var(--sp-2)", minWidth: 0 }}>
          <h1 style={{ margin: 0, font: "var(--text-display)", letterSpacing: "var(--tracking-display)", color: "var(--text-1)" }}>
            Screening
          </h1>
          <p style={{ margin: 0, font: "var(--text-body)", color: "var(--text-3)", maxWidth: "var(--measure)", textWrap: "pretty" }}>
            What prompt-injection screening kept from a model, stopped a run on, or could not judge. Nothing here was shown to an agent.
          </p>
        </div>
        <Button size="sm" variant="quiet" onClick={() => setNonce((n) => n + 1)}>Refresh</Button>
      </header>
      <div
        style={{
          flex: 1,
          minHeight: 0,
          overflow: "auto",
          padding: "var(--sp-8) var(--sp-10) var(--sp-10)",
          display: "flex",
          flexDirection: "column",
          gap: "var(--sp-5)",
        }}
      >
        <div style={{ display: "flex", flexWrap: "wrap", alignItems: "flex-end", gap: "var(--sp-5)" }}>
          <label style={{ display: "flex", flexDirection: "column", gap: "var(--sp-2)" }}>
            <MonoLabel>Show</MonoLabel>
            <select
              style={field}
              value={outcome}
              onChange={(e) => { setOutcome(e.target.value as "" | ScreeningOutcomeName); setOffset(0); setOpen(null); }}
            >
              <option value="">Everything</option>
              {SCREENING_OUTCOMES.map((name) => (
                <option key={name} value={name}>
                  {SCREENING_OUTCOME_LABELS[name]}{result.status === "ready" ? ` (${result.data.counts[name]})` : ""}
                </option>
              ))}
            </select>
          </label>
          {run ? (
            <div style={{ display: "flex", alignItems: "center", gap: "var(--sp-3)" }}>
              <MonoLabel>One workflow run</MonoLabel>
              <Button size="sm" variant="quiet" onClick={() => { setOffset(0); onAll(); }}>Show all runs</Button>
            </div>
          ) : null}
        </div>

        {result.status === "loading" ? <p style={{ margin: 0, color: "var(--text-3)" }}>Reading the screening record…</p> : null}
        {result.status === "error" ? <p role="alert" style={{ margin: 0, color: "var(--danger-text)" }}>Could not read the screening record: {result.message}</p> : null}
        {result.status === "ready" ? (
          <>
            <MonoLabel>{result.data.total} {result.data.total === 1 ? "event" : "events"}</MonoLabel>
            {!result.data.events.length ? (
              <p style={{ margin: 0, color: "var(--text-3)", maxWidth: "var(--measure)", textWrap: "pretty" }}>
                {outcome || run
                  ? "Nothing matches."
                  : "Nothing has been withheld or stopped since this record began. Text that screening allowed is not listed."}
              </p>
            ) : null}
            {result.data.events.map((event) => (
              <ScreeningRow key={event.id} event={event} open={open === event.id} onOpen={() => setOpen(open === event.id ? null : event.id)} />
            ))}
            <div style={{ display: "flex", gap: "var(--sp-3)" }}>
              <Button size="sm" disabled={offset === 0} onClick={() => { setOffset(Math.max(0, offset - PAGE)); setOpen(null); }}>Newer</Button>
              <Button size="sm" disabled={offset + PAGE >= result.data.total} onClick={() => { setOffset(offset + PAGE); setOpen(null); }}>Older</Button>
            </div>
          </>
        ) : null}
      </div>
    </main>
  );
}

export function ScreeningRow({ event, open, onOpen }: { event: ScreeningEvent; open: boolean; onOpen: () => void }) {
  return (
    <article style={{ borderTop: "var(--border)", paddingTop: "var(--sp-5)", display: "flex", flexDirection: "column", gap: "var(--sp-3)", overflowWrap: "anywhere" }}>
      <MonoLabel>
        {SCREENING_OUTCOME_LABELS[event.outcome]} · {when(event.at)} · {whereOf(event)}
      </MonoLabel>
      <h2 style={{ margin: 0, font: "var(--text-body)", color: "var(--text-1)" }}>
        {event.tool ? `Output of ${event.tool}` : event.boundary ? `Text at the ${event.boundary.replace(/_/g, " ")} boundary` : "Screened text"}
      </h2>
      <p style={{ margin: 0, font: "var(--text-body-sm)", color: "var(--text-2)" }}>{whyOf(event)}</p>
      {event.repeats ? (
        <p style={{ margin: 0, font: "var(--text-body-sm)", color: "var(--text-3)" }}>
          The same text was screened {event.repeats} other {event.repeats === 1 ? "time" : "times"}.
        </p>
      ) : null}
      <div>
        <Button size="sm" variant="quiet" aria-expanded={open} onClick={onOpen}>
          {open ? "Hide what was screened" : `Show what was screened · ${event.contentChars.toLocaleString()} characters`}
        </Button>
      </div>
      {open ? <ScreenedText event={event} /> : null}
    </article>
  );
}

function ScreenedText({ event }: { event: ScreeningEvent }) {
  const detail = useScreeningEvent(event.id);
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: "var(--sp-3)" }}>
      {event.toolArgs ? (
        <>
          <MonoLabel>The call</MonoLabel>
          <pre style={screened}>{event.toolArgs}</pre>
        </>
      ) : null}
      <MonoLabel>What was screened</MonoLabel>
      {detail.status === "loading" ? <p style={{ margin: 0, color: "var(--text-3)" }}>Reading…</p> : null}
      {detail.status === "error" ? <p role="alert" style={{ margin: 0, color: "var(--danger-text)" }}>Could not read it: {detail.message}</p> : null}
      {detail.status === "ready" ? (
        <>
          <pre style={screened}>{detail.data.content}</pre>
          {detail.data.cut ? (
            <p style={{ margin: 0, font: "var(--text-body-sm)", color: "var(--text-3)" }}>
              Only the first {detail.data.content.length.toLocaleString()} of {event.contentChars.toLocaleString()} characters were kept.
            </p>
          ) : null}
        </>
      ) : null}
    </div>
  );
}

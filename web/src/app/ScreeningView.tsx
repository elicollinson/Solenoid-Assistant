import { useEffect, useState, type CSSProperties, type FormEvent } from "react";
import { Badge, Button, MonoLabel } from "../kit";
import {
  actOnScreening,
  addEmailSpamRuleApi,
  deleteEmailSpamRuleApi,
  useEmailSpamRules,
  useScreening,
  useScreeningEvent,
} from "./api";
import {
  EMAIL_SPAM_RULE_KINDS,
  EMAIL_SPAM_RULE_KIND_LABELS,
  type EmailSpamRuleItem,
  type EmailSpamRuleKindName,
} from "../../../src/shared/email";
import {
  SCREENING_OUTCOMES,
  SCREENING_OUTCOME_LABELS,
  SCREENING_SOURCE_FILTERS,
  SCREENING_SOURCE_LABELS,
  SCREENING_WINDOWS,
  SCREENING_WINDOW_LABELS,
  type IngestionOverviewView,
  type ScreeningDetail,
  type ScreeningEvent,
  type ScreeningOutcomeName,
  type ScreeningSourceFilter,
  type ScreeningWindow,
} from "../../../src/shared/screening";

/* What prompt-injection screening withheld, stopped a run on, or could not
   judge — plus the background ingestion queue's live gate status and attack
   positive rates across input types. The text shown here was kept from a model
   and is drawn as plain text, never as markup or links. */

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

const panel: CSSProperties = {
  padding: "var(--sp-5)",
  background: "var(--surface-panel)",
  border: "var(--border)",
  borderRadius: "var(--radius-control)",
  display: "flex",
  flexDirection: "column",
  gap: "var(--sp-4)",
};

const thCell: CSSProperties = {
  textAlign: "left",
  padding: "var(--sp-2) var(--sp-3)",
  borderBottom: "var(--border)",
  font: "var(--text-mono-control)",
  color: "var(--text-3)",
  fontWeight: 500,
};

const tdCell: CSSProperties = {
  padding: "var(--sp-2) var(--sp-3)",
  borderBottom: "var(--border)",
  font: "var(--text-body-sm)",
  color: "var(--text-2)",
  verticalAlign: "top",
};

const when = (iso: string) => new Date(iso).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });

const pct = (value: number | null): string =>
  value === null ? "—" : `${(value * 100).toFixed(value > 0 && value < 0.01 ? 2 : 1)}%`;

/** Where it happened, in a few words. */
function whereOf(event: ScreeningEvent): string {
  if (event.sourceKind) return `ingestion · ${SCREENING_SOURCE_LABELS[event.sourceKind]}`;
  if (event.workflow) return `workflow ${event.workflow}`;
  if (event.sessionId) return "chat";
  return event.service ?? "unknown";
}

/** Heading for one screening event row. */
function headingOf(event: ScreeningEvent): string {
  if (event.sourceSummary) return event.sourceSummary;
  if (event.tool) return `Output of ${event.tool}`;
  if (event.boundary) return `Text at the ${event.boundary.replace(/_/g, " ")} boundary`;
  return "Screened text";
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

function gateLabel(overview: IngestionOverviewView): string {
  if (!overview.gate.paused) return "Scanning active";
  switch (overview.gate.reason) {
    case "chat_active":
      return "Paused · chat active";
    case "chat_cooldown":
      return "Paused · chat idle cooldown";
    case "workflow_running":
      return "Paused · workflow running";
    case "inference_hold":
      return "Paused · inference hold";
    case "screener_disabled":
      return "Paused · screening disabled";
    default:
      return "Paused";
  }
}

export function IngestionQueuePanel({
  ingestion,
  window,
  onWindowChange,
}: {
  ingestion: IngestionOverviewView;
  window: ScreeningWindow;
  onWindowChange: (next: ScreeningWindow) => void;
}) {
  const backlog = ingestion.totals.pending + ingestion.totals.scanning;

  return (
    <section aria-label="Ingestion scanning queue" style={panel}>
      <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", justifyContent: "space-between", gap: "var(--sp-4)" }}>
        <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: "var(--sp-3)" }}>
          <MonoLabel>Ingestion scanning queue</MonoLabel>
          <Badge>{gateLabel(ingestion)}</Badge>
          {backlog > 0 ? <MonoLabel>{backlog} queued</MonoLabel> : <MonoLabel>Queue empty</MonoLabel>}
          {ingestion.totals.scanned > 0 ? (
            <MonoLabel>
              Overall positive rate: {pct(ingestion.totals.positiveRate)} ({ingestion.totals.flaggedEvents}/{ingestion.totals.scanned})
            </MonoLabel>
          ) : null}
        </div>
        <label style={{ display: "flex", alignItems: "center", gap: "var(--sp-2)" }}>
          <MonoLabel>Window</MonoLabel>
          <select
            style={field}
            value={window}
            onChange={(e) => onWindowChange(e.target.value as ScreeningWindow)}
          >
            {SCREENING_WINDOWS.map((w) => (
              <option key={w} value={w}>
                {SCREENING_WINDOW_LABELS[w]}
              </option>
            ))}
          </select>
        </label>
      </div>

      {ingestion.gate.paused && ingestion.gate.detail ? (
        <p style={{ margin: 0, font: "var(--text-body-sm)", color: "var(--text-3)" }}>
          {ingestion.gate.detail}
        </p>
      ) : null}

      <div style={{ overflowX: "auto" }}>
        <table style={{ width: "100%", borderCollapse: "collapse" }}>
          <thead>
            <tr>
              <th style={thCell}>Input type</th>
              <th style={thCell}>Scanned</th>
              <th style={thCell}>Flagged</th>
              <th style={thCell}>Positive rate</th>
              <th style={thCell}>Released (FP)</th>
              <th style={thCell}>Confirmed rate</th>
              <th style={thCell}>Queued</th>
            </tr>
          </thead>
          <tbody>
            {ingestion.bySource.map((row) => {
              const queued = row.queue.pending + row.queue.scanning;
              return (
                <tr key={row.sourceKind} style={row.mode === "stub" ? { opacity: 0.65 } : undefined}>
                  <td style={{ ...tdCell, color: "var(--text-1)" }}>
                    <div style={{ display: "flex", alignItems: "center", gap: "var(--sp-2)" }}>
                      <span>{row.label}</span>
                      {row.mode === "stub" ? <Badge>TODO</Badge> : null}
                    </div>
                  </td>
                  <td style={tdCell}>{row.mode === "stub" ? "—" : row.window.scanned.toLocaleString()}</td>
                  <td style={tdCell}>{row.mode === "stub" ? "—" : row.window.flagged.toLocaleString()}</td>
                  <td style={tdCell}>{row.mode === "stub" ? "—" : pct(row.window.positiveRate)}</td>
                  <td style={tdCell}>{row.mode === "stub" ? "—" : row.window.released.toLocaleString()}</td>
                  <td style={tdCell}>{row.mode === "stub" ? "—" : pct(row.window.confirmedPositiveRate)}</td>
                  <td style={tdCell}>
                    {row.mode === "stub"
                      ? "—"
                      : `${queued.toLocaleString()}${row.queue.failed > 0 ? ` (${row.queue.failed} failed)` : ""}`}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </section>
  );
}

/** Extract the sender address from an email ingestion summary like "[icloud] Email from foo@bar.com — Subject". */
export function emailSenderFromSummary(summary: string | null | undefined): { address: string; domain: string } | null {
  if (!summary) return null;
  const match = /Email from\s+([^\s<>—]+@[^\s<>—]+)/i.exec(summary);
  if (!match?.[1]) return null;
  const address = match[1].toLowerCase();
  const at = address.lastIndexOf("@");
  const domain = at > 0 ? address.slice(at + 1) : "";
  if (!domain.includes(".")) return null;
  return { address, domain };
}

export function EmailSpamListPanel({
  rules,
  loading = false,
  error = null,
  onAdd = addEmailSpamRuleApi,
  onRemove = deleteEmailSpamRuleApi,
  onChanged,
}: {
  rules: EmailSpamRuleItem[];
  loading?: boolean;
  error?: string | null;
  onAdd?: typeof addEmailSpamRuleApi;
  onRemove?: typeof deleteEmailSpamRuleApi;
  onChanged?: () => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const [kind, setKind] = useState<EmailSpamRuleKindName>("domain");
  const [pattern, setPattern] = useState("");
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  const totalBlocked = rules.reduce((sum, r) => sum + r.matchCount, 0);

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    if (!pattern.trim() || busy) return;
    setBusy(true);
    setFormError(null);
    onAdd({ kind, pattern: pattern.trim(), reason: reason.trim() || null, source: "user" })
      .then(() => {
        setPattern("");
        setReason("");
        onChanged?.();
      })
      .catch((err: unknown) => setFormError(err instanceof Error ? err.message : String(err)))
      .finally(() => setBusy(false));
  };

  const handleRemove = (id: string) => {
    if (busy) return;
    setBusy(true);
    setFormError(null);
    onRemove(id)
      .then(() => onChanged?.())
      .catch((err: unknown) => setFormError(err instanceof Error ? err.message : String(err)))
      .finally(() => setBusy(false));
  };

  return (
    <section aria-label="Email spam list" style={panel}>
      <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", justifyContent: "space-between", gap: "var(--sp-4)" }}>
        <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: "var(--sp-3)" }}>
          <MonoLabel>Email spam list</MonoLabel>
          <Badge>{rules.length} {rules.length === 1 ? "rule" : "rules"}</Badge>
          {totalBlocked > 0 ? <MonoLabel>{totalBlocked.toLocaleString()} blocked pre-scan</MonoLabel> : null}
        </div>
        <Button size="sm" variant="quiet" aria-expanded={expanded} onClick={() => setExpanded((v) => !v)}>
          {expanded ? "Hide spam list" : "Manage spam list"}
        </Button>
      </div>

      {expanded ? (
        <div style={{ display: "flex", flexDirection: "column", gap: "var(--sp-4)" }}>
          <p style={{ margin: 0, font: "var(--text-body-sm)", color: "var(--text-3)", maxWidth: "var(--measure)" }}>
            Incoming emails matching any rule below are dropped before prompt-injection screening and never enter the database.
            Adding a rule blocks future mail only and leaves already-ingested emails intact.
          </p>

          <form onSubmit={handleSubmit} style={{ display: "flex", flexWrap: "wrap", alignItems: "flex-end", gap: "var(--sp-3)" }}>
            <label style={{ display: "flex", flexDirection: "column", gap: "var(--sp-1)" }}>
              <MonoLabel>Match</MonoLabel>
              <select style={field} value={kind} onChange={(e) => setKind(e.target.value as EmailSpamRuleKindName)}>
                {EMAIL_SPAM_RULE_KINDS.map((k) => (
                  <option key={k} value={k}>
                    {EMAIL_SPAM_RULE_KIND_LABELS[k]}
                  </option>
                ))}
              </select>
            </label>
            <label style={{ display: "flex", flexDirection: "column", gap: "var(--sp-1)", flex: "1 1 200px" }}>
              <MonoLabel>Pattern</MonoLabel>
              <input
                type="text"
                style={field}
                placeholder={kind === "address" ? "promo@example.com" : kind === "domain" ? "marketing.example.com" : "limited time offer"}
                value={pattern}
                onChange={(e) => setPattern(e.target.value)}
              />
            </label>
            <label style={{ display: "flex", flexDirection: "column", gap: "var(--sp-1)", flex: "1 1 180px" }}>
              <MonoLabel>Reason (optional)</MonoLabel>
              <input
                type="text"
                style={field}
                placeholder="Unwanted promos"
                value={reason}
                onChange={(e) => setReason(e.target.value)}
              />
            </label>
            <Button size="sm" type="submit" disabled={busy || !pattern.trim()}>
              {busy ? "Saving…" : "Add rule"}
            </Button>
          </form>

          {formError ? <p role="alert" style={{ margin: 0, font: "var(--text-body-sm)", color: "var(--danger-text)" }}>{formError}</p> : null}
          {error ? <p role="alert" style={{ margin: 0, font: "var(--text-body-sm)", color: "var(--danger-text)" }}>Could not load spam list: {error}</p> : null}
          {loading ? <p style={{ margin: 0, font: "var(--text-body-sm)", color: "var(--text-3)" }}>Loading spam rules…</p> : null}

          {!loading && rules.length === 0 ? (
            <p style={{ margin: 0, font: "var(--text-body-sm)", color: "var(--text-3)" }}>
              No custom spam rules yet. Junk and Trash folders are excluded automatically.
            </p>
          ) : null}

          {rules.length > 0 ? (
            <div style={{ overflowX: "auto" }}>
              <table style={{ width: "100%", borderCollapse: "collapse" }}>
                <thead>
                  <tr>
                    <th style={thCell}>Type</th>
                    <th style={thCell}>Pattern</th>
                    <th style={thCell}>Reason</th>
                    <th style={thCell}>Blocked</th>
                    <th style={thCell}>Source</th>
                    <th style={thCell}>Action</th>
                  </tr>
                </thead>
                <tbody>
                  {rules.map((rule) => (
                    <tr key={rule.id}>
                      <td style={tdCell}><Badge>{EMAIL_SPAM_RULE_KIND_LABELS[rule.kind]}</Badge></td>
                      <td style={{ ...tdCell, font: "var(--text-mono-control)", color: "var(--text-1)" }}>{rule.pattern}</td>
                      <td style={tdCell}>{rule.reason ?? "—"}</td>
                      <td style={tdCell}>{rule.matchCount.toLocaleString()}</td>
                      <td style={tdCell}>{rule.source}</td>
                      <td style={tdCell}>
                        <Button size="sm" variant="bare" disabled={busy} onClick={() => handleRemove(rule.id)}>
                          Remove
                        </Button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}

export function ScreeningView({ run, onAll }: { run: string | null; onAll: () => void }) {
  const [outcome, setOutcome] = useState<"" | ScreeningOutcomeName>("");
  const [source, setSource] = useState<"" | ScreeningSourceFilter>("");
  const [window, setWindow] = useState<ScreeningWindow>("30d");
  const [offset, setOffset] = useState(0);
  const [nonce, setNonce] = useState(0);
  const [spamNonce, setSpamNonce] = useState(0);
  const [open, setOpen] = useState<string | null>(null);
  const query = new URLSearchParams({
    limit: String(PAGE),
    offset: String(offset),
    window,
    ...(outcome ? { outcome } : {}),
    ...(source ? { source } : {}),
    ...(run ? { run } : {}),
  });
  const result = useScreening(query.toString(), nonce);
  const spamResult = useEmailSpamRules(spamNonce);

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
            What prompt-injection screening kept from a model, withheld from ingestion, stopped a run on, or could not judge. Nothing here was shown to an agent.
            Open an event to read the text, and release it if it is safe.
          </p>
        </div>
        <Button size="sm" variant="quiet" onClick={() => { setNonce((n) => n + 1); setSpamNonce((n) => n + 1); }}>Refresh</Button>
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
        {result.status === "ready" ? (
          <IngestionQueuePanel
            ingestion={result.data.ingestion}
            window={window}
            onWindowChange={(next) => { setWindow(next); setOffset(0); }}
          />
        ) : null}

        <EmailSpamListPanel
          rules={spamResult.status === "ready" ? spamResult.data.rules : []}
          loading={spamResult.status === "loading"}
          error={spamResult.status === "error" ? spamResult.message : null}
          onChanged={() => setSpamNonce((n) => n + 1)}
        />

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
          <label style={{ display: "flex", flexDirection: "column", gap: "var(--sp-2)" }}>
            <MonoLabel>Source</MonoLabel>
            <select
              style={field}
              value={source}
              onChange={(e) => { setSource(e.target.value as "" | ScreeningSourceFilter); setOffset(0); setOpen(null); }}
            >
              <option value="">All sources</option>
              {SCREENING_SOURCE_FILTERS.map((name) => (
                <option key={name} value={name}>
                  {SCREENING_SOURCE_LABELS[name]}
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
                {outcome || source || run
                  ? "Nothing matches."
                  : "Nothing has been withheld or stopped since this record began. Text that screening allowed is not listed."}
              </p>
            ) : null}
            {result.data.events.map((event) => (
              <ScreeningRow
                key={event.id}
                event={event}
                open={open === event.id}
                onOpen={() => setOpen(open === event.id ? null : event.id)}
                onChanged={() => { setNonce((n) => n + 1); setSpamNonce((n) => n + 1); }}
              />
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

export function ScreeningRow({
  event,
  open,
  onOpen,
  onChanged,
}: {
  event: ScreeningEvent;
  open: boolean;
  onOpen: () => void;
  /** Something was released, taken back, retried or skipped: the list should be read again. */
  onChanged?: () => void;
}) {
  return (
    <article style={{ borderTop: "var(--border)", paddingTop: "var(--sp-5)", display: "flex", flexDirection: "column", gap: "var(--sp-3)", overflowWrap: "anywhere" }}>
      <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: "var(--sp-3)" }}>
        <MonoLabel>
          {SCREENING_OUTCOME_LABELS[event.outcome]} · {when(event.at)} · {whereOf(event)}
        </MonoLabel>
        {event.sourceKind ? <Badge>{SCREENING_SOURCE_LABELS[event.sourceKind]}</Badge> : null}
        {event.textReleased ? <Badge>released</Badge> : null}
        {event.resolution === "skipped" ? <Badge>skipped</Badge> : null}
      </div>
      <h2 style={{ margin: 0, font: "var(--text-body)", color: "var(--text-1)" }}>
        {headingOf(event)}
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
      {open ? <ScreenedText event={event} onChanged={onChanged} /> : null}
    </article>
  );
}

function ScreenedText({ event, onChanged }: { event: ScreeningEvent; onChanged?: () => void }) {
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
          {/* Under the text, so the buttons come after what they are about. */}
          <ScreeningActions event={event} onActed={onChanged} />
        </>
      ) : null}
    </div>
  );
}

type ScreeningAction = "release" | "unrelease" | "retry" | "skip";

const NOTE: CSSProperties = { margin: 0, font: "var(--text-body-sm)", color: "var(--text-3)", maxWidth: "var(--measure)", textWrap: "pretty" };
const ACTION: CSSProperties = { display: "flex", flexDirection: "column", gap: "var(--sp-2)" };
const BUTTONS: CSSProperties = { display: "flex", flexWrap: "wrap", alignItems: "center", gap: "var(--sp-3)" };

/**
 * What a person can do about one event, each said in a line before it is done.
 *
 * Release and skip both take a second press: one lets a text through from then
 * on (and ingests it if it was held in the ingestion queue), the other leaves
 * logs unread, and neither should follow from a slip. The second press is drawn
 * here in place of the first, never in a browser dialog. What the server
 * answers replaces the event on screen, and its refusals are shown as it wrote
 * them.
 */
export function ScreeningActions({
  event,
  act = actOnScreening,
  blockSpam = addEmailSpamRuleApi,
  onActed,
}: {
  event: ScreeningEvent;
  act?: (id: string, action: ScreeningAction) => Promise<ScreeningDetail>;
  blockSpam?: typeof addEmailSpamRuleApi;
  /** Called once the server has answered, so the list can be read again. */
  onActed?: () => void;
}) {
  // The server's answer to the last action here, shown until the list is
  // read again. After that the row's own event is the newer of the two: it
  // also carries a release made or undone on another row holding this text.
  const [answered, setAnswered] = useState<ScreeningEvent | null>(null);
  useEffect(() => setAnswered(null), [event]);
  const [confirming, setConfirming] = useState<"release" | "skip" | null>(null);
  const [busy, setBusy] = useState(false);
  const [refused, setRefused] = useState<string | null>(null);
  const [spamNotice, setSpamNotice] = useState<string | null>(null);
  const now = answered ?? event;
  const emailSender = now.sourceKind === "email" ? emailSenderFromSummary(now.sourceSummary) : null;

  const block = (kind: "address" | "domain", pattern: string) => {
    setBusy(true);
    setRefused(null);
    blockSpam({
      kind,
      pattern,
      reason: `Blocked from Screening event ${now.id}`,
      source: "screening",
    })
      .then((res) => {
        setSpamNotice(
          res.created
            ? `Added ${pattern} to the email spam list (future mail only).`
            : `${pattern} is already on the email spam list.`,
        );
        onActed?.();
      })
      .catch((error: unknown) => setRefused(error instanceof Error ? error.message : String(error)))
      .finally(() => setBusy(false));
  };

  const send = (action: ScreeningAction) => {
    setBusy(true);
    setRefused(null);
    act(event.id, action)
      .then((updated) => {
        setAnswered(updated);
        onActed?.();
      })
      .catch((error: unknown) => setRefused(error instanceof Error ? error.message : String(error)))
      .finally(() => {
        setBusy(false);
        setConfirming(null);
      });
  };

  const releasable = !now.textReleased && now.outcome !== "observed";
  const retryable = Boolean(now.ingestionItemId) && now.outcome === "error" && !now.textReleased;
  const skippable = now.workflow === "log-monitoring" && (now.outcome === "blocked" || now.outcome === "error") && now.resolution !== "skipped";
  if (!releasable && !retryable && !skippable && !now.textReleased && !now.resolutionNote && !refused) return null;

  const sourceLabel = now.sourceKind ? SCREENING_SOURCE_LABELS[now.sourceKind] : null;

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: "var(--sp-5)", paddingTop: "var(--sp-2)" }}>
      {now.textReleased ? (
        <div style={ACTION}>
          <div style={BUTTONS}>
            <span style={{ font: "var(--text-body)", color: "var(--text-1)" }}>
              {now.resolution === "released" && now.resolvedAt ? `Released ${when(now.resolvedAt)}` : "Released"}
            </span>
            <Button size="sm" variant="quiet" disabled={busy} onClick={() => send("unrelease")}>
              Undo release
            </Button>
          </div>
          <p style={NOTE}>
            This exact text is let through without being screened.
            {now.resolution === "released" ? "" : " It was released from another event that holds the same text."}
          </p>
        </div>
      ) : null}

      {releasable ? (
        <div style={ACTION}>
          {confirming === "release" ? (
            <div style={BUTTONS}>
              <Button size="sm" variant="danger" disabled={busy} onClick={() => send("release")}>
                {busy ? "Releasing…" : "Yes, release it"}
              </Button>
              <Button size="sm" variant="bare" disabled={busy} onClick={() => setConfirming(null)}>
                Cancel
              </Button>
            </div>
          ) : (
            <div style={BUTTONS}>
              <Button size="sm" disabled={busy} onClick={() => { setRefused(null); setConfirming("release"); }}>
                Release this text
              </Button>
            </div>
          )}
          <p style={NOTE}>
            {now.ingestionItemId && sourceLabel
              ? `Only if you have read it and it is safe. This item will be ingested into ${sourceLabel}, and this exact text will be let through without being screened again.`
              : "Only if you have read it and it is safe. This exact text will be let through from now on, in any run, without being screened again."}
          </p>
        </div>
      ) : null}

      {retryable ? (
        <div style={ACTION}>
          <div style={BUTTONS}>
            <Button size="sm" variant="quiet" disabled={busy} onClick={() => send("retry")}>
              {busy ? "Re-queuing…" : "Retry scan"}
            </Button>
          </div>
          <p style={NOTE}>
            Put this item back into the ingestion scanning queue so the screener tries it again.
          </p>
        </div>
      ) : null}

      {skippable ? (
        <div style={ACTION}>
          {confirming === "skip" ? (
            <div style={BUTTONS}>
              <Button size="sm" variant="danger" disabled={busy} onClick={() => send("skip")}>
                {busy ? "Skipping…" : "Yes, skip it"}
              </Button>
              <Button size="sm" variant="bare" disabled={busy} onClick={() => setConfirming(null)}>
                Cancel
              </Button>
            </div>
          ) : (
            <div style={BUTTONS}>
              <Button size="sm" disabled={busy} onClick={() => { setRefused(null); setConfirming("skip"); }}>
                Skip this scan window
              </Button>
            </div>
          )}
          <p style={NOTE}>
            Moves the log scan past the window it is stuck on. The logs in that window will not be reviewed.
          </p>
        </div>
      ) : null}

      {emailSender ? (
        <div style={ACTION}>
          <div style={BUTTONS}>
            <Button size="sm" variant="quiet" disabled={busy} onClick={() => block("address", emailSender.address)}>
              Block sender ({emailSender.address})
            </Button>
            <Button size="sm" variant="quiet" disabled={busy} onClick={() => block("domain", emailSender.domain)}>
              Block domain ({emailSender.domain})
            </Button>
          </div>
          <p style={NOTE}>
            Drop future incoming mail from this sender or domain before prompt-injection screening.
          </p>
        </div>
      ) : null}

      {spamNotice ? <p style={{ ...NOTE, color: "var(--text-2)" }}>{spamNotice}</p> : null}
      {now.resolutionNote ? <p style={{ ...NOTE, color: "var(--text-2)" }}>{now.resolutionNote}</p> : null}
      {refused ? <p role="alert" style={{ margin: 0, font: "var(--text-body-sm)", color: "var(--danger-text)", maxWidth: "var(--measure)" }}>{refused}</p> : null}
    </div>
  );
}

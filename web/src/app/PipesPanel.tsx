// Ingestion Pipes panel shown on the Workflows surface.
//
// Displays all DB-configured ingestion pipes (`syndication`, `json_api`,
// `webhook`, `search_query`) with live health, stale indicator, item counts,
// Pause/Resume, Poll Now, Delete, and an "Add pipe" launcher that starts a
// `/create-pipe` chat session so the agent probes, dry-runs, and saves the
// new pipe behind an approval bubble.
import { useEffect, useState } from "react";
import { Badge, Button, MonoLabel, StatusMark } from "../kit";

export interface PipeSummaryRow {
  id: string;
  slug: string;
  name: string;
  description: string;
  kind: "syndication" | "json_api" | "webhook" | "search_query";
  topic: string;
  enabled: boolean;
  pollIntervalSecs: number;
  status: "idle" | "ok" | "error" | "paused";
  stale: boolean;
  consecutiveFailures: number;
  lastError: string | null;
  lastFetchedAt: string | null;
  lastNewItemAt: string | null;
  nextPollAt: string;
  retentionDays: number;
  createdBy: "user" | "agent" | "system";
  revision: number;
  itemCount: number;
}

const COLS = "26px 1fr 110px 110px 160px 170px";

const CONTROL = {
  font: "var(--text-mono-control)",
  letterSpacing: "var(--tracking-control)",
  textTransform: "uppercase",
} as const;

function pipeMarkState(row: PipeSummaryRow): "idle" | "done" | "attention" | "failed" {
  if (!row.enabled || row.status === "paused") return "idle";
  if (row.status === "error") return "failed";
  if (row.stale) return "attention";
  if (row.status === "ok") return "done";
  return "idle";
}

function formatCadence(secs: number, kind: PipeSummaryRow["kind"]): string {
  if (kind === "webhook") return "Push";
  if (secs >= 86_400) return `Every ${Math.round(secs / 86_400)}d`;
  if (secs >= 3600) return `Every ${Math.round(secs / 3600)}h`;
  return `Every ${Math.round(secs / 60)}m`;
}

export function PipesPanel({
  onAddPipe,
}: {
  /** Launch a `/create-pipe` chat session pre-seeded with a URL or tracking goal. */
  onAddPipe?: (goal: string) => void;
}) {
  const [pipes, setPipes] = useState<PipeSummaryRow[] | null>(null);
  const [busySlug, setBusySlug] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [goal, setGoal] = useState("");
  const [nonce, setNonce] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    fetch("/api/pipes", { signal: controller.signal, headers: { accept: "application/json" } })
      .then((res) => (res.ok ? res.json() : Promise.reject(new Error(`${res.status}`))))
      .then((data: { pipes?: PipeSummaryRow[] }) => {
        if (!controller.signal.aborted) setPipes(Array.isArray(data.pipes) ? data.pipes : []);
      })
      .catch(() => {
        // Stay quiet when the API isn't mounted (e.g., isolated workflow unit tests)
      });
    return () => controller.abort();
  }, [nonce]);

  if (pipes === null) return null;

  async function toggleEnabled(row: PipeSummaryRow) {
    setBusySlug(row.slug);
    setError(null);
    try {
      const res = await fetch(`/api/pipes/${encodeURIComponent(row.slug)}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ enabled: !row.enabled }),
      });
      if (!res.ok) throw new Error(`Server answered ${res.status}`);
      setNonce((n) => n + 1);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusySlug(null);
    }
  }

  async function pollNow(row: PipeSummaryRow) {
    setBusySlug(row.slug);
    setError(null);
    try {
      const res = await fetch(`/api/pipes/${encodeURIComponent(row.slug)}/poll`, {
        method: "POST",
      });
      if (!res.ok) throw new Error(`Poll failed (${res.status})`);
      setNonce((n) => n + 1);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusySlug(null);
    }
  }

  function submitAdd() {
    const trimmed = goal.trim();
    if (!trimmed || !onAddPipe) return;
    setAdding(false);
    setGoal("");
    onAddPipe(trimmed);
  }

  return (
    <section
      aria-label="Ingestion pipes"
      style={{
        marginTop: "var(--sp-10)",
        paddingTop: "var(--sp-8)",
        borderTop: "var(--border)",
      }}
    >
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: "var(--sp-6)",
          marginBottom: "var(--sp-5)",
        }}
      >
        <div style={{ display: "flex", flexDirection: "column", gap: "var(--sp-1)" }}>
          <MonoLabel>Ingestion pipes</MonoLabel>
          <p style={{ margin: 0, font: "var(--text-body-sm)", color: "var(--text-3)" }}>
            DB-configured RSS/Atom feeds, JSON APIs, webhooks, and standing searches feeding your digests.
          </p>
        </div>
        {onAddPipe ? (
          <Button
            size="sm"
            variant="affirm"
            onClick={() => setAdding((open) => !open)}
            style={CONTROL}
          >
            {adding ? "Cancel" : "Add pipe"}
          </Button>
        ) : null}
      </div>

      {adding ? (
        <div
          style={{
            display: "flex",
            gap: "var(--sp-3)",
            alignItems: "center",
            padding: "var(--sp-4)",
            marginBottom: "var(--sp-5)",
            border: "var(--border)",
            borderRadius: "var(--r-sm)",
            background: "var(--surface-panel)",
          }}
        >
          <input
            type="text"
            value={goal}
            onChange={(e) => setGoal(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") submitAdd();
            }}
            placeholder="Paste a URL or describe a source (e.g. '404 Media tech news' or 'Anthropic Greenhouse jobs')"
            aria-label="Source URL or tracking goal"
            style={{
              flex: 1,
              padding: "var(--sp-2) var(--sp-3)",
              font: "var(--text-body-sm)",
              color: "var(--text-1)",
              background: "var(--surface)",
              border: "var(--border)",
              borderRadius: "var(--r-sm)",
            }}
          />
          <Button
            size="sm"
            variant="affirm"
            disabled={!goal.trim()}
            onClick={submitAdd}
            style={CONTROL}
          >
            Draft in chat
          </Button>
        </div>
      ) : null}

      {error ? (
        <p style={{ margin: "0 0 var(--sp-4)", font: "var(--text-body-sm)", color: "var(--danger-text)" }}>
          {error}
        </p>
      ) : null}

      {pipes.length === 0 ? (
        <p style={{ margin: 0, padding: "var(--sp-5) var(--sp-3)", font: "var(--text-body-sm)", color: "var(--text-3)" }}>
          No ingestion pipes configured yet. Click "Add pipe" or run /create-pipe in chat to add one.
        </p>
      ) : (
        <>
          <div style={{ display: "grid", gridTemplateColumns: COLS, gap: "var(--sp-4)", padding: "0 var(--sp-3) var(--sp-3)" }}>
            <span />
            <MonoLabel>Pipe</MonoLabel>
            <MonoLabel>Client</MonoLabel>
            <MonoLabel>Topic</MonoLabel>
            <MonoLabel>Last item</MonoLabel>
            <MonoLabel style={{ textAlign: "right" }}>Actions</MonoLabel>
          </div>
          <div style={{ display: "flex", flexDirection: "column" }}>
            {pipes.map((row) => {
              const isBusy = busySlug === row.slug;
              return (
                <div
                  key={row.slug}
                  style={{
                    display: "grid",
                    gridTemplateColumns: COLS,
                    gap: "var(--sp-4)",
                    alignItems: "center",
                    padding: "var(--sp-3)",
                    borderTop: "var(--border)",
                  }}
                >
                  <StatusMark state={pipeMarkState(row)} />
                  <div style={{ minWidth: 0 }}>
                    <div style={{ display: "flex", alignItems: "center", gap: "var(--sp-2)", flexWrap: "wrap" }}>
                      <span style={{ font: "var(--text-body)", color: "var(--text-1)" }}>{row.name}</span>
                      <span style={{ font: "var(--text-mono)", color: "var(--text-4)" }}>{row.slug}</span>
                      {row.stale ? <Badge tone="attention">Stale</Badge> : null}
                      {row.status === "error" ? <Badge tone="attention">Error</Badge> : null}
                    </div>
                    {row.lastError ? (
                      <div style={{ font: "var(--text-mono)", color: "var(--danger-text)", marginTop: "2px" }}>
                        {row.lastError}
                      </div>
                    ) : row.description ? (
                      <div style={{ font: "var(--text-body-sm)", color: "var(--text-3)", marginTop: "2px" }}>
                        {row.description}
                      </div>
                    ) : null}
                  </div>
                  <div style={{ font: "var(--text-mono)", color: "var(--text-3)" }}>
                    {row.kind} · {formatCadence(row.pollIntervalSecs, row.kind)}
                  </div>
                  <div>
                    <Badge>{row.topic}</Badge>
                  </div>
                  <div style={{ font: "var(--text-mono)", color: "var(--text-3)" }}>
                    {row.lastNewItemAt
                      ? new Date(row.lastNewItemAt).toLocaleDateString()
                      : "none yet"}{" "}
                    ({row.itemCount})
                  </div>
                  <div style={{ display: "flex", justifyContent: "flex-end", gap: "var(--sp-2)" }}>
                    {row.kind !== "webhook" ? (
                      <Button
                        size="sm"
                        variant="quiet"
                        disabled={isBusy}
                        onClick={() => void pollNow(row)}
                        style={CONTROL}
                      >
                        Poll
                      </Button>
                    ) : null}
                    <Button
                      size="sm"
                      variant="quiet"
                      disabled={isBusy}
                      onClick={() => void toggleEnabled(row)}
                      style={CONTROL}
                    >
                      {row.enabled ? "Pause" : "Resume"}
                    </Button>
                  </div>
                </div>
              );
            })}
          </div>
        </>
      )}
    </section>
  );
}

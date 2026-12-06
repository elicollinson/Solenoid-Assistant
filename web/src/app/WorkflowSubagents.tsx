import { useState, type ReactNode } from "react";
import { MonoLabel } from "../kit";
import type { WorkflowStepState, WorkflowSubagentResult } from "./api";

const COLUMN = { display: "flex", flexDirection: "column", gap: "var(--sp-4)" } as const;

const CONTROL = {
  font: "var(--text-mono-control)",
  letterSpacing: "var(--tracking-control)",
  textTransform: "uppercase",
} as const;

const TEXT = {
  margin: 0,
  font: "var(--text-body-sm)",
  color: "var(--text-2)",
  textWrap: "pretty",
  overflowWrap: "anywhere",
  maxWidth: "var(--measure)",
} as const;

/* The trace tree's own marks, so a row here and its line in the tree above
   read as the same thing. */
const MARK: Record<WorkflowStepState, { glyph: string; color: string }> = {
  ok: { glyph: "·", color: "var(--text-4)" },
  running: { glyph: "▸", color: "var(--signal-green)" },
  failed: { glyph: "×", color: "var(--signal-rust)" },
  waiting: { glyph: "▪", color: "var(--signal-amber)" },
  skipped: { glyph: "–", color: "var(--text-4)" },
};

/** Rows of one skill drawn before "Show all": enough to read, short enough to scan. */
const SHOWN = 10;

/** Failed first, then anything unfinished, then answers that gave a reason, then the rest. */
function rank(run: WorkflowSubagentResult): number {
  if (run.mark === "failed") return 0;
  if (run.mark !== "ok") return 1;
  return run.reason ? 2 : 3;
}

/**
 * Whether the answer says more than the row already does.
 *
 * A row prints the outcome and the reason in full, so an answer that is only
 * those two has nothing behind a "Read its answer". A digest does.
 */
function hasMore(output: unknown): boolean {
  if (output == null || output === "") return false;
  if (typeof output !== "object" || Array.isArray(output)) return true;
  return Object.entries(output).some(([key, value]) => key !== "outcome" && key !== "reason" && value != null && value !== "");
}

/** "saved 3 · rejected 2 · failed 1": how one skill's subagents ended, counted. */
function tally(runs: readonly WorkflowSubagentResult[]): string {
  const counts = new Map<string, number>();
  for (const run of runs) {
    const word = run.outcome ?? run.state;
    counts.set(word, (counts.get(word) ?? 0) + 1);
  }
  return [...counts].map(([word, n]) => `${word} ${n}`).join(" · ");
}

function Toggle({ open, onClick, children }: { open: boolean; onClick: () => void; children: ReactNode }) {
  return (
    <button
      type="button"
      onClick={onClick}
      style={{ all: "unset", cursor: "pointer", display: "flex", alignItems: "center", gap: "var(--sp-3)", alignSelf: "flex-start", ...CONTROL, color: "var(--text-3)" }}
    >
      <span style={{ font: "var(--text-mono)" }}>{open ? "▾" : "▸"}</span>
      {children}
    </button>
  );
}

/** "action_items" and "actionItems" both read as "action items" under a mono label. */
const labelOf = (key: string) => key.replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/[_-]+/g, " ").toLowerCase();

/**
 * An answer, drawn to be read: text as text, a list as a list, an object as
 * labelled fields. Past a few levels it is printed as it was stored, since
 * nothing written for a person nests that deep.
 */
export function AnswerValue({ value, depth = 0 }: { value: unknown; depth?: number }) {
  if (value == null || value === "") return <span style={{ ...TEXT, color: "var(--text-4)" }}>none</span>;
  if (typeof value === "string") return <p style={{ ...TEXT, whiteSpace: "pre-wrap" }}>{value}</p>;
  if (typeof value !== "object") return <span style={TEXT}>{String(value)}</span>;
  if (depth >= 4) {
    return (
      <pre style={{ margin: 0, minWidth: 0, overflow: "auto", font: "var(--text-mono)", color: "var(--text-2)", lineHeight: 1.6 }}>
        {JSON.stringify(value, null, 2)}
      </pre>
    );
  }
  if (Array.isArray(value)) {
    if (value.length === 0) return <span style={{ ...TEXT, color: "var(--text-4)" }}>none</span>;
    return (
      <div style={{ display: "flex", flexDirection: "column", gap: "var(--sp-3)", minWidth: 0 }}>
        {value.map((item, i) => (
          <div key={i} style={{ display: "flex", gap: "var(--sp-4)", alignItems: "baseline", minWidth: 0 }}>
            <span style={{ font: "var(--text-mono)", color: "var(--accent)" }}>·</span>
            <div style={{ minWidth: 0, flex: 1 }}>
              <AnswerValue value={item} depth={depth + 1} />
            </div>
          </div>
        ))}
      </div>
    );
  }
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: "var(--sp-4)", minWidth: 0 }}>
      {Object.entries(value).map(([key, field]) => (
        <div key={key} style={{ display: "flex", flexDirection: "column", gap: 3, minWidth: 0 }}>
          <MonoLabel>{labelOf(key)}</MonoLabel>
          <AnswerValue value={field} depth={depth + 1} />
        </div>
      ))}
    </div>
  );
}

function Row({ run, openAnswer }: { run: WorkflowSubagentResult; openAnswer: boolean }) {
  const [open, setOpen] = useState(openAnswer);
  const mark = MARK[run.mark];
  const more = hasMore(run.output);
  return (
    <div style={{ display: "flex", gap: "var(--sp-4)", alignItems: "baseline", padding: "var(--sp-4) 0", borderTop: "var(--border)", minWidth: 0 }}>
      <span style={{ width: 10, flexShrink: 0, font: "var(--text-mono)", color: mark.color }}>{mark.glyph}</span>
      <div style={{ display: "flex", flexDirection: "column", gap: "var(--sp-2)", minWidth: 0, flex: 1 }}>
        <div style={{ display: "flex", gap: "var(--sp-4)", alignItems: "baseline", flexWrap: "wrap", font: "var(--text-mono)" }}>
          <span style={{ color: run.mark === "failed" ? "var(--danger-text)" : "var(--text-1)", overflowWrap: "anywhere" }}>{run.key}</span>
          <span style={{ color: "var(--text-3)" }}>{run.outcome ?? run.state}</span>
          {/* Only said when it adds something: "done" beside an outcome is noise. */}
          {run.outcome && run.state !== "done" ? <span style={{ color: "var(--text-4)" }}>{run.state}</span> : null}
          {run.items > 1 ? <span style={{ color: "var(--text-4)" }}>{run.items} items</span> : null}
          {run.attempts > 1 ? <span style={{ color: "var(--text-4)" }}>{run.attempts} attempts</span> : null}
        </div>
        {run.reason ? <p style={TEXT}>{run.reason}</p> : null}
        {run.error ? (
          <p style={{ ...TEXT, font: "var(--text-mono)", color: run.mark === "failed" ? "var(--danger-text)" : "var(--signal-amber)" }}>{run.error}</p>
        ) : null}
        {more ? (
          <>
            <Toggle open={open} onClick={() => setOpen(!open)}>
              {open ? "Its answer" : "Read its answer"}
            </Toggle>
            {open ? (
              <div
                style={{
                  minWidth: 0,
                  padding: "var(--sp-6)",
                  borderRadius: "var(--radius-card)",
                  background: "var(--surface-raised)",
                  border: "var(--border)",
                }}
              >
                <AnswerValue value={run.output} />
              </div>
            ) : null}
          </>
        ) : null}
      </div>
    </div>
  );
}

function Group({ skill, runs }: { skill: string; runs: readonly WorkflowSubagentResult[] }) {
  const [all, setAll] = useState(false);
  // Sorting is stable, so within a rank they stay in the order they were queued.
  const sorted = [...runs].sort((a, b) => rank(a) - rank(b));
  const shown = all ? sorted : sorted.slice(0, SHOWN);
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: "var(--sp-3)", minWidth: 0 }}>
      <div style={{ display: "flex", gap: "var(--sp-5)", alignItems: "baseline", flexWrap: "wrap", font: "var(--text-mono)" }}>
        <span style={{ color: "var(--text-1)" }}>{skill}</span>
        <span style={{ color: "var(--text-3)" }}>{tally(runs)}</span>
        {runs.some((run) => run.private) ? <span style={{ color: "var(--text-4)" }}>private source · not traced</span> : null}
      </div>
      <div style={{ display: "flex", flexDirection: "column", minWidth: 0 }}>
        {shown.map((run) => (
          // A skill with one subagent is a reducer more often than not, and its
          // answer is the thing to read, so it arrives open.
          <Row key={run.id} run={run} openAnswer={runs.length === 1} />
        ))}
      </div>
      {sorted.length > SHOWN ? (
        <Toggle open={all} onClick={() => setAll(!all)}>
          {all ? `Show the first ${SHOWN}` : `Show all ${sorted.length}`}
        </Toggle>
      ) : null}
    </div>
  );
}

/**
 * Each subagent of a run and what it came back with, under its skill.
 *
 * The trace folds subagents that ended alike into one counted line, which is
 * right for a thousand of them and useless for finding out why three were
 * rejected. This is the other reading: one row apiece, the ones that failed
 * or gave a reason first, and the full answer a click away for the ones that
 * wrote something to be read.
 */
export function SubagentResults({ subagents }: { subagents: readonly WorkflowSubagentResult[] }) {
  if (subagents.length === 0) return null;
  const bySkill = new Map<string, WorkflowSubagentResult[]>();
  for (const run of subagents) bySkill.set(run.skill, [...(bySkill.get(run.skill) ?? []), run]);
  return (
    <div style={{ ...COLUMN, minWidth: 0, maxWidth: 720 }}>
      <MonoLabel>What each subagent came back with</MonoLabel>
      <div style={{ display: "flex", flexDirection: "column", gap: "var(--sp-7)", minWidth: 0 }}>
        {[...bySkill].map(([skill, runs]) => (
          <Group key={skill} skill={skill} runs={runs} />
        ))}
      </div>
    </div>
  );
}

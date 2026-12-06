import { useState } from "react";
import { Button, MonoLabel } from "../kit";
import { cancelWorkflowLater, runWorkflowLater } from "./api";
import type { WorkflowDetailPayload } from "./api";

/**
 * Running a workflow once at a later time, from the surface's point of view.
 *
 * Beside the trigger rather than part of it: a run asked for later opens no
 * run now, so it has nothing to say about which run started, and its refusal
 * belongs to the time that was typed and not to the Run button.
 */
export interface WorkflowLater {
  pending: boolean;
  /** What the server said when it refused. Null while nothing is wrong. */
  error: string | null;
  /** Ask for one run at `at`, an ISO time. Answers true once it is waiting. */
  onSchedule: (at: string, args: Record<string, string>) => Promise<boolean>;
  /** Call off one that has not started. */
  onCancel: (id: string) => void;
  /** Drop the last refusal, so opening the form again starts clean. */
  onClear: () => void;
}

/**
 * The state behind `WorkflowLater` for one workflow, and the re-read that
 * follows each change: the waiting runs are part of the workflow's payload,
 * so the list on screen is whatever the server says next.
 */
export function useRunLater(slug: string | null, reread: () => void): WorkflowLater {
  const [pending, setPending] = useState(false);
  // Scoped to the workflow it was said about: the phone keeps this screen
  // mounted while one sheet closes and another opens.
  const [refused, setRefused] = useState<{ slug: string; message: string } | null>(null);

  const send = async (act: (slug: string) => Promise<unknown>): Promise<boolean> => {
    if (!slug) return false;
    setPending(true);
    setRefused(null);
    try {
      await act(slug);
      return true;
    } catch (error) {
      setRefused({ slug, message: error instanceof Error ? error.message : String(error) });
      return false;
    } finally {
      setPending(false);
      reread();
    }
  };

  return {
    pending,
    error: refused && refused.slug === slug ? refused.message : null,
    onSchedule: (at, args) => send((to) => runWorkflowLater(to, at, args)),
    onCancel: (id) => void send((to) => cancelWorkflowLater(to, id)),
    onClear: () => setRefused(null),
  };
}

/**
 * What a `datetime-local` control holds, as an ISO time in UTC. The control
 * gives a wall clock with no zone on it, and the browser reads that as its own
 * local time. Null for anything that is not a time.
 */
export function localToIso(value: string): string | null {
  if (!value) return null;
  const at = new Date(value);
  return Number.isNaN(at.getTime()) ? null : at.toISOString();
}

const runsAt = (iso: string) => new Date(iso).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });

/**
 * The one-off runs still waiting for their time, each with a way to call it
 * off. Draws nothing when there are none and nothing went wrong.
 */
export function OneOffRuns({
  runs,
  later,
  error,
  touch = false,
}: {
  runs: WorkflowDetailPayload["oneOffRuns"];
  /** Absent where nothing can be changed: the lines are drawn without Cancel. */
  later?: WorkflowLater;
  /** A refusal to show here. The form shows its own while it is open. */
  error: string | null;
  touch?: boolean;
}) {
  if (!runs.length && !error) return null;
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: "var(--sp-3)" }}>
      {runs.length ? <MonoLabel>Scheduled once</MonoLabel> : null}
      {runs.map((run) => (
        <div
          key={run.id}
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: touch ? "space-between" : "flex-start",
            gap: "var(--sp-4)",
            font: touch ? "var(--text-phone-body)" : "var(--text-body)",
            color: "var(--text-2)",
          }}
        >
          <span>Runs once at {runsAt(run.runAt)}</span>
          {later ? (
            <Button variant="bare" size="sm" disabled={later.pending} onClick={() => later.onCancel(run.id)}>
              Cancel
            </Button>
          ) : null}
        </div>
      ))}
      {error ? (
        <p role="alert" style={{ margin: 0, font: "var(--text-body-sm)", color: "var(--danger-text)", textWrap: "pretty" }}>
          {error}
        </p>
      ) : null}
    </div>
  );
}

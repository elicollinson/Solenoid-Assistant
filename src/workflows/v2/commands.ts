// The server's side of a workflow run: commands, not work.
//
// The worker is the only process that opens a session. The server changes
// rows (a cancel, a continue, an answer) and the worker's queue acts on them
// at its next tick, stopping anything it has in flight for a run that was
// moved on. One runtime per database handle, built on first use.
import type { Db } from "../../db";
import { createWorkflowRuntime, type WorkflowRuntime } from "./runtime";

const runtimes = new WeakMap<Db, Promise<WorkflowRuntime>>();

/** The runtime this process gives workflow commands through. */
export function workflowCommands(db: Db): Promise<WorkflowRuntime> {
  let runtime = runtimes.get(db);
  if (!runtime) {
    runtime = createWorkflowRuntime(db, { execute: false });
    runtimes.set(db, runtime);
  }
  return runtime;
}

/** Use `runtime` for this handle's commands. The worker passes its own, so a command it gives itself also stops what it has in flight. */
export function useWorkflowRuntime(db: Db, runtime: WorkflowRuntime): void {
  runtimes.set(db, Promise.resolve(runtime));
}

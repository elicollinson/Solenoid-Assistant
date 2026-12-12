// A record of what screening withheld, stopped, or could not judge.
//
// `recordScreening` wraps a screener. The verdict passes through untouched:
// this only writes a row beside it, and a row that cannot be written is a
// warning in the log, never a reason for the screen to answer differently.
// The one exception is text a person has read on the Screening page and
// released: that exact text is allowed without asking the screener.
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import type { Screener } from "@elicollinson/solenoid-engine";
import { log, logContext } from "../core/logger";
import { and, eq } from "drizzle-orm";
import { ulid, type Db } from "../db";
import * as s from "../db/schema";
import type { ScreeningOutcome } from "../db/schema";

/** The most of a screened text that is kept. The rest is counted, not stored. */
export const MAX_SCREENED_CHARS = 100_000;
const MAX_ARGS_CHARS = 4_000;

/** The tool call a run is in the middle of, so a screen of its output can say which. */
interface ToolScope {
  last?: {
    tool: string;
    args: unknown;
  };
}
const toolScope = new AsyncLocalStorage<ToolScope>();

/** Run `fn` as one agent run, inside which tool calls are noted for the record. */
export function withScreeningScope<T>(fn: () => T): T {
  return toolScope.run({}, fn);
}

/**
 * Note the tool call that is starting. Its output is screened after it
 * returns, by which time the call itself is out of scope, so the run's scope
 * keeps the last one. Two calls made at once in one run can be told apart
 * only by the text; the record says which tool it most likely was.
 */
export function noteToolCall(tool: string, args: unknown): void {
  const scope = toolScope.getStore();
  if (scope) scope.last = {
    tool,
    args
  };
}
const OUTCOME: Record<string, ScreeningOutcome | undefined> = {
  quarantine: "quarantined",
  block: "blocked",
  observe: "observed"
};
function cutArgs(args: unknown): unknown {
  if (args === undefined) return null;
  const text = JSON.stringify(args) ?? "null";
  return text.length <= MAX_ARGS_CHARS ? args : `${text.slice(0, MAX_ARGS_CHARS)}…`;
}

/** A screener that answers as `screen` does and writes down every answer that is not "allow". */
export function recordScreening(screen: Screener, db: () => Db, now: () => Date = () => new Date()): Screener {
  const write = async (input: Parameters<Screener>[0], row: Pick<typeof s.screeningEvents.$inferInsert, "outcome" | "label" | "score" | "filters" | "provider" | "error">) => {
    try {
      const text = typeof input.content === "string" ? input.content : input.content.join("\n\n");
      const context = logContext();
      const call = toolScope.getStore()?.last;
      const at = now();
      await db().insert(s.screeningEvents).values({
        id: ulid(at.getTime()),
        at,
        boundary: input.boundary ?? null,
        origin: input.origin ?? null,
        content: text.slice(0, MAX_SCREENED_CHARS),
        contentChars: text.length,
        contentHash: createHash("sha256").update(text).digest("hex"),
        // Only a tool's output is a tool's: an input screened mid-run is not the last call's.
        tool: input.boundary === "tool_output" ? call?.tool ?? null : null,
        toolArgs: input.boundary === "tool_output" && call ? cutArgs(call.args) : null,
        service: context.service ?? null,
        component: context.component ?? null,
        runId: context.run_id ?? null,
        workflow: context.workflow ?? null,
        sessionId: context.session_id ?? null,
        ...row
      });
    // write is awaited by the caller
    } catch (error) {
      log.warn("Could not record a screening event", {
        error: error instanceof Error ? error.message : String(error)
      });
    }
  };

  /** Whether a person has read exactly this text and released it. */
  const released = async (input: Parameters<Screener>[0]): Promise<boolean> => {
    try {
      const text = typeof input.content === "string" ? input.content : input.content.join("\n\n");
      const hash = createHash("sha256").update(text).digest("hex");
      return Boolean((await db().select({
        id: s.screeningEvents.id
      }).from(s.screeningEvents).where(and(eq(s.screeningEvents.contentHash, hash), eq(s.screeningEvents.resolution, "released"))).limit(1))[0]);
    } catch {
      // The record could not be read. Screen it as usual.
      return false;
    }
  };
  return async input => {
    // Text a person released is not asked about again: the screener would give the same answer.
    if (await released(input)) {
      return {
        decision: "allow",
        boundary: input.boundary ?? "input",
        origin: input.origin ?? "external",
        authoredCharsRedacted: 0
      };
    }
    let result: Awaited<ReturnType<Screener>>;
    try {
      result = await screen(input);
    } catch (error) {
      await write(input, {
        outcome: "error",
        error: (error instanceof Error ? error.message : String(error)).slice(0, 2_000)
      });
      throw error;
    }
    const outcome = OUTCOME[result.decision];
    if (outcome) {
      const score = result.assessment?.score;
      await write(input, {
        outcome,
        label: result.assessment?.label ?? null,
        score: typeof score === "number" && score >= 0 && score <= 1 ? score : null,
        filters: result.assessment?.matchedFilters?.length ? [...result.assessment.matchedFilters] : null,
        provider: result.assessment?.provider ?? null
      });
    }
    return result;
  };
}
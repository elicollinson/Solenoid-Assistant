// Memory reflection as two tool groups.
//
//   reflection   the parent's: the next groups of related memories, as a list
//   synthesis    the subagent's: save the synthesis it wrote for its group
//
// Two groups because the two agents must not hold each other's tool. The
// selection, the evidence check and the write are the code workflow's
// (../workflows/dream.ts), unchanged: a synthesis is saved only if every claim
// quotes its sources exactly, every source is covered, and no source or
// overview changed since it was read.
import { embeddingConfig } from "../knowledgeSearch/embedding";
import { z } from "zod";
import { defineTool } from "../core/tools";
import { defineToolGroup } from "../core/toolGroups";
import { DEFAULT_OKF_ROOT } from "../okf/bundle";
import {
  groupRefId,
  loadMemories,
  parseGroupRefId,
  prepareGroup,
  reflectionUpdate,
  reflectionWriteTool,
  selectGroups,
  type DreamNeighbors,
} from "../workflows/dream";
import { synthesisSchema } from "../workflows/dreamSynthesis";
import { HistoryConflict } from "../writeHistory/history";
import { createHistoryRuntime, type HistoryRuntime } from "../writeHistory/runtime";
import type { ToolGroupContext } from "./groups";

export const MEMORY_GROUP_KIND = "memory_group";

/** Stand-ins for the memory bundle and its neighbour index. For tests. */
export interface ReflectionDeps {
  root?: string;
  neighbors?: DreamNeighbors;
}

export const reflectionRuntime = (context: Pick<ToolGroupContext, "db" | "reflection">): HistoryRuntime =>
  createHistoryRuntime(context.db, context.reflection?.root ?? DEFAULT_OKF_ROOT);

export function reflectionGroup(context: ToolGroupContext) {
  const lists = context.lists;
  // A list can only be handed on inside a workflow run, which is where one is kept.
  const held = () => {
    if (!lists) throw new Error("This only works inside a workflow run");
    return lists;
  };
  return defineToolGroup({
    name: "reflection",
    title: "Memory reflection",
    summary: "The next groups of related memories worth connecting, as a list to hand to subagents. No memory text.",
    purpose:
      "A group is two to six memories the embedding index places near each other. Groups whose overview is already current, or whose memories name different entities, are passed over and counted. Each fetch starts where the last one stopped, so repeated runs work through the whole bundle.",
    guidance: "Fetch once and hand the list on exactly as it is returned. You are never shown a memory.",
    shape: { singular: "memory group", spine: [] },
    tools: [
      defineTool({
        name: "reflection_fetch_groups",
        kind: "read",
        description:
          "Fetch the next groups of related memories as a list reference to hand to subagents_queue: at most five. Answers with the list and how many candidates were passed over, and why.",
        schema: z.strictObject({}),
        execute: async (_input, toolContext) => {
          const runtime = reflectionRuntime(context);
          const selected = await selectGroups(runtime, context.reflection?.neighbors ?? runtime.neighbors, toolContext?.signal);
          const list = await held().create({
            items: selected.groups.map((group) => ({
              key: group.targetId,
              ref: { kind: MEMORY_GROUP_KIND, id: groupRefId(group.ids), version: group.evidenceKey },
            })),
            private: true,
            ...(context.runId ? { rootId: context.runId } : {}),
          });
          return {
            list,
            ...(selected.unavailable ? { note: indexNote() } : {}),
            memoriesConsidered: selected.seeds,
            passedOver: {
              overviewAlreadyCurrent: selected.unchanged,
              identityUncertain: selected.uncertain,
              indexNotReady: selected.unavailable,
              tooLargeToSynthesize: selected.oversized,
            },
          };
        },
      }),
    ],
  });
}

/** Why memories were passed over for want of the index, so the account does not promise what will not happen. */
function indexNote(): string {
  return embeddingConfig().enabled
    ? "Some memories are not in the search index yet. It is built in the background; a later run reaches them."
    : "Memory embeddings are turned off (OKF_EMBEDDINGS_ENABLED), so related memories cannot be found. Running again changes nothing until they are turned on; say so in your account.";
}

/** The update a subagent's synthesis of its group becomes, checked against the memories as they are now. */
async function checked(context: ToolGroupContext, group: string, synthesis: z.infer<typeof synthesisSchema>) {
  const ids = parseGroupRefId(group);
  if (!ids) throw new Error("That is not a memory group id. Pass the group id exactly as you were given it.");
  if (synthesis.identity !== "same") throw new HistoryConflict("Uncertain identity: keep these accounts separate");
  const runtime = reflectionRuntime(context);
  // Read as they are now: another subagent's save may have added a link to a shared source.
  const prepared = prepareGroup(await loadMemories(runtime.root), ids);
  if (prepared.status === "unchanged") throw new HistoryConflict("The overview for this group is already current");
  if (prepared.status !== "ready") throw new HistoryConflict("These memories can no longer be synthesized together; keep them separate");
  return { runtime, update: reflectionUpdate(prepared.group, synthesis, runtime.history.now()) };
}

export function synthesisGroup(context: ToolGroupContext) {
  return defineToolGroup({
    name: "synthesis",
    title: "Memory synthesis",
    summary: "Save the cited synthesis you wrote for the group of memories you were given.",
    purpose:
      "A synthesis becomes an overview memory that links to its source accounts, and each source gains a link back. The sources themselves are never rewritten or removed.",
    guidance:
      "Save only when the accounts concern the same entity. The save checks every quote against the sources and refuses anything unsupported; a refusal names what to fix. If it says a source changed, try once more.",
    shape: { singular: "synthesis", spine: [] },
    tools: [
      defineTool({
        name: "synthesis_check",
        kind: "read",
        description:
          "Check a synthesis of your memory group without saving it: every quote against its source, every source covered, identity \"same\". Answers ok, or says what is unsupported. Optional; the save makes the same check.",
        schema: z.strictObject({ group: z.string().min(1), synthesis: synthesisSchema }),
        execute: async ({ group, synthesis }) => {
          await checked(context, group, synthesis);
          return { ok: true };
        },
      }),
      defineTool({
        // An okf_ name, because the capability (okf.write) is read off the prefix.
        name: "okf_save_reflection",
        kind: "write",
        description:
          "Save your synthesis of the memory group you were given, as an overview that cites and links its source accounts. Pass the group id exactly as given. Refuses unsupported quotes, uncovered sources, and groups whose identity is not \"same\".",
        schema: z.strictObject({ group: z.string().min(1), synthesis: synthesisSchema }),
        execute: async ({ group, synthesis }) => {
          const { runtime, update } = await checked(context, group, synthesis);
          return reflectionWriteTool(runtime).execute(update);
        },
      }),
    ],
  });
}

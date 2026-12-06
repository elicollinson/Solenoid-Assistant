import { randomUUID } from "node:crypto";
import { basename, join } from "node:path";
import { z } from "zod";
import { currentToolGate } from "@elicollinson/solenoid-security";
import { defineTool } from "../core/tools";
import { parseConcept, type Concept } from "../okf/concept";
import { INDEX_FILENAME, LOG_FILENAME, normalizeConceptId } from "../okf/bundle";
import { OkfStore } from "../okf/store";
import { hash, HistoryConflict } from "../writeHistory/history";
import { snapshot } from "../writeHistory/files";
import type { HistoryRuntime } from "../writeHistory/runtime";
import { synthesisSchema, synthesizeDream, validateSynthesis, type DreamSynthesizer } from "./dreamSynthesis";

export interface NeighborResult { status: "ready" | "unavailable"; candidates: { id: string; sourceSha256: string; score: number }[] }
export type DreamNeighbors = (id: string, hash: string, limit: number) => NeighborResult | Promise<NeighborResult>;
const marker = "solenoid-synthesis-v1";
const evidenceBody = (body: string) => body.replace(/\n\n<!-- solenoid-overview-link -->\n[\s\S]*?<!-- \/solenoid-overview-link -->\n?/g, "").trim();
const sourceSchema = z.object({ id: z.string(), sha256: z.string(), title: z.string(), body: z.string() });
const updateSchema = z.object({ preparedAt: z.number(), targetId: z.string(), targetHash: z.string().nullable(),
  title: z.string(), evidenceKey: z.string(), sources: z.array(sourceSchema).min(2).max(6), synthesis: synthesisSchema });
type DreamUpdate = z.infer<typeof updateSchema>;
const label = (text: string) => text.replace(/[\[\]<>\r\n]/g, " ");
function overview(update: DreamUpdate): string {
  return `# ${label(update.title)}\n\nSynthesis of source accounts; not independently verified.\n\n` +
    update.synthesis.claims.map(claim => `## ${claim.kind === "difference" ? "Differing accounts" : claim.kind === "connection" ? "Related observations" : "From the accounts"}\n\n${claim.text}\n\n` +
      claim.evidence.map(e => `[${label(update.sources.find(s => s.id === e.sourceId)!.title)}](/${e.sourceId}.md):\n` + e.quote.split("\n").map(line => `> ${line}`).join("\n")).join("\n\n")).join("\n\n") +
    `\n\n## Original accounts\n\n${update.sources.map(s => `- [${label(s.title)}](/${s.id}.md)`).join("\n")}\n`;
}

/** A deterministic workflow write. Existing workflow permission/deferred-write
 * mechanisms govern it; it is not added to the agent's tool groups. */
export function reflectionWriteTool(runtime: HistoryRuntime) {
  return defineTool({ name: "okf_apply_reflection", kind: "write", description: "Save a cited memory synthesis and links while retaining all original accounts.",
    schema: updateSchema, execute: async update => {
      validateSynthesis(update.synthesis, update.sources);
      if (update.synthesis.identity !== "same") throw new HistoryConflict("Uncertain identity: keep these accounts separate");
      const targetId = normalizeConceptId(update.targetId);
      return runtime.files.mutate(runtime.root, "memory-reflection", "okf_apply_reflection", async root => {
        for (const source of update.sources) {
          const file = Bun.file(join(root, `${normalizeConceptId(source.id)}.md`));
          if (!(await file.exists()) || hash(await file.text()) !== source.sha256) throw new HistoryConflict("Source changed during reflection; retry on current memories");
        }
        const file = Bun.file(join(root, `${targetId}.md`));
        if ((await file.exists() ? hash(await file.text()) : null) !== update.targetHash) throw new HistoryConflict("Overview changed during reflection");
        const store = new OkfStore({ root, actor: "memory-reflection", now: () => new Date(update.preparedAt) }, true);
        const body = overview(update);
        const sources = update.sources.map(s => ({ resource: `/${s.id}.md`, id: s.sha256, title: s.title }));
        const extra = { overview_kind: marker, overview_body_sha: hash(body.trim() + "\n"), evidence_key: update.evidenceKey,
          derivation: { kind: "cited-synthesis", source_versions: update.sources.map(s => ({ id: s.id, sha256: s.sha256 })) } };
        if (update.targetHash === null) await store.create({ id: targetId, type: "Memory", title: update.title, body, sources, extra });
        else await store.patch({ id: targetId, title: update.title, sources, bodyOps: [{ op: "replaceAll", content: body }], extra });
        for (const source of update.sources) {
          const current = await store.read(source.id), body = current.body ?? "";
          if (!body.includes(`](/${targetId}.md)`)) await store.patch({ id: source.id, bodyOps: [{ op: "replaceAll", content:
            `${body.trim()}\n\n<!-- solenoid-overview-link -->\n## Related overview\n\n[${label(update.title)}](/${targetId}.md)\n<!-- /solenoid-overview-link -->\n` }] });
        }
        return { id: targetId, title: update.title, sourceIds: update.sources.map(s => s.id) };
      });
    } });
}

type Memories = Map<string, { sha: string; concept: Concept }>;
type Source = z.infer<typeof sourceSchema>;

/** A set of related memories ready to be synthesized: what the model reads, and what the write is checked against. */
export interface PreparedGroup {
  ids: string[];
  sources: Source[];
  evidenceKey: string;
  targetId: string;
  targetHash: string | null;
  title: string;
}

/** Every concept in the bundle, parsed, with the hash of its bytes. */
export async function loadMemories(root: string): Promise<Memories> {
  const memories: Memories = new Map();
  for (const [path, text] of await snapshot(root)) {
    if ([INDEX_FILENAME, LOG_FILENAME].includes(basename(path))) continue;
    const id = path.slice(0, -3);
    memories.set(id, { sha: hash(text), concept: parseConcept(id, text) });
  }
  return memories;
}

const isEligible = (memory: { concept: Concept }) =>
  !memory.concept.frontmatter.overview_kind && memory.concept.frontmatter.status !== "deprecated";

/** A group travels as a reference whose id is its memory ids. */
export const groupRefId = (ids: readonly string[]): string => Buffer.from(JSON.stringify([...ids].sort())).toString("base64url");
export function parseGroupRefId(id: string): string[] | undefined {
  try {
    const ids = z.array(z.string().min(1)).min(2).max(6).parse(JSON.parse(Buffer.from(id, "base64url").toString("utf8")));
    return ids;
  } catch {
    return undefined;
  }
}

/**
 * Whether these memories can be synthesized as they stand now, and what with.
 * `missing`: one is gone or no longer eligible. `uncertain`: they name
 * different entities, or their overview was edited by hand. `unchanged`: the
 * overview already reflects exactly this evidence.
 */
export function prepareGroup(
  memories: Memories,
  wanted: readonly string[],
): { status: "ready"; group: PreparedGroup } | { status: "missing" | "uncertain" | "unchanged" } {
  const ids = [...new Set(wanted)].sort();
  if (ids.length < 2 || ids.some(id => !memories.has(id) || !isEligible(memories.get(id)!))) return { status: "missing" };
  const identities = new Set(ids.map(id => memories.get(id)!.concept.frontmatter.entity_id).filter(v => typeof v === "string"));
  if (identities.size > 1) return { status: "uncertain" };
  const sources = ids.map(id => { const { sha, concept } = memories.get(id)!;
    return { id, sha256: sha, title: String(concept.frontmatter.title ?? id), body: evidenceBody(concept.body) }; });
  const evidenceKey = hash(JSON.stringify(sources.map(s => [s.id, s.title, s.body, memories.get(s.id)!.concept.frontmatter.sources])));
  const targetId = `overviews/related-${hash(JSON.stringify(ids)).slice(0, 16)}`, target = memories.get(targetId);
  if (target) {
    const current = target.concept;
    if (current.frontmatter.evidence_key === evidenceKey) return { status: "unchanged" };
    if (current.frontmatter.overview_kind !== marker || current.frontmatter.overview_body_sha !== hash(current.body)) return { status: "uncertain" };
  }
  return { status: "ready", group: { ids, sources, evidenceKey, targetId, targetHash: target?.sha ?? null, title: `${sources[0]!.title} — related memories` } };
}

/** The most text one synthesis is given, with room left for the group id that travels with it. */
export const MAX_GROUP_CHARS = 31_000;
export const groupChars = (group: PreparedGroup): number =>
  JSON.stringify({ requestedOverview: group.title, sources: group.sources.map(({ id, title, body }) => ({ id, title, body })) }).length;

/** The update a synthesis of this group becomes. Validates the synthesis against the group's sources. */
export function reflectionUpdate(group: PreparedGroup, synthesis: unknown, preparedAt: number): DreamUpdate {
  return updateSchema.parse({ preparedAt, targetId: group.targetId, targetHash: group.targetHash, title: group.title,
    evidenceKey: group.evidenceKey, sources: group.sources, synthesis: validateSynthesis(synthesis, group.sources) });
}

/**
 * The next groups worth synthesizing: up to `max`, found from twelve seeds
 * starting where the last pass stopped. Moves that mark on, so the next pass
 * starts after these seeds whatever becomes of the groups.
 */
export async function selectGroups(runtime: HistoryRuntime, neighbors: DreamNeighbors = runtime.neighbors, signal?: AbortSignal, max = 5) {
  const memories = await loadMemories(runtime.root);
  const eligible = [...memories].filter(([, m]) => isEligible(m)).map(([id]) => id).sort();
  const eligibleIds = new Set(eligible);
  const db = runtime.history.db.$client;
  const checkpoint = db.query("SELECT cursor FROM dream_checkpoints WHERE root=?").get(runtime.root) as { cursor: number } | null;
  const offset = (checkpoint?.cursor ?? 0) % Math.max(1, eligible.length);
  const seeds = [...eligible.slice(offset), ...eligible.slice(0, offset)].slice(0, 12);
  // A memory goes to one group a run. Groups that share members become
  // overviews that repeat each other, all about the same subject.
  const seen = new Set<string>(), taken = new Set<string>(), groups: PreparedGroup[] = [];
  let unavailable = 0, uncertain = 0, unchanged = 0, oversized = 0;
  for (const id of seeds) {
    signal?.throwIfAborted();
    if (groups.length >= max) break;
    if (taken.has(id)) continue;
    const result = await neighbors(id, memories.get(id)!.sha, 12);
    if (result.status !== "ready") { unavailable++; continue; }
    const ids = [...new Set([id, ...result.candidates.filter(c => c.id !== id && eligibleIds.has(c.id) && !taken.has(c.id) &&
      memories.get(c.id)!.sha === c.sourceSha256).slice(0, 5).map(c => c.id)])].sort();
    if (ids.length < 2) continue;
    const groupKey = hash(JSON.stringify(ids));
    if (seen.has(groupKey)) continue;
    seen.add(groupKey);
    const prepared = prepareGroup(memories, ids);
    if (prepared.status === "uncertain") uncertain++;
    else if (prepared.status === "unchanged") unchanged++;
    // Too much text for one synthesis: it would fail whoever was handed it, every time.
    else if (prepared.status === "ready" && groupChars(prepared.group) > MAX_GROUP_CHARS) oversized++;
    else if (prepared.status === "ready") { groups.push(prepared.group); for (const member of ids) taken.add(member); }
  }
  db.query("INSERT INTO dream_checkpoints(root,cursor) VALUES(?,?) ON CONFLICT(root) DO UPDATE SET cursor=excluded.cursor")
    .run(runtime.root, (offset + seeds.length) % Math.max(1, eligible.length));
  return { groups, seeds: seeds.length, unavailable, uncertain, unchanged, oversized };
}

/** Existing Workflows runner owns scheduling, guidance, tracing and cancellation.
 * One shared embedding index supplies candidates; no proposal queue or new UI. */
export class DreamWorkflow {
  constructor(readonly runtime: HistoryRuntime, readonly neighbors: DreamNeighbors = runtime.neighbors, readonly synthesize: DreamSynthesizer = synthesizeDream) {}
  async run(signal?: AbortSignal) {
    const resource = `dream:${this.runtime.root}`, owner = randomUUID();
    this.runtime.history.lock(resource, owner, true);
    try { return await this.pass(signal); }
    finally { this.runtime.history.unlock(resource, owner); }
  }
  private async pass(signal?: AbortSignal) {
    const gate = currentToolGate();
    if (!gate) throw new HistoryConflict("Reflection requires the existing workflow permission context");
    const selected = await selectGroups(this.runtime, this.neighbors, signal);
    const updates: { id: string; title: string; operationId: string }[] = [];
    let { uncertain, unchanged } = selected, deferred = 0;
    for (const chosen of selected.groups) {
      signal?.throwIfAborted();
      // An earlier write in this pass added backlinks to its sources; read each group as it is now.
      const prepared = prepareGroup(await loadMemories(this.runtime.root), chosen.ids);
      if (prepared.status === "unchanged") { unchanged++; continue; }
      if (prepared.status !== "ready") { uncertain++; continue; }
      const group = prepared.group;
      let update;
      try {
        const synthesis = validateSynthesis(await this.synthesize(group.sources, group.sources[0]!.title, signal), group.sources);
        signal?.throwIfAborted();
        if (synthesis.identity !== "same") { uncertain++; continue; }
        update = reflectionUpdate(group, synthesis, this.runtime.history.now());
      } catch (e) { if (e instanceof HistoryConflict) { uncertain++; continue; } throw e; }
      const tool = reflectionWriteTool(this.runtime);
      const verdict = await gate({ tool: tool.definition.function.name, kind: "write", args: update, description: tool.definition.function.description });
      if (!verdict.allow) { deferred++; continue; }
      signal?.throwIfAborted();
      try { updates.push(await tool.execute(update) as { id: string; title: string; operationId: string }); }
      catch (e) { if (e instanceof HistoryConflict) { uncertain++; continue; } throw e; }
    }
    return { updates, seeds: selected.seeds, unavailable: selected.unavailable, uncertain, unchanged, deferred };
  }
}

import { hasPendingFileWrite, hash } from "../writeHistory/history";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { canonicalBundleRoot, INDEX_FILENAME, LOG_FILENAME } from "../okf/bundle";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import type { Db } from "../db";
import { rawAll, rawGet, rawRun, type Executable } from "../db/raw";
import { okfObjectId } from "../db/ids";
import { parseDocument } from "../okf/concept";
import { isoDate, isStale, meetsTrust, statusOf, trustTier } from "../okf/trust";
import type { SearchInput } from "../okf/store";
import { extractFields } from "../db/okf/fields";
import { provenanceOf, sourceEntries, uriFor } from "../db/okf/reindex";
import { shelfFor } from "../db/okf/classify";
import { configId, embeddingProvider, EmbeddingError, encode, formatInput, isLocal, maxInputBytes, missingSetup, normalize,
  type EmbeddingConfig, type EmbeddingProvider } from "./embedding";

type Document = { scope: string; concept_id: string; source_hash: string; approved_config: string | null;
  title: string; header: string; body: string; frontmatter: string };
type Chunk = { scope: string; concept_id: string; config_id: string; input_hash: string; input: string;
  excerpt: string; vector: Uint8Array | null; state: string; attempts: number; owner: string | null };
type Scan = { documents: Document[]; problems: string[] };
const tagsOf = (fm: Record<string, unknown>) => Array.isArray(fm.tags) ? fm.tags.map(String) : [];
export type SearchOptions = SearchInput & { group?: string; includeBody?: boolean };
export type IndexStatus = { enabled: boolean; configId: string; eligible: number; ready: number; pending: number;
  failed: number; unindexed: number; problems: number; reservedTokens: number; dailyTokens: number };

/** A file's parse, kept until its bytes change. `document: null` is a parse problem. */
type ParsedFile = { sourceHash: string; document: Document | null };

function parseFile(root: string, id: string, raw: string, sourceHash: string): Document | null {
  try {
    const { frontmatter: fm, body } = parseDocument(raw);
    if (!fm) return null;
    const title = typeof fm.title === "string" ? fm.title : id;
    const header = [title, String(fm.description ?? ""), tagsOf(fm).join(" "),
      ...extractFields(body).map(f => `${f.label}: ${f.value}`)].join("\n");
    return { scope: root, concept_id: id, source_hash: sourceHash, approved_config: null,
      title, header, body, frontmatter: JSON.stringify(fm) };
  } catch { return null; }
}

// Fail the entire scan on directory/read errors. A missing mount is not an empty
// corpus. Symlinks are never followed. Parse errors retire only that search row.
//
// The worker scans every five seconds, and Bun.YAML.parse leaks about 1 KB of
// native memory per call on Bun 1.3.6: with 235 memories that was 165 MB an hour
// and an OOM kill every 40. So a file is parsed only when its bytes change, and
// `parsed` is pruned to what the walk saw, which keeps it the size of the corpus.
function scan(root: string, parsed: Map<string, ParsedFile>): Scan {
  if (!statSync(root).isDirectory()) throw new Error("Knowledge store unavailable");
  const documents: Document[] = [], problems: string[] = [], seen = new Set<string>();
  function walk(dir: string) {
    for (const entry of readdirSync(join(root, dir), { withFileTypes: true })) {
      if (entry.name.startsWith(".")) continue;
      const rel = dir ? `${dir}/${entry.name}` : entry.name;
      if (entry.isSymbolicLink()) throw new Error("Knowledge store contains a symlink");
      if (entry.isDirectory()) { walk(rel); continue; }
      if (!entry.isFile() || !entry.name.endsWith(".md") || [INDEX_FILENAME, LOG_FILENAME].includes(entry.name)) continue;
      const raw = readFileSync(join(root, rel), "utf8");
      const id = rel.slice(0, -3), sourceHash = hash(raw);
      seen.add(id);
      let file = parsed.get(id);
      if (file?.sourceHash !== sourceHash) {
        file = { sourceHash, document: parseFile(root, id, raw, sourceHash) };
        parsed.set(id, file);
      }
      // A copy, because reconcile() writes approved_config onto what it gets.
      if (file.document) documents.push({ ...file.document });
      else problems.push(id);
    }
  }
  walk("");
  for (const id of parsed.keys()) if (!seen.has(id)) parsed.delete(id);
  return { documents, problems };
}

// Hard splitting preserves every codepoint, including CJK and long unbroken
// strings. Byte ceilings are conservative; autoTruncate=false is the final guard.
function splitBytes(text: string, max: number): string[] {
  const chunks: string[] = [];
  let part = "", size = 0;
  for (const char of text) {
    const bytes = Buffer.byteLength(char);
    if (size + bytes > max) { chunks.push(part); part = ""; size = 0; }
    part += char; size += bytes;
  }
  if (part) chunks.push(part);
  return chunks;
}
export function chunksFor(doc: Pick<Document, "title" | "header" | "body">, config: EmbeddingConfig) {
  const ceiling = config.model === "gemini-embedding-001" ? 1600 : 5000;
  const context = splitBytes(doc.title, 300)[0] ?? "";
  // Header facts are also in the original body, but the header gives short
  // memories a useful representation. No generated timestamp is embedded.
  const sections = [doc.header, ...doc.body.split(/\n(?=#{1,6} )/)];
  const unique = new Map<string, { inputHash: string; input: string; excerpt: string }>();
  for (const section of sections) for (const excerpt of splitBytes(section, ceiling - 400)) {
    if (!excerpt.trim()) continue;
    const input = `${context}\n${excerpt}`;
    const inputHash = hash(input);
    unique.set(inputHash, { inputHash, input, excerpt });
  }
  return [...unique.values()];
}

export class KnowledgeIndex {
  readonly root: string;
  readonly configId: string;
  private readonly provider: EmbeddingProvider;
  private readonly parsed = new Map<string, ParsedFile>();
  constructor(private readonly dbFactory: () => Db, root: string, readonly config: EmbeddingConfig,
    provider?: EmbeddingProvider, private readonly now: () => number = Date.now) {
    this.root = canonicalBundleRoot(root);
    this.configId = configId(config);
    this.provider = provider ?? embeddingProvider(config);
  }
  private documents(db: Executable = this.dbFactory()) { return rawAll<Document>(db, "SELECT * FROM okf_search_documents WHERE scope=?", [this.root]); }
  private key(id: string) { return `okf-search:${hash(this.root)}:${id}`; }
  private today() { return isoDate(new Date(this.now())); }

  private writeInProgress() {
    return hasPendingFileWrite(this.dbFactory(), this.root);
  }

  /** Establish the pre-write inventory so recovery can distinguish a new file
   * from an existing corpus even if the process dies before the post-write hook. */
  async prepareWrite() {
    if (existsSync(this.root)) await this.reconcile();
    else await rawRun(this.dbFactory(), "INSERT INTO okf_search_scopes(scope,initialized_at) VALUES (?,?) ON CONFLICT DO NOTHING", [this.root, new Date(this.now())]);
  }

  /** A serialized transaction/scan keeps concurrent server and worker passes ordered.
   * Initial discovery does not opt old memories into a paid backfill. */
  async reconcile(options: { enroll?: "all" | string[]; retryFailed?: boolean } = {}): Promise<IndexStatus> {
    if (await this.writeInProgress()) return this.status();
    let problems = 0;
    const db = this.dbFactory();
    await db.transaction(async (tx) => {
      // One pass per bundle at a time, as BEGIN IMMEDIATE gave on SQLite; released at commit or rollback.
      await rawRun(tx, "SELECT pg_advisory_xact_lock(hashtextextended(?, 0))", [`okf-search:${this.root}`]);
      const scanned = scan(this.root, this.parsed); // throwing rolls back, including absence handling
      problems = scanned.problems.length;
      const initialized = (await rawAll(tx, "SELECT 1 FROM okf_search_scopes WHERE scope=?", [this.root])).length > 0;
      const previous = new Map((await this.documents(tx)).map(d => [d.concept_id, d]));
      const seen = new Set(scanned.documents.map(d => d.concept_id));
      for (const doc of scanned.documents) {
        const old = previous.get(doc.concept_id);
        // Enrolment guards a paid backfill and text leaving for a cloud provider. A local model is neither.
        const explicit = (isLocal(this.config) && this.config.enabled) || options.enroll === "all" || options.enroll?.includes(doc.concept_id);
        const changed = old && old.source_hash !== doc.source_hash;
        doc.approved_config = explicit || (!old && initialized) || changed ? this.configId : old?.approved_config ?? null;
        const fm = JSON.parse(doc.frontmatter) as Record<string, unknown>;
        if (statusOf(fm) === "deprecated") doc.approved_config = null;
        if (!old || old.source_hash !== doc.source_hash || old.approved_config !== doc.approved_config) {
          await rawRun(tx, `INSERT INTO okf_search_documents(scope,concept_id,source_hash,approved_config,title,header,body,frontmatter)
            VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(scope,concept_id)
            DO UPDATE SET source_hash=excluded.source_hash,approved_config=excluded.approved_config,
            title=excluded.title,header=excluded.header,body=excluded.body,frontmatter=excluded.frontmatter`,
            [this.root, doc.concept_id, doc.source_hash, doc.approved_config, doc.title, doc.header, doc.body, doc.frontmatter]);
          await rawRun(tx, "DELETE FROM search WHERE subject_id=? AND kind='okf_search'", [this.key(doc.concept_id)]);
          await rawRun(tx, "INSERT INTO search(title,body,subject_id,kind) VALUES (?,?,?,'okf_search')",
            [doc.title, `${doc.header}\n${doc.body}`, this.key(doc.concept_id)]);
        }
        if (doc.approved_config !== this.configId) {
          // Deprecated sources and model changes cannot leave spendable jobs.
          await rawRun(tx, "DELETE FROM okf_search_chunks WHERE scope=? AND concept_id=? AND config_id=?",
            [this.root, doc.concept_id, this.configId]);
          continue;
        }
        const desired = chunksFor(doc, this.config);
        const live = new Set(desired.map(c => c.inputHash));
        for (const held of await rawAll<Chunk>(tx, "SELECT * FROM okf_search_chunks WHERE scope=? AND concept_id=? AND config_id=?", [this.root, doc.concept_id, this.configId])) {
          if (!live.has(held.input_hash)) await rawRun(tx, "DELETE FROM okf_search_chunks WHERE scope=? AND concept_id=? AND config_id=? AND input_hash=?",
            [this.root, doc.concept_id, this.configId, held.input_hash]);
        }
        for (const chunk of desired) await rawRun(tx, `INSERT INTO okf_search_chunks
          (scope,concept_id,config_id,input_hash,input,excerpt) VALUES (?,?,?,?,?,?) ON CONFLICT DO NOTHING`,
          [this.root, doc.concept_id, this.configId, chunk.inputHash, chunk.input, chunk.excerpt]);
      }
      for (const old of previous.values()) if (!seen.has(old.concept_id)) {
        await rawRun(tx, "DELETE FROM search WHERE subject_id=? AND kind='okf_search'", [this.key(old.concept_id)]);
        await rawRun(tx, "DELETE FROM okf_search_chunks WHERE scope=? AND concept_id=?", [this.root, old.concept_id]);
        await rawRun(tx, "DELETE FROM okf_search_documents WHERE scope=? AND concept_id=?", [this.root, old.concept_id]);
      }
      // Jobs queued under another model are never worked: only this configuration's are claimed.
      // Finished vectors of another model are kept, so switching back does not embed them again.
      await rawRun(tx, "DELETE FROM okf_search_chunks WHERE scope=? AND config_id<>? AND state<>'ready'", [this.root, this.configId]);
      if (options.retryFailed) await rawRun(tx, `UPDATE okf_search_chunks SET state='pending',attempts=0,next_attempt=to_timestamp(0),error=NULL
        WHERE scope=? AND config_id=? AND state='failed'`, [this.root, this.configId]);
      await rawRun(tx, "INSERT INTO okf_search_scopes(scope,initialized_at) VALUES (?,?) ON CONFLICT DO NOTHING", [this.root, new Date(this.now())]);
    });
    return this.status(problems);
  }

  async status(problems = 0): Promise<IndexStatus> {
    const docs = (await this.documents()).filter(d => statusOf(JSON.parse(d.frontmatter)) !== "deprecated");
    const states = new Map<string, string[]>();
    for (const c of await rawAll<Pick<Chunk, "concept_id" | "state">>(this.dbFactory(), "SELECT concept_id,state FROM okf_search_chunks WHERE scope=? AND config_id=?", [this.root, this.configId])) {
      states.set(c.concept_id, [...states.get(c.concept_id) ?? [], c.state]);
    }
    let ready = 0, pending = 0, failed = 0, unindexed = 0;
    for (const doc of docs) {
      const held = states.get(doc.concept_id) ?? [];
      if (doc.approved_config !== this.configId || !held.length) unindexed++;
      else if (held.includes("failed")) failed++;
      else if (held.every(s => s === "ready")) ready++;
      else pending++;
    }
    const used = (await rawGet<{ reserved_tokens: number }>(this.dbFactory(), "SELECT reserved_tokens FROM okf_embedding_usage WHERE day=?", [this.today()]))?.reserved_tokens ?? 0;
    return { enabled: this.config.enabled, configId: this.configId, eligible: docs.length, ready, pending, failed,
      unindexed, problems, reservedTokens: used, dailyTokens: this.config.dailyTokens };
  }
  async plan() {
    const indexing = await this.reconcile();
    let chunks = 0, inputBytes = 0;
    for (const doc of (await this.documents()).filter(d => this.eligible(d, {}))) {
      for (const chunk of chunksFor(doc, this.config)) {
        chunks++;
        inputBytes += Buffer.byteLength(formatInput(this.config, chunk.input, "document"));
      }
    }
    return { ...indexing, totalChunks: chunks, conservativeInputTokenCeiling: inputBytes,
      estimatedOnlineCostUpperUsd: inputBytes / 1_000_000 * (this.config.model === "gemini-embedding-2" ? 0.20 : 0.15),
      note: "Full rebuild ceiling using bytes as tokens; unchanged vectors are reused. Confirm current Cloud SKU." };
  }
  private async reserve(input: string, kind: "document" | "query") {
    // Reserve UTF-8 bytes as a conservative token ceiling. Never refund a failed
    // or timed-out call: it may already have been billed remotely.
    const tokens = Buffer.byteLength(formatInput(this.config, input, kind));
    const missing = missingSetup(this.config);
    if (missing) throw new EmbeddingError(missing);
    if (tokens > maxInputBytes(this.config)) throw new EmbeddingError("input_too_large");
    // The daily ceiling is a spending limit. A local model spends nothing.
    if (isLocal(this.config)) return;
    const day = this.today();
    const allowed = await this.dbFactory().transaction(async (tx) => {
      await rawRun(tx, "INSERT INTO okf_embedding_usage(day,reserved_tokens) VALUES (?,0) ON CONFLICT DO NOTHING", [day]);
      const rows = await rawAll<{ reserved_tokens: number }>(tx, `UPDATE okf_embedding_usage SET reserved_tokens=reserved_tokens+?
        WHERE day=? AND reserved_tokens+?<=? RETURNING reserved_tokens`, [tokens, day, tokens, this.config.dailyTokens]);
      return rows.length > 0;
    });
    if (!allowed) throw new EmbeddingError("daily_budget_exhausted");
  }

  /** One leased job per tick. No paid batch or corpus-wide fanout. */
  async processOne(): Promise<string> {
    if (await this.writeInProgress()) return "write_in_progress";
    // Even disabled installations establish a baseline. Initial existing
    // memories need explicit enrollment; subsequent writes can be recovered.
    await this.reconcile();
    if (!this.config.enabled) return "disabled";
    const missing = missingSetup(this.config);
    if (missing) return missing;
    const owner = randomUUID();
    const now = this.now();
    const db = this.dbFactory();
    const job = await db.transaction(async (tx) => {
      const candidate = (await rawAll<Chunk>(tx, `SELECT c.* FROM okf_search_chunks c JOIN okf_search_documents d
        ON d.scope=c.scope AND d.concept_id=c.concept_id AND d.approved_config=c.config_id
        WHERE c.scope=? AND c.config_id=? AND ((c.state IN ('pending','retry') AND c.next_attempt<=?)
        OR (c.state='running' AND c.lease_until<=?)) ORDER BY c.next_attempt,c.concept_id,c.input_hash LIMIT 1 FOR UPDATE OF c SKIP LOCKED`,
        [this.root, this.configId, new Date(now), new Date(now)]))[0];
      if (!candidate) return undefined;
      await rawRun(tx, `UPDATE okf_search_chunks SET state='running',owner=?,lease_until=?,attempts=attempts+1
        WHERE scope=? AND concept_id=? AND config_id=? AND input_hash=?`,
        [owner, new Date(now + 60_000), this.root, candidate.concept_id, this.configId, candidate.input_hash]);
      return candidate;
    });
    if (!job) return "idle";
    try {
      await this.reserve(job.input, "document");
      const vector = normalize(await this.provider.embed(job.input, "document"), this.config.dimensions);
      if (await this.writeInProgress()) throw new EmbeddingError("write_in_progress", true);
      // The file may have changed while awaiting Google. Reconcile before publishing.
      const doc = (await rawAll<Pick<Document, "concept_id" | "source_hash">>(db, "SELECT concept_id,source_hash FROM okf_search_documents WHERE scope=? AND concept_id=?", [this.root, job.concept_id]))[0];
      if (!doc || !this.current(doc)) await this.reconcile();
      const wrote = (await rawAll<{ 1: unknown }>(db, `UPDATE okf_search_chunks SET vector=?::vector,dim=?,state='ready',owner=NULL,lease_until=to_timestamp(0),error=NULL
        WHERE scope=? AND concept_id=? AND config_id=? AND input_hash=? AND owner=? RETURNING 1`,
        [encode(vector), vector.length, this.root, job.concept_id, this.configId, job.input_hash, owner])).length;
      return wrote ? "ready" : "superseded";
    } catch (error) {
      const safe = error instanceof EmbeddingError ? error : new EmbeddingError("index_unavailable", true);
      const budget = safe.code === "daily_budget_exhausted";
      const retry = budget || (safe.retryable && job.attempts < 4);
      const next = budget ? new Date(Date.parse(this.today()) + 86_400_000)
        : new Date(this.now() + Math.min(300_000, 1000 * 2 ** job.attempts) + Math.floor(Math.random() * 1000));
      await rawRun(db, `UPDATE okf_search_chunks SET state=?,error=?,next_attempt=?,owner=NULL,lease_until=to_timestamp(0),
        attempts=attempts-? WHERE scope=? AND concept_id=? AND config_id=? AND input_hash=? AND owner=?`,
        [retry ? "retry" : "failed", safe.code, next, budget ? 1 : 0, this.root, job.concept_id, this.configId, job.input_hash, owner]);
      return safe.code;
    }
  }

  private current(doc: Pick<Document, "concept_id" | "source_hash">) {
    try { return hash(readFileSync(join(this.root, `${doc.concept_id}.md`), "utf8")) === doc.source_hash; }
    catch { return false; }
  }
  async containsObject(objectId: string) {
    return (await this.documents()).some(doc => okfObjectId(uriFor(doc.concept_id)) === objectId && this.current(doc));
  }
  private eligible(doc: Document, opts: SearchOptions) {
    const fm = JSON.parse(doc.frontmatter) as Record<string, unknown>;
    const tags = tagsOf(fm);
    return (!opts.type || String(fm.type ?? "").toLowerCase() === opts.type.toLowerCase()) &&
      (opts.status ? statusOf(fm) === opts.status : statusOf(fm) !== "deprecated") &&
      (!opts.minTrust || meetsTrust(fm, opts.minTrust)) &&
      (!opts.staleOnly || isStale(fm, new Date(this.now()))) &&
      (!opts.tags?.length || opts.tags.some(t => tags.some(tag => tag.toLowerCase() === t.toLowerCase()))) &&
      (!opts.group || (shelfFor(tags).group ?? "Everything else") === opts.group);
  }
  async search(opts: SearchOptions = {}) {
    let indexing = await this.reconcile();
    const query = opts.query?.trim() ?? "";
    let vector: number[] | undefined;
    let reason = !this.config.enabled ? "disabled" : opts.includeBody === false ? "header_only" : "no_ready_vectors";
    if (query && this.config.enabled && opts.includeBody !== false && indexing.ready) {
      try {
        await this.reserve(query, "query");
        vector = normalize(await this.provider.embed(query, "query"), this.config.dimensions);
        reason = "";
      } catch (e) { reason = e instanceof EmbeddingError ? e.code : "provider_unavailable"; }
      indexing = await this.reconcile();
    }
    const docs = (await this.documents()).filter(d => this.eligible(d, opts));
    const needle = query.toLowerCase();
    const lexical = docs.filter(d => !query || `${uriFor(d.concept_id)}\n${d.header}${opts.includeBody === false ? "" : `\n${d.body}`}`.toLowerCase().includes(needle));
    lexical.sort((a, b) => Number(b.title.toLowerCase() === needle) - Number(a.title.toLowerCase() === needle) || a.concept_id.localeCompare(b.concept_id));
    const ranks = new Map<string, { score: number; channels: string[]; excerpt?: string; cosine?: number }>();
    const add = (id: string, rank: number, channel: string, extra = {}) => {
      const held = ranks.get(id) ?? { score: 0, channels: [] };
      held.score += 1 / (60 + rank); held.channels.push(channel); Object.assign(held, extra); ranks.set(id, held);
    };
    lexical.forEach((d, i) => add(d.concept_id, i + 1, "substring"));
    const terms = query.match(/[\p{L}\p{N}_]+/gu)?.slice(0, 32) ?? [];
    if (terms.length && opts.includeBody !== false) {
      // plainto_tsquery ANDs the terms (same semantics as the FTS5 match).
      const fts = await rawAll<{ subject_id: string }>(this.dbFactory(), `SELECT subject_id FROM search
        WHERE search_vector @@ plainto_tsquery('english', ?) AND kind='okf_search'
        ORDER BY ts_rank(search_vector, plainto_tsquery('english', ?)) DESC`, [query, query]);
      const lookup = new Map(docs.map(d => [this.key(d.concept_id), d.concept_id]));
      let rank = 0;
      for (const hit of fts) { const id = lookup.get(hit.subject_id); if (id) add(id, ++rank, "fts"); }
    }
    if (vector) {
      const scored = await this.vectorScores(vector);
      scored.slice(0, 50).forEach((hit, i) => add(hit.id, i + 1, "semantic", { cosine: 1 - hit.score, excerpt: hit.excerpt }));
    }
    const exact = (d: Document) => query && (d.title.toLowerCase() === needle || d.concept_id.toLowerCase() === needle || uriFor(d.concept_id).toLowerCase() === needle) ? 1 : 0;
    const results = docs.filter(d => ranks.has(d.concept_id) && this.current(d)).sort((a, b) =>
      exact(b) - exact(a) || ranks.get(b.concept_id)!.score - ranks.get(a.concept_id)!.score || a.concept_id.localeCompare(b.concept_id),
    ).map(doc => {
      const fm = JSON.parse(doc.frontmatter) as Record<string, unknown>;
      const ranked = ranks.get(doc.concept_id)!;
      const fields = extractFields(doc.body);
      const tags = tagsOf(fm), description = String(fm.description ?? "");
      const matchedIn = [doc.title.toLowerCase().includes(needle) ? "title" : "",
        description.toLowerCase().includes(needle) ? "blurb" : "",
        tags.some(t => t.toLowerCase().includes(needle)) ? "tag" : "",
        fields.some(f => `${f.label} ${f.value}`.toLowerCase().includes(needle)) ? "fact" : "",
        opts.includeBody !== false && doc.body.toLowerCase().includes(needle) ? "prose" : "",
        ...ranked.channels.filter(c => c !== "substring")].filter(Boolean);
      const pos = doc.body.toLowerCase().indexOf(needle);
      const snippet = opts.includeBody === false ? undefined : (ranked.excerpt ?? doc.body.slice(Math.max(0, pos - 80), Math.max(0, pos - 80) + 400)).slice(0, 400);
      return { id: okfObjectId(uriFor(doc.concept_id)), conceptId: doc.concept_id, uri: uriFor(doc.concept_id),
        title: doc.title, name: doc.title, description, blurb: description,
        type: String(fm.type ?? ""), tags,
        status: statusOf(fm), trust: trustTier(fm), stale: isStale(fm, new Date(this.now())),
        group: shelfFor(tags).group ?? "Everything else",
        sourceSha256: doc.source_hash, score: ranked.score, cosine: ranked.cosine, matchedIn,
        facts: fields.filter(f => `${f.label} ${f.value}`.toLowerCase().includes(needle)).map(f => ({ label: f.label, value: f.value, provenance: provenanceOf(sourceEntries(fm)) })),
        ...(snippet ? { snippet, excerpt: snippet } : {}) };
    });
    return { query, mode: vector ? "hybrid" : "lexical", reason: reason || undefined, indexing,
      matched: results.length, results: results.slice(0, opts.limit ?? 20) };
  }
  /** Best-distance ready chunk per document, with the excerpt of that chunk. */
  private async vectorScores(vector: number[]): Promise<{ id: string; score: number; excerpt: string }[]> {
    const rows = await rawAll<{ concept_id: string; distance: number; excerpt: string }>(this.dbFactory(),
      `SELECT DISTINCT ON (concept_id) concept_id, vector <=> ?::vector AS distance, excerpt
       FROM okf_search_chunks
       WHERE scope=? AND config_id=? AND state='ready' AND vector IS NOT NULL
       ORDER BY concept_id, vector <=> ?::vector`, [encode(vector), this.root, this.configId, encode(vector)]);
    return rows.map(r => ({ id: r.concept_id, score: r.distance, excerpt: r.excerpt }))
      .sort((a, b) => a.score - b.score || a.id.localeCompare(b.id));
  }
  /** Local candidate discovery only. No remote embedding or consolidation. */
  async neighbors(conceptId: string, expectedSourceSha256: string, limit = 20) {
    const indexing = await this.reconcile();
    const docs = (await this.documents()).filter(d => this.eligible(d, {}));
    const source = docs.find(d => d.concept_id === conceptId);
    const heldChunks = await rawAll<{ excerpt: string }>(this.dbFactory(),
      "SELECT excerpt FROM okf_search_chunks WHERE scope=? AND config_id=? AND concept_id=? AND state='ready' AND vector IS NOT NULL",
      [this.root, this.configId, conceptId]);
    if (await this.writeInProgress() || !source || source.source_hash !== expectedSourceSha256 || !heldChunks.length) {
      return { status: "unavailable" as const, indexing, candidates: [] };
    }
    // Best-distance chunk per other document, over the union of the source's chunks.
    const rows = await rawAll<{ concept_id: string; distance: number; excerpt: string }>(this.dbFactory(),
      `SELECT DISTINCT ON (c2.concept_id) c2.concept_id, min(c2.vector <=> c1.vector) AS distance, c2.excerpt
       FROM okf_search_chunks c1 JOIN okf_search_chunks c2
         ON c2.scope=c1.scope AND c2.config_id=c1.config_id AND c2.concept_id<>c1.concept_id
         AND c2.state='ready' AND c2.vector IS NOT NULL
       WHERE c1.scope=? AND c1.config_id=? AND c1.concept_id=? AND c1.state='ready' AND c1.vector IS NOT NULL
       GROUP BY c2.concept_id, c2.excerpt
       ORDER BY c2.concept_id, distance`,
      [this.root, this.configId, conceptId]);
    // Re-sort by distance ascending (DISTINCT ON + ORDER BY c2.concept_id, distance gives per-doc best).
    rows.sort((a, b) => a.distance - b.distance || a.concept_id.localeCompare(b.concept_id));
    const byId = new Map(docs.map(d => [d.concept_id, d]));
    const candidates = rows.slice(0, Math.min(100, Math.max(1, limit))).map(hit => ({ id: hit.concept_id, score: 1 - hit.distance, excerpt: hit.excerpt, uri: uriFor(hit.concept_id),
      sourceSha256: byId.get(hit.concept_id)!.source_hash }));
    return { status: "ready" as const, indexing, configId: this.configId, candidates };
  }
}

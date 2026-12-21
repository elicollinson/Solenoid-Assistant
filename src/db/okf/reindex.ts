import { hasPendingFileWrite, HistoryConflict, hash as sha256 } from "../../writeHistory/history";
import { conceptLinks } from "../../okf/links";
import { lastVerifiedAt, trustTier } from "../../okf/trust";
// okf/ → okf_objects, okf_fields, okf_conflicts, links, okf_sync_state.
//
// A projection, not a copy: the filesystem stays the source of truth and this
// must be rebuildable by dropping the tables and running again. Two things make
// that safe. Ids are derived (okfObjectId/okfFieldIds hash the uri and the
// value), so a rebuild regenerates exactly the same ids and anything that cited
// a fact still points at it. And the write is an upsert rather than a
// delete-and-reinsert, so evidence links, the access log, and any UI state on
// an object survive a reindex instead of being cascaded away.
//
// What is deliberately NOT written here:
//   * `state`. The design's mark is "attention when this holds something I
//     couldn't settle", which is a fact about the file — derived at query time
//     alongside staleness, which moves with the clock and could not be stored
//     truthfully anyway. The column stays for the day the UI can set one.
//   * narratives. The agent's prose about a memory is the memory: it is already
//     in `description` and the body, both stored verbatim. A second copy in
//     `narratives` would be the same words with a second place to go stale.
//
// Two properties keep a read-path refresh cheap once the projection is warm:
//   * Incremental. A file whose content hash matches what okf_sync_state
//     recorded — and whose object is still live — is skipped; a full pass and
//     a skipped pass leave the same rows, because the write is an upsert.
//   * Batched. What is written goes out as multi-row statements instead of one
//     statement per row, so the round-trip count is bounded by the number of
//     chunks rather than the size of the bundle.
import { and, eq, inArray, like, sql, type SQL } from "drizzle-orm";
import { basename } from "node:path";
import * as s from "../schema";
import { okfFieldIds, okfObjectId, ulid, type Db } from "../index";
import { openBundle, scanConcepts, type ScannedConcept } from "../../okf";
import { rawAll } from "../raw";
import { conflictGroups, extractFields } from "./fields";
import { shelfFor } from "./classify";
import { chronologyByConcept, dayInstant, parseLog, type Chronology } from "./chronology";

export interface ReindexResult {
  objects: number;
  fields: number;
  conflicts: number;
  links: number;
  /** Files that could not be parsed. Recorded in okf_sync_state, not thrown. */
  problems: { path: string; message: string }[];
}

export interface ReindexOptions {
  /** Bundle root. */
  root?: string;
  now?: Date;
  /** Reindex every file even when its hash has not changed. Off by default:
   *  unchanged files are skipped, which is what keeps a read-path refresh from
   *  rewriting the whole projection on every request. */
  full?: boolean;
}

/** "okf:memories/the-orchard-gathering" — stable across a rename of the file
 *  only insofar as the concept id is the path, which is what OKF defines. */
export const uriFor = (conceptId: string) => `okf:${conceptId}`;


/**
 * Frontmatter dates are ISO strings or nothing. Anything else is dropped rather
 * than coerced — a NaN timestamp is worse than a null one.
 *
 * A bare `YYYY-MM-DD` is a calendar day, not midnight UTC: `stale_after` is
 * written as a day and compared as a day by the spec, and reading it as an
 * instant puts it in the evening before wherever the product runs west of
 * Greenwich. Noon UTC is the same day in every zone it runs in.
 */
function when(value: unknown): Date | null {
  if (typeof value !== "string") return null;
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) return dayInstant(value);
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? new Date(ms) : null;
}

/** `generated: { by: okfManagerAgent, at: 2026-07-27T16:49:55Z }` */
function generated(frontmatter: Record<string, unknown>): { by: string | null; at: Date | null } {
  const raw = frontmatter.generated;
  if (typeof raw !== "object" || raw === null) return { by: null, at: null };
  const record = raw as Record<string, unknown>;
  return {
    by: typeof record.by === "string" ? record.by : null,
    at: when(record.at),
  };
}

export interface SourceEntry {
  resource: string | null;
  title: string | null;
  author: string | null;
}

/** `sources:` is a list of mappings in the spec; a single mapping is read as a
 *  one-element list, the same way `verified` is. */
export function sourceEntries(frontmatter: Record<string, unknown>): SourceEntry[] {
  const raw = frontmatter.sources;
  if (raw === undefined || raw === null) return [];
  const list = Array.isArray(raw) ? raw : [raw];
  const out: SourceEntry[] = [];
  for (const entry of list) {
    if (typeof entry !== "object" || entry === null) continue;
    const record = entry as Record<string, unknown>;
    const str = (key: string) => (typeof record[key] === "string" ? (record[key] as string) : null);
    out.push({ resource: str("resource"), title: str("title"), author: str("author") });
  }
  return out;
}

/**
 * The `sources[].author` values that mean you.
 *
 * `human:user` is the spec's own convention. The rest are the aliases a bundle
 * written by a person tends to pick up; a bundle that signs your entries some
 * other way wants adding here rather than being read as somebody else.
 */
export const SELF_AUTHORS = ["user", "self", "me", "owner", "eli", "eli-collinson"] as const;
const YOU = new RegExp(`^human:(${SELF_AUTHORS.join("|")})$`, "i");

/**
 * Whose claim a fact is.
 *
 * `human:user` is you telling me, and that is the one the design cares about —
 * it is what lets the agent say which facts are yours rather than its own. Any
 * other `human:` is someone else's account of something, which reached me as a
 * record I read rather than as something you asserted, so it is filed as
 * `document` with the person named in `sourceLabel`. A memory with no source
 * author at all was written by the manager agent from context, which is exactly
 * what `agent_inferred` means.
 */
export function provenanceOf(sources: readonly SourceEntry[]): (typeof s.FIELD_PROVENANCE)[number] {
  const authors = sources.map((source) => source.author).filter((a): a is string => !!a);
  if (authors.some((a) => YOU.test(a))) return "user";
  if (authors.length > 0) return "document";
  return "agent_inferred";
}

/** How a `sources[].author` reads on screen. You are "you"; anyone else is
 *  their name, because "human:wren-ashgrove" is an identifier, not a person. */
export function personName(author: string): string {
  return YOU.test(author) ? "you" : author.replace(/^human:/, "").replace(/-/g, " ");
}

/** The mono "Where from" cell: who said it, else what it was read out of. */
export function sourceLabel(sources: readonly SourceEntry[]): string | null {
  const first = sources[0];
  if (!first) return null;
  if (first.author) return personName(first.author);
  return first.resource ?? first.title ?? null;
}


interface Prepared {
  conceptId: string;
  uri: string;
  id: string;
  concept: ScannedConcept;
  chronology: Chronology | undefined;
  related: string[];
  /** The path as okf_sync_state stores it. */
  relative: string;
  sha: string;
}

// Row counts per statement for the batched writes below. The budget that
// matters is columns × rows against Postgres's 65535-parameter ceiling; the
// widest row here (okf_objects, ~23 columns) gets the smallest chunk.
const ENTITY_CHUNK = 2000;
const OBJECT_CHUNK = 300;
const FIELD_CHUNK = 500;
const PARK_CHUNK = 2000;
const CONFLICT_CHUNK = 1000;
const EVENT_CHUNK = 1000;
const SYNC_CHUNK = 1000;
const LINK_CHUNK = 1000;

/** Runs `run` over `rows` in chunks, one statement per chunk. */
async function insertChunks<T>(rows: T[], size: number, run: (chunk: T[]) => Promise<unknown>): Promise<void> {
  for (let i = 0; i < rows.length; i += size) await run(rows.slice(i, i + size));
}

/** `ON CONFLICT … DO UPDATE SET col = excluded.col` for exactly the keys in
 *  `keys`, with each column's real SQL name resolved from Drizzle itself (one
 *  local probe insert per table — no round trip), so the casing cannot drift
 *  from the schema. Keys absent from the row (state, indexVersion) are left
 *  untouched, which is what keeps UI state alive across a reindex. */
function excludedSet(db: Db, table: object, keys: readonly string[]): Record<string, SQL> {
  const set: Record<string, SQL> = {};
  const first = keys[0];
  if (!first) return set;
  // The probe lists every column in table-definition order — the same order
  // the column properties are declared in — so the two zip into a name map.
  const probe = (db.insert(table as never).values({ [first]: sql`null` } as never) as { toSQL(): { sql: string } }).toSQL();
  const list = /\(([^)]*)\)\s*values/i.exec(probe.sql)?.[1];
  const names = (list ?? "").split(",").map((column) => column.trim().replace(/^"|"$/g, ""));
  const columns = Object.entries(table).filter(([, value]) =>
    value !== null && typeof value === "object" && typeof (value as { getSQLType?: unknown }).getSQLType === "function");
  const byKey = new Map(columns.map(([key, _column], index) => [key, names[index]]));
  for (const key of keys) {
    const name = byKey.get(key);
    if (!name) throw new Error(`excludedSet: cannot resolve the SQL column for "${key}"`);
    set[key] = sql.raw(`excluded.${name}`);
  }
  return set;
}

export async function reindexOkf(db: Db, options: ReindexOptions = {}): Promise<ReindexResult> {
  const root = options.root ?? "okf";
  const now = options.now ?? new Date();

  const beforeWrites = JSON.stringify(await rawAll(db, "SELECT id,execution FROM okf_writes ORDER BY id"));
  const bundle = await openBundle(root);
  const { concepts, problems } = await scanConcepts(bundle);

  const logText = await Bun.file(`${root}/log.md`).exists()
    ? await Bun.file(`${root}/log.md`).text()
    : "";
  const chronologies = chronologyByConcept(parseLog(logText));

  // Read every file's bytes up front; the transaction below stays short and atomic.
  const prepared: Prepared[] = [];
  const bytes = new Map<string, { size: number; mtime: Date | null; sha: string }>();
  for (const concept of concepts) {
    const file = Bun.file(concept.path);
    const text = await file.text();
    const sha = sha256(text);
    bytes.set(concept.id, {
      size: text.length,
      mtime: file.lastModified ? new Date(file.lastModified) : null,
      sha,
    });
    const uri = uriFor(concept.id);
    prepared.push({
      conceptId: concept.id,
      uri,
      id: okfObjectId(uri),
      concept,
      chronology: chronologies.get(concept.id),
      related: conceptLinks(concept.id, concept.body).filter(l => l.kind === "concept" && l.id).map(l => l.id!),
      relative: concept.path.slice(concept.path.indexOf(basename(root))),
      sha,
    });
  }

  const known = new Set(prepared.map((p) => p.conceptId));

  return await db.transaction(async (t) => {
    if (await hasPendingFileWrite(db, root) || beforeWrites !== JSON.stringify(await rawAll(t, "SELECT id,execution FROM okf_writes ORDER BY id"))) throw new HistoryConflict("Knowledge write is incomplete; finish or recover it before refreshing");

    // Only this indexer's namespaced edges can be reconciled. Manual/evidence
    // links retain their independent ownership.
    const indexerLinks = like(s.links.id, "okfl_%");

    // One read of the projection drives both the vanished-file sweep and the
    // incremental skip.
    const syncSha = new Map(
      (await t.select({ path: s.okfSyncState.path, sha: s.okfSyncState.contentSha256 }).from(s.okfSyncState))
        .map((row) => [row.path, row.sha]),
    );
    const existingObjects = await t.select({ id: s.okfObjects.id, uri: s.okfObjects.uri, status: s.okfObjects.status }).from(s.okfObjects);
    const liveObjects = new Set(existingObjects.filter((o) => o.status !== "missing").map((o) => o.id));

    if (problems.length) {
      // A parse error is not a deletion: keep every object, refresh only the parsed ones' edges.
      await t.delete(s.links).where(and(inArray(s.links.fromId, prepared.map((item) => item.id)), indexerLinks));
    } else {
      // Keep evidence identities as tombstones, but exclude vanished files from current knowledge.
      const vanished = existingObjects.filter((o) => !known.has(o.uri.replace(/^okf:/, "")));
      if (vanished.length) {
        const vanishedIds = vanished.map((o) => o.id);
        await t.update(s.okfObjects).set({ status: "missing" }).where(inArray(s.okfObjects.id, vanishedIds));
        await t.update(s.okfFields).set({ retiredAt: now }).where(inArray(s.okfFields.objectId, vanishedIds));
      }
      await t.delete(s.links).where(indexerLinks);
    }

    // A file the last pass already indexed at this exact hash needs no rewrite:
    // the upsert would set the same rows to the same values. An object marked
    // missing comes back into the changed set even at a matching hash, so a
    // restored file is re-projected rather than left missing.
    const changed = options.full
      ? prepared
      : prepared.filter((item) => syncSha.get(item.relative) !== item.sha || !liveObjects.has(item.id));
    const changedIds = changed.map((item) => item.id);

    // Every changed object's held fields in one read; the parking arithmetic
    // below is then per-object but no longer per-row round-trips.
    const heldAll = changedIds.length
      ? await t.select().from(s.okfFields).where(inArray(s.okfFields.objectId, changedIds))
      : [];
    const heldByObject = new Map<string, typeof heldAll>();
    for (const field of heldAll) {
      const bucket = heldByObject.get(field.objectId);
      if (bucket) bucket.push(field);
      else heldByObject.set(field.objectId, [field]);
    }

    const entityRows: (typeof s.entities.$inferInsert)[] = [];
    const objectRows: (typeof s.okfObjects.$inferInsert)[] = [];
    const parkRows: { id: string; ordinal: number; retiring: boolean }[] = [];
    const fieldRows: (typeof s.okfFields.$inferInsert)[] = [];
    const conflictRows: (typeof s.okfConflicts.$inferInsert)[] = [];
    const eventRows: (typeof s.subjectEvents.$inferInsert)[] = [];
    const syncRows: (typeof s.okfSyncState.$inferInsert)[] = [];

    for (const item of changed) {
      const { concept, uri, id, chronology } = item;
      const frontmatter = concept.frontmatter;
      const tags = Array.isArray(frontmatter.tags) ? frontmatter.tags.map(String) : [];
      const shelf = shelfFor(tags);
      const gen = generated(frontmatter);
      const stat = bytes.get(concept.id);

      // The log knows when a memory was opened; the file only knows when it was
      // last written. Fall back to the write time when the log never named it.
      const created = chronology ? dayInstant(chronology.first.date) : (gen.at ?? now);
      const updated = chronology ? dayInstant(chronology.last.date) : (gen.at ?? now);
      const rev = chronology ? chronology.entries.length : 1;

      entityRows.push({ id, kind: "okf_object", createdAt: created, updatedAt: updated });

      objectRows.push({
        id,
        uri,
        path: item.relative,
        okfType: typeof frontmatter.type === "string" ? frontmatter.type : null,
        kind: shelf.kind,
        groupLabel: shelf.group,
        title: typeof frontmatter.title === "string" ? frontmatter.title : concept.id,
        description: typeof frontmatter.description === "string" ? frontmatter.description : null,
        tags,
        status: typeof frontmatter.status === "string" ? frontmatter.status : null,
        rev,
        frontmatter,
        bodyText: concept.body,
        fileMtime: stat?.mtime ?? null,
        fileSize: stat?.size ?? null,
        contentSha256: stat?.sha ?? null,
        generatedBy: gen.by,
        generatedAt: gen.at,
        verifiedAt: trustTier(frontmatter) === "unverified" ? null : when(lastVerifiedAt(frontmatter)),
        staleAfter: when(frontmatter.stale_after),
        createdAt: created,
        updatedAt: updated,
        indexedAt: now,
      });

      // Fields --------------------------------------------------------------
      const extracted = extractFields(concept.body);
      const ids = okfFieldIds(uri, extracted);
      const groups = conflictGroups(extracted);
      const sources = sourceEntries(frontmatter);
      const provenance = provenanceOf(sources);
      const label = sourceLabel(sources);
      const liveFields = new Set(ids);

      // A field whose value changed has a different derived id, so the old row
      // is no longer produced. Retire it rather than deleting: evidence
      // gathered for the old value stays attached to the old value.
      //
      // Every row already held is parked in the negative ordinals first.
      // `okf_fields_ordinal` is unique on (object, ordinal), so a field that
      // moved up the file would otherwise be inserted into a slot its
      // neighbour has not vacated yet — and so would a replacement taking the
      // slot of the value it replaced. The upsert below lifts the live ones
      // back out as it renumbers them; the retired ones stay parked, ordered
      // among themselves and clear of anything the file can produce.
      const held = heldByObject.get(id) ?? [];
      const heldById = new Map(held.map((f) => [f.id, f]));
      let park = Math.min(0, ...held.map((f) => f.ordinal));
      for (const heldField of held) {
        park -= 1;
        parkRows.push({ id: heldField.id, ordinal: park, retiring: !liveFields.has(heldField.id) && !heldField.retiredAt });
      }

      for (const [index, field] of extracted.entries()) {
        const fieldId = ids[index];
        if (!fieldId) continue;
        entityRows.push({ id: fieldId, kind: "okf_field", createdAt: created, updatedAt: updated });
        fieldRows.push({
          id: fieldId,
          objectId: id,
          ordinal: index,
          label: field.label,
          value: field.value,
          assertedAt: heldById.get(fieldId)?.assertedAt ?? gen.at,
          sourceLabel: label,
          provenance,
          conflictGroupId: groups[index] ?? null,
          retiredAt: null,
          section: field.section || null,
          bodyStart: field.start,
          bodyEnd: field.end,
        });
      }

      // Conflicts -----------------------------------------------------------
      const openGroups = [...new Set(groups.filter((g): g is string => g !== null))];
      for (const groupId of openGroups) {
        conflictRows.push({ id: `okfc_${id}_${groupId}`, objectId: id, groupId, label: groupId, openedAt: now });
      }

      // The trail ---------------------------------------------------------
      // Rewritten wholesale each index rather than upserted: log.md is
      // append-only and rev is its length, so the set of entries for an object
      // only ever grows, and a hand-edit that removes one should remove it here.
      for (const entry of chronology?.entries ?? []) {
        eventRows.push({
          id: ulid(),
          subjectId: id,
          at: dayInstant(entry.date),
          actor: "agent",
          eventKind: "okf_log",
          text: entry.message,
          data: { kind: entry.kind },
        });
      }

      syncRows.push({
        path: item.relative,
        contentSha256: stat?.sha ?? null,
        fileMtime: stat?.mtime ?? null,
        lastIndexedAt: now,
        status: "ok",
        error: null,
      });
    }

    // Flush. Parking runs first so the ordinal slots are clear before the live
    // rows move in; everything else is order-independent inside the transaction.
    for (let i = 0; i < parkRows.length; i += PARK_CHUNK) {
      const chunk = parkRows.slice(i, i + PARK_CHUNK);
      await t.execute(sql`
        UPDATE okf_fields SET ordinal = v.ordinal,
          retired_at = CASE WHEN v.retiring THEN ${now} ELSE okf_fields.retired_at END
        FROM (VALUES ${sql.join(chunk.map((p) => sql`(${p.id}, ${p.ordinal}, ${p.retiring})`), sql`, `)}) AS v(id, ordinal, retiring)
        WHERE okf_fields.id = v.id
      `);
    }

    await insertChunks(entityRows, ENTITY_CHUNK, (rows) =>
      t.insert(s.entities).values(rows)
        .onConflictDoUpdate({ target: s.entities.id, set: { updatedAt: sql`excluded.updated_at` } }));

    const mutableKeys = objectRows.length ? Object.keys(objectRows[0]!).filter((key) => key !== "id" && key !== "createdAt") : [];
    await insertChunks(objectRows, OBJECT_CHUNK, (rows) =>
      t.insert(s.okfObjects).values(rows)
        .onConflictDoUpdate({ target: s.okfObjects.id, set: excludedSet(db, s.okfObjects, mutableKeys) }));

    const fieldKeys = fieldRows.length ? Object.keys(fieldRows[0]!).filter((key) => key !== "id") : [];
    await insertChunks(fieldRows, FIELD_CHUNK, (rows) =>
      t.insert(s.okfFields).values(rows)
        .onConflictDoUpdate({ target: s.okfFields.id, set: excludedSet(db, s.okfFields, fieldKeys) }));

    await insertChunks(conflictRows, CONFLICT_CHUNK, (rows) =>
      t.insert(s.okfConflicts).values(rows).onConflictDoNothing());

    if (changedIds.length) {
      await t.delete(s.subjectEvents)
        .where(and(inArray(s.subjectEvents.subjectId, changedIds), eq(s.subjectEvents.eventKind, "okf_log")));
    }
    await insertChunks(eventRows, EVENT_CHUNK, (rows) => t.insert(s.subjectEvents).values(rows));

    await insertChunks(syncRows, SYNC_CHUNK, (rows) =>
      t.insert(s.okfSyncState).values(rows)
        .onConflictDoUpdate({ target: s.okfSyncState.path, set: excludedSet(db, s.okfSyncState, Object.keys(rows[0]!)) }));

    // Links, second pass: both ends have to exist before an edge can name them.
    // Rebuilt from the whole bundle every pass — one batched statement, and it
    // keeps edges to brand-new files honest even when the linking file is old.
    const linkRows: (typeof s.links.$inferInsert)[] = [];
    for (const item of prepared) {
      for (const target of item.related) {
        if (!known.has(target)) continue; // a Related link to a file nobody wrote
        const toId = okfObjectId(uriFor(target));
        if (toId === item.id) continue;
        linkRows.push({ id: `okfl_${sha256(`${item.id}:${toId}`)}`, fromId: item.id, toId, rel: "references", createdAt: now, createdBy: "agent" });
      }
    }
    await insertChunks(linkRows, LINK_CHUNK, (rows) => t.insert(s.links).values(rows).onConflictDoNothing());

    for (let i = 0; i < problems.length; i += SYNC_CHUNK) {
      const chunk = problems.slice(i, i + SYNC_CHUNK);
      await t.insert(s.okfSyncState)
        .values(chunk.map((problem) => ({
          path: problem.path.slice(problem.path.indexOf(basename(root))),
          lastIndexedAt: now,
          status: "parse_error" as const,
          error: problem.message,
        })))
        .onConflictDoUpdate({
          target: s.okfSyncState.path,
          set: { lastIndexedAt: sql`excluded.last_indexed_at`, status: sql`excluded.status`, error: sql`excluded.error` },
        });
    }

    return {
      objects: prepared.length,
      fields: fieldRows.length,
      conflicts: conflictRows.length,
      links: linkRows.length,
      problems: problems.map((p) => ({ path: p.path, message: p.message })),
    };
  });
}

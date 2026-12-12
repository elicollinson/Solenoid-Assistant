import { createHash, randomUUID } from "node:crypto";
import { getDb, type Db } from "../db";
import { rawAll, rawGet, rawRun } from "../db/raw";
import {
  contactSchema,
  type SourceKind,
  type SourceRecord,
} from "./schema";
import { enqueueIngestionItems, reconcileIngestionInventory } from "../ingestion/enqueue";

export const digest = (value: string | Uint8Array) =>
  createHash("sha256").update(value).digest("hex");

function toISO(value: Date | string | null): string {
  return value instanceof Date ? value.toISOString() : String(value);
}

export async function sourceEpoch(db = getDb()): Promise<string> {
  await rawRun(db, "INSERT INTO source_meta(key,value) VALUES('epoch',?) ON CONFLICT(key) DO NOTHING", [randomUUID()]);
  const row = await rawGet<{ value: string }>(db, "SELECT value FROM source_meta WHERE key='epoch'");
  return row!.value;
}

export async function records(kind: SourceKind, db = getDb()): Promise<SourceRecord[]> {
  const rows = await rawAll<Omit<SourceRecord, "payload"> & { payload: string; occurred: Date | string; deleted: boolean }>(
    db,
    "SELECT * FROM source_records WHERE kind=? AND deleted=false ORDER BY occurred,id",
    [kind],
  );
  return rows.map((r) => ({
    ...r,
    occurred: toISO(r.occurred),
    deleted: !!r.deleted,
    payload: r.payload ? JSON.parse(r.payload) : null,
  }));
}
/** One live record by id, without reading the rest of its kind. */
export async function record(kind: SourceKind, id: string, db = getDb()): Promise<SourceRecord | null> {
  const row = await rawGet<Omit<SourceRecord, "payload"> & { payload: string; occurred: Date | string; deleted: boolean }>(
    db,
    "SELECT * FROM source_records WHERE kind=? AND id=? AND deleted=false",
    [kind, id],
  );
  return row
    ? { ...row, occurred: toISO(row.occurred), deleted: !!row.deleted, payload: row.payload ? JSON.parse(row.payload) : null }
    : null;
}

export async function putRecord(
  kind: SourceKind,
  id: string,
  payload: Record<string, unknown> | null,
  occurred: string,
  db: Db,
): Promise<void> {
  const serialized = payload ? JSON.stringify(payload) : null;
  const revision = digest(serialized ?? "deleted");
  const previous = await rawGet<{ revision: string }>(db, "SELECT revision FROM source_records WHERE kind=? AND id=?", [kind, id]);
  if (previous?.revision === revision) return;
  const changed = await rawGet<{ seq: number }>(
    db,
    "INSERT INTO source_changes(kind,id,payload,occurred,revision,deleted) VALUES(?,?,?,?,?,?) RETURNING seq",
    [kind, id, null, new Date(occurred), revision, payload ? false : true],
  );
  await rawRun(
    db,
    "INSERT INTO source_records(kind,id,payload,occurred,revision,deleted,seq) VALUES(?,?,?,?,?,?,?) ON CONFLICT(kind,id) DO UPDATE SET payload=excluded.payload,occurred=excluded.occurred,revision=excluded.revision,deleted=excluded.deleted,seq=excluded.seq",
    [kind, id, serialized, new Date(occurred), revision, payload ? false : true, changed!.seq],
  );
}

export async function importBatch(
  kind: "messages" | "contacts",
  input: unknown[],
  db = getDb(),
): Promise<number> {
  if (kind === "messages") {
    // Incoming iMessages enter the ingestion & scanning queue rather than
    // landing directly in `source_records`. Outgoing (`isFromMe`) and empty
    // messages are committed immediately as `exempt`; inbound messages are
    // promoted once the background scanner clears them.
    const result = await enqueueIngestionItems("imessage", input, db);
    return result.received;
  }

  // Contacts are intentionally exempt from prompt-injection scanning.
  const parsed = input.map((r) => contactSchema.parse(r));
  await db.transaction(async (tx) => {
    for (const value of parsed) {
      await putRecord("contacts", value.handle, value, "1970-01-01T00:00:00.000Z", tx as unknown as Db);
    }
  });
  return parsed.length;
}

export async function completeInventory(
  kind: SourceKind,
  ids: string[],
  from: string,
  to: string,
  db = getDb(),
): Promise<void> {
  const kept = new Set(ids);
  await db.transaction(async (tx) => {
    const dbx = tx as unknown as Db;
    for (const r of await records(kind, dbx)) {
      if (
        !kept.has(r.id) &&
        (kind === "contacts" || (r.occurred >= from && r.occurred <= to))
      )
        await putRecord(kind, r.id, null, r.occurred, dbx);
    }
    if (kind === "messages") {
      await reconcileIngestionInventory("imessage", kept, new Date(from), new Date(to), dbx);
    }
    if (kind === "photos") {
      const pending = await rawAll<{ id: string; payload: string }>(dbx, "SELECT id,payload FROM source_photo_candidates");
      for (const r of pending) {
        const p = JSON.parse(r.payload);
        if (!kept.has(r.id) && p.date >= from && p.date <= to)
          await rawRun(dbx, "DELETE FROM source_photo_candidates WHERE id=?", [r.id]);
      }
    }
    await rawRun(
      dbx,
      "INSERT INTO source_status(kind,collected_at,coverage_from,coverage_to) VALUES(?,?,?,?) ON CONFLICT(kind) DO UPDATE SET collected_at=excluded.collected_at,coverage_from=LEAST(source_status.coverage_from,excluded.coverage_from),coverage_to=GREATEST(source_status.coverage_to,excluded.coverage_to)",
      [kind, new Date(), new Date(from), new Date(to)],
    );
  });
}

export async function sourceStatus(db = getDb()) {
  const rows = await rawAll<{ kind: string; collected_at: Date | string; coverage_from: Date | string; coverage_to: Date | string }>(
    db,
    "SELECT * FROM source_status ORDER BY kind",
  );
  return rows.map((r) => ({
    kind: r.kind,
    collected_at: toISO(r.collected_at),
    coverage_from: toISO(r.coverage_from),
    coverage_to: toISO(r.coverage_to),
  }));
}

export async function assertCollected(kind: SourceKind, db = getDb()): Promise<void> {
  if (!(await rawGet<{ one: number }>(db, "SELECT 1 AS one FROM source_status WHERE kind=?", [kind])))
    throw new Error(
      `${kind} have not been collected. Run the mini collector or source:catch-up for this instance.`,
    );
}

export async function changesSince(cursor: number, db = getDb()) {
  // Current records carry their latest sequence, avoiding historical copies of
  // sensitive data. A later update remains visible after an earlier page.
  const rows = await rawAll<Omit<SourceRecord, "payload"> & { payload: string | null; occurred: Date | string; deleted: boolean }>(
    db,
    "SELECT * FROM source_records WHERE seq>? ORDER BY seq LIMIT 500",
    [cursor],
  );
  return {
    epoch: await sourceEpoch(db),
    cursor: rows.at(-1)?.seq ?? cursor,
    changes: rows.map((r) => ({
      ...r,
      occurred: toISO(r.occurred),
      deleted: !!r.deleted,
      payload: r.payload ? JSON.parse(r.payload) : null,
    })),
    status: await sourceStatus(db),
  };
}

export async function applyReplica(
  page: Awaited<ReturnType<typeof changesSince>>,
  db: Db,
): Promise<void> {
  await db.transaction(async (tx) => {
    const dbx = tx as unknown as Db;
    const previous = await rawGet<{ value: string }>(dbx, "SELECT value FROM source_meta WHERE key='remote_epoch'");
    if (previous && previous.value !== page.epoch)
      throw new Error(
        "Remote source identity changed; use source:catch-up --reset to rebuild source data only.",
      );
    for (const r of page.changes)
      await rawRun(
        dbx,
        "INSERT INTO source_records(kind,id,payload,occurred,revision,deleted,seq) VALUES(?,?,?,?,?,?,?) ON CONFLICT(kind,id) DO UPDATE SET payload=excluded.payload,occurred=excluded.occurred,revision=excluded.revision,deleted=excluded.deleted,seq=excluded.seq",
        [
          r.kind,
          r.id,
          r.payload ? JSON.stringify(r.payload) : null,
          new Date(r.occurred),
          r.revision,
          r.deleted,
          r.seq,
        ],
      );
    for (const raw of page.status) {
      const r = raw as {
        kind: string;
        collected_at: string;
        coverage_from: string;
        coverage_to: string;
      };
      await rawRun(
        dbx,
        "INSERT INTO source_status(kind,collected_at,coverage_from,coverage_to) VALUES(?,?,?,?) ON CONFLICT(kind) DO UPDATE SET collected_at=excluded.collected_at,coverage_from=excluded.coverage_from,coverage_to=excluded.coverage_to",
        [r.kind, new Date(r.collected_at), new Date(r.coverage_from), new Date(r.coverage_to)],
      );
    }
    for (const [key, value] of [
      ["remote_epoch", page.epoch],
      ["remote_cursor", String(page.cursor)],
      ["replica_synced_at", new Date().toISOString()],
    ])
      await rawRun(dbx, "INSERT INTO source_meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", [key!, value!]);
  });
}
#!/usr/bin/env bun
// Copy a SQLite database written by the last SQLite build into Postgres.
//
//   bun run db:import-sqlite --sqlite <snapshot.db> [--database <url>] [--apply] [--replace]
//                            [--done-marker <file>]
//
// Without --apply it only reads both sides and prints the plan. With --apply
// it migrates the target schema, then copies every table in one transaction:
// either the whole database arrives and every row count matches, or nothing
// changes. It refuses a target that already holds rows unless --replace says
// to empty it first (inside the same transaction).
//
// The copy is driven by the two catalogs, not by a table list: each value is
// converted to the type its Postgres column has now (epoch integers to
// timestamptz, 0/1 to boolean, JSON text to jsonb, Float32 blobs to vector).
// Anything it cannot place — a table or column with data and nowhere to go, a
// value that does not convert — stops it with the table, column and value.
//
// Give it a snapshot (VACUUM INTO) or a file nothing is writing.
//
// --done-marker is for a deployment that runs this unattended: once the copy
// has committed, the summary is written to that file, and a later run that
// finds the file (or finds no SQLite database at all) does nothing.
import { Database } from "bun:sqlite";
import { existsSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { DEFAULT_DATABASE_URL, openDb, runMigrations } from "../src/db";

const { values } = parseArgs({
  args: process.argv.slice(2),
  options: {
    sqlite: { type: "string" },
    database: { type: "string" },
    apply: { type: "boolean", default: false },
    replace: { type: "boolean", default: false },
    "done-marker": { type: "string" },
  },
});
const marker = values["done-marker"];
if (!values.sqlite) {
  throw new Error("Usage: bun run db:import-sqlite --sqlite <snapshot.db> [--database <url>] [--apply] [--replace] [--done-marker <file>]");
}

// Search data that the SQLite build kept in an FTS5 table. Postgres keeps the
// same rows in a plain table with a trigger-maintained tsvector, so the rows
// copy across; the FTS5 shadow tables are SQLite's own index and do not.
if (marker && existsSync(marker)) {
  console.log(JSON.stringify({ mode: "already-imported", marker }));
  process.exit(0);
}
if (marker && !existsSync(values.sqlite)) {
  console.log(JSON.stringify({ mode: "nothing-to-import", sqlite: values.sqlite }));
  process.exit(0);
}

const SKIPPED_SOURCE_TABLES = new Set(["__drizzle_migrations"]);
const BATCH_PARAMS = 30_000;

type TargetColumn = { name: string; type: string; notNull: boolean; hasDefault: boolean };

const source = new Database(values.sqlite, { readonly: true });
const db = openDb(values.database ?? DEFAULT_DATABASE_URL);
const pg = db.$client;

const quote = (name: string) => `"${name.replaceAll('"', '""')}"`;

function sourceTables(): Map<string, string[]> {
  const rows = source
    .query("SELECT name, sql FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'")
    .all() as { name: string; sql: string | null }[];
  const virtual = rows.filter((r) => /^CREATE VIRTUAL TABLE/i.test(r.sql ?? "")).map((r) => r.name);
  const tables = new Map<string, string[]>();
  for (const { name } of rows) {
    if (SKIPPED_SOURCE_TABLES.has(name)) continue;
    // FTS5 shadow tables: <virtual>_config, _content, _data, _docsize, _idx.
    if (virtual.some((v) => name.startsWith(`${v}_`))) continue;
    const columns = (source.query(`PRAGMA table_xinfo(${quote(name)})`).all() as { name: string; hidden: number }[])
      .filter((c) => c.hidden === 0)
      .map((c) => c.name);
    tables.set(name, columns);
  }
  return tables;
}

async function targetTables(): Promise<Map<string, TargetColumn[]>> {
  const rows = (await pg.unsafe(`
    SELECT c.relname AS "table", a.attname AS name, format_type(a.atttypid, a.atttypmod) AS type,
           a.attnotnull AS "notNull", (a.atthasdef OR a.attidentity <> '' OR a.attgenerated <> '') AS "hasDefault",
           a.attgenerated <> '' AS generated
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace AND n.nspname = current_schema()
    JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
    WHERE c.relkind = 'r' AND c.relname <> '__drizzle_migrations'
    ORDER BY c.relname, a.attnum`)) as (TargetColumn & { table: string; generated: boolean })[];
  const tables = new Map<string, TargetColumn[]>();
  for (const row of rows) {
    if (!tables.has(row.table)) tables.set(row.table, []);
    if (!row.generated) tables.get(row.table)!.push(row);
  }
  return tables;
}

class ConversionError extends Error {}

function toInstant(value: unknown): string {
  let ms: number;
  if (typeof value === "number" || typeof value === "bigint") {
    const n = Number(value);
    // The SQLite build stored both seconds and milliseconds. Anything this
    // large as seconds is past the year 5000; as milliseconds it is 1973.
    ms = Math.abs(n) >= 1e11 ? n : n * 1000;
  } else if (typeof value === "string") {
    ms = /^-?\d+(\.\d+)?$/.test(value) ? Number(value) * (Math.abs(Number(value)) >= 1e11 ? 1 : 1000) : Date.parse(value);
  } else {
    throw new ConversionError("not a time");
  }
  if (!Number.isFinite(ms)) throw new ConversionError("not a time");
  return new Date(ms).toISOString();
}

/** One SQLite value as the text Postgres will cast to the column's type. */
function convert(value: unknown, type: string): string | Uint8Array | null {
  if (value === null || value === undefined) return null;
  if (type.startsWith("timestamp")) return toInstant(value);
  if (type === "boolean") {
    if (value === 0 || value === 1 || value === 0n || value === 1n) return Number(value) === 1 ? "true" : "false";
    if (value === "true" || value === "false") return value;
    throw new ConversionError("not a boolean");
  }
  if (type === "jsonb" || type === "json") {
    const text = typeof value === "string" ? value : JSON.stringify(value);
    try {
      JSON.parse(text);
    } catch {
      throw new ConversionError("not JSON");
    }
    return text;
  }
  if (type.startsWith("vector") || type.startsWith("halfvec")) {
    if (!(value instanceof Uint8Array)) {
      if (typeof value === "string") return value;
      throw new ConversionError("not a vector");
    }
    if (value.byteLength % 4 !== 0) throw new ConversionError("vector blob is not Float32");
    const floats = new Float32Array(value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength));
    return `[${Array.from(floats).join(",")}]`;
  }
  if (type === "bytea") {
    if (value instanceof Uint8Array) return value;
    throw new ConversionError("not bytes");
  }
  if (value instanceof Uint8Array) throw new ConversionError("bytes in a non-bytes column");
  if (/^(integer|bigint|smallint)$/.test(type)) {
    const n = Number(value);
    if (!Number.isInteger(n)) throw new ConversionError("not an integer");
    return String(value);
  }
  const text = String(value);
  // Postgres text cannot hold a NUL byte.
  if (text.includes("\u0000")) throw new ConversionError("text contains a NUL byte");
  return text;
}

// Values travel as text and are cast on the server. A parameter typed jsonb
// would be JSON-encoded a second time by the client, storing a JSON string
// that holds the document; going through text stores the document.
const cast = (type: string) => (type === "bytea" ? type : `text::${type}`);

type TablePlan = {
  table: string;
  rows: number;
  columns: { source: string | null; target: TargetColumn }[];
  notes: string[];
};

function count(table: string): number {
  return (source.query(`SELECT count(*) AS n FROM ${quote(table)}`).get() as { n: number }).n;
}

function plan(src: Map<string, string[]>, dst: Map<string, TargetColumn[]>): { tables: TablePlan[]; problems: string[] } {
  const problems: string[] = [];
  const tables: TablePlan[] = [];
  for (const [table, sourceColumns] of src) {
    const rows = count(table);
    const target = dst.get(table);
    if (!target) {
      if (rows > 0) problems.push(`${table}: ${rows} rows and no table in Postgres`);
      continue;
    }
    const notes: string[] = [];
    for (const column of sourceColumns) {
      if (target.some((t) => t.name === column)) continue;
      const used = (source
        .query(`SELECT count(*) AS n FROM ${quote(table)} WHERE ${quote(column)} IS NOT NULL`)
        .get() as { n: number }).n;
      if (used > 0) problems.push(`${table}.${column}: ${used} values and no column in Postgres`);
    }
    const columns: TablePlan["columns"] = [];
    for (const column of target) {
      if (sourceColumns.includes(column.name)) {
        columns.push({ source: column.name, target: column });
      } else if (table === "okf_search_chunks" && column.name === "dim") {
        // New in Postgres: the vector's width, which SQLite left implicit in the blob.
        columns.push({ source: null, target: column });
      } else if (column.notNull && !column.hasDefault && rows > 0) {
        problems.push(`${table}.${column.name}: required in Postgres and absent from SQLite`);
      } else if (rows > 0) {
        notes.push(`${column.name}: new, left at its default`);
      }
    }
    tables.push({ table, rows, columns, notes });
  }
  return { tables, problems };
}

function convertRow(table: TablePlan, row: Record<string, unknown>): (string | Uint8Array | null)[] {
  return table.columns.map(({ source: from, target }) => {
    if (from === null) {
      const blob = row.vector;
      return blob instanceof Uint8Array ? String(blob.byteLength / 4) : "0";
    }
    try {
      return convert(row[from], target.type);
    } catch (err) {
      if (!(err instanceof ConversionError)) throw err;
      const shown = row[from] instanceof Uint8Array ? `<${(row[from] as Uint8Array).byteLength} bytes>` : JSON.stringify(String(row[from]).slice(0, 80));
      throw new Error(`${table.table}.${from} (${target.type}): ${err.message}: ${shown}`);
    }
  });
}

const src = sourceTables();
const dst = await (async () => {
  if (values.apply) await runMigrations(db);
  return targetTables();
})();
if (dst.size === 0) {
  throw new Error("The target has no tables. Run with --apply (which migrates it first) or run db:migrate.");
}
const { tables, problems } = plan(src, dst);

// Convert everything before touching Postgres, so a value that does not fit
// is found by the dry run too.
for (const table of tables) {
  if (table.rows === 0) continue;
  const names = table.columns.filter((c) => c.source).map((c) => quote(c.source!));
  for (const row of source.query(`SELECT ${names.join(",")} FROM ${quote(table.table)}`).iterate() as Iterable<Record<string, unknown>>) {
    try {
      convertRow(table, row);
    } catch (err) {
      problems.push((err as Error).message);
      break;
    }
  }
}

const summary = {
  mode: values.apply ? "apply" : "plan",
  tables: tables.filter((t) => t.rows > 0).length,
  rows: tables.reduce((n, t) => n + t.rows, 0),
  notes: tables.flatMap((t) => t.notes.map((n) => `${t.table}.${n}`)),
  problems,
};

if (problems.length > 0 || !values.apply) {
  console.log(JSON.stringify(summary, null, 2));
  source.close();
  await pg.close();
  process.exit(problems.length > 0 ? 1 : 0);
}

const copied: Record<string, number> = {};
await pg.begin(async (tx) => {
  const occupied: string[] = [];
  for (const table of dst.keys()) {
    const [row] = (await tx.unsafe(`SELECT EXISTS (SELECT 1 FROM ${quote(table)}) AS any`)) as { any: boolean }[];
    if (row!.any) occupied.push(table);
  }
  if (occupied.length > 0) {
    if (!values.replace) {
      throw new Error(`The target already holds rows (${occupied.join(", ")}). Pass --replace to empty it first.`);
    }
    await tx.unsafe(`TRUNCATE ${[...dst.keys()].map(quote).join(", ")} RESTART IDENTITY CASCADE`);
  }

  // SQLite checked foreign keys per statement, so rows can be loaded in any
  // order only with the constraints out of the way. Dropped and re-added in
  // this transaction: re-adding validates every row, and a failure rolls the
  // whole copy back.
  const constraints = (await tx.unsafe(`
    SELECT c.conrelid::regclass::text AS "table", c.conname AS name, pg_get_constraintdef(c.oid) AS definition
    FROM pg_constraint c JOIN pg_namespace n ON n.oid = c.connamespace AND n.nspname = current_schema()
    WHERE c.contype = 'f'`)) as { table: string; name: string; definition: string }[];
  for (const c of constraints) await tx.unsafe(`ALTER TABLE ${c.table} DROP CONSTRAINT ${quote(c.name)}`);

  // AFTER triggers write rows elsewhere (a reminder schedules its push). The
  // rows they would write are in the SQLite file already, so they are off for
  // the copy. BEFORE triggers only fill in the row being written and stay on.
  const triggers = (await tx.unsafe(`
    SELECT t.tgrelid::regclass::text AS "table", t.tgname AS name
    FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace AND n.nspname = current_schema()
    WHERE NOT t.tgisinternal AND (t.tgtype & 2) = 0`)) as { table: string; name: string }[];
  for (const t of triggers) await tx.unsafe(`ALTER TABLE ${t.table} DISABLE TRIGGER ${quote(t.name)}`);

  for (const table of tables) {
    if (table.rows === 0) continue;
    const names = table.columns.filter((c) => c.source).map((c) => quote(c.source!));
    const width = table.columns.length;
    const perBatch = Math.max(1, Math.floor(BATCH_PARAMS / width));
    const insert = (n: number) =>
      `INSERT INTO ${quote(table.table)} (${table.columns.map((c) => quote(c.target.name)).join(",")}) VALUES ` +
      Array.from({ length: n }, (_, r) =>
        `(${table.columns.map((c, i) => `$${r * width + i + 1}::${cast(c.target.type)}`).join(",")})`).join(",");
    let batch: (string | Uint8Array | null)[] = [];
    let pending = 0;
    let done = 0;
    const flush = async () => {
      if (pending === 0) return;
      await tx.unsafe(insert(pending), batch);
      done += pending;
      batch = [];
      pending = 0;
    };
    for (const row of source.query(`SELECT ${names.join(",")} FROM ${quote(table.table)}`).iterate() as Iterable<Record<string, unknown>>) {
      batch.push(...convertRow(table, row));
      if (++pending === perBatch) await flush();
    }
    await flush();
    copied[table.table] = done;
  }

  for (const t of triggers) await tx.unsafe(`ALTER TABLE ${t.table} ENABLE TRIGGER ${quote(t.name)}`);
  for (const c of constraints) await tx.unsafe(`ALTER TABLE ${c.table} ADD CONSTRAINT ${quote(c.name)} ${c.definition}`);

  // Serial and identity columns continue after the highest copied value.
  const sequences = (await tx.unsafe(`
    SELECT c.relname AS "table", a.attname AS "column", pg_get_serial_sequence(quote_ident(c.relname), a.attname) AS sequence
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace AND n.nspname = current_schema()
    JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
    WHERE c.relkind = 'r' AND pg_get_serial_sequence(quote_ident(c.relname), a.attname) IS NOT NULL`)) as
    { table: string; column: string; sequence: string }[];
  for (const s of sequences) {
    await tx.unsafe(
      `SELECT setval($1::regclass, COALESCE((SELECT max(${quote(s.column)}) FROM ${quote(s.table)}), 0) + 1, false)`,
      [s.sequence],
    );
  }

  for (const table of tables) {
    const [row] = (await tx.unsafe(`SELECT count(*)::int AS n FROM ${quote(table.table)}`)) as { n: number }[];
    if (row!.n !== table.rows) {
      throw new Error(`${table.table}: SQLite has ${table.rows} rows, Postgres has ${row!.n}. Nothing was kept.`);
    }
  }
});

const result = { ...summary, copied, verified: true, at: new Date().toISOString() };
if (marker) writeFileSync(marker, JSON.stringify(result, null, 2));
console.log(JSON.stringify(result, null, 2));
source.close();
await pg.close();

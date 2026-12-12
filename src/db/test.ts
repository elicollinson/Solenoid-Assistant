// Test schemas in the real database, through dbproxy.
//
// There is no separate test server. Each call hands out an empty, migrated
// schema in the `solenoid` database and a Db handle whose every connection has
// that schema first on its search_path. Migrating a schema is hundreds of
// statements, seconds over the network, so schemas are kept and reused: the
// teardown closes the handle and gives the schema back, and the next caller
// gets it emptied in one statement. The application's own tables live in
// `public` and are never named by a test: the migration SQL and the queries
// are unqualified, so they resolve to the test schema. The extensions (vector,
// pg_trgm, unaccent) stay in `public` and are shared.
//
// On the Mini the default URL goes to dbproxy on loopback with the caller
// token from SOLENOID_DBPROXY_TOKEN. Anywhere else (CI) set TEST_DATABASE_URL
// to any Postgres 18 with pgvector.
import { SQL } from "bun";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { MIGRATIONS_FOLDER, openDb, runMigrations, type Db } from "./index";

export function testDatabaseUrl(): string {
  if (process.env.TEST_DATABASE_URL) return process.env.TEST_DATABASE_URL;
  const token = process.env.SOLENOID_DBPROXY_TOKEN;
  if (!token) {
    throw new Error(
      "Tests need a database: set SOLENOID_DBPROXY_TOKEN (dbproxy on this machine) or TEST_DATABASE_URL.",
    );
  }
  return `postgres://solenoid_app:${encodeURIComponent(token)}@127.0.0.1:15432/solenoid?sslmode=disable`;
}

/** Another handle on a test schema createTestDb made: a second process, as far as the database can tell. */
export function connectTestDb(schema: string, base: string = testDatabaseUrl()): Db {
  // A small pool: the suite shares the server with the running application.
  return openDb(base, { searchPath: `${schema},public`, max: TEST_POOL });
}

/** A URL that lands in a test schema, for code that takes a DATABASE_URL (scripts run as subprocesses). */
export function testSchemaUrl(schema: string, base: string = testDatabaseUrl()): string {
  const url = new URL(base);
  url.searchParams.set("search_path", `${schema},public`);
  return url.toString();
}

const TEST_POOL = 4;
// Schemas are named for the migrations they hold, so an edited migration never
// meets a schema built from the old one.
const TAG = new Bun.CryptoHasher("sha1")
  .update([...new Bun.Glob("*.sql").scanSync(MIGRATIONS_FOLDER)].sort()
    .map((f) => readFileSync(join(MIGRATIONS_FOLDER, f), "utf8")).join("\0"))
  .digest("hex").slice(0, 8);
const PREFIX = `test_pool_${TAG}_`;
// Old-style schemas from a run that died; day-old ones are dropped.
const STALE_SECONDS = 24 * 60 * 60;

// One session per server for this process. It holds an advisory lock on every
// schema the process has claimed, which is what keeps a second test run (or a
// second checkout) from being handed the same one.
type Admin = { sql: SQL; claimed: Set<string>; free: string[]; migrated: Set<string>; ready: Promise<void> };
const admins = new Map<string, Admin>();

function adminFor(base: string): Admin {
  let admin = admins.get(base);
  if (admin) return admin;
  const sql = new SQL(base, { max: 1 });
  admin = { sql, claimed: new Set(), free: [], migrated: new Set(), ready: prepare(sql) };
  admins.set(base, admin);
  return admin;
}

async function prepare(sql: SQL): Promise<void> {
  // Already there on the Studio; a bare CI server needs them made, in public,
  // before any test schema is first on the path.
  for (const ext of ["vector", "pg_trgm", "unaccent"]) {
    await sql.unsafe(`CREATE EXTENSION IF NOT EXISTS ${ext} SCHEMA public`);
  }
  const rows = (await sql.unsafe(
    "SELECT nspname FROM pg_namespace WHERE nspname LIKE 'test\\_%'",
  )) as { nspname: string }[];
  const cutoff = Math.floor(Date.now() / 1000) - STALE_SECONDS;
  for (const { nspname } of rows) {
    if (nspname.startsWith(PREFIX)) continue;
    if (nspname.startsWith("test_pool_")) {
      // Built from other migrations. Drop it unless some run still holds it.
      const ok = ((await sql.unsafe(`SELECT pg_try_advisory_lock(hashtext('${nspname}')) AS ok`)) as { ok: boolean }[])[0]?.ok === true;
      if (!ok) continue;
      await sql.unsafe(`DROP SCHEMA IF EXISTS "${nspname}" CASCADE`);
      await sql.unsafe(`SELECT pg_advisory_unlock(hashtext('${nspname}'))`);
      continue;
    }
    const made = /^test_[a-z0-9_]*_t([0-9a-z]+)_[a-z0-9]+$/.exec(nspname)?.[1];
    if (made && parseInt(made, 36) < cutoff) {
      await sql.unsafe(`DROP SCHEMA IF EXISTS "${nspname}" CASCADE`);
    }
  }
}

/** Claim a schema nobody else holds: one this process gave back, else the first free number. */
async function claim(admin: Admin): Promise<string> {
  const back = admin.free.pop();
  if (back) return back;
  for (let n = 0; ; n++) {
    const schema = `${PREFIX}${n}`;
    if (admin.claimed.has(schema)) continue;
    // Reserved before the await so two callers in this process never try the same number.
    admin.claimed.add(schema);
    const ok = ((await admin.sql.unsafe(`SELECT pg_try_advisory_lock(hashtext('${schema}')) AS ok`)) as { ok: boolean }[])[0]?.ok === true;
    if (ok) {
      await admin.sql.unsafe(`CREATE SCHEMA IF NOT EXISTS "${schema}"`);
      return schema;
    }
  }
}

// Empties every table that has rows and restarts every sequence, in one round
// trip. The migrations table is left alone: the schema stays migrated.
const emptySql = (schema: string) => `DO $$
DECLARE t text; s text; has boolean; names text := '';
BEGIN
  FOR t IN SELECT tablename FROM pg_tables WHERE schemaname = '${schema}' AND tablename <> '__drizzle_migrations' LOOP
    EXECUTE format('SELECT EXISTS (SELECT 1 FROM %I.%I)', '${schema}', t) INTO has;
    IF has THEN names := names || CASE WHEN names = '' THEN '' ELSE ', ' END || format('%I.%I', '${schema}', t); END IF;
  END LOOP;
  IF names <> '' THEN EXECUTE 'TRUNCATE ' || names || ' CASCADE'; END IF;
  FOR s IN SELECT sequencename FROM pg_sequences WHERE schemaname = '${schema}' AND last_value IS NOT NULL LOOP
    EXECUTE format('ALTER SEQUENCE %I.%I RESTART', '${schema}', s);
  END LOOP;
END $$`;

export async function createTestDb(
  _name: string,
  base: string = testDatabaseUrl(),
): Promise<{ db: Db; name: string; teardown: () => Promise<void> }> {
  const admin = adminFor(base);
  await admin.ready;
  // [a-z0-9_] only, so inlining it into SQL is safe.
  const schema = await claim(admin);

  const db = connectTestDb(schema, base);
  try {
    // Never touch a schema unless the connection really is in it: a proxy
    // that dropped search_path would otherwise put this in `public`.
    const [where] = (await db.$client.unsafe("SELECT current_schema() AS s")) as { s: string }[];
    if (where?.s !== schema) {
      throw new Error(
        `Test connection is in schema "${where?.s}", not "${schema}": search_path did not reach the server ` +
          "(dbproxy older than the search_path forwarding change?). Refusing to run.",
      );
    }
    if (admin.migrated.has(schema)) {
      await admin.sql.unsafe(emptySql(schema));
    } else {
      // First use in this process: it may be new, or left by an earlier run.
      await runMigrations(db);
      await admin.sql.unsafe(emptySql(schema));
      admin.migrated.add(schema);
    }
  } catch (err) {
    await db.$client.close();
    // Dropped and not given back: whatever went wrong may have left it half-made.
    await admin.sql.unsafe(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => {});
    admin.migrated.delete(schema);
    throw err;
  }
  let done = false;
  return {
    db,
    name: schema,
    teardown: async () => {
      if (done) return;
      done = true;
      // Closing ends anything the test left running against the schema.
      await db.$client.close();
      admin.free.push(schema);
    },
  };
}

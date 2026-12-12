// Throwaway schema per test file, in the real database, through dbproxy.
//
// There is no separate test server. Each call makes a fresh schema in the
// `solenoid` database, applies the full migration chain inside it, and returns
// a Db handle whose every connection has that schema first on its search_path,
// plus a teardown that drops the schema. The application's own tables live in
// `public` and are never named by a test: the migration SQL and the queries
// are unqualified, so they resolve to the test schema. The extensions (vector,
// pg_trgm, unaccent) stay in `public` and are shared.
//
// On the Mini the default URL goes to dbproxy on loopback with the caller
// token from SOLENOID_DBPROXY_TOKEN. Anywhere else (CI) set TEST_DATABASE_URL
// to any Postgres 18 with pgvector.
import { SQL } from "bun";
import { openDb, runMigrations, type Db } from "./index";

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
const PREFIX = "test_";
// A run that died leaves its schemas behind; the next run drops day-old ones.
const STALE_SECONDS = 24 * 60 * 60;
let swept = false;

async function sweepStale(admin: SQL): Promise<void> {
  if (swept) return;
  swept = true;
  const rows = (await admin.unsafe(
    "SELECT nspname FROM pg_namespace WHERE nspname LIKE 'test\\_%'",
  )) as { nspname: string }[];
  const cutoff = Math.floor(Date.now() / 1000) - STALE_SECONDS;
  for (const { nspname } of rows) {
    const made = /^test_[a-z0-9_]*_t([0-9a-z]+)_[a-z0-9]+$/.exec(nspname)?.[1];
    if (made && parseInt(made, 36) < cutoff) {
      await admin.unsafe(`DROP SCHEMA IF EXISTS "${nspname}" CASCADE`);
    }
  }
}

export async function createTestDb(
  name: string,
  base: string = testDatabaseUrl(),
): Promise<{ db: Db; name: string; teardown: () => Promise<void> }> {
  const safe = name.replace(/[^a-z0-9]/gi, "_").toLowerCase().slice(0, 30);
  const stamp = Math.floor(Date.now() / 1000).toString(36);
  // [a-z0-9_] only, so inlining it into DDL below is safe.
  const schema = `${PREFIX}${safe}_t${stamp}_${Math.random().toString(36).slice(2, 8)}`;

  const admin = new SQL(base, { max: 1 });
  // Already there on the Studio; a bare CI server needs them made, in public,
  // before any test schema is first on the path.
  for (const ext of ["vector", "pg_trgm", "unaccent"]) {
    await admin.unsafe(`CREATE EXTENSION IF NOT EXISTS ${ext} SCHEMA public`);
  }
  await sweepStale(admin);
  await admin.unsafe(`CREATE SCHEMA "${schema}"`);

  const db = connectTestDb(schema, base);
  try {
    // Never migrate unless the connection really is in the test schema: a
    // proxy that dropped search_path would otherwise put this in `public`.
    const [where] = (await db.$client.unsafe("SELECT current_schema() AS s")) as { s: string }[];
    if (where?.s !== schema) {
      throw new Error(
        `Test connection is in schema "${where?.s}", not "${schema}": search_path did not reach the server ` +
          "(dbproxy older than the search_path forwarding change?). Refusing to run.",
      );
    }
    await runMigrations(db);
  } catch (err) {
    await db.$client.close();
    await admin.unsafe(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await admin.close();
    throw err;
  }
  return {
    db,
    name: schema,
    teardown: async () => {
      await db.$client.close();
      await admin.unsafe(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await admin.close();
    },
  };
}

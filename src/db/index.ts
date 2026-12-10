// The database handle.
//
// Postgres via Bun's built-in SQL client (drizzle-orm/bun-sql). Connections
// are lazy: the client connects on the first query and the connection pool is
// the driver's. Migrations are applied explicitly at boot by the server, the
// worker and the migrate script — getDb() only opens the handle, so boot code
// must `await initDb()` (or the server must await its own migration step)
// before serving. The worker pauses and resumes around database outages via
// the same init path.
import { SQL } from "bun";
import { drizzle, type BunSQLDatabase } from "drizzle-orm/bun-sql";
import { migrate } from "drizzle-orm/bun-sql/migrator";
import * as schema from "./schema";

export * as schema from "./schema";
export { ulid, okfObjectId, okfFieldId, okfFieldIds } from "./ids";

export type Db = BunSQLDatabase<typeof schema> & { $client: SQL };

export const DEFAULT_DATABASE_URL =
  process.env.DATABASE_URL ?? "postgres://postgres:postgres@localhost:5432/solenoid";
const MIGRATIONS_FOLDER = "./drizzle";

/** Open a connection handle. The connection opens lazily on first query. */
export function openDb(url: string = DEFAULT_DATABASE_URL): Db {
  const client = new SQL(url);
  return drizzle({ client, schema, casing: "snake_case" }) as Db;
}

/** Apply every pending migration. Safe to call on every boot. */
export async function runMigrations(db: Db, folder: string = MIGRATIONS_FOLDER): Promise<void> {
  await migrate(db, { migrationsFolder: folder });
}

/** A migrated database, ready to use. The normal entry point. */
export async function initDb(url: string = DEFAULT_DATABASE_URL): Promise<Db> {
  const db = openDb(url);
  await runMigrations(db);
  return db;
}

/** An unmigrated handle, for the migrate script and tests. */
export function createDb(url: string = DEFAULT_DATABASE_URL): Db {
  return openDb(url);
}

let shared: Db | undefined;

/** The process-wide handle. Opened lazily; migrations run at boot, not here. */
export function getDb(): Db {
  shared ??= openDb();
  return shared;
}

/** Cheap reachability probe for health checks. Never throws. */
export async function pingDb(db: Db): Promise<{ ok: boolean; error: string | null }> {
  try {
    await db.execute("SELECT 1");
    return { ok: true, error: null };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

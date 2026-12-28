// The database handle.
//
// Postgres via Bun's built-in SQL client (drizzle-orm/bun-sql). Connections
// are lazy: the client connects on the first query and the connection pool is
// the driver's. Migrations are applied explicitly at boot by the server, the
// worker and the migrate script (`await runMigrations(getDb())`) — getDb()
// only opens the handle.
import { SQL } from "bun";
import { drizzle, type BunSQLDatabase } from "drizzle-orm/bun-sql";
import { migrate } from "drizzle-orm/bun-sql/migrator";
import * as schema from "./schema";

export * as schema from "./schema";
export { ulid, okfObjectId, okfFieldId, okfFieldIds } from "./ids";

export type Db = BunSQLDatabase<typeof schema> & { $client: SQL };

export const DEFAULT_DATABASE_URL =
  process.env.DATABASE_URL ?? "postgres://postgres:postgres@localhost:5432/solenoid";
export const MIGRATIONS_FOLDER = "./drizzle";

/**
 * Open a connection handle. The connection opens lazily on first query.
 * `searchPath` is sent as a startup parameter, so every pooled connection gets
 * it (dbproxy forwards it); the tests use it to work in a schema of their own.
 */
/** A database URL fit to print: the password is a credential and is left out. */
export function describeDatabase(url: string): string {
  try {
    const parsed = new URL(url);
    if (parsed.password) parsed.password = "***";
    return parsed.toString();
  } catch {
    return url.replace(/:\/\/([^:@/]*):[^@/]*@/, "://$1:***@");
  }
}

export function openDb(url: string = DEFAULT_DATABASE_URL, opts: { searchPath?: string; max?: number } = {}): Db {
  const client = new SQL(url, {
    ...(opts.searchPath ? { connection: { search_path: opts.searchPath } } : {}),
    ...(opts.max ? { max: opts.max } : {}),
  });
  return drizzle({ client, schema, casing: "snake_case" }) as Db;
}

/**
 * Apply every pending migration. Safe to call on every boot. The migration
 * SQL names no schema, so it lands in the connection's current schema, and the
 * applied-migrations table is kept there with it: `public` for the
 * application, and a schema of its own for each test file.
 */
export async function runMigrations(db: Db, folder: string = MIGRATIONS_FOLDER): Promise<void> {
  // The server and the worker both migrate at boot and may start together.
  // A session lock, held on a connection of its own, makes the second wait
  // for the first and then find nothing left to apply.
  const lock = await db.$client.reserve();
  try {
    const [row] = (await lock.unsafe(
      "SELECT current_schema() AS schema, pg_advisory_lock(hashtext('solenoid-migrate:' || current_schema())) AS locked",
    )) as { schema: string }[];
    // Run on the reserved connection too. Using the pool here can wait for a
    // different connection (and deadlocks a pool with max: 1), while the
    // advisory lock only protects the session that acquired it.
    const migrationDb = drizzle({ client: lock, schema, casing: "snake_case" });
    await migrate(migrationDb, { migrationsFolder: folder, migrationsSchema: row!.schema });
  } finally {
    try {
      await lock.unsafe("SELECT pg_advisory_unlock(hashtext('solenoid-migrate:' || current_schema()))");
      lock.release();
    } catch (error) {
      // Do not return a session that may still hold the advisory lock to the pool.
      await lock.close({ timeout: 0 });
      throw error;
    }
  }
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

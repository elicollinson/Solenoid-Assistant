// Throwaway database per test file. The suite never touches a shared database.
//
// Each call creates a fresh database (unique name), applies the full migration
// chain, and returns a Db handle plus a teardown that drops it.
import { SQL } from "bun";
import { initDb, type Db } from "./index";

export const TEST_DATABASE_URL =
  process.env.TEST_DATABASE_URL ?? "postgres://postgres:solenoid-test@localhost:55432/solenoid_test";

function databaseUrl(base: string, name: string): string {
  const url = new URL(base);
  url.pathname = `/${name}`;
  return url.toString();
}

export async function createTestDb(
  name: string,
  base: string = TEST_DATABASE_URL,
): Promise<{ db: Db; name: string; teardown: () => Promise<void> }> {
  const safe = name.replace(/[^a-z0-9]/gi, "_").toLowerCase().slice(0, 40);
  const dbName = `solenoid_test_${safe}_${Math.random().toString(36).slice(2, 8)}`;
  const admin = new SQL(databaseUrl(base, "solenoid_test"));
  // dbName is regex-validated above ([a-z0-9_]), so inline interpolation is safe.
  await admin.unsafe(`CREATE DATABASE "${dbName}"`);
  const db = await initDb(databaseUrl(base, dbName));
  return {
    db,
    name: dbName,
    teardown: async () => {
      await admin.unsafe(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`);
      await admin.close();
    },
  };
}

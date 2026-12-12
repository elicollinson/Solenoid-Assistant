#!/usr/bin/env bun
// Apply every pending migration to the database named by DATABASE_URL.
import { DEFAULT_DATABASE_URL, describeDatabase, initDb, pingDb } from "../src/db";
import { rawGet } from "../src/db/raw";
import { ensureBuiltinSkills } from "../src/db/skills";
import { linkCatalogSkills } from "../src/workflows/v2/link";
import { configureLogging, flushLogs, log, shutdownLogging } from "../src/core/logger";

// A one-shot compose service is still a service, and the run that failed to
// migrate is exactly the one you go looking for later.
configureLogging({ service: "solenoid-migrate" });
const migrations = log.child("migrate");

const url = process.argv[2] ?? DEFAULT_DATABASE_URL;
const db = await initDb(url);

const seededSkills = await ensureBuiltinSkills(db);
// A catalogued workflow whose work is a skill is pointed at it, where its row
// exists. Additive: one already linked is left alone.
await linkCatalogSkills(db);

const tables = await rawGet<{ n: number }>(db, `SELECT COUNT(*) AS n FROM information_schema.tables WHERE table_schema = current_schema()`);
const views = await rawGet<{ n: number }>(db, `SELECT COUNT(*) AS n FROM information_schema.views WHERE table_schema = current_schema()`);
const health = await pingDb(db);

migrations.ok(`migrated ${describeDatabase(url)} - ${tables?.n ?? 0} tables, ${views?.n ?? 0} views`, {
  database: url,
  tables: tables?.n ?? 0,
  views: views?.n ?? 0,
  seededSkills: seededSkills.added,
  pingOk: health.ok,
  pingError: health.error,
});
await db.$client.close();

await flushLogs();
await shutdownLogging();

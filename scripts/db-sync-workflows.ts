#!/usr/bin/env bun
// Put the workflow catalog into the database — deliberately, by a person.
//
// This used to happen on every server boot, and that was a bug with teeth: the
// database became a cache of src/workflows/catalog.ts, so a schedule somebody
// set through the screen, or asked the agent for, was overwritten on the next
// restart — and where the catalog said `rrule: null`, deleted outright with
// nothing logged. A record a restart can rewrite is not a record.
//
// So it is a script. Run it after adding a workflow to the catalog; boot only
// LOOKS now, and warns about anything unseeded.
//
// Safe to re-run and additive. Existing rows keep their schedule exactly as it
// is, including where the catalog disagrees — see `upsertSchedule` in
// src/workflows/sync.ts.
import { DEFAULT_DATABASE_URL, describeDatabase, initDb } from "../src/db";
import { ensureBuiltinSkills } from "../src/db/skills";
import { syncWorkflowCatalog } from "../src/workflows/sync";
import { linkCatalogSkills } from "../src/workflows/v2/link";

const args = process.argv.slice(2);
const path = args.find(arg => !arg.startsWith("--")) ?? DEFAULT_DATABASE_URL;
const db = await initDb(path);

const { added, updated } = await syncWorkflowCatalog(db, new Date(), { registerOnly: args.includes("--register-only") });
// The rows now exist, so the workflows whose work is a skill can be pointed at
// it. Additive, like the sync: one already linked is left alone.
await ensureBuiltinSkills(db);
const { linked } = await linkCatalogSkills(db);
console.log(
  `synced ${describeDatabase(path)} — ${added} added, ${updated} updated. ` +
    "Schedules already in the database were left alone." +
    (linked.length ? ` Linked to their skill: ${linked.join(", ")}.` : ""),
);

await db.$client.close();

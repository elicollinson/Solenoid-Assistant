#!/usr/bin/env bun
// Generate a migration, then strip the `"public".` qualifier drizzle-kit puts
// on foreign-key targets. Migration SQL names no schema: the application runs
// it in `public`, and each test file runs the same SQL in a schema of its own
// (src/db/test.ts).
import { $ } from "bun";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const args = process.argv.slice(2);
await $`bun x drizzle-kit generate ${args}`;

for (const file of readdirSync("drizzle").filter((f) => f.endsWith(".sql"))) {
  const path = join("drizzle", file);
  const sql = readFileSync(path, "utf8");
  const stripped = sql.replaceAll('"public".', "");
  if (stripped !== sql) writeFileSync(path, stripped);
}

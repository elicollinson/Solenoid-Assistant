#!/usr/bin/env bun
// Take one SimpleFin snapshot by hand.
//
// The worker syncs on a six-hour timer and at boot; this is for right now —
// first setup, after changing the connection, or when someone wants the numbers
// fresh before the timer's due. It spends one of SimpleFin's 24 daily requests,
// the same as any scheduled sync, and is safe to re-run: rows upsert on the
// SimpleFin natural keys, so a second run moves nothing.
//
//   bun run finance:sync                 # the default database
//   bun run finance:sync -- <url>        # a named database URL
import { DEFAULT_DATABASE_URL, describeDatabase, initDb } from "../src/db";
import { syncFinance } from "../src/finance/sync";

const args = process.argv.slice(2);
const path = args.find((arg) => !arg.startsWith("--")) ?? DEFAULT_DATABASE_URL;
const db = await initDb(path);
const result = await syncFinance(db);
await db.$client.close();

if (result.status === "ok") {
  console.log(
    `synced ${describeDatabase(path)} — ${result.accounts} accounts, ${result.transactions} transactions` +
      (result.errors.length ? `; bridge errors: ${result.errors.join(" | ")}` : "") +
      (result.apiMessage ? `; ${result.apiMessage}` : ""),
  );
} else {
  console.error(`sync failed: ${result.message}`);
  process.exit(1);
}
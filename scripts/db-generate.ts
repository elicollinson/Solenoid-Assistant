#!/usr/bin/env bun
// Generate a migration. drizzle-kit cannot emit STRICT tables; Postgres does not
// have STRICT, so there is no post-processing step.
import { $ } from "bun";

const args = process.argv.slice(2);
await $`bun x drizzle-kit generate ${args}`;

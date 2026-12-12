#!/usr/bin/env bun
// A drill rig for the workflow runtime: a throwaway database, stand-in
// screenshots, and a stand-in model server that plays the two screenshot
// skills. With it the real server and worker run every failure and recovery
// path on demand, with no model, no Photos library and nothing written
// anywhere that matters. docs/workflows-v2-runbook.md walks through it.
//
//   bun run scripts/workflow-drill.ts setup [count]   a fresh drill database with `count` screenshots (default 6)
//   bun run scripts/workflow-drill.ts model           the stand-in model server, on 127.0.0.1:8799
//   bun run scripts/workflow-drill.ts set <mode>      how the stand-in model behaves from now on
//   bun run scripts/workflow-drill.ts status          the latest run and its subagents, from the database
//   bun run scripts/workflow-drill.ts revoke          retire the workflow's collections.write rule, so a save has no answer
//   bun run scripts/workflow-drill.ts edit-skill      edit the subagent's skill, which bumps its revision
//   bun run scripts/workflow-drill.ts skill-off|skill-on   switch the subagent's skill off or back on
//   bun run scripts/workflow-drill.ts drop <uuid>     remove one stand-in screenshot from the source store
//
// Modes: ok | slow | down | nonsense | lazy-parent
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const DIR = resolve("data/drill");
// The drill database is a throwaway Postgres database on the local test container.
const DB = process.env.DRILL_DATABASE_URL ?? "postgres://postgres:solenoid-test@localhost:55432/solenoid_drill";
const ASSETS = join(DIR, "assets");
const MODE_FILE = join(DIR, "mode");
const PORT = 8799;
const MODES = ["ok", "slow", "down", "nonsense", "lazy-parent"] as const;
type Mode = (typeof MODES)[number];

/** What each mode does, for `set` and for the model's own startup line. */
const MODE_HELP: Record<Mode, string> = {
  ok: "both skills behave: the parent fetches and queues, each subagent saves and answers",
  slow: "each subagent's model call, and each chat reply, takes 20 seconds, so there is time to act on a run in flight",
  down: "every model call answers 503, as a model server that has gone away does",
  nonsense: "each subagent answers with an outcome its skill does not allow",
  "lazy-parent": "the parent fetches over and over and never queues, until it runs out of steps",
};

/** The environment that points the app at the drill database and the stand-in model. */
const ENV = {
  DATABASE_URL: DB,
  SOURCE_ASSET_DIR: ASSETS,
  LLM_PROVIDER: "omlx",
  MODEL: "drill",
  LLM_ROUTES: '[{"provider":"omlx","model":"drill"}]',
  OMLX_BASE_URL: `http://127.0.0.1:${PORT}/v1`,
  // Nothing in a drill leaves this machine: no screen, no traces, no log store, no push.
  MODEL_ARMOR_ENABLED: "false",
  PHOENIX_TRACING_ENABLED: "false",
  VICTORIALOGS_ENABLED: "false",
  PUSHOVER_ENABLED: "false",
};

const mode = (): Mode => {
  const saved = existsSync(MODE_FILE) ? readFileSync(MODE_FILE, "utf8").trim() : "ok";
  return (MODES as readonly string[]).includes(saved) ? (saved as Mode) : "ok";
};

const [command, argument] = process.argv.slice(2);

if (command === "setup") {
  Object.assign(process.env, ENV);
  rmSync(DIR, { recursive: true, force: true });
  mkdirSync(ASSETS, { recursive: true });
  writeFileSync(MODE_FILE, "ok");
  const { initDb } = await import("../src/db");
  const { ensureBuiltinSkills } = await import("../src/db/skills");
  const { syncWorkflowCatalog } = await import("../src/workflows/sync");
  const { linkCatalogSkills } = await import("../src/workflows/v2/link");
  const { assetPath } = await import("../src/sources/assets");
  const { completeInventory, putRecord } = await import("../src/sources/store");

  const db = await initDb(DB);
  await syncWorkflowCatalog(db);
  await ensureBuiltinSkills(db);
  await linkCatalogSkills(db);

  // One transparent pixel, made distinct per screenshot so each has its own hash.
  const pixel = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==", "base64");
  const count = Math.max(1, Math.min(Number(argument) || 6, 500));
  const now = Date.now();
  const ids: string[] = [];
  for (let i = 1; i <= count; i++) {
    const uuid = `drill-${String(i).padStart(3, "0")}`;
    const bytes = Buffer.concat([pixel, Buffer.from(uuid)]);
    const hash = createHash("sha256").update(bytes).digest("hex");
    // Spread back over the last few hours, oldest first, inside the default 24-hour window.
    const date = new Date(now - (count - i + 1) * 10 * 60_000).toISOString();
    writeFileSync(assetPath(hash, ".png"), bytes);
    await putRecord("photos", uuid, { uuid, filename: `${uuid}.png`, date, width: 1, height: 1, hash, extension: ".png" }, date, db);
    ids.push(uuid);
  }
  await completeInventory("photos", ids, new Date(now - 7 * 24 * 3600_000).toISOString(), new Date(now).toISOString(), db);
  await db.$client.close();

  console.log(`Drill database at ${DB} with ${count} stand-in screenshots.\n`);
  console.log("In every terminal you use for the drill, set:\n");
  console.log(`export ${Object.entries(ENV).map(([key, value]) => `${key}='${value}'`).join(" \\\n       ")}\n`);
  console.log("Then: `bun run scripts/workflow-drill.ts model` in one terminal, and `bun start` in another.");
} else if (command === "model") {
  let calls = 0;
  const say = (content: string) => ({ content, toolCalls: [] as { name: string; arguments: unknown }[] });
  const call = (name: string, args: unknown) => ({ content: "", toolCalls: [{ name, arguments: args }] });
  const text = (content: unknown): string =>
    typeof content === "string"
      ? content
      : Array.isArray(content)
        ? content.map((part) => (part as { text?: string }).text ?? "").join("\n")
        : "";

  Bun.serve({
    port: PORT,
    hostname: "127.0.0.1",
    // A slow call is the point of one of the modes.
    idleTimeout: 120,
    async fetch(request) {
      if (!new URL(request.url).pathname.endsWith("/chat/completions")) return Response.json({ data: [{ id: "drill" }] });
      const body = (await request.json()) as { messages: Array<{ role: string; content: unknown; tool_calls?: unknown[] }> };
      const how = mode();
      if (how === "down") return new Response("the stand-in model server is down", { status: 503 });

      const system = text(body.messages.find((m) => m.role === "system")?.content);
      const skill = /# Skill: .*\((\S+)\)/.exec(system)?.[1] ?? "chat";
      const users = body.messages.filter((m) => m.role === "user").map((m) => text(m.content));
      const said = users.at(-1) ?? "";
      const step = body.messages.filter((m) => m.role === "assistant").length;
      const lastTool = text(body.messages.filter((m) => m.role === "tool").at(-1)?.content);

      let reply: ReturnType<typeof say>;
      if (skill === "screenshot-ingestion") {
        if (said.startsWith("Your subagents have finished")) {
          // One retry of the failed list, as the skill's instructions say: the second queue call is it.
          const failed = /failed: (\{.*\})/.exec(said)?.[1];
          const queued = body.messages.filter((m) => JSON.stringify(m.tool_calls ?? "").includes("subagents_queue")).length;
          reply = failed && queued < 2
            ? call("subagents_queue", { skill: "ingest-screenshot", items: JSON.parse(failed) })
            : say("Went through the window. The counts are in the summary above.");
        } else if (said.startsWith("This run was stopped")) {
          reply = say("Carried on. Nothing more to queue.");
        } else if (said.startsWith("This is your last turn")) {
          reply = say("I ran out of steps before queueing anything.");
        } else if (how === "lazy-parent" || step === 0) {
          reply = call("photos_fetch_screenshots", {});
        } else if (step === 1) {
          const list = (JSON.parse(lastTool) as { list: { count: number } }).list;
          reply = list.count === 0 ? say("Nothing new in the window.") : call("subagents_queue", { skill: "ingest-screenshot", items: list });
        } else {
          reply = say("Queued.");
        }
      } else if (skill === "ingest-screenshot") {
        if (how === "slow") await Bun.sleep(20_000);
        const uuid = /Screenshot uuid: (\S+)/.exec(users[0] ?? "")?.[1] ?? "unknown";
        const saved = body.messages.some((m) => m.role === "tool");
        if (how === "nonsense") reply = call("submit_result", { outcome: "perhaps" });
        else if (!saved) {
          reply = call("collections_save_screenshot", {
            uuid,
            classification: { classification: "Movie", name: `Drill film ${uuid}` },
            contentCard: { name: `Drill film ${uuid}`, type: "Movie", description: "A stand-in film for a drill.", coverImageUrl: "", url: `https://example.com/${uuid}` },
            collection: "movie",
          });
        } else if (/NOTHING WAS WRITTEN/.test(lastTool)) {
          reply = call("submit_result", { outcome: "rejected", reason: "saving was not permitted" });
        } else {
          reply = call("submit_result", { outcome: "saved", name: `Drill film ${uuid}` });
        }
      } else {
        // Chat, slow too, so a chat turn lasts long enough to watch the queue wait for it.
        if (how === "slow") await Bun.sleep(20_000);
        reply = say("This is the drill's stand-in model. It only plays the screenshot workflow.");
      }

      console.log(`${new Date().toISOString().slice(11, 19)} ${how.padEnd(11)} ${skill.padEnd(22)} step ${step} -> ${reply.toolCalls[0]?.name ?? "answer"}`);
      const chunks = [
        {
          choices: [{
            index: 0,
            delta: {
              role: "assistant",
              ...(reply.content ? { content: reply.content } : {}),
              ...(reply.toolCalls.length
                ? { tool_calls: reply.toolCalls.map((tool, index) => ({ index, id: `call_${++calls}`, type: "function", function: { name: tool.name, arguments: JSON.stringify(tool.arguments) } })) }
                : {}),
            },
          }],
        },
        { choices: [{ index: 0, delta: {}, finish_reason: reply.toolCalls.length ? "tool_calls" : "stop" }] },
        { choices: [], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } },
      ];
      return new Response(`${chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("")}data: [DONE]\n\n`, {
        headers: { "content-type": "text/event-stream" },
      });
    },
  });
  console.log(`Stand-in model on http://127.0.0.1:${PORT}/v1, mode "${mode()}": ${MODE_HELP[mode()]}.`);
  console.log("Change it from another terminal with `bun run scripts/workflow-drill.ts set <mode>`.");
} else if (command === "set") {
  if (!(MODES as readonly string[]).includes(argument ?? "")) {
    console.error(`Pick one of:\n${MODES.map((m) => `  ${m.padEnd(12)} ${MODE_HELP[m]}`).join("\n")}`);
    process.exit(1);
  }
  mkdirSync(DIR, { recursive: true });
  writeFileSync(MODE_FILE, argument!);
  console.log(`Mode is now "${argument}": ${MODE_HELP[argument as Mode]}.`);
} else if (command === "status") {
  Object.assign(process.env, ENV);
  const { createDb } = await import("../src/db");
  const { rawGet, rawAll } = await import("../src/db/raw");
  const db = createDb(DB);
  const run = await rawGet<{ id: string; ordinal: number; state: string; error: string | null }>(
    db,
    "SELECT id, ordinal, state, error FROM workflow_runs ORDER BY started_at DESC NULLS LAST, id DESC LIMIT 1",
  );
  if (!run) {
    console.log("No run yet.");
  } else {
    const rows = await rawAll<{ role: string; key: string; state: string; attempts: number; error: string | null; pause: string | null }>(
      db,
      "SELECT role, key, state, attempts, error, pause FROM agent_runs WHERE root_id = ? ORDER BY created_at, id",
      [run.id],
    );
    console.log(`Run ${run.ordinal} is "${run.state}" on the screen${run.error ? ` (${run.error})` : ""}.`);
    for (const row of rows) {
      const aside = row.pause ? `paused on ${(JSON.parse(row.pause) as { capability: string }).capability}` : (row.error ?? "");
      console.log(`  ${row.role.padEnd(6)} ${row.key.padEnd(12)} ${row.state.padEnd(10)} attempts ${row.attempts}  ${aside}`);
    }
    const saved = await rawGet<{ n: number }>(db, "SELECT COUNT(*) AS n FROM collection_sources");
    const open = await rawAll<{ title: string }>(db, "SELECT title FROM decisions WHERE state = 'open'");
    console.log(`Saved to Collections: ${saved?.n ?? 0}. Open questions: ${open.length ? open.map((q) => q.title).join("; ") : "none"}.`);
  }
  await db.$client.close();
} else if (command === "revoke" || command === "edit-skill" || command === "skill-off" || command === "skill-on" || command === "drop") {
  // The things a person or the agent would do through the screen or chat, done
  // directly so a drill can be timed against a run in flight.
  Object.assign(process.env, ENV);
  const { createDb } = await import("../src/db");
  const { updateSkill, getSkillBySlug } = await import("../src/db/skills");
  const { revokeWorkflowPermission } = await import("../src/db/mutations/workflows");
  const { putRecord } = await import("../src/sources/store");
  const db = createDb(DB);
  if (command === "revoke") {
    await revokeWorkflowPermission(db, "screenshot-ingestion", "collections.write");
    console.log('Retired the collections.write rule for screenshot-ingestion. A save now has no answer and will pause.');
  } else if (command === "edit-skill") {
    const before = await getSkillBySlug(db, "ingest-screenshot", { includeDisabled: true });
    const edited = await updateSkill(db, "ingest-screenshot", { instructions: `${before!.instructions}\n\nEdited for a drill at ${new Date().toISOString()}.` });
    console.log(`ingest-screenshot is now at revision ${edited.revision}. Queued subagents will fail as "skill changed", and the workflow needs approving again.`);
  } else if (command === "skill-off" || command === "skill-on") {
    await updateSkill(db, "ingest-screenshot", { enabled: command === "skill-on" });
    console.log(`ingest-screenshot is switched ${command === "skill-on" ? "on" : "off"}.`);
  } else {
    if (!argument) {
      console.error("Which screenshot? For example: drop drill-003");
      process.exit(1);
    }
    await putRecord("photos", argument, null, new Date().toISOString(), db);
    console.log(`${argument} is gone from the source store.`);
  }
  await db.$client.close();
} else {
  console.error("Usage: bun run scripts/workflow-drill.ts setup [count] | model | set <mode> | status | revoke | edit-skill | skill-off | skill-on | drop <uuid>");
  process.exit(1);
}

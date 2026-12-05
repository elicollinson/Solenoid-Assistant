// Checkpoints as a log, in this app's own store.
//
// What these guard: a row holds a change and a session reads back whole; a
// long session's storage grows with the conversation; the server and the
// worker can save to one file without losing each other's rows; the last
// thing said is found without folding the whole log; and the migration that
// introduced the format removed the chats written before it, and nothing else.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ChatMessage } from "@elicollinson/solenoid-engine";
import { eq } from "drizzle-orm";
import { DrizzleCheckpointStore, findInSessionTail, loadSessionLists } from "./chatCheckpoints";
import { createDb, runMigrations, type Db } from "./index";
import * as s from "./schema";

const DEVICE = { id: "test", name: "test" };
let dir: string;
let db: Db;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "solenoid-cplog-"));
  db = createDb(join(dir, "test.db"));
  runMigrations(db);
});
afterEach(() => {
  db.$client.close();
  rmSync(dir, { recursive: true, force: true });
});

const user = (content: string): ChatMessage => ({ role: "user", content });
const assistant = (content: string): ChatMessage => ({ role: "assistant", content });
const save = (store: DrizzleCheckpointStore, transcript: ChatMessage[], sessionId = "s1") =>
  store.save({ sessionId, status: "running", kind: "step_tools", device: DEVICE, transcript, thread: [] });
const rows = (sessionId = "s1") =>
  db.select().from(s.chatCheckpoints).where(eq(s.chatCheckpoints.sessionId, sessionId)).orderBy(s.chatCheckpoints.seq).all();

describe("the checkpoint store", () => {
  test("stores each save as a change and loads the session back whole", async () => {
    const store = new DrizzleCheckpointStore(db);
    await save(store, [user("q")]);
    await save(store, [user("q"), assistant("working")]);
    await save(store, [user("q"), assistant("working"), assistant("done")]);
    expect(rows().map((row) => row.transcript)).toEqual([
      { keep: 0, add: [user("q")] },
      { keep: 1, add: [assistant("working")] },
      { keep: 2, add: [assistant("done")] },
    ]);
    const loaded = await store.load("s1");
    expect(loaded?.checkpoint.seq).toBe(3);
    expect(loaded?.checkpoint.transcript).toEqual([user("q"), assistant("working"), assistant("done")]);
    expect(loadSessionLists(db, "s1").transcript).toHaveLength(3);
  });

  test("fifty steps grow storage with the conversation, not its square", async () => {
    const store = new DrizzleCheckpointStore(db);
    const transcript: ChatMessage[] = [user("start")];
    const sizes: number[] = [];
    for (let step = 0; step < 50; step++) {
      transcript.push(assistant(`step ${step} ${"x".repeat(500)}`));
      await save(store, [...transcript]);
      sizes.push(store.storedBytes("s1"));
    }
    // Each step adds about its own message. A snapshot per step would have added the whole transcript.
    expect(sizes[49]! - sizes[48]!).toBeLessThan(700);
    expect(sizes[49]!).toBeLessThan(50 * 700);
    expect((await store.load("s1"))?.checkpoint.transcript).toHaveLength(51);
  });

  test("two processes saving to one file each see the other's rows", async () => {
    const server = new DrizzleCheckpointStore(db);
    const workerDb = createDb(join(dir, "test.db"));
    try {
      const worker = new DrizzleCheckpointStore(workerDb);
      await save(server, [user("a")]);
      await save(worker, [user("a"), assistant("b")]);
      // The server's memory is one save behind; it must notice rather than store a wrong change.
      await save(server, [user("a"), assistant("b"), user("c")]);
      expect(rows().at(-1)!.transcript).toEqual({ keep: 2, add: [user("c")] });
      expect((await worker.load("s1"))?.checkpoint.transcript).toEqual([user("a"), assistant("b"), user("c")]);
    } finally {
      workerDb.$client.close();
    }
  });

  test("the last thing said is found from the end of the log", async () => {
    const store = new DrizzleCheckpointStore(db);
    const transcript: ChatMessage[] = [];
    for (let turn = 0; turn < 40; turn++) {
      transcript.push(user(`question ${turn}`), assistant(`answer ${turn}`));
      await save(store, [...transcript]);
    }
    // A rollback: the newest row adds nothing, and the answer is in an older one.
    await save(store, transcript.slice(0, -1));
    const said = (m: ChatMessage) => (m.role === "assistant" ? m.content : undefined);
    expect(findInSessionTail<ChatMessage, string>(db, "s1", "transcript", said)).toBe("answer 38");
    // Not in the newest dozen rows: the search goes on to the rest.
    const first = (m: ChatMessage) => (m.content === "question 0" ? "found" : undefined);
    expect(findInSessionTail<ChatMessage, string>(db, "s1", "transcript", first)).toBe("found");
    expect(findInSessionTail<ChatMessage, string>(db, "nobody", "transcript", said)).toBeUndefined();
  });

  test("deleting a session lets its id be used again from nothing", async () => {
    const store = new DrizzleCheckpointStore(db);
    await save(store, [user("a"), assistant("b")]);
    await store.delete("s1");
    await save(store, [user("fresh")]);
    expect((await store.load("s1"))?.checkpoint.transcript).toEqual([user("fresh")]);
  });
});

describe("the migration to the log", () => {
  test("removes chats written as snapshots and keeps a workflow run's transcript", () => {
    const old = createDb(":memory:");
    const partial = mkdtempSync(join(tmpdir(), "solenoid-cplog-mig-"));
    try {
      // The database as it stood before the change: every migration up to the one before it.
      mkdirSync(join(partial, "meta"));
      const journal = JSON.parse(readFileSync("drizzle/meta/_journal.json", "utf8"));
      journal.entries = journal.entries.filter((entry: { tag: string }) => entry.tag < "0018");
      writeFileSync(join(partial, "meta/_journal.json"), JSON.stringify(journal));
      for (const entry of journal.entries) copyFileSync(`drizzle/${entry.tag}.sql`, join(partial, `${entry.tag}.sql`));
      runMigrations(old, partial);

      const at = Date.parse("2026-11-01T00:00:00Z");
      const run = (sql: string, ...args: (string | number)[]) => old.$client.query(sql).run(...args);
      const conversation = (id: string) => {
        run("INSERT INTO entities (id, kind, created_at, updated_at) VALUES (?1, 'conversation', ?2, ?2)", id, at);
        run("INSERT INTO conversations (id, channel, started_at, trust_state, safety_state) VALUES (?1, 'agent_chat', ?2, 'trusted', 'clean')", id, at);
      };
      conversation("chat-1");
      conversation("run-transcript");
      run("INSERT INTO entities (id, kind, created_at, updated_at) VALUES ('wf', 'workflow', ?1, ?1)", at);
      run("INSERT INTO workflows (id, slug, name, trigger_kind, enabled, created_at) VALUES ('wf', 'w', 'W', 'on_demand', 1, ?1)", at);
      run("INSERT INTO entities (id, kind, created_at, updated_at) VALUES ('run-1', 'workflow_run', ?1, ?1)", at);
      run("INSERT INTO workflow_runs (id, workflow_id, ordinal, trigger, state, transcript_conversation_id) VALUES ('run-1', 'wf', 1, 'manual', 'done', 'run-transcript')");
      run("INSERT INTO chat_sessions (id, title, status, origin_device_id, origin_device_name, last_device_id, last_device_name, last_seq, created_at, updated_at) VALUES ('chat-1', 't', 'idle', 'd', 'd', 'd', 'd', 1, 'x', 'x')");
      run("INSERT INTO chat_checkpoints (session_id, seq, kind, device_id, device_name, committed, turn_start_seq, transcript, thread, created_at) VALUES ('chat-1', 1, 'turn_end', 'd', 'd', 0, 1, '[]', '[]', 'x')");

      runMigrations(old);
      const count = (table: string) => (old.$client.query(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
      expect(count("chat_checkpoints")).toBe(0);
      expect(count("chat_sessions")).toBe(0);
      expect(old.$client.query("SELECT id FROM conversations ORDER BY id").all()).toEqual([{ id: "run-transcript" }]);
      expect(old.$client.query("SELECT id FROM entities WHERE kind = 'conversation'").all()).toEqual([{ id: "run-transcript" }]);
      expect(count("workflow_runs")).toBe(1);
    } finally {
      old.$client.close();
      rmSync(partial, { recursive: true, force: true });
    }
  });
});

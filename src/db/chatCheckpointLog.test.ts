// Checkpoints as a log, in this app's own store.
//
// What these guard: a row holds a change and a session reads back whole; a
// long session's storage grows with the conversation; the server and the
// worker can save to one file without losing each other's rows; the last
// thing said is found without folding the whole log.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { ChatMessage } from "@elicollinson/solenoid-engine";
import { eq } from "drizzle-orm";
import { DrizzleCheckpointStore, findInSessionTail, loadSessionLists } from "./chatCheckpoints";
import type { Db } from "./index";
import { connectTestDb, createTestDb } from "./test";
import * as s from "./schema";

const DEVICE = { id: "test", name: "test" };
let db: Db;
let name: string;
let teardown: () => Promise<void>;


beforeEach(async () => {
  const t = await createTestDb("cplog");
  db = t.db;
  name = t.name;
  teardown = t.teardown;
});
afterEach(async () => {
  await teardown();
});

const user = (content: string): ChatMessage => ({ role: "user", content });
const assistant = (content: string): ChatMessage => ({ role: "assistant", content });
const save = (store: DrizzleCheckpointStore, transcript: ChatMessage[], sessionId = "s1") =>
  store.save({ sessionId, status: "running", kind: "step_tools", device: DEVICE, transcript, thread: [] });
const rows = async (sessionId = "s1") =>
  db.select().from(s.chatCheckpoints).where(eq(s.chatCheckpoints.sessionId, sessionId)).orderBy(s.chatCheckpoints.seq);

describe("the checkpoint store", () => {
  test("stores each save as a change and loads the session back whole", async () => {
    const store = new DrizzleCheckpointStore(db);
    await save(store, [user("q")]);
    await save(store, [user("q"), assistant("working")]);
    await save(store, [user("q"), assistant("working"), assistant("done")]);
    expect((await rows()).map((row) => row.transcript)).toEqual([
      { keep: 0, add: [user("q")] },
      { keep: 1, add: [assistant("working")] },
      { keep: 2, add: [assistant("done")] },
    ]);
    const loaded = await store.load("s1");
    expect(loaded?.checkpoint.seq).toBe(3);
    expect(loaded?.checkpoint.transcript).toEqual([user("q"), assistant("working"), assistant("done")]);
    expect((await loadSessionLists(db, "s1")).transcript).toHaveLength(3);
  });

  test("fifty steps grow storage with the conversation, not its square", async () => {
    const store = new DrizzleCheckpointStore(db);
    const transcript: ChatMessage[] = [user("start")];
    const sizes: number[] = [];
    for (let step = 0; step < 50; step++) {
      transcript.push(assistant(`step ${step} ${"x".repeat(500)}`));
      await save(store, [...transcript]);
      sizes.push(await store.storedBytes("s1"));
    }
    // Each step adds about its own message. A snapshot per step would have added the whole transcript.
    expect(sizes[49]! - sizes[48]!).toBeLessThan(700);
    expect(sizes[49]!).toBeLessThan(50 * 700);
    expect((await store.load("s1"))?.checkpoint.transcript).toHaveLength(51);
  });

  test("two processes saving to one file each see the other's rows", async () => {
    const server = new DrizzleCheckpointStore(db);
    const workerDb = connectTestDb(name);
    try {
      const worker = new DrizzleCheckpointStore(workerDb);
      await save(server, [user("a")]);
      await save(worker, [user("a"), assistant("b")]);
      // The server's memory is one save behind; it must notice rather than store a wrong change.
      await save(server, [user("a"), assistant("b"), user("c")]);
      expect((await rows()).at(-1)!.transcript).toEqual({ keep: 2, add: [user("c")] });
      expect((await worker.load("s1"))?.checkpoint.transcript).toEqual([user("a"), assistant("b"), user("c")]);
    } finally {
      await workerDb.$client.close();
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
    expect(await findInSessionTail<ChatMessage, string>(db, "s1", "transcript", said)).toBe("answer 38");
    // Not in the newest dozen rows: the search goes on to the rest.
    const first = (m: ChatMessage) => (m.content === "question 0" ? "found" : undefined);
    expect(await findInSessionTail<ChatMessage, string>(db, "s1", "transcript", first)).toBe("found");
    expect(await findInSessionTail<ChatMessage, string>(db, "nobody", "transcript", said)).toBeUndefined();
  });

  test("deleting a session lets its id be used again from nothing", async () => {
    const store = new DrizzleCheckpointStore(db);
    await save(store, [user("a"), assistant("b")]);
    await store.delete("s1");
    await save(store, [user("fresh")]);
    expect((await store.load("s1"))?.checkpoint.transcript).toEqual([user("fresh")]);
  });
});

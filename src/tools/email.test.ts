import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { Screener } from "@elicollinson/solenoid-engine";
import { eq } from "drizzle-orm";
import { readOnly } from "../core/toolGroups";
import type { Db } from "../db";
import * as s from "../db/schema";
import { createTestDb } from "../db/test";
import { ensureBuiltinSkills } from "../db/skills";
import { recordEmailAccountStatus } from "../email/accounts";
import { enqueueIngestionItems, processOneIngestionItem } from "../ingestion";
import { syncWorkflowCatalog } from "../workflows/sync";
import { linkCatalogSkills } from "../workflows/v2/link";
import { emailThreadResolver } from "../workflows/v2/references";
import { DrizzleListStore } from "../workflows/v2/store";
import { emailGroup } from "./email";
import { EMAIL_THREAD_KIND, emailThreadsGroup } from "./emailThreads";

let db: Db;
let teardown: () => Promise<void>;

const BASE = new Date("2026-12-12T18:00:00.000Z");

const allowScreener: Screener = async (input) => ({
  decision: "allow",
  boundary: input.boundary ?? "input",
  origin: input.origin ?? "external",
  authoredCharsRedacted: 0,
  assessment: {
    flagged: false,
    blocked: false,
    label: "BENIGN",
    score: 0.01,
    matchedFilters: [],
    provider: "model_armor",
  },
});

beforeEach(async () => {
  ({ db, teardown } = await createTestDb("email-tools"));
});

afterEach(async () => {
  await teardown();
});

async function callTool<T = unknown>(
  group: ReturnType<typeof emailGroup> | ReturnType<typeof emailThreadsGroup>,
  name: string,
  args: Record<string, unknown> = {},
): Promise<T> {
  const tool = group.tools.find((t) => t.definition.function.name === name);
  if (!tool) throw new Error(`Missing tool ${name}`);
  return (await tool.execute(args as never)) as T;
}

describe("email chat tool group", () => {
  test("lists accounts, lists threads, searches, reads thread, and manages spam rules", async () => {
    await recordEmailAccountStatus(
      db,
      {
        id: "icloud",
        address: "eli@icloud.com",
        label: "iCloud Mail",
        provider: "icloud",
        status: "ok",
        messageCount: 1,
        coverageFrom: "2026-12-01T00:00:00.000Z",
        coverageTo: BASE.toISOString(),
        backfillComplete: true,
      },
      BASE,
    );

    await enqueueIngestionItems(
      "email",
      [
        {
          externalId: "icloud:INBOX:1",
          threadId: "icloud:thr-1",
          direction: "inbound",
          fromAddr: "orders@bookshop.org",
          fromName: "Bookshop",
          toAddrs: ["eli@icloud.com"],
          subject: "Order #BK-9921 shipped",
          body: "Your copy of Dune is on its way via USPS.",
          account: "icloud",
          mailbox: "INBOX",
          isBulk: false,
          sentAt: "2026-12-12T17:00:00.000Z",
        },
      ],
      db,
      { now: BASE },
    );
    expect((await processOneIngestionItem(db, { screener: allowScreener, now: () => BASE })).outcome).toBe("clean");

    const group = emailGroup({ db });

    const accounts = await callTool<{ count: number; accounts: Array<{ id: string }> }>(group, "email_list_accounts");
    expect(accounts.count).toBe(1);
    expect(accounts.accounts[0]?.id).toBe("icloud");

    const threads = await callTool<{ count: number; rows: Array<{ threadId: string; subject: string }> }>(
      group,
      "email_list_threads",
      { account: "icloud" },
    );
    expect(threads.count).toBe(1);
    expect(threads.rows[0]?.threadId).toBe("icloud:thr-1");

    const search = await callTool<{ matched: number; results: Array<{ threadId: string }> }>(group, "email_search", {
      query: "BK-9921",
    });
    expect(search.matched).toBe(1);
    expect(search.results[0]?.threadId).toBe("icloud:thr-1");

    const detail = await callTool<{ found: boolean; messages: Array<{ body: string; trust: string }> }>(
      group,
      "email_read_thread",
      { threadId: "icloud:thr-1" },
    );
    expect(detail.found).toBe(true);
    expect(detail.messages[0]?.body).toContain("Dune");
    expect(detail.messages[0]?.trust).toBe("unknown");

    // Spam list write + read + remove
    const added = await callTool<{ created: boolean; rule: { id: string; pattern: string } }>(group, "email_spam_add", {
      kind: "domain",
      pattern: "spammy.example.com",
      reason: "Unwanted promos",
    });
    expect(added.created).toBe(true);
    expect(added.rule.pattern).toBe("spammy.example.com");

    const listed = await callTool<{ count: number }>(group, "email_spam_list");
    expect(listed.count).toBe(1);

    const removed = await callTool<{ removed: boolean }>(group, "email_spam_remove", { id: added.rule.id });
    expect(removed.removed).toBe(true);
    expect((await callTool<{ count: number }>(group, "email_spam_list")).count).toBe(0);

    // readOnly strips spam write tools cleanly.
    const ro = readOnly(group);
    expect(ro.tools.some((t) => t.kind === "write")).toBe(false);
    expect(ro.tools.map((t) => t.definition.function.name)).toEqual([
      "email_list_accounts",
      "email_list_threads",
      "email_search",
      "email_read_thread",
      "email_spam_list",
    ]);
  });
});

describe("email-extraction workflow tools & references", () => {
  test("email_threads_fetch builds private metadata-only list, skips bulk mail, and resolves privately", async () => {
    await enqueueIngestionItems(
      "email",
      [
        {
          externalId: "icloud:INBOX:10",
          threadId: "icloud:thr-real",
          direction: "inbound",
          fromAddr: "contractor@homefix.co",
          fromName: "Pat",
          toAddrs: ["eli@icloud.com"],
          subject: "Roof inspection Thursday 2pm",
          body: "Can you confirm gate code before Thursday 2pm?",
          account: "icloud",
          mailbox: "INBOX",
          isBulk: false,
          sentAt: "2026-12-12T15:00:00.000Z",
        },
        {
          externalId: "icloud:INBOX:11",
          threadId: "icloud:thr-bulk",
          direction: "inbound",
          fromAddr: "deals@store.com",
          toAddrs: ["eli@icloud.com"],
          subject: "Weekend sale",
          body: "50% off everything.",
          account: "icloud",
          mailbox: "INBOX",
          isBulk: true,
          sentAt: "2026-12-12T15:30:00.000Z",
        },
      ],
      db,
      { now: BASE },
    );
    expect((await processOneIngestionItem(db, { screener: allowScreener, now: () => BASE })).outcome).toBe("clean");
    expect((await processOneIngestionItem(db, { screener: allowScreener, now: () => BASE })).outcome).toBe("clean");

    const store = new DrizzleListStore(db);
    const group = emailThreadsGroup({ db, lists: store });
    const fetched = await callTool<{
      list: { id: string; count: number };
      threads: number;
      messages: number;
      skippedBulk: number;
    }>(group, "email_threads_fetch", {
      start: "2026-12-12T00:00:00.000Z",
      end: "2026-12-12T23:59:59.000Z",
    });

    expect(fetched.threads).toBe(1);
    expect(fetched.messages).toBe(1);
    expect(fetched.skippedBulk).toBe(1);

    const [storedList] = await db
      .select()
      .from(s.referenceLists)
      .where(eq(s.referenceLists.id, fetched.list.id));
    expect(storedList?.private).toBe(true);

    // No email text in parent return payload!
    expect(JSON.stringify(fetched)).not.toContain("gate code");
    expect(JSON.stringify(fetched)).not.toContain("Roof inspection");

    const listItems = (await store.read(fetched.list.id))!;
    expect(listItems).toHaveLength(1);
    expect(listItems[0]!.ref.kind).toBe(EMAIL_THREAD_KIND);

    // Reference resolver loads formatted thread with private=true and matching hash.
    const resolver = emailThreadResolver(db);
    expect(await resolver.exists!(listItems[0]!.ref)).toBe(true);
    const resolved = await resolver.resolve(listItems[0]!.ref);
    expect(resolved.private).toBe(true);
    expect(resolved.hash).toBe(listItems[0]!.ref.version!);
    expect(resolved.text).toContain("Roof inspection Thursday 2pm");
    expect(resolved.text).toContain("[trust:unknown]");
    expect(resolved.text).toContain("gate code");
  });

  test("seeds and links the built-in email-extraction workflow and skills", async () => {
    await syncWorkflowCatalog(db);
    await ensureBuiltinSkills(db);
    const linked = await linkCatalogSkills(db);
    expect(linked.linked).toContain("email-extraction");
  });
});

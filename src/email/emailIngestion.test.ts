import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { Screener } from "@elicollinson/solenoid-engine";
import type { Db } from "../db";
import { rawAll } from "../db/raw";
import * as s from "../db/schema";
import { createTestDb } from "../db/test";
import { createEmailRoutes } from "../http/routes/email";
import { createIngestionRoutes } from "../http/routes/ingestion";
import { enqueueIngestionItems, processOneIngestionItem } from "../ingestion";
import { sourceStatus } from "../sources/store";
import { addEmailSpamRule, isJunkMailbox, listEmailSpamRules, normalizeSpamPattern } from "./spam";

let db: Db;
let teardown: () => Promise<void>;
let oldIngestToken: string | undefined;

const BASE_TIME = new Date("2026-12-12T18:00:00.000Z");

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

const makeEmail = (overrides: Record<string, unknown> = {}) => ({
  externalId: "icloud:INBOX:101",
  threadId: "icloud:thread-101",
  direction: "inbound",
  fromAddr: "billing@acme.com",
  fromName: "Acme Billing",
  toAddrs: ["eli@icloud.com"],
  subject: "Your December invoice",
  body: "Invoice #8841 for $42.00 is attached.",
  account: "icloud",
  mailbox: "INBOX",
  isBulk: false,
  flags: ["seen"],
  provider: "icloud",
  attachments: [{ filename: "invoice-8841.pdf", mimeType: "application/pdf", sizeBytes: 18432 }],
  sentAt: "2026-12-12T17:30:00.000Z",
  ...overrides,
});

beforeEach(async () => {
  ({ db, teardown } = await createTestDb("email-ingestion"));
  oldIngestToken = process.env.SOURCE_INGEST_TOKEN;
  process.env.SOURCE_INGEST_TOKEN = "e".repeat(40);
});

afterEach(async () => {
  await teardown();
  if (oldIngestToken === undefined) delete process.env.SOURCE_INGEST_TOKEN;
  else process.env.SOURCE_INGEST_TOKEN = oldIngestToken;
});

describe("junk mailbox & spam rule normalization", () => {
  test("detects junk, spam, and trash folders across providers", () => {
    expect(isJunkMailbox("Junk")).toBe(true);
    expect(isJunkMailbox("[Gmail]/Spam")).toBe(true);
    expect(isJunkMailbox("[Gmail]/Trash")).toBe(true);
    expect(isJunkMailbox("Deleted Messages")).toBe(true);
    expect(isJunkMailbox("INBOX", ["\\Junk"])).toBe(true);
    expect(isJunkMailbox("CustomFolder", [], "\\Trash")).toBe(true);
    expect(isJunkMailbox("INBOX")).toBe(false);
    expect(isJunkMailbox("Archive")).toBe(false);
    expect(isJunkMailbox("Receipts/2026")).toBe(false);
  });

  test("normalizes address, domain, and subject rules and rejects invalid inputs", () => {
    expect(normalizeSpamPattern("address", "Promo <Deals@Spammer.COM>")).toBe("deals@spammer.com");
    expect(normalizeSpamPattern("domain", "@Marketing.Example.COM")).toBe("marketing.example.com");
    expect(normalizeSpamPattern("domain", "promo@deals.example.org")).toBe("deals.example.org");
    expect(normalizeSpamPattern("subject", "  Free   Crypto  Giveaway ")).toBe("free crypto giveaway");

    expect(() => normalizeSpamPattern("address", "not-an-email")).toThrow();
    expect(() => normalizeSpamPattern("domain", "localhost")).toThrow();
    expect(() => normalizeSpamPattern("subject", "a")).toThrow();
  });
});

describe("newest-first queue priority for historic backfill", () => {
  test("scans newly arrived live email ahead of earlier-enqueued historic backfill", async () => {
    const historic = makeEmail({
      externalId: "icloud:Archive:1",
      threadId: "icloud:old-thread",
      subject: "Old 2023 receipt",
      body: "Bought coffee in 2023",
      sentAt: "2023-04-15T10:00:00.000Z",
    });
    const live = makeEmail({
      externalId: "icloud:INBOX:999",
      threadId: "icloud:live-thread",
      subject: "Flight gate change",
      body: "Your flight departs from Gate B12.",
      sentAt: "2026-12-12T17:59:00.000Z",
    });

    // Historic email is enqueued FIRST, live email is enqueued SECOND.
    await enqueueIngestionItems("email", [historic], db, { now: new Date("2026-12-12T17:58:00.000Z") });
    await enqueueIngestionItems("email", [live], db, { now: new Date("2026-12-12T17:59:30.000Z") });

    const first = await processOneIngestionItem(db, { screener: allowScreener, now: () => BASE_TIME });
    expect(first.outcome).toBe("clean");

    // Live email was promoted first even though historic was enqueued earlier!
    const committed = await db.select().from(s.emailMessages);
    expect(committed.map((e) => e.providerId)).toEqual(["icloud:INBOX:999"]);

    const second = await processOneIngestionItem(db, { screener: allowScreener, now: () => BASE_TIME });
    expect(second.outcome).toBe("clean");
    expect((await db.select().from(s.emailMessages)).map((e) => e.providerId).sort()).toEqual([
      "icloud:Archive:1",
      "icloud:INBOX:999",
    ]);
  });
});

describe("spam list enforcement & HTTP routes", () => {
  test("drops junk mailboxes and spam-rule matches pre-queue, increments match counts, and leaves existing mail untouched", async () => {
    const emailApp = createEmailRoutes(() => db);
    const ingestionApp = createIngestionRoutes(() => db);

    // 1. Ingest one email BEFORE adding a spam rule for that domain.
    const existing = makeEmail({
      externalId: "icloud:INBOX:1",
      threadId: "icloud:t1",
      fromAddr: "news@noisy-store.com",
      subject: "Order confirmation",
      body: "Thanks for your purchase.",
    });
    await enqueueIngestionItems("email", [existing], db, { now: BASE_TIME });
    expect((await processOneIngestionItem(db, { screener: allowScreener, now: () => BASE_TIME })).outcome).toBe("clean");
    expect(await db.select().from(s.emailMessages)).toHaveLength(1);

    // 2. Add spam rules via HTTP API (domain + address + subject).
    const addDomain = await emailApp.handle(
      new Request("http://localhost/api/email/spam-rules", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ kind: "domain", pattern: "noisy-store.com", reason: "Marketing blasts" }),
      }),
    );
    expect(addDomain.status).toBe(201);
    const createdDomain = (await addDomain.json()) as { created: boolean; rule: { id: string; pattern: string } };
    expect(createdDomain.created).toBe(true);
    expect(createdDomain.rule.pattern).toBe("noisy-store.com");

    await addEmailSpamRule(db, { kind: "address", pattern: "promo@specific.io", source: "screening" }, BASE_TIME);
    await addEmailSpamRule(db, { kind: "subject", pattern: "limited time flash sale" }, BASE_TIME);

    // Existing email stays untouched (block future only).
    expect(await db.select().from(s.emailMessages)).toHaveLength(1);

    // 3. Submit mixed batch via POST /api/ingestion/enqueue:
    //    - 1 junk folder email -> dropped
    //    - 1 subdomain of noisy-store.com -> dropped by domain rule
    //    - 1 exact address match -> dropped by address rule
    //    - 1 subject match -> dropped by subject rule
    //    - 1 clean email -> queued
    const batchResp = await ingestionApp.handle(
      new Request("http://localhost/api/ingestion/enqueue", {
        method: "POST",
        headers: {
          authorization: `Bearer ${process.env.SOURCE_INGEST_TOKEN}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          kind: "email",
          items: [
            makeEmail({ externalId: "j1", threadId: "tj1", mailbox: "Junk", fromAddr: "x@y.com" }),
            makeEmail({ externalId: "s1", threadId: "ts1", fromAddr: "deals@mail.noisy-store.com" }),
            makeEmail({ externalId: "s2", threadId: "ts2", fromAddr: "PROMO@specific.io" }),
            makeEmail({ externalId: "s3", threadId: "ts3", fromAddr: "ok@other.com", subject: "Hurry: Limited Time Flash Sale!" }),
            makeEmail({ externalId: "ok1", threadId: "tok1", fromAddr: "friend@example.com", subject: "Lunch?" }),
          ],
        }),
      }),
    );
    expect(batchResp.status).toBe(200);
    expect(await batchResp.json()).toEqual({
      kind: "email",
      received: 5,
      enqueued: 1,
      exempt: 0,
      deduplicated: 0,
      updated: 0,
      filtered: 4,
    });

    // Only the 1 clean email entered ingestion_queue (plus the 1 pre-existing clean row).
    const queued = await db.select().from(s.ingestionQueue);
    expect(queued.map((q) => q.externalId).sort()).toEqual(["icloud:INBOX:1", "ok1"]);

    // Match counts incremented accurately.
    const rules = await listEmailSpamRules(db);
    expect(rules.find((r) => r.pattern === "noisy-store.com")?.matchCount).toBe(1);
    expect(rules.find((r) => r.pattern === "promo@specific.io")?.matchCount).toBe(1);
    expect(rules.find((r) => r.pattern === "limited time flash sale")?.matchCount).toBe(1);

    // Delete a spam rule via HTTP.
    const delResp = await emailApp.handle(
      new Request(`http://localhost/api/email/spam-rules/${createdDomain.rule.id}`, { method: "DELETE" }),
    );
    expect(delResp.status).toBe(200);
    expect((await listEmailSpamRules(db)).some((r) => r.id === createdDomain.rule.id)).toBe(false);
  });
});

describe("multi-account commit, FTS indexing, embedding chunk staging & account status", () => {
  test("commits full metadata, attachments, FTS search row, non-bulk chunk, and records account sync status", async () => {
    const emailApp = createEmailRoutes(() => db);

    const regular = makeEmail({
      externalId: "gmail:INBOX:50",
      threadId: "gmail:thr-50",
      account: "gmail-personal",
      provider: "gmail",
      subject: "Dentist appointment confirmation",
      body: "Your cleaning with Dr. Rivera is confirmed for Tuesday at 10am.",
      isBulk: false,
    });
    const bulk = makeEmail({
      externalId: "gmail:INBOX:51",
      threadId: "gmail:thr-51",
      account: "gmail-personal",
      provider: "gmail",
      fromAddr: "digest@newsletter.org",
      subject: "Weekly Tech Digest",
      body: "Top 10 links this week.",
      isBulk: true,
      attachments: [],
    });

    await enqueueIngestionItems("email", [regular, bulk], db, { now: BASE_TIME });
    expect((await processOneIngestionItem(db, { screener: allowScreener, now: () => BASE_TIME })).outcome).toBe("clean");
    expect((await processOneIngestionItem(db, { screener: allowScreener, now: () => BASE_TIME })).outcome).toBe("clean");

    // Attachments metadata persisted.
    const atts = await db.select().from(s.attachments);
    expect(atts).toHaveLength(1);
    expect(atts[0]?.filename).toBe("invoice-8841.pdf");

    // Postgres FTS `search` indexed both committed emails.
    const ftsHits = await rawAll<{ subject_id: string }>(
      db,
      `SELECT subject_id FROM search WHERE kind = 'email' AND search_vector @@ plainto_tsquery('english', 'dentist rivera')`,
    );
    expect(ftsHits).toHaveLength(1);

    // Only the non-bulk email queued a chunk in `email_search_chunks`.
    const chunks = await db.select().from(s.emailSearchChunks);
    expect(chunks).toHaveLength(1);
    expect(chunks[0]?.input).toContain("Dentist appointment confirmation");
    expect(chunks[0]?.state).toBe("pending");

    // Collector posts account sync status -> updates `email_accounts` and `source_status`.
    const statusResp = await emailApp.handle(
      new Request("http://localhost/api/sources/emails/status", {
        method: "POST",
        headers: {
          authorization: `Bearer ${process.env.SOURCE_INGEST_TOKEN}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          id: "gmail-personal",
          address: "eli@gmail.com",
          label: "Personal Gmail",
          provider: "gmail",
          status: "ok",
          messageCount: 2,
          coverageFrom: "2026-01-01T00:00:00.000Z",
          coverageTo: "2026-12-12T18:00:00.000Z",
          backfillComplete: false,
        }),
      }),
    );
    expect(statusResp.status).toBe(200);

    const accountsResp = await emailApp.handle(new Request("http://localhost/api/email/accounts"));
    const accountsJson = (await accountsResp.json()) as {
      accounts: Array<{ id: string; storedMessageCount: number; lastResult: string }>;
    };
    expect(accountsJson.accounts).toHaveLength(1);
    expect(accountsJson.accounts[0]?.id).toBe("gmail-personal");
    expect(accountsJson.accounts[0]?.storedMessageCount).toBe(2);
    expect(accountsJson.accounts[0]?.lastResult).toBe("ok");

    const sources = await sourceStatus(db);
    expect(sources.some((src) => src.kind === "email")).toBe(true);
  });
});

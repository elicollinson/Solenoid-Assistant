import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Screener } from "@elicollinson/solenoid-engine";
import type { Db } from "../db";
import * as s from "../db/schema";
import { createTestDb } from "../db/test";
import { enqueueIngestionItems, processOneIngestionItem } from "../ingestion";
import { listEmailAccounts, recordEmailAccountStatus } from "./accounts";
import {
  discoverAppleMailAccounts,
  inferAppleMailProvider,
  isSentAppleMailbox,
  isSkippedAppleMailbox,
  parseAppleMailMailboxUrl,
  parseEmlxBuffer,
  parseEmlxFilename,
  planAppleMailSync,
  sanitizeAccountSlug,
  syncAppleMail,
  type AppleMailCollectorState,
} from "./appleMailCollector";
import type { EmailSyncSink } from "./imapCollector";
import { addEmailSpamRule } from "./spam";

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

function buildEmlx(rfc5322: string, plistExtra = ""): Buffer {
  const mimeBuf = Buffer.from(rfc5322, "utf8");
  const plist = `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0"><dict><key>flags</key><integer>8590195713</integer>${plistExtra}</dict></plist>\n`;
  return Buffer.concat([Buffer.from(`${mimeBuf.length}\n`, "ascii"), mimeBuf, Buffer.from(plist, "utf8")]);
}

function rawEmail(opts: {
  from: string;
  to: string;
  subject: string;
  date: string;
  messageId: string;
  references?: string;
  inReplyTo?: string;
  body: string;
}): string {
  return [
    `From: ${opts.from}`,
    `To: ${opts.to}`,
    `Subject: ${opts.subject}`,
    `Date: ${opts.date}`,
    `Message-ID: ${opts.messageId}`,
    opts.inReplyTo ? `In-Reply-To: ${opts.inReplyTo}` : null,
    opts.references ? `References: ${opts.references}` : null,
    "Content-Type: text/plain; charset=utf-8",
    "",
    opts.body,
  ]
    .filter((line) => line !== null)
    .join("\r\n");
}

describe("Apple Mail URL, mailbox, and .emlx helpers", () => {
  test("parses imap, ews, and local mailbox URLs cleanly", () => {
    expect(parseAppleMailMailboxUrl("imap://A1B2-C3D4/%5BGmail%5D/All%20Mail")).toEqual({
      scheme: "imap",
      accountKey: "A1B2-C3D4",
      mailboxName: "[Gmail]/All Mail",
      embeddedAddress: null,
    });
    expect(parseAppleMailMailboxUrl("imap://eli%40icloud.com/Sent%20Messages")).toEqual({
      scheme: "imap",
      accountKey: "eli@icloud.com",
      mailboxName: "Sent Messages",
      embeddedAddress: "eli@icloud.com",
    });
    expect(parseAppleMailMailboxUrl("local:///Archive/2025")).toEqual({
      scheme: "local",
      accountKey: "local",
      mailboxName: "Archive/2025",
      embeddedAddress: null,
    });
    expect(parseAppleMailMailboxUrl("not-a-url")).toBeNull();
  });

  test("skips Junk, Spam, Trash, Drafts, Outbox, and Notes while keeping Inbox/Sent/Archive", () => {
    expect(isSkippedAppleMailbox("[Gmail]/Spam")).toBe(true);
    expect(isSkippedAppleMailbox("[Gmail]/Trash")).toBe(true);
    expect(isSkippedAppleMailbox("[Gmail]/Drafts")).toBe(true);
    expect(isSkippedAppleMailbox("Junk")).toBe(true);
    expect(isSkippedAppleMailbox("Deleted Messages")).toBe(true);
    expect(isSkippedAppleMailbox("Outbox")).toBe(true);
    expect(isSkippedAppleMailbox("Notes")).toBe(true);
    expect(isSkippedAppleMailbox("INBOX")).toBe(false);
    expect(isSkippedAppleMailbox("[Gmail]/All Mail")).toBe(false);
    expect(isSkippedAppleMailbox("Sent Messages")).toBe(false);
    expect(isSentAppleMailbox("[Gmail]/Sent Mail")).toBe(true);
    expect(isSentAppleMailbox("Sent Messages")).toBe(true);
    expect(isSentAppleMailbox("INBOX")).toBe(false);
  });

  test("infers provider hints and sanitizes account slugs", () => {
    expect(inferAppleMailProvider("eli@gmail.com", ["INBOX"], "imap")).toBe("gmail");
    expect(inferAppleMailProvider("custom@company.com", ["[Gmail]/All Mail"], "imap")).toBe("gmail");
    expect(inferAppleMailProvider("eli@icloud.com", ["INBOX"], "imap")).toBe("icloud");
    expect(inferAppleMailProvider("eli@fastmail.com", ["INBOX"], "imap")).toBe("fastmail");
    expect(inferAppleMailProvider("eli@corp.example", ["Inbox"], "ews")).toBe("exchange");
    expect(sanitizeAccountSlug("A1B2-C3D4-E5F6")).toBe("a1b2-c3d4-e5f6");
  });

  test("extracts exact RFC 5322 slice from .emlx and .partial.emlx buffers", () => {
    const mime = rawEmail({
      from: "Alice <alice@example.com>",
      to: "eli@gmail.com",
      subject: "Hello",
      date: "Sat, 12 Dec 2026 17:00:00 +0000",
      messageId: "<m1@example.com>",
      body: "Body with unicode — café!",
    });
    const emlx = buildEmlx(mime);
    expect(parseEmlxBuffer(emlx).toString("utf8")).toBe(mime);

    // Truncated .partial.emlx where declared byte length exceeds actual bytes before plist.
    const partial = Buffer.from(`999999\nFrom: a@b.com\r\nSubject: Partial\r\n\r\nHi<?xml version="1.0"?><plist/>`, "utf8");
    expect(parseEmlxBuffer(partial).toString("utf8")).toBe("From: a@b.com\r\nSubject: Partial\r\n\r\nHi");

    expect(parseEmlxFilename("42.emlx")).toEqual({ rowId: 42, partial: false });
    expect(parseEmlxFilename("42.partial.emlx")).toEqual({ rowId: 42, partial: true });
    expect(parseEmlxFilename("notes.txt")).toBeNull();
  });
});

describe("chronological live + historic Apple Mail sync planner", () => {
  test("fetches newest emails by date first even when older folders have higher SQLite ROWIDs", () => {
    // ROWIDs 1..2 are newer INBOX mail; ROWIDs 10..13 are older Archive mail imported later.
    const initialMessages = [
      { rowId: 1, dateSec: 1700_000_500 },
      { rowId: 2, dateSec: 1700_000_600 },
      { rowId: 10, dateSec: 1700_000_100 },
      { rowId: 11, dateSec: 1700_000_200 },
      { rowId: 12, dateSec: 1700_000_300 },
      { rowId: 13, dateSec: 1700_000_400 },
    ];

    // Tick 1: grabs newest 2 by dateSec (ROWID 2, ROWID 1), sets highestRowId = 13.
    const tick1 = planAppleMailSync(initialMessages, undefined, { liveBatchSize: 2, backfillBatchSize: 2 });
    expect(tick1.liveRowIds).toEqual([2, 1]);
    expect(tick1.backfillRowIds).toEqual([]);
    expect(tick1.nextCursor.highestRowId).toBe(13);
    expect(tick1.nextCursor.backfillComplete).toBe(false);

    // Tick 2: new live message arrives (ROWID 20), plus backfill grabs next 2 oldest-of-newest (13, 12).
    const withNew = [...initialMessages, { rowId: 20, dateSec: 1700_000_700 }];
    const tick2 = planAppleMailSync(withNew, tick1.nextCursor, { liveBatchSize: 2, backfillBatchSize: 2 });
    expect(tick2.liveRowIds).toEqual([20]);
    expect(tick2.backfillRowIds).toEqual([13, 12]);
    expect(tick2.nextCursor.highestRowId).toBe(20);
    expect(tick2.nextCursor.backfillComplete).toBe(false);

    // Tick 3: finishes remaining history (11, 10) and marks backfillComplete.
    const tick3 = planAppleMailSync(withNew, tick2.nextCursor, { liveBatchSize: 2, backfillBatchSize: 2 });
    expect(tick3.liveRowIds).toEqual([]);
    expect(tick3.backfillRowIds).toEqual([11, 10]);
    expect(tick3.nextCursor.backfillComplete).toBe(true);
  });
});

describe("end-to-end Apple Mail store sync into Postgres ingestion queue", () => {
  let db: Db;
  let teardown: () => Promise<void>;
  let workDir: string;

  beforeEach(async () => {
    const t = await createTestDb("apple-mail-collector");
    db = t.db;
    teardown = t.teardown;
    workDir = await mkdtemp(path.join(tmpdir(), "solenoid-apple-mail-test-"));
  });

  afterEach(async () => {
    await teardown();
    await rm(workDir, { recursive: true, force: true });
  });

  async function buildSyntheticMailStore() {
    const mailRoot = path.join(workDir, "Mail");
    const v10 = path.join(mailRoot, "V10");
    const mailData = path.join(v10, "MailData");
    await mkdir(mailData, { recursive: true });

    const gmailUuid = "11111111-2222-3333-4444-555555555555";
    const icloudUuid = "AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE";

    // Optional macOS Accounts4.sqlite with parent-child ZACCOUNT rows (as macOS stores Google/iCloud Mail).
    const accountsDbPath = path.join(workDir, "Accounts4.sqlite");
    const accountsDb = new Database(accountsDbPath);
    accountsDb.exec(`
      CREATE TABLE ZACCOUNT (
        Z_PK INTEGER PRIMARY KEY,
        ZPARENTACCOUNT INTEGER,
        ZIDENTIFIER TEXT,
        ZUSERNAME TEXT,
        ZACCOUNTDESCRIPTION TEXT
      );
    `);
    accountsDb
      .query(
        "INSERT INTO ZACCOUNT (Z_PK, ZPARENTACCOUNT, ZIDENTIFIER, ZUSERNAME, ZACCOUNTDESCRIPTION) VALUES (?, ?, ?, ?, ?)",
      )
      .run(1, null, "PARENT-GOOGLE-UUID", "eli@gmail.com", "Google Advanced Protection");
    accountsDb
      .query(
        "INSERT INTO ZACCOUNT (Z_PK, ZPARENTACCOUNT, ZIDENTIFIER, ZUSERNAME, ZACCOUNTDESCRIPTION) VALUES (?, ?, ?, ?, ?)",
      )
      .run(2, 1, gmailUuid, null, null);
    accountsDb.close();

    // Envelope Index SQLite DB matching Apple Mail V10 schema.
    const envelopePath = path.join(mailData, "Envelope Index");
    const envDb = new Database(envelopePath);
    envDb.exec(`
      CREATE TABLE mailboxes (ROWID INTEGER PRIMARY KEY, url TEXT);
      CREATE TABLE addresses (ROWID INTEGER PRIMARY KEY, address TEXT, comment TEXT);
      CREATE TABLE subjects (ROWID INTEGER PRIMARY KEY, subject TEXT);
      CREATE TABLE messages (
        ROWID INTEGER PRIMARY KEY,
        mailbox INTEGER,
        sender INTEGER,
        subject INTEGER,
        date_sent INTEGER,
        date_received INTEGER,
        read INTEGER DEFAULT 0,
        flagged INTEGER DEFAULT 0,
        deleted INTEGER DEFAULT 0
      );
      CREATE TABLE recipients (ROWID INTEGER PRIMARY KEY, message INTEGER, address INTEGER, type INTEGER);
    `);

    // Mailboxes: Gmail (INBOX, Sent Mail, Spam, Drafts) + iCloud (INBOX, Sent Messages, Junk).
    const insertBox = envDb.query("INSERT INTO mailboxes (ROWID, url) VALUES (?, ?)");
    insertBox.run(1, `imap://${gmailUuid}/INBOX`);
    insertBox.run(2, `imap://${gmailUuid}/%5BGmail%5D/Sent%20Mail`);
    insertBox.run(3, `imap://${gmailUuid}/%5BGmail%5D/Spam`);
    insertBox.run(4, `imap://${gmailUuid}/%5BGmail%5D/Drafts`);
    insertBox.run(5, `imap://${icloudUuid}/INBOX`);
    insertBox.run(6, `imap://${icloudUuid}/Sent%20Messages`);
    insertBox.run(7, `imap://${icloudUuid}/Junk`);

    const insertAddr = envDb.query("INSERT INTO addresses (ROWID, address, comment) VALUES (?, ?, ?)");
    insertAddr.run(1, "alice@partner.org", "Alice");
    insertAddr.run(2, "eli@gmail.com", "Eli");
    insertAddr.run(3, "promo@spammer.example", "Spammer");
    insertAddr.run(4, "bob@icloud.com", "Bob");
    insertAddr.run(5, "eli@icloud.com", "Eli iCloud");

    const insertMsg = envDb.query(
      "INSERT INTO messages (ROWID, mailbox, sender, date_sent, date_received, read, flagged, deleted) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    );
    const t0 = Math.floor(BASE.getTime() / 1000);
    // Gmail INBOX inbound (ROWID 101)
    insertMsg.run(101, 1, 1, t0 - 120, t0 - 120, 0, 1, 0);
    // Gmail INBOX spam-rule sender (ROWID 102)
    insertMsg.run(102, 1, 3, t0 - 60, t0 - 60, 0, 0, 0);
    // Gmail Sent outbound reply (ROWID 103)
    insertMsg.run(103, 2, 2, t0 - 30, t0 - 30, 1, 0, 0);
    // Gmail Spam mailbox (ROWID 104 - must be skipped completely)
    insertMsg.run(104, 3, 3, t0 - 20, t0 - 20, 0, 0, 0);
    // Gmail Drafts (ROWID 105 - must be skipped completely)
    insertMsg.run(105, 4, 2, t0 - 10, t0 - 10, 1, 0, 0);
    // Gmail deleted row (ROWID 106 - deleted=1 must be skipped)
    insertMsg.run(106, 1, 1, t0 - 5, t0 - 5, 0, 0, 1);
    // iCloud INBOX inbound (ROWID 201)
    insertMsg.run(201, 5, 4, t0 - 90, t0 - 90, 1, 0, 0);
    // iCloud Sent (ROWID 202 - lets iCloud address be inferred without Accounts4.sqlite entry!)
    insertMsg.run(202, 6, 5, t0 - 45, t0 - 45, 1, 0, 0);
    // iCloud Junk (ROWID 203 - must be skipped)
    insertMsg.run(203, 7, 3, t0 - 15, t0 - 15, 0, 0, 0);
    envDb.close();

    // Write sharded `.emlx` files matching Apple Mail V10 nested Data/<digit>/Messages/<ROWID>.emlx layout.
    const writeShardedEmlx = async (accountUuid: string, mboxRel: string, rowId: number, mime: string, partial = false) => {
      const dir = path.join(v10, accountUuid, mboxRel, "NODE-UUID", "Data", String(rowId % 10), "Messages");
      await mkdir(dir, { recursive: true });
      await writeFile(path.join(dir, `${rowId}${partial ? ".partial" : ""}.emlx`), buildEmlx(mime));
    };

    await writeShardedEmlx(
      gmailUuid,
      "INBOX.mbox",
      101,
      rawEmail({
        from: "Alice <alice@partner.org>",
        to: "eli@gmail.com",
        subject: "Q1 Roadmap",
        date: "Sat, 12 Dec 2026 17:58:00 +0000",
        messageId: "<roadmap-1@partner.org>",
        body: "Can we review the Q1 roadmap on Monday?",
      }),
    );
    await writeShardedEmlx(
      gmailUuid,
      "INBOX.mbox",
      102,
      rawEmail({
        from: "promo@spammer.example",
        to: "eli@gmail.com",
        subject: "Free stuff",
        date: "Sat, 12 Dec 2026 17:59:00 +0000",
        messageId: "<spam-1@spammer.example>",
        body: "Click here!",
      }),
    );
    await writeShardedEmlx(
      gmailUuid,
      "[Gmail].mbox/Sent Mail.mbox",
      103,
      rawEmail({
        from: "Eli <eli@gmail.com>",
        to: "Alice <alice@partner.org>",
        subject: "Re: Q1 Roadmap",
        date: "Sat, 12 Dec 2026 17:59:30 +0000",
        messageId: "<roadmap-2@gmail.com>",
        inReplyTo: "<roadmap-1@partner.org>",
        references: "<roadmap-1@partner.org>",
        body: "Yes, Monday at 10am works for me.",
      }),
    );
    await writeShardedEmlx(
      gmailUuid,
      "[Gmail].mbox/Spam.mbox",
      104,
      rawEmail({
        from: "junk@spammer.example",
        to: "eli@gmail.com",
        subject: "Spam folder item",
        date: "Sat, 12 Dec 2026 17:59:40 +0000",
        messageId: "<junk-folder@spammer.example>",
        body: "Never ingest me.",
      }),
    );
    await writeShardedEmlx(
      icloudUuid,
      "INBOX.mbox",
      201,
      rawEmail({
        from: "Bob <bob@icloud.com>",
        to: "eli@icloud.com",
        subject: "Dinner tonight",
        date: "Sat, 12 Dec 2026 17:58:30 +0000",
        messageId: "<dinner-1@icloud.com>",
        body: "Still on for 7pm?",
      }),
    );
    await writeShardedEmlx(
      icloudUuid,
      "Sent Messages.mbox",
      202,
      rawEmail({
        from: "Eli <eli@icloud.com>",
        to: "Bob <bob@icloud.com>",
        subject: "Re: Dinner tonight",
        date: "Sat, 12 Dec 2026 17:59:15 +0000",
        messageId: "<dinner-2@icloud.com>",
        inReplyTo: "<dinner-1@icloud.com>",
        body: "See you at 7!",
      }),
    );

    return { mailRoot, accountsDbPath, gmailUuid, icloudUuid };
  }

  test("discovers Gmail + iCloud accounts, skips Junk/Spam/Drafts, drops spam-rule sender pre-queue, and commits messages", async () => {
    const { mailRoot, accountsDbPath, gmailUuid, icloudUuid } = await buildSyntheticMailStore();

    // Add pre-queue domain spam rule.
    await addEmailSpamRule(db, { kind: "domain", pattern: "spammer.example", reason: "No promo mail" });

    // Discovery check first (zero writes).
    const discovery = await discoverAppleMailAccounts({ mailDir: mailRoot, accountsDbPath });
    expect(discovery.accounts).toHaveLength(2);
    const gmailDisc = discovery.accounts.find((a) => a.accountKey === gmailUuid)!;
    const icloudDisc = discovery.accounts.find((a) => a.accountKey === icloudUuid)!;
    expect(gmailDisc).toMatchObject({
      address: "eli@gmail.com",
      label: "Google Advanced Protection",
      provider: "gmail",
      messageCount: 3, // 101, 102, 103 (Spam 104, Drafts 105, deleted 106 excluded)
    });
    expect(icloudDisc).toMatchObject({
      address: "eli@icloud.com",
      provider: "icloud",
      messageCount: 2, // 201, 202 (Junk 203 excluded)
    });

    const sink: EmailSyncSink = {
      async enqueue(items) {
        return enqueueIngestionItems("email", items, db, { now: BASE });
      },
      async reportStatus(status) {
        await recordEmailAccountStatus(db, status, BASE);
      },
    };

    // Dry run should parse everything without mutating state or writing to DB.
    const state: AppleMailCollectorState = { accounts: {} };
    const dry = await syncAppleMail(sink, state, { mailDir: mailRoot, accountsDbPath, dryRun: true });
    expect(dry.summaries).toHaveLength(2);
    expect(Object.keys(state.accounts)).toHaveLength(0);
    expect(await db.select().from(s.emailMessages)).toHaveLength(0);

    // Real run syncs both accounts into Postgres ingestion queue.
    const run = await syncAppleMail(sink, state, { mailDir: mailRoot, accountsDbPath });
    const gmailRes = run.summaries.find((r) => r.address === "eli@gmail.com")!;
    const icloudRes = run.summaries.find((r) => r.address === "eli@icloud.com")!;

    expect(gmailRes).toMatchObject({
      status: "ok",
      provider: "gmail",
      fetched: 3,
      enqueued: 1, // Alice inbound
      exempt: 1, // Eli Sent outbound
      filtered: 1, // promo@spammer.example dropped pre-queue
      missingEmlx: 0,
      backfillComplete: true,
    });
    expect(icloudRes).toMatchObject({
      status: "ok",
      provider: "icloud",
      fetched: 2,
      enqueued: 1, // Bob inbound
      exempt: 1, // Eli iCloud Sent outbound
      filtered: 0,
      missingEmlx: 0,
      backfillComplete: true,
    });

    // Drain scanning queue for the 2 inbound emails.
    while ((await processOneIngestionItem(db, { screener: allowScreener, now: () => BASE })).outcome !== "idle") {
      // drain
    }

    const committed = await db.select().from(s.emailMessages);
    expect(committed).toHaveLength(4);
    expect(committed.some((m) => m.fromAddr === "promo@spammer.example")).toBe(false);
    expect(committed.some((m) => m.subject === "Spam folder item")).toBe(false);

    // Gmail inbound + outbound share the same conversation thread via In-Reply-To/References.
    const roadmapEmailIds = new Set(
      committed.filter((m) => m.subject?.includes("Q1 Roadmap")).map((m) => m.messageId),
    );
    expect(roadmapEmailIds.size).toBe(2);
    const roadmapMsgs = (await db.select().from(s.messages)).filter((m) => roadmapEmailIds.has(m.id));
    expect(roadmapMsgs).toHaveLength(2);
    expect(roadmapMsgs[0]!.conversationId).toBe(roadmapMsgs[1]!.conversationId);

    // Both accounts appear cleanly in `email_accounts`.
    const accounts = await listEmailAccounts(db);
    expect(accounts.map((a) => `${a.provider}:${a.address}`).sort()).toEqual([
      "gmail:eli@gmail.com",
      "icloud:eli@icloud.com",
    ]);
  });
});

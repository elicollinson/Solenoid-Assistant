import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { Screener } from "@elicollinson/solenoid-engine";
import type { Db } from "../db";
import { createTestDb } from "../db/test";
import { enqueueIngestionItems, processOneIngestionItem } from "../ingestion";
import type { EmbeddingConfig, EmbeddingProvider } from "../knowledgeSearch/embedding";
import { completeInventory, importBatch } from "../sources/store";
import { emailEmbeddingStatus, processOneEmailChunk } from "./embeddings";
import { listEmailThreads, readEmailThread, searchEmails } from "./query";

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

// Deterministic 16-dim local embedding config & fake provider for tests.
const TEST_EMB_CONFIG: EmbeddingConfig = {
  enabled: true,
  provider: "omlx",
  location: "global",
  model: "test-embed-v1",
  dimensions: 16,
  dailyTokens: 100_000,
  baseUrl: "http://127.0.0.1:9999/v1",
};

function topicVector(text: string): number[] {
  const lower = text.toLowerCase();
  const vec = new Array<number>(16).fill(0.01);
  // Dimension 0: travel/flights; Dimension 1: medical/dental; Dimension 2: billing/receipts
  if (/(flight|airport|airline|boarding|gate|travel|trip)/.test(lower)) vec[0] = 10;
  if (/(dentist|doctor|clinic|appointment|teeth|hygiene)/.test(lower)) vec[1] = 10;
  if (/(invoice|receipt|payment|charged|order|subtotal)/.test(lower)) vec[2] = 10;
  return vec;
}

const fakeProvider: EmbeddingProvider = {
  async embed(input) {
    return topicVector(input);
  },
};

beforeEach(async () => {
  ({ db, teardown } = await createTestDb("email-query"));
  // Seed a known contact for trust resolution.
  await importBatch("contacts", [{ handle: "sarah@friend.com", name: "Sarah Jenkins", kind: "email" }], db);
  await completeInventory("contacts", ["sarah@friend.com"], "2026-01-01T00:00:00.000Z", BASE.toISOString(), db);
});

afterEach(async () => {
  await teardown();
});

async function seedEmails() {
  const oldEnvEnabled = process.env.OKF_EMBEDDINGS_ENABLED;
  const oldEnvProvider = process.env.OKF_EMBEDDING_PROVIDER;
  const oldEnvModel = process.env.OKF_EMBEDDING_MODEL;
  const oldEnvDim = process.env.OKF_EMBEDDING_DIMENSIONS;
  process.env.OKF_EMBEDDINGS_ENABLED = "true";
  process.env.OKF_EMBEDDING_PROVIDER = "omlx";
  process.env.OKF_EMBEDDING_MODEL = "test-embed-v1";
  process.env.OKF_EMBEDDING_DIMENSIONS = "16";

  try {
    await enqueueIngestionItems(
      "email",
      [
        {
          externalId: "icloud:INBOX:1",
          threadId: "icloud:thr-flight",
          direction: "inbound",
          fromAddr: "alerts@delta.com",
          fromName: "Delta Air Lines",
          toAddrs: ["eli@icloud.com"],
          subject: "Boarding pass ready for DL402",
          body: "Your flight to Boston departs from Gate B12 at 08:15. Confirmation code X9K2P.",
          quotedText: "> Earlier booking email",
          account: "icloud",
          mailbox: "INBOX",
          isBulk: false,
          attachments: [{ filename: "boarding-pass.pkpass", mimeType: "application/vnd.apple.pkpass", sizeBytes: 4096 }],
          sentAt: "2026-12-12T16:00:00.000Z",
        },
        {
          externalId: "icloud:Sent:2",
          threadId: "icloud:thr-flight",
          direction: "outbound",
          fromAddr: "eli@icloud.com",
          toAddrs: ["sarah@friend.com"],
          subject: "Re: Boarding pass ready for DL402",
          body: "Landed early, see you at baggage claim.",
          account: "icloud",
          mailbox: "Sent",
          isBulk: false,
          sentAt: "2026-12-12T17:00:00.000Z",
        },
        {
          externalId: "gmail:INBOX:10",
          threadId: "gmail:thr-sarah",
          direction: "inbound",
          fromAddr: "sarah@friend.com",
          fromName: "Sarah",
          toAddrs: ["eli@gmail.com"],
          subject: "Dental clinic recommendation",
          body: "Dr. Rivera is awesome for annual cleanings.",
          account: "gmail-personal",
          mailbox: "INBOX",
          isBulk: false,
          sentAt: "2026-12-11T14:00:00.000Z",
        },
        {
          externalId: "gmail:INBOX:11",
          threadId: "gmail:thr-newsletter",
          direction: "inbound",
          fromAddr: "news@weeklydigest.io",
          toAddrs: ["eli@gmail.com"],
          subject: "Weekly Aviation & Travel Deals",
          body: "Cheap flights everywhere this winter!",
          account: "gmail-personal",
          mailbox: "INBOX",
          isBulk: true,
          sentAt: "2026-12-10T09:00:00.000Z",
        },
      ],
      db,
      { now: BASE },
    );

    // Drain all 3 inbound items through the prompt-injection screener.
    for (let i = 0; i < 3; i++) {
      expect((await processOneIngestionItem(db, { screener: allowScreener, now: () => BASE })).outcome).toBe("clean");
    }
  } finally {
    if (oldEnvEnabled === undefined) delete process.env.OKF_EMBEDDINGS_ENABLED;
    else process.env.OKF_EMBEDDINGS_ENABLED = oldEnvEnabled;
    if (oldEnvProvider === undefined) delete process.env.OKF_EMBEDDING_PROVIDER;
    else process.env.OKF_EMBEDDING_PROVIDER = oldEnvProvider;
    if (oldEnvModel === undefined) delete process.env.OKF_EMBEDDING_MODEL;
    else process.env.OKF_EMBEDDING_MODEL = oldEnvModel;
    if (oldEnvDim === undefined) delete process.env.OKF_EMBEDDING_DIMENSIONS;
    else process.env.OKF_EMBEDDING_DIMENSIONS = oldEnvDim;
  }
}

describe("email embeddings worker & hybrid search", () => {
  test("embeds non-bulk emails newest-first and powers hybrid semantic + lexical search", async () => {
    await seedEmails();

    // 3 non-bulk emails staged (bulk newsletter skipped).
    const before = await emailEmbeddingStatus(db, TEST_EMB_CONFIG);
    expect(before.pending).toBe(3);
    expect(before.ready).toBe(0);

    for (let i = 0; i < 3; i++) {
      expect(
        await processOneEmailChunk(db, {
          config: TEST_EMB_CONFIG,
          provider: fakeProvider,
          now: () => BASE,
          bypassGate: true,
        }),
      ).toBe("ready");
    }
    expect(
      await processOneEmailChunk(db, {
        config: TEST_EMB_CONFIG,
        provider: fakeProvider,
        now: () => BASE,
        bypassGate: true,
      }),
    ).toBe("idle");

    const after = await emailEmbeddingStatus(db, TEST_EMB_CONFIG);
    expect(after.ready).toBe(3);
    expect(after.pending).toBe(0);

    // Semantic query with ZERO lexical overlap ("teeth hygiene") finds Sarah's dental clinic email!
    const semantic = await searchEmails(db, {
      query: "teeth hygiene",
      embeddingConfig: TEST_EMB_CONFIG,
      embeddingProvider: fakeProvider,
    });
    expect(semantic.mode).toBe("hybrid");
    expect(semantic.results[0]?.threadId).toBe("gmail:thr-sarah");
    expect(semantic.results[0]?.channels).toContain("semantic");
    expect(semantic.results[0]?.trust).toBe("known");
    expect(semantic.results[0]?.contactName).toBe("Sarah Jenkins");

    // Exact confirmation code match finds Delta flight via substring + FTS.
    const exact = await searchEmails(db, {
      query: "X9K2P",
      account: "icloud",
      embeddingConfig: { ...TEST_EMB_CONFIG, enabled: false },
    });
    expect(exact.mode).toBe("lexical");
    expect(exact.results).toHaveLength(1);
    expect(exact.results[0]?.threadId).toBe("icloud:thr-flight");
    expect(exact.results[0]?.trust).toBe("unknown");
  });

  test("lists threads metadata-only with filters and reads full thread with trust labels & optional quoted text", async () => {
    await seedEmails();

    const allThreads = await listEmailThreads(db);
    expect(allThreads.totalMatchingThreads).toBe(3);
    expect(allThreads.rows[0]?.threadId).toBe("icloud:thr-flight");
    expect(allThreads.rows[0]?.messageCount).toBe(2);
    expect(allThreads.rows[0]?.inboundCount).toBe(1);
    expect(allThreads.rows[0]?.outboundCount).toBe(1);
    expect(allThreads.rows[0]?.hasAttachments).toBe(true);

    // Exclude bulk drops the newsletter thread.
    const nonBulk = await listEmailThreads(db, { excludeBulk: true });
    expect(nonBulk.totalMatchingThreads).toBe(2);

    // Account filter scopes cleanly.
    const gmailOnly = await listEmailThreads(db, { account: "gmail-personal", excludeBulk: true });
    expect(gmailOnly.rows.map((r) => r.threadId)).toEqual(["gmail:thr-sarah"]);
    expect(gmailOnly.rows[0]?.latestTrust).toBe("known");

    // Read thread: chronological, omits quotedText by default, includes attachments & trust.
    const thread = await readEmailThread(db, "icloud:thr-flight");
    expect(thread).not.toBeNull();
    expect(thread!.messages).toHaveLength(2);
    expect(thread!.messages[0]?.trust).toBe("unknown");
    expect(thread!.messages[0]?.attachments[0]?.filename).toBe("boarding-pass.pkpass");
    expect(thread!.messages[0]?.quotedText).toBeUndefined();
    expect(thread!.messages[1]?.trust).toBe("trusted");

    const withQuoted = await readEmailThread(db, "icloud:thr-flight", { includeQuoted: true });
    expect(withQuoted!.messages[0]?.quotedText).toBe("> Earlier booking email");
  });
});

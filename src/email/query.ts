// Query and hybrid search layer over synced, prompt-injection-screened emails.
//
// Everything read here has already passed `ingestion_queue` screening (or
// explicit human Release) and lives in `conversations` + `messages` +
// `email_messages` + `attachments`. Trust is resolved per message against the
// collected Contacts address book:
//   - "trusted": outbound email sent by the operator
//   - "known":   inbound sender present in Contacts (with resolved name)
//   - "unknown": inbound sender not in Contacts (screened clean, not spam)
import { and, asc, desc, eq, gte, inArray, lte, type SQL } from "drizzle-orm";
import { getDb, type Db } from "../db";
import { rawAll } from "../db/raw";
import * as s from "../db/schema";
import type { TRUST_STATE } from "../db/schema/_shared";
import {
  EmbeddingError,
  configId,
  embeddingConfig,
  embeddingProvider,
  encode,
  missingSetup,
  normalize,
  type EmbeddingConfig,
  type EmbeddingProvider,
} from "../knowledgeSearch/embedding";
import { storedContacts } from "../sources/readers";
import { emailEmbeddingStatus, type EmailEmbeddingStatus } from "./embeddings";
import { extractEmailAddress } from "./spam";

export type EmailTrust = Extract<(typeof TRUST_STATE)[number], "trusted" | "known" | "unknown">;

export interface EmailTrustResolver {
  classify(direction: "inbound" | "outbound" | "system", fromAddr: string): {
    trust: EmailTrust;
    contactName: string | null;
  };
}

export async function loadEmailTrustResolver(db: Db = getDb()): Promise<EmailTrustResolver> {
  try {
    const gate = await storedContacts(db);
    return {
      classify(direction, fromAddr) {
        if (direction === "outbound") return { trust: "trusted", contactName: null };
        const addr = extractEmailAddress(fromAddr);
        if (gate.isTrusted(addr)) {
          return { trust: "known", contactName: gate.resolveName(addr) };
        }
        return { trust: "unknown", contactName: null };
      },
    };
  } catch {
    // Contacts may not be collected yet (e.g. fresh deployment or isolated test).
    return {
      classify(direction) {
        return { trust: direction === "outbound" ? "trusted" : "unknown", contactName: null };
      },
    };
  }
}

export interface EmailFilterOptions {
  account?: string;
  mailbox?: string;
  from?: string;
  since?: string;
  until?: string;
  excludeBulk?: boolean;
  trust?: EmailTrust;
  limit?: number;
}

export interface EmailThreadIndexRow {
  threadId: string;
  conversationId: string;
  account: string | null;
  mailbox: string | null;
  subject: string | null;
  participants: Array<{ address: string; name: string | null; trust: EmailTrust }>;
  messageCount: number;
  inboundCount: number;
  outboundCount: number;
  hasAttachments: boolean;
  isBulk: boolean;
  latestTrust: EmailTrust;
  firstAt: string;
  lastAt: string;
}

export interface EmailThreadIndexResult {
  count: number;
  totalMatchingThreads: number;
  rows: EmailThreadIndexRow[];
}

function parseDateBound(raw: string | undefined, label: string, inclusiveEndDay = false): Date | undefined {
  if (!raw) return undefined;
  const ms = Date.parse(raw);
  if (Number.isNaN(ms)) throw new Error(`${label} is not a valid ISO date or timestamp: ${raw.slice(0, 40)}`);
  if (inclusiveEndDay && /^\d{4}-\d{2}-\d{2}$/.test(raw.trim())) {
    return new Date(ms + 86_400_000 - 1);
  }
  return new Date(ms);
}

/**
 * List email threads as a metadata-only index (zero message bodies).
 * Lets chat or workflows triage volume, senders, subjects, and trust tiers
 * before pulling full bodies into context.
 */
export async function listEmailThreads(
  db: Db = getDb(),
  filters: EmailFilterOptions = {},
): Promise<EmailThreadIndexResult> {
  const max = Math.min(200, Math.max(1, filters.limit ?? 50));
  const since = parseDateBound(filters.since, "since");
  const until = parseDateBound(filters.until, "until", true);
  const trustResolver = await loadEmailTrustResolver(db);

  const conditions: SQL[] = [eq(s.conversations.channel, "email")];
  if (filters.account) conditions.push(eq(s.emailMessages.account, filters.account.trim().toLowerCase()));
  if (filters.mailbox) conditions.push(eq(s.emailMessages.mailbox, filters.mailbox.trim()));
  if (since) conditions.push(gte(s.messages.sentAt, since));
  if (until) conditions.push(lte(s.messages.sentAt, until));
  if (filters.excludeBulk) conditions.push(eq(s.emailMessages.isBulk, false));

  const rows = await db
    .select({
      conversationId: s.conversations.id,
      threadExternalId: s.conversations.externalId,
      convSubject: s.conversations.subject,
      direction: s.messages.direction,
      sentAt: s.messages.sentAt,
      hasAttachments: s.messages.hasAttachments,
      fromAddr: s.emailMessages.fromAddr,
      fromName: s.emailMessages.fromName,
      subject: s.emailMessages.subject,
      account: s.emailMessages.account,
      mailbox: s.emailMessages.mailbox,
      isBulk: s.emailMessages.isBulk,
    })
    .from(s.emailMessages)
    .innerJoin(s.messages, eq(s.emailMessages.messageId, s.messages.id))
    .innerJoin(s.conversations, eq(s.messages.conversationId, s.conversations.id))
    .where(and(...conditions))
    .orderBy(desc(s.messages.sentAt));

  const fromNeedle = filters.from?.trim().toLowerCase();

  type Bucket = {
    threadId: string;
    conversationId: string;
    account: string | null;
    mailbox: string | null;
    subject: string | null;
    participants: Map<string, { address: string; name: string | null; trust: EmailTrust }>;
    messageCount: number;
    inboundCount: number;
    outboundCount: number;
    hasAttachments: boolean;
    allBulk: boolean;
    latestTrust: EmailTrust;
    firstAt: Date;
    lastAt: Date;
    matchedFrom: boolean;
    matchedTrust: boolean;
  };

  const buckets = new Map<string, Bucket>();
  for (const r of rows) {
    const { trust, contactName } = trustResolver.classify(r.direction, r.fromAddr);
    const addr = extractEmailAddress(r.fromAddr);
    const displayName = contactName ?? r.fromName;
    const fromMatches =
      !fromNeedle ||
      addr.includes(fromNeedle) ||
      (displayName?.toLowerCase().includes(fromNeedle) ?? false);
    const trustMatches = !filters.trust || trust === filters.trust;

    let bucket = buckets.get(r.conversationId);
    if (!bucket) {
      bucket = {
        threadId: r.threadExternalId ?? r.conversationId,
        conversationId: r.conversationId,
        account: r.account,
        mailbox: r.mailbox,
        subject: r.subject ?? r.convSubject,
        participants: new Map(),
        messageCount: 0,
        inboundCount: 0,
        outboundCount: 0,
        hasAttachments: false,
        allBulk: true,
        latestTrust: trust,
        firstAt: r.sentAt,
        lastAt: r.sentAt,
        matchedFrom: false,
        matchedTrust: false,
      };
      buckets.set(r.conversationId, bucket);
    }

    bucket.messageCount += 1;
    if (r.direction === "outbound") bucket.outboundCount += 1;
    else bucket.inboundCount += 1;
    if (r.hasAttachments) bucket.hasAttachments = true;
    if (!r.isBulk) bucket.allBulk = false;
    if (r.sentAt < bucket.firstAt) bucket.firstAt = r.sentAt;
    if (r.sentAt > bucket.lastAt) {
      bucket.lastAt = r.sentAt;
      bucket.latestTrust = trust;
    }
    if (!bucket.subject && r.subject) bucket.subject = r.subject;
    if (r.direction !== "outbound") {
      const existing = bucket.participants.get(addr);
      if (!existing || (!existing.name && displayName)) {
        bucket.participants.set(addr, { address: addr, name: displayName, trust });
      }
    }
    if (fromMatches) bucket.matchedFrom = true;
    if (trustMatches) bucket.matchedTrust = true;
  }

  const filtered = [...buckets.values()]
    .filter((b) => b.matchedFrom && b.matchedTrust)
    .sort((a, b) => b.lastAt.getTime() - a.lastAt.getTime());

  return {
    count: Math.min(filtered.length, max),
    totalMatchingThreads: filtered.length,
    rows: filtered.slice(0, max).map((b) => ({
      threadId: b.threadId,
      conversationId: b.conversationId,
      account: b.account,
      mailbox: b.mailbox,
      subject: b.subject,
      participants: [...b.participants.values()],
      messageCount: b.messageCount,
      inboundCount: b.inboundCount,
      outboundCount: b.outboundCount,
      hasAttachments: b.hasAttachments,
      isBulk: b.allBulk,
      latestTrust: b.latestTrust,
      firstAt: b.firstAt.toISOString(),
      lastAt: b.lastAt.toISOString(),
    })),
  };
}

export interface EmailSearchOptions extends EmailFilterOptions {
  query: string;
  embeddingConfig?: EmbeddingConfig;
  embeddingProvider?: EmbeddingProvider;
}

export interface EmailSearchHit {
  messageId: string;
  threadId: string;
  conversationId: string;
  account: string | null;
  mailbox: string | null;
  fromAddr: string;
  fromName: string | null;
  contactName: string | null;
  trust: EmailTrust;
  direction: "inbound" | "outbound" | "system";
  subject: string | null;
  snippet: string;
  sentAt: string;
  isBulk: boolean;
  hasAttachments: boolean;
  score: number;
  channels: string[];
  cosine?: number;
}

export interface EmailSearchResult {
  query: string;
  mode: "hybrid" | "lexical";
  semanticReason?: string;
  embeddings?: EmailEmbeddingStatus;
  matched: number;
  results: EmailSearchHit[];
}

/**
 * Hybrid search across synced emails:
 *   1. Postgres `tsvector` FTS (`search` table, `kind = 'email'`)
 *   2. Exact/substring match on subject, sender, and body (for order numbers, tracking IDs, addresses)
 *   3. Local `pgvector` semantic similarity (`email_search_chunks.vector <=> ?::vector`)
 * Fused with Reciprocal Rank Fusion (`1 / (60 + rank)`), gracefully degrading
 * to lexical-only if embeddings are disabled or still catching up.
 */
export async function searchEmails(
  db: Db = getDb(),
  options: EmailSearchOptions,
): Promise<EmailSearchResult> {
  const query = options.query.trim();
  const max = Math.min(100, Math.max(1, options.limit ?? 20));
  const since = parseDateBound(options.since, "since");
  const until = parseDateBound(options.until, "until", true);
  const trustResolver = await loadEmailTrustResolver(db);

  // Load candidate rows matching structured filters.
  const conditions: SQL[] = [eq(s.conversations.channel, "email")];
  if (options.account) conditions.push(eq(s.emailMessages.account, options.account.trim().toLowerCase()));
  if (options.mailbox) conditions.push(eq(s.emailMessages.mailbox, options.mailbox.trim()));
  if (since) conditions.push(gte(s.messages.sentAt, since));
  if (until) conditions.push(lte(s.messages.sentAt, until));
  if (options.excludeBulk) conditions.push(eq(s.emailMessages.isBulk, false));

  const candidates = await db
    .select({
      messageId: s.messages.id,
      conversationId: s.conversations.id,
      threadExternalId: s.conversations.externalId,
      direction: s.messages.direction,
      sentAt: s.messages.sentAt,
      body: s.messages.body,
      hasAttachments: s.messages.hasAttachments,
      fromAddr: s.emailMessages.fromAddr,
      fromName: s.emailMessages.fromName,
      subject: s.emailMessages.subject,
      snippet: s.emailMessages.snippet,
      account: s.emailMessages.account,
      mailbox: s.emailMessages.mailbox,
      isBulk: s.emailMessages.isBulk,
    })
    .from(s.emailMessages)
    .innerJoin(s.messages, eq(s.emailMessages.messageId, s.messages.id))
    .innerJoin(s.conversations, eq(s.messages.conversationId, s.conversations.id))
    .where(and(...conditions))
    .orderBy(desc(s.messages.sentAt));

  const fromNeedle = options.from?.trim().toLowerCase();
  const eligible = new Map<
    string,
    (typeof candidates)[number] & { trust: EmailTrust; contactName: string | null }
  >();
  for (const row of candidates) {
    const { trust, contactName } = trustResolver.classify(row.direction, row.fromAddr);
    if (options.trust && trust !== options.trust) continue;
    if (fromNeedle) {
      const addr = extractEmailAddress(row.fromAddr);
      const name = (contactName ?? row.fromName ?? "").toLowerCase();
      if (!addr.includes(fromNeedle) && !name.includes(fromNeedle)) continue;
    }
    eligible.set(row.messageId, { ...row, trust, contactName });
  }

  // Optional semantic query vector via the same embedding provider as OKF.
  let embConfig: EmbeddingConfig | undefined;
  let embStatus: EmailEmbeddingStatus | undefined;
  let queryVector: number[] | undefined;
  let semanticReason: string | undefined;

  try {
    embConfig = options.embeddingConfig ?? embeddingConfig();
    embStatus = await emailEmbeddingStatus(db, embConfig);
    if (!embConfig.enabled) {
      semanticReason = "disabled";
    } else if (embStatus.ready === 0) {
      semanticReason = "no_ready_vectors";
    } else if (query) {
      const missing = missingSetup(embConfig);
      if (missing) {
        semanticReason = missing;
      } else {
        const provider = options.embeddingProvider ?? embeddingProvider(embConfig);
        queryVector = normalize(await provider.embed(query, "query"), embConfig.dimensions);
      }
    }
  } catch (error) {
    semanticReason = error instanceof EmbeddingError ? error.code : "provider_unavailable";
  }

  const ranks = new Map<string, { score: number; channels: string[]; cosine?: number; excerpt?: string }>();
  const addRank = (id: string, rank: number, channel: string, extra: { cosine?: number; excerpt?: string } = {}) => {
    const entry = ranks.get(id) ?? { score: 0, channels: [] };
    entry.score += 1 / (60 + rank);
    if (!entry.channels.includes(channel)) entry.channels.push(channel);
    if (extra.cosine !== undefined) entry.cosine = extra.cosine;
    if (extra.excerpt && !entry.excerpt) entry.excerpt = extra.excerpt;
    ranks.set(id, entry);
  };

  if (query) {
    // Channel 1: Postgres FTS (`tsvector` + GIN).
    const terms = query.match(/[\p{L}\p{N}_]+/gu)?.slice(0, 32) ?? [];
    if (terms.length > 0) {
      const ftsRows = await rawAll<{ subject_id: string }>(
        db,
        `SELECT subject_id
         FROM search
         WHERE kind = 'email' AND search_vector @@ plainto_tsquery('english', ?)
         ORDER BY ts_rank(search_vector, plainto_tsquery('english', ?)) DESC
         LIMIT 200`,
        [query, query],
      );
      let r = 0;
      for (const hit of ftsRows) {
        if (eligible.has(hit.subject_id)) addRank(hit.subject_id, ++r, "fts");
      }
    }

    // Channel 2: Substring / exact match (order numbers, addresses, tracking IDs).
    const needle = query.toLowerCase();
    const lexicalHits = [...eligible.values()].filter((row) =>
      `${row.subject ?? ""}\n${row.fromAddr}\n${row.fromName ?? ""}\n${row.body}`.toLowerCase().includes(needle),
    );
    lexicalHits.forEach((row, idx) => addRank(row.messageId, idx + 1, "substring"));

    // Channel 3: pgvector cosine similarity.
    if (queryVector && embConfig) {
      const cid = configId(embConfig);
      const vecLit = encode(queryVector);
      const vecRows = await rawAll<{ message_id: string; distance: number; excerpt: string }>(
        db,
        `SELECT DISTINCT ON (message_id) message_id, vector <=> ?::vector AS distance, excerpt
         FROM email_search_chunks
         WHERE config_id = ? AND state = 'ready' AND vector IS NOT NULL
         ORDER BY message_id, vector <=> ?::vector`,
        [vecLit, cid, vecLit],
      );
      vecRows.sort((a, b) => a.distance - b.distance || a.message_id.localeCompare(b.message_id));
      let r = 0;
      for (const hit of vecRows) {
        if (!eligible.has(hit.message_id)) continue;
        // Skip very distant vectors unless they also matched lexically.
        const cosine = 1 - hit.distance;
        if (cosine < 0.25 && !ranks.has(hit.message_id)) continue;
        addRank(hit.message_id, ++r, "semantic", { cosine, excerpt: hit.excerpt });
        if (r >= 50) break;
      }
    }
  } else {
    // Empty query: return most recent eligible emails.
    let r = 0;
    for (const row of eligible.values()) {
      addRank(row.messageId, ++r, "recent");
    }
  }

  const needle = query.toLowerCase();
  const scored = [...ranks.entries()]
    .map(([id, rankInfo]) => {
      const row = eligible.get(id)!;
      const bodyLower = row.body.toLowerCase();
      const pos = needle ? bodyLower.indexOf(needle) : -1;
      const derivedSnippet =
        pos >= 0
          ? row.body.slice(Math.max(0, pos - 80), Math.max(0, pos - 80) + 320).replace(/\s+/g, " ").trim()
          : (rankInfo.excerpt ?? row.snippet ?? row.body.replace(/\s+/g, " ").trim().slice(0, 280));
      return {
        messageId: row.messageId,
        threadId: row.threadExternalId ?? row.conversationId,
        conversationId: row.conversationId,
        account: row.account,
        mailbox: row.mailbox,
        fromAddr: row.fromAddr,
        fromName: row.fromName,
        contactName: row.contactName,
        trust: row.trust,
        direction: row.direction,
        subject: row.subject,
        snippet: derivedSnippet.slice(0, 360),
        sentAt: row.sentAt.toISOString(),
        isBulk: row.isBulk,
        hasAttachments: row.hasAttachments,
        score: rankInfo.score,
        channels: rankInfo.channels,
        ...(rankInfo.cosine !== undefined ? { cosine: Number(rankInfo.cosine.toFixed(4)) } : {}),
        _sentMs: row.sentAt.getTime(),
      };
    })
    .sort((a, b) => b.score - a.score || b._sentMs - a._sentMs);

  return {
    query,
    mode: queryVector ? "hybrid" : "lexical",
    ...(semanticReason ? { semanticReason } : {}),
    ...(embStatus ? { embeddings: embStatus } : {}),
    matched: scored.length,
    results: scored.slice(0, max).map(({ _sentMs: _, ...hit }) => hit),
  };
}

export interface EmailMessageView {
  messageId: string;
  externalId: string | null;
  threadId: string;
  account: string | null;
  mailbox: string | null;
  direction: "inbound" | "outbound" | "system";
  fromAddr: string;
  fromName: string | null;
  contactName: string | null;
  trust: EmailTrust;
  toAddrs: string[];
  ccAddrs: string[];
  subject: string | null;
  body: string;
  quotedText?: string | null;
  sentAt: string;
  isBulk: boolean;
  flags: string[];
  hasAttachments: boolean;
  attachments: Array<{ filename: string; mimeType: string | null; sizeBytes: number | null }>;
}

export interface EmailThreadDetail {
  threadId: string;
  conversationId: string;
  account: string | null;
  subject: string | null;
  safety: "clean";
  messageCount: number;
  messages: EmailMessageView[];
}

/**
 * Read a complete email thread in chronological order (oldest first).
 * Accepts either the conversation's `externalId` (`threadId`) or internal `conversationId`.
 */
export async function readEmailThread(
  db: Db = getDb(),
  threadOrConversationId: string,
  options: { includeQuoted?: boolean; limit?: number } = {},
): Promise<EmailThreadDetail | null> {
  const id = threadOrConversationId.trim();
  if (!id) return null;

  const [conv] = await db
    .select()
    .from(s.conversations)
    .where(and(eq(s.conversations.channel, "email"), eq(s.conversations.externalId, id)))
    .limit(1);

  const conversation =
    conv ??
    (
      await db
        .select()
        .from(s.conversations)
        .where(and(eq(s.conversations.channel, "email"), eq(s.conversations.id, id)))
        .limit(1)
    )[0];

  if (!conversation) return null;

  const trustResolver = await loadEmailTrustResolver(db);
  const rows = await db
    .select({
      messageId: s.messages.id,
      externalId: s.messages.externalId,
      direction: s.messages.direction,
      sentAt: s.messages.sentAt,
      body: s.messages.body,
      hasAttachments: s.messages.hasAttachments,
      fromAddr: s.emailMessages.fromAddr,
      fromName: s.emailMessages.fromName,
      toAddrs: s.emailMessages.toAddrs,
      ccAddrs: s.emailMessages.ccAddrs,
      subject: s.emailMessages.subject,
      quotedText: s.emailMessages.quotedText,
      account: s.emailMessages.account,
      mailbox: s.emailMessages.mailbox,
      isBulk: s.emailMessages.isBulk,
      flags: s.emailMessages.flags,
    })
    .from(s.messages)
    .innerJoin(s.emailMessages, eq(s.emailMessages.messageId, s.messages.id))
    .where(eq(s.messages.conversationId, conversation.id))
    .orderBy(asc(s.messages.sentAt), asc(s.messages.seq));

  const max = Math.min(200, Math.max(1, options.limit ?? 100));
  const sliced = rows.slice(-max);
  const msgIds = sliced.map((r) => r.messageId);
  const attRows = msgIds.length
    ? await db
        .select({
          messageId: s.attachments.messageId,
          filename: s.attachments.filename,
          mimeType: s.attachments.mimeType,
          sizeBytes: s.attachments.sizeBytes,
        })
        .from(s.attachments)
        .where(inArray(s.attachments.messageId, msgIds))
    : [];

  const attByMsg = new Map<string, Array<{ filename: string; mimeType: string | null; sizeBytes: number | null }>>();
  for (const att of attRows) {
    const list = attByMsg.get(att.messageId) ?? [];
    list.push({ filename: att.filename, mimeType: att.mimeType, sizeBytes: att.sizeBytes });
    attByMsg.set(att.messageId, list);
  }

  const threadId = conversation.externalId ?? conversation.id;
  return {
    threadId,
    conversationId: conversation.id,
    account: sliced[0]?.account ?? null,
    subject: conversation.subject ?? sliced[0]?.subject ?? null,
    safety: "clean",
    messageCount: rows.length,
    messages: sliced.map((r) => {
      const { trust, contactName } = trustResolver.classify(r.direction, r.fromAddr);
      return {
        messageId: r.messageId,
        externalId: r.externalId,
        threadId,
        account: r.account,
        mailbox: r.mailbox,
        direction: r.direction,
        fromAddr: r.fromAddr,
        fromName: r.fromName,
        contactName,
        trust,
        toAddrs: r.toAddrs,
        ccAddrs: r.ccAddrs,
        subject: r.subject,
        body: r.body,
        ...(options.includeQuoted ? { quotedText: r.quotedText } : {}),
        sentAt: r.sentAt.toISOString(),
        isBulk: r.isBulk,
        flags: r.flags,
        hasAttachments: r.hasAttachments,
        attachments: attByMsg.get(r.messageId) ?? [],
      };
    }),
  };
}

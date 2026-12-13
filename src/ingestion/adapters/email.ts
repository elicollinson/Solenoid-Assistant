// Email ingestion adapter.
//
// Any email collector (such as the Mac Mini multi-account IMAP collector)
// submits normalized messages to `enqueueIngestionItems("email", ...)` or
// `POST /api/ingestion/enqueue`.
//
// Pipeline:
//   1. `shouldDrop`: Junk/Spam/Trash mailboxes and senders/domains/subjects
//      matching `email_spam_rules` are dropped BEFORE staging so spam never
//      burns prompt-injection screening calls or enters internal stores.
//   2. `shouldScan`: Inbound mail is queued for background prompt-injection
//      screening; outbound mail and drafts are exempt and commit immediately.
//   3. `commit`: Upserts `entities` + `conversations` + `messages` +
//      `email_messages` + `attachments` metadata, indexes into Postgres
//      `search` (`tsvector` + GIN), and queues non-bulk mail for local
//      `pgvector` embedding in `email_search_chunks`.
import { and, eq, sql } from "drizzle-orm";
import { z } from "zod";
import { ulid, type Db } from "../../db";
import { rawRun } from "../../db/raw";
import * as s from "../../db/schema";
import { syncEmailSearchChunk } from "../../email/chunks";
import { isJunkMailbox, matchEmailSpamRule } from "../../email/spam";
import type { IngestionAdapter } from "../types";

const nonEmpty = z.string().min(1).max(512);

export const emailAttachmentSchema = z.object({
  filename: z.string().min(1).max(512),
  mimeType: z.string().max(256).nullable().default(null),
  sizeBytes: z.number().int().nonnegative().nullable().default(null),
});

export const emailIngestSchema = z.object({
  /** Natural dedup key (e.g. `<account>:<mailbox>:<uid>` or provider message id). */
  externalId: nonEmpty,
  /** Thread / conversation identifier (scoped per account when multi-account). */
  threadId: nonEmpty,
  direction: z.enum(["inbound", "outbound"]).default("inbound"),
  fromAddr: z.string().min(1).max(512),
  fromName: z.string().max(512).nullable().default(null),
  toAddrs: z.array(z.string().max(512)).default([]),
  ccAddrs: z.array(z.string().max(512)).default([]),
  bccAddrs: z.array(z.string().max(512)).default([]),
  subject: z.string().max(2_000).nullable().default(null),
  body: z.string().max(2_000_000),
  bodyFormat: z.enum(["text", "html", "markdown"]).default("text"),
  snippet: z.string().max(2_000).nullable().default(null),
  quotedText: z.string().max(2_000_000).nullable().default(null),
  rfcMessageId: z.string().max(1_024).nullable().default(null),
  inReplyTo: z.string().max(1_024).nullable().default(null),
  referencesHdr: z.string().max(4_000).nullable().default(null),
  account: z.string().max(128).nullable().default(null),
  mailbox: z.string().max(256).nullable().default(null),
  isBulk: z.boolean().default(false),
  flags: z.array(z.string().max(64)).default([]),
  provider: z.string().max(128).nullable().default(null),
  labels: z.array(z.string().max(128)).default([]),
  attachments: z.array(emailAttachmentSchema).max(100).default([]),
  sentAt: z.string().datetime(),
  isDraft: z.boolean().default(false),
  hasAttachments: z.boolean().default(false),
});

export type EmailIngestPayload = z.infer<typeof emailIngestSchema>;

function buildSearchBody(payload: EmailIngestPayload): string {
  const parts = [
    payload.fromName ? `${payload.fromName} ${payload.fromAddr}` : payload.fromAddr,
    payload.toAddrs.join(" "),
    payload.ccAddrs.join(" "),
    payload.account ?? "",
    payload.body,
  ];
  return parts.filter(Boolean).join("\n");
}

export const emailAdapter: IngestionAdapter<EmailIngestPayload> = {
  kind: "email",
  label: "Email",
  mode: "active",
  notes: "Active adapter for multi-account email ingestion: filters Junk/Trash and spam-list rules pre-queue, screens inbound mail before committing into conversations/messages/email_messages, and indexes FTS + non-bulk embeddings.",

  parsePayload(raw: unknown): EmailIngestPayload {
    return emailIngestSchema.parse(raw);
  },

  externalIdOf(payload: EmailIngestPayload): string {
    return payload.externalId;
  },

  occurredAtOf(payload: EmailIngestPayload): Date {
    return new Date(payload.sentAt);
  },

  async shouldDrop(db: Db, payload: EmailIngestPayload, now: Date) {
    if (isJunkMailbox(payload.mailbox, payload.labels)) {
      return { drop: true as const, reason: "junk_mailbox" };
    }
    if (payload.direction === "outbound" || payload.isDraft) {
      return { drop: false as const };
    }
    const spam = await matchEmailSpamRule(
      db,
      { fromAddr: payload.fromAddr, subject: payload.subject },
      now,
    );
    if (spam) {
      return { drop: true as const, reason: `spam_rule:${spam.kind}:${spam.pattern}` };
    }
    return { drop: false as const };
  },

  shouldScan(payload: EmailIngestPayload) {
    if (payload.direction === "outbound") {
      return { scan: false, reason: "outbound_email" };
    }
    if (payload.isDraft) {
      return { scan: false, reason: "draft_email" };
    }
    if (!payload.subject?.trim() && !payload.body.trim()) {
      return { scan: false, reason: "empty_body" };
    }
    return { scan: true };
  },

  extractScreenableText(payload: EmailIngestPayload): readonly [string, ...string[]] {
    const parts: string[] = [];
    if (payload.subject?.trim()) parts.push(`Subject: ${payload.subject.trim()}`);
    if (payload.body.trim()) parts.push(payload.body);
    return (parts.length > 0 ? parts : [""]) as [string, ...string[]];
  },

  summarizeForReview(payload: EmailIngestPayload): string {
    const subject = payload.subject?.trim();
    const accountPrefix = payload.account ? `[${payload.account}] ` : "";
    return subject
      ? `${accountPrefix}Email from ${payload.fromAddr} — ${subject.slice(0, 120)}`
      : `${accountPrefix}Email from ${payload.fromAddr}`;
  },

  async commit(db: Db, payload: EmailIngestPayload): Promise<void> {
    const now = new Date();
    const sentAt = new Date(payload.sentAt);
    const hasAttachments = payload.hasAttachments || payload.attachments.length > 0;
    const normalizedAccount = payload.account ? payload.account.toLowerCase() : null;
    const derivedSnippet =
      payload.snippet ??
      (payload.body.trim() ? payload.body.replace(/\s+/g, " ").trim().slice(0, 280) : null);

    // 1. Find or create the email conversation thread.
    const [existingConv] = await db
      .select({
        id: s.conversations.id,
        startedAt: s.conversations.startedAt,
        lastMessageAt: s.conversations.lastMessageAt,
      })
      .from(s.conversations)
      .where(and(eq(s.conversations.channel, "email"), eq(s.conversations.externalId, payload.threadId)))
      .limit(1);

    let conversationId = existingConv?.id;
    if (!conversationId) {
      conversationId = ulid(sentAt.getTime());
      await db.insert(s.entities).values({
        id: conversationId,
        kind: "conversation",
        createdAt: now,
        updatedAt: now,
      });
      await db.insert(s.conversations).values({
        id: conversationId,
        channel: "email",
        externalId: payload.threadId,
        title: payload.subject ?? payload.fromAddr,
        subject: payload.subject,
        counterpartyLabel: payload.fromName ? `${payload.fromName} <${payload.fromAddr}>` : payload.fromAddr,
        startedAt: sentAt,
        lastMessageAt: sentAt,
        messageCount: 0,
        safetyState: "clean",
      });
    }

    // 2. Upsert the message row within this conversation.
    const [existingMsg] = await db
      .select({ id: s.messages.id })
      .from(s.messages)
      .where(and(eq(s.messages.conversationId, conversationId), eq(s.messages.externalId, payload.externalId)))
      .limit(1);

    let messageId = existingMsg?.id;
    const emailRow = {
      rfcMessageId: payload.rfcMessageId,
      inReplyTo: payload.inReplyTo,
      referencesHdr: payload.referencesHdr,
      fromAddr: payload.fromAddr,
      fromName: payload.fromName,
      toAddrs: payload.toAddrs,
      ccAddrs: payload.ccAddrs,
      bccAddrs: payload.bccAddrs,
      subject: payload.subject,
      snippet: derivedSnippet,
      quotedText: payload.quotedText,
      account: normalizedAccount,
      mailbox: payload.mailbox,
      isBulk: payload.isBulk,
      flags: payload.flags,
      provider: payload.provider,
      providerId: payload.externalId,
      labels: payload.labels,
    };

    if (messageId) {
      await db.update(s.entities).set({ updatedAt: now, deletedAt: null }).where(eq(s.entities.id, messageId));
      await db
        .update(s.messages)
        .set({
          direction: payload.direction,
          sentAt,
          body: payload.body,
          bodyFormat: payload.bodyFormat,
          service: payload.provider ?? "email",
          hasAttachments,
          isDraft: payload.isDraft,
          safetyState: "clean",
        })
        .where(eq(s.messages.id, messageId));
      await db
        .insert(s.emailMessages)
        .values({ messageId, ...emailRow })
        .onConflictDoUpdate({
          target: s.emailMessages.messageId,
          set: emailRow,
        });
    } else {
      const [maxSeq] = await db
        .select({ max: sql<number>`coalesce(max(${s.messages.seq}), -1)::int` })
        .from(s.messages)
        .where(eq(s.messages.conversationId, conversationId));
      const nextSeq = (maxSeq?.max ?? -1) + 1;
      messageId = ulid(sentAt.getTime());
      await db.insert(s.entities).values({
        id: messageId,
        kind: "message",
        createdAt: now,
        updatedAt: now,
      });
      await db.insert(s.messages).values({
        id: messageId,
        conversationId,
        externalId: payload.externalId,
        seq: nextSeq,
        direction: payload.direction,
        sentAt,
        body: payload.body,
        bodyFormat: payload.bodyFormat,
        service: payload.provider ?? "email",
        hasAttachments,
        isDraft: payload.isDraft,
        safetyState: "clean",
      });
      await db.insert(s.emailMessages).values({
        messageId,
        ...emailRow,
      });
    }

    // 3. Replace attachment metadata rows for this message (metadata only in v1).
    const priorAttachments = await db
      .select({ id: s.attachments.id })
      .from(s.attachments)
      .where(eq(s.attachments.messageId, messageId));
    for (const att of priorAttachments) {
      await db.delete(s.entities).where(eq(s.entities.id, att.id));
    }
    for (const att of payload.attachments) {
      const attId = ulid(now.getTime());
      await db.insert(s.entities).values({
        id: attId,
        kind: "attachment",
        createdAt: now,
        updatedAt: now,
      });
      await db.insert(s.attachments).values({
        id: attId,
        messageId,
        filename: att.filename,
        mimeType: att.mimeType,
        sizeBytes: att.sizeBytes,
      });
    }

    // 4. Index into Postgres full-text `search` (`search_vector` trigger updates GIN index).
    await rawRun(db, "DELETE FROM search WHERE subject_id = ? AND kind = 'email'", [messageId]);
    await rawRun(
      db,
      "INSERT INTO search(title, body, subject_id, kind, occurred_at) VALUES (?, ?, ?, 'email', ?)",
      [payload.subject ?? payload.fromAddr, buildSearchBody(payload), messageId, sentAt],
    );

    // 5. Stage non-bulk email for background local pgvector embedding.
    await syncEmailSearchChunk(db, messageId, {
      subject: payload.subject,
      fromAddr: payload.fromAddr,
      fromName: payload.fromName,
      account: normalizedAccount,
      body: payload.body,
      isBulk: payload.isBulk,
    });

    // 6. Recompute conversation bounds and message count.
    const [stats] = await db
      .select({
        count: sql<number>`count(*)::int`,
        first: sql<Date | null>`min(${s.messages.sentAt})`,
        last: sql<Date | null>`max(${s.messages.sentAt})`,
      })
      .from(s.messages)
      .where(eq(s.messages.conversationId, conversationId));

    await db
      .update(s.conversations)
      .set({
        messageCount: stats?.count ?? 1,
        startedAt: stats?.first ?? sentAt,
        lastMessageAt: stats?.last ?? sentAt,
        safetyState: "clean",
      })
      .where(eq(s.conversations.id, conversationId));
  },

  async remove(db: Db, externalId: string): Promise<void> {
    const rows = await db
      .select({
        id: s.messages.id,
        conversationId: s.messages.conversationId,
      })
      .from(s.messages)
      .innerJoin(s.conversations, eq(s.messages.conversationId, s.conversations.id))
      .where(and(eq(s.conversations.channel, "email"), eq(s.messages.externalId, externalId)));

    for (const row of rows) {
      await rawRun(db, "DELETE FROM search WHERE subject_id = ? AND kind = 'email'", [row.id]);
      const atts = await db
        .select({ id: s.attachments.id })
        .from(s.attachments)
        .where(eq(s.attachments.messageId, row.id));
      for (const att of atts) {
        await db.delete(s.entities).where(eq(s.entities.id, att.id));
      }
      // Deleting the entity cascades `messages`, `email_messages`, and `email_search_chunks`.
      await db.delete(s.entities).where(eq(s.entities.id, row.id));
      const [stats] = await db
        .select({ count: sql<number>`count(*)::int` })
        .from(s.messages)
        .where(eq(s.messages.conversationId, row.conversationId));
      await db
        .update(s.conversations)
        .set({ messageCount: stats?.count ?? 0 })
        .where(eq(s.conversations.id, row.conversationId));
    }
  },
};

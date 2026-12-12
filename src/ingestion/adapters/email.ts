// Email ingestion adapter.
//
// Ready for when the email collector lands: any email collector can submit
// normalized messages to `enqueueIngestionItems("email", ...)` or
// `POST /api/ingestion/enqueue`. Inbound emails are screened before being
// committed into the unified `conversations` + `messages` + `email_messages`
// tables; outbound messages and drafts are exempt.
import { and, eq, sql } from "drizzle-orm";
import { z } from "zod";
import { ulid, type Db } from "../../db";
import * as s from "../../db/schema";
import type { IngestionAdapter } from "../types";

const nonEmpty = z.string().min(1).max(512);

export const emailIngestSchema = z.object({
  /** Provider-assigned message id (e.g. Gmail message id). Natural dedup key. */
  externalId: nonEmpty,
  /** Thread / conversation identifier (e.g. Gmail threadId). */
  threadId: nonEmpty,
  direction: z.enum(["inbound", "outbound"]).default("inbound"),
  fromAddr: z.string().min(1).max(512),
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
  provider: z.string().max(128).nullable().default(null),
  labels: z.array(z.string().max(128)).default([]),
  sentAt: z.string().datetime(),
  isDraft: z.boolean().default(false),
  hasAttachments: z.boolean().default(false),
});

export type EmailIngestPayload = z.infer<typeof emailIngestSchema>;

export const emailAdapter: IngestionAdapter<EmailIngestPayload> = {
  kind: "email",
  label: "Email",
  mode: "active",
  notes: "Ready adapter for inbound email screening before commit into conversations/messages/email_messages; outbound mail and drafts are exempt.",

  parsePayload(raw: unknown): EmailIngestPayload {
    return emailIngestSchema.parse(raw);
  },

  externalIdOf(payload: EmailIngestPayload): string {
    return payload.externalId;
  },

  occurredAtOf(payload: EmailIngestPayload): Date {
    return new Date(payload.sentAt);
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
    return subject
      ? `Email from ${payload.fromAddr} — ${subject.slice(0, 120)}`
      : `Email from ${payload.fromAddr}`;
  },

  async commit(db: Db, payload: EmailIngestPayload): Promise<void> {
    const now = new Date();
    const sentAt = new Date(payload.sentAt);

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
        counterpartyLabel: payload.fromAddr,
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
          hasAttachments: payload.hasAttachments,
          isDraft: payload.isDraft,
          safetyState: "clean",
        })
        .where(eq(s.messages.id, messageId));
      await db
        .insert(s.emailMessages)
        .values({
          messageId,
          rfcMessageId: payload.rfcMessageId,
          inReplyTo: payload.inReplyTo,
          referencesHdr: payload.referencesHdr,
          fromAddr: payload.fromAddr,
          toAddrs: payload.toAddrs,
          ccAddrs: payload.ccAddrs,
          bccAddrs: payload.bccAddrs,
          subject: payload.subject,
          snippet: payload.snippet,
          quotedText: payload.quotedText,
          provider: payload.provider,
          providerId: payload.externalId,
          labels: payload.labels,
        })
        .onConflictDoUpdate({
          target: s.emailMessages.messageId,
          set: {
            rfcMessageId: payload.rfcMessageId,
            inReplyTo: payload.inReplyTo,
            referencesHdr: payload.referencesHdr,
            fromAddr: payload.fromAddr,
            toAddrs: payload.toAddrs,
            ccAddrs: payload.ccAddrs,
            bccAddrs: payload.bccAddrs,
            subject: payload.subject,
            snippet: payload.snippet,
            quotedText: payload.quotedText,
            provider: payload.provider,
            providerId: payload.externalId,
            labels: payload.labels,
          },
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
        hasAttachments: payload.hasAttachments,
        isDraft: payload.isDraft,
        safetyState: "clean",
      });
      await db.insert(s.emailMessages).values({
        messageId,
        rfcMessageId: payload.rfcMessageId,
        inReplyTo: payload.inReplyTo,
        referencesHdr: payload.referencesHdr,
        fromAddr: payload.fromAddr,
        toAddrs: payload.toAddrs,
        ccAddrs: payload.ccAddrs,
        bccAddrs: payload.bccAddrs,
        subject: payload.subject,
        snippet: payload.snippet,
        quotedText: payload.quotedText,
        provider: payload.provider,
        providerId: payload.externalId,
        labels: payload.labels,
      });
    }

    // 3. Recompute conversation bounds and message count.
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

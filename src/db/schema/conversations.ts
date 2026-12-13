// One conversation stack for texts, email threads and chats with the agent.
//
// The design renders kind:"thread" (a text from Fenwick Heating) and
// kind:"chat" (direct chat with the agent) with an identical message shape,
// and an email is a thread with headers. Three parallel stacks would triple
// the search, evidence and pinning code for no gain. A workflow run's
// transcript is also a conversation, channel = 'agent_chat'.
import { sql } from "drizzle-orm";
import { boolean, check, index, integer, primaryKey, pgTable, text, uniqueIndex, type AnyPgColumn } from "drizzle-orm/pg-core";
import { SAFETY_STATE, TRUST_STATE, inList, json, ts, tsReq } from "./_shared";
import { entityId } from "./entities";
import { participants } from "./people";

export const CHANNEL = ["imessage", "sms", "email", "agent_chat", "call", "other"] as const;
export type Channel = (typeof CHANNEL)[number];

export const conversations = pgTable("conversations", {
  id: entityId(),
  channel: text({ enum: CHANNEL }).notNull(),
  /** chat_identifier for iMessage, threadId for Gmail. */
  externalId: text(),
  title: text(),
  subject: text(),
  /** "Fenwick Heating · +44 7700 900412" */
  counterpartyLabel: text(),
  isGroup: boolean().notNull().default(false),
  startedAt: ts(),
  lastMessageAt: ts(),
  messageCount: integer().notNull().default(0),
  unreadCount: integer().notNull().default(0),
  trustState: text({ enum: TRUST_STATE }).notNull().default("unknown"),
  safetyState: text({ enum: SAFETY_STATE }).notNull().default("unscreened"),
  model: text(),
  voiceInvoked: boolean().notNull().default(false),
  archivedAt: ts(),
}, (t) => [
  check("conversations_channel_check", inList(t.channel, CHANNEL)),
  check("conversations_trust_check", inList(t.trustState, TRUST_STATE)),
  check("conversations_safety_check", inList(t.safetyState, SAFETY_STATE)),
  uniqueIndex("conversations_external").on(t.channel, t.externalId),
  index("conversations_recent").on(t.lastMessageAt),
]);

export const PARTICIPANT_ROLE = ["me", "them", "agent", "cc", "bcc", "organizer"] as const;

export const conversationParticipants = pgTable("conversation_participants", {
  conversationId: text().notNull().references(() => conversations.id, { onDelete: "cascade" }),
  participantId: text().notNull().references(() => participants.id, { onDelete: "cascade" }),
  role: text({ enum: PARTICIPANT_ROLE }).notNull().default("them"),
}, (t) => [
  check("conversation_participants_role_check", inList(t.role, PARTICIPANT_ROLE)),
  primaryKey({ columns: [t.conversationId, t.participantId, t.role] }),
]);

export const DIRECTION = ["inbound", "outbound", "system"] as const;
export const BODY_FORMAT = ["text", "html", "markdown"] as const;

export const messages = pgTable("messages", {
  id: entityId(),
  conversationId: text().notNull().references(() => conversations.id, { onDelete: "cascade" }),
  /** message.guid from chat.db — the dedup key across overlapping reads. */
  externalId: text(),
  seq: integer().notNull(),
  senderId: text().references(() => participants.id, { onDelete: "set null" }),
  direction: text({ enum: DIRECTION }).notNull(),
  sentAt: tsReq(),
  body: text().notNull().default(""),
  bodyFormat: text({ enum: BODY_FORMAT }).notNull().default("text"),
  service: text(),
  hasAttachments: boolean().notNull().default(false),
  replyToId: text().references((): AnyPgColumn => messages.id, { onDelete: "set null" }),
  /** A draft the agent wrote and is holding for you. */
  isDraft: boolean().notNull().default(false),
  draftedByRunId: text(),
  sentBy: text({ enum: ["user", "agent"] as const }),
  safetyState: text({ enum: SAFETY_STATE }).notNull().default("unscreened"),
  redactedAt: ts(),
}, (t) => [
  check("messages_direction_check", inList(t.direction, DIRECTION)),
  check("messages_body_format_check", inList(t.bodyFormat, BODY_FORMAT)),
  check("messages_safety_check", inList(t.safetyState, SAFETY_STATE)),
  uniqueIndex("messages_external").on(t.conversationId, t.externalId),
  index("messages_conversation_seq").on(t.conversationId, t.seq),
  index("messages_sent_at").on(t.sentAt),
  index("messages_draft").on(t.conversationId).where(sql`${t.isDraft} = true`),
]);

/** 1:1 extension. Only rows whose conversation.channel = 'email'. */
export const emailMessages = pgTable("email_messages", {
  messageId: text().primaryKey().references(() => messages.id, { onDelete: "cascade" }),
  rfcMessageId: text(),
  inReplyTo: text(),
  referencesHdr: text(),
  fromAddr: text().notNull(),
  fromName: text(),
  toAddrs: json<string[]>().notNull().default(sql`'[]'`),
  ccAddrs: json<string[]>().notNull().default(sql`'[]'`),
  bccAddrs: json<string[]>().notNull().default(sql`'[]'`),
  subject: text(),
  snippet: text(),
  /** The "> ..." block, kept apart so a pin never lands in quoted text. */
  quotedText: text(),
  /** Account slug from `email_accounts` (e.g. "icloud", "gmail-personal"). */
  account: text(),
  /** Source mailbox/folder name (e.g. "INBOX", "Archive", "Sent"). */
  mailbox: text(),
  /** Bulk/newsletter marker (List-Unsubscribe, Precedence: bulk/list, Auto-Submitted). */
  isBulk: boolean().notNull().default(false),
  /** IMAP/provider flags (e.g. ["seen", "flagged"]). */
  flags: json<string[]>().notNull().default(sql`'[]'`),
  provider: text(),
  providerId: text(),
  labels: json<string[]>().notNull().default(sql`'[]'`),
}, (t) => [
  index("email_messages_account").on(t.account),
  index("email_messages_from_addr").on(t.fromAddr),
  index("email_messages_rfc_message_id").on(t.rfcMessageId),
]);

export const attachments = pgTable("attachments", {
  id: entityId(),
  messageId: text().notNull().references(() => messages.id, { onDelete: "cascade" }),
  filename: text().notNull(),
  mimeType: text(),
  sizeBytes: integer(),
  /** On disk, outside the database. */
  path: text(),
  sha256: text(),
  /** Set when the attachment is an image we analysed as a screenshot. */
  screenshotId: text(),
  extractedText: text(),
}, (t) => [index("attachments_message").on(t.messageId)]);

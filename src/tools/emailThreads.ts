// The `email_threads` tool group: email threads in a time window as a metadata-only
// list to hand to workflow subagents, without one word of email body text.
//
// Mirrors `./conversations.ts` for iMessage: the parent of `email-extraction`
// holds this and nothing else so an agent queueing work never sees untrusted
// email content. Each item is an `email_thread` reference resolved for the
// isolated subagent that claims it (`../workflows/v2/references.ts`).
import { createHash } from "node:crypto";
import { and, asc, eq, gte, lte, type SQL } from "drizzle-orm";
import { z } from "zod";
import { defineTool } from "../core/tools";
import { defineToolGroup } from "../core/toolGroups";
import type { Db } from "../db";
import * as s from "../db/schema";
import { loadEmailTrustResolver, type EmailTrust } from "../email/query";
import type { ToolGroupContext } from "./groups";

export const EMAIL_THREAD_KIND = "email_thread";
/** Max messages handed to one extraction subagent; longer threads split into ranges. */
export const MAX_EMAILS_PER_RANGE = 25;

export interface EmailThreadRange {
  conversationId: string;
  /** Timestamps of the first and last message in this slice, inclusive. */
  from: string;
  to: string;
}

export interface RenderedEmailRow {
  messageId: string;
  sentAt: string;
  direction: "inbound" | "outbound" | "system";
  account: string | null;
  mailbox: string | null;
  fromAddr: string;
  fromName: string | null;
  contactName: string | null;
  trust: EmailTrust;
  toAddrs: string[];
  subject: string | null;
  body: string;
  hasAttachments: boolean;
}

export const emailRangeId = (range: EmailThreadRange): string =>
  Buffer.from(JSON.stringify([range.conversationId, range.from, range.to])).toString("base64url");

export function parseEmailRangeId(id: string): EmailThreadRange | undefined {
  try {
    const [conversationId, from, to] = z
      .tuple([z.string().min(1), z.string().datetime(), z.string().datetime()])
      .parse(JSON.parse(Buffer.from(id, "base64url").toString("utf8")));
    return { conversationId, from, to };
  } catch {
    return undefined;
  }
}

export async function emailRangeMessages(
  db: Db,
  range: EmailThreadRange,
): Promise<RenderedEmailRow[]> {
  const trustResolver = await loadEmailTrustResolver(db);
  const rows = await db
    .select({
      messageId: s.messages.id,
      sentAt: s.messages.sentAt,
      direction: s.messages.direction,
      body: s.messages.body,
      hasAttachments: s.messages.hasAttachments,
      account: s.emailMessages.account,
      mailbox: s.emailMessages.mailbox,
      fromAddr: s.emailMessages.fromAddr,
      fromName: s.emailMessages.fromName,
      toAddrs: s.emailMessages.toAddrs,
      subject: s.emailMessages.subject,
    })
    .from(s.messages)
    .innerJoin(s.emailMessages, eq(s.emailMessages.messageId, s.messages.id))
    .where(
      and(
        eq(s.messages.conversationId, range.conversationId),
        gte(s.messages.sentAt, new Date(range.from)),
        lte(s.messages.sentAt, new Date(range.to)),
      ),
    )
    .orderBy(asc(s.messages.sentAt), asc(s.messages.seq));

  return rows.map((r) => {
    const { trust, contactName } = trustResolver.classify(r.direction, r.fromAddr);
    return {
      messageId: r.messageId,
      sentAt: r.sentAt.toISOString(),
      direction: r.direction,
      account: r.account,
      mailbox: r.mailbox,
      fromAddr: r.fromAddr,
      fromName: r.fromName,
      contactName,
      trust,
      toAddrs: r.toAddrs,
      subject: r.subject,
      body: r.body,
      hasAttachments: r.hasAttachments,
    };
  });
}

export const emailRangeHash = (rows: readonly RenderedEmailRow[]): string =>
  createHash("sha256")
    .update(JSON.stringify(rows.map((m) => [m.sentAt, m.fromAddr, m.direction, m.subject, m.body])))
    .digest("hex");

export function renderEmailRange(range: EmailThreadRange, rows: readonly RenderedEmailRow[]): string {
  const account = rows[0]?.account ?? "unknown-account";
  const subject = rows.find((r) => r.subject)?.subject ?? "(no subject)";
  const blocks = rows.map((m) => {
    const senderLabel =
      m.direction === "outbound"
        ? `Me (${m.fromAddr})`
        : `${m.contactName ?? m.fromName ?? "Unknown"} <${m.fromAddr}>`;
    const meta = [
      `[${m.sentAt}]`,
      `[trust:${m.trust}]`,
      m.mailbox ? `[${m.mailbox}]` : null,
      m.hasAttachments ? "[attachments]" : null,
    ]
      .filter(Boolean)
      .join(" ");
    const subjLine = m.subject && m.subject !== subject ? `Subject: ${m.subject}\n` : "";
    return `${meta}\nFrom: ${senderLabel}\n${subjLine}${m.body}`;
  });
  return (
    `Email thread (${account}), subject "${subject}", ${rows.length} message(s), ${range.from} to ${range.to}.\n\n` +
    blocks.join("\n\n---\n\n")
  );
}

export function emailThreadsGroup(context: ToolGroupContext) {
  const lists = context.lists;
  const held = () => {
    if (!lists) throw new Error("This only works inside a workflow run");
    return lists;
  };
  return defineToolGroup({
    name: "email_threads",
    title: "Email Threads",
    summary: "Synced email threads in a time window as a metadata-only list to hand to workflow subagents. No email bodies.",
    purpose:
      "Lists synced, prompt-injection-screened email threads in a time window so a workflow parent can queue one isolated subagent per thread. Bulk/newsletter mail is skipped by default. No email body or subject text is returned to the parent.",
    guidance:
      "Call email_threads_fetch once and pass the returned list reference directly to subagents_queue. You never read email bodies yourself.",
    shape: { singular: "email thread range", spine: [] },
    tools: [
      defineTool({
        name: "email_threads_fetch",
        kind: "read",
        description:
          "Fetch synced email threads in a time window as a private list reference to hand to subagents_queue. Returns counts and the list reference only — no email subjects or bodies.",
        schema: z.strictObject({
          start: z.string().optional().describe("Window start as an ISO 8601 date-time. Defaults to 24 hours before end."),
          end: z.string().optional().describe("Window end as an ISO 8601 date-time. Defaults to now."),
          account: z.string().trim().min(1).max(128).optional().describe("Optional account slug to scope to one account."),
          includeBulk: z.boolean().optional().default(false).describe("Include newsletters/bulk mail (default false)."),
        }),
        execute: async ({ start, end, account, includeBulk }) => {
          const windowEnd = end ? new Date(end) : new Date();
          const windowStart = start ? new Date(start) : new Date(windowEnd.getTime() - 24 * 3600_000);
          if (Number.isNaN(windowEnd.getTime()) || Number.isNaN(windowStart.getTime())) {
            throw new Error("start and end must be ISO 8601 date-times, such as 2026-12-12T09:00:00-05:00");
          }
          if (windowStart > windowEnd) throw new Error("start is after end");

          const conditions: SQL[] = [
            eq(s.conversations.channel, "email"),
            gte(s.messages.sentAt, windowStart),
            lte(s.messages.sentAt, windowEnd),
          ];
          if (account) conditions.push(eq(s.emailMessages.account, account.toLowerCase()));

          const rows = await context.db
            .select({
              conversationId: s.messages.conversationId,
              sentAt: s.messages.sentAt,
              isBulk: s.emailMessages.isBulk,
            })
            .from(s.messages)
            .innerJoin(s.emailMessages, eq(s.emailMessages.messageId, s.messages.id))
            .innerJoin(s.conversations, eq(s.messages.conversationId, s.conversations.id))
            .where(and(...conditions))
            .orderBy(asc(s.messages.sentAt), asc(s.messages.seq));

          const byConv = new Map<string, string[]>();
          let skippedBulk = 0;
          for (const row of rows) {
            if (!includeBulk && row.isBulk) {
              skippedBulk += 1;
              continue;
            }
            const iso = row.sentAt.toISOString();
            const list = byConv.get(row.conversationId) ?? [];
            list.push(iso);
            byConv.set(row.conversationId, list);
          }

          const items = [];
          let includedMessages = 0;
          for (const [conversationId, timestamps] of byConv) {
            includedMessages += timestamps.length;
            for (let offset = 0; offset < timestamps.length; ) {
              let size = Math.min(MAX_EMAILS_PER_RANGE, timestamps.length - offset);
              while (
                offset + size < timestamps.length &&
                timestamps[offset + size] === timestamps[offset + size - 1]
              ) {
                size += 1;
              }
              const slice = timestamps.slice(offset, offset + size);
              offset += size;
              const range: EmailThreadRange = {
                conversationId,
                from: slice[0]!,
                to: slice.at(-1)!,
              };
              const version = emailRangeHash(await emailRangeMessages(context.db, range));
              items.push({
                key: `${conversationId}@${range.from}`,
                ref: { kind: EMAIL_THREAD_KIND, id: emailRangeId(range), version },
              });
            }
          }

          const list = await held().create({
            items,
            private: true,
            ...(context.runId ? { rootId: context.runId } : {}),
          });

          return {
            list,
            window: { start: windowStart.toISOString(), end: windowEnd.toISOString() },
            threads: byConv.size,
            messages: includedMessages,
            skippedBulk,
          };
        },
      }),
    ],
  });
}

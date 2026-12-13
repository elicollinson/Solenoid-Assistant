// Canonical embedding-chunk builder for committed non-bulk emails.
//
// Keeps one compact chunk per message (subject + sender + cleaned body head),
// bounded conservatively under the active embedding model's byte ceiling.
// Bulk/newsletter mail (`isBulk === true`) is excluded from embedding so local
// oMLX capacity goes to real correspondence and receipts.
import { and, eq } from "drizzle-orm";
import type { Db } from "../db";
import { rawRun } from "../db/raw";
import * as s from "../db/schema";
import {
  configId,
  embeddingConfig,
  hash,
  maxInputBytes,
  type EmbeddingConfig,
} from "../knowledgeSearch/embedding";

function truncateUtf8(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text) <= maxBytes) return text;
  let out = "";
  let size = 0;
  for (const ch of text) {
    const bytes = Buffer.byteLength(ch);
    if (size + bytes > maxBytes) break;
    out += ch;
    size += bytes;
  }
  return out;
}

export interface EmailChunkInput {
  subject: string | null;
  fromAddr: string;
  fromName: string | null;
  account: string | null;
  body: string;
  isBulk: boolean;
}

export interface PreparedEmailChunk {
  inputHash: string;
  input: string;
  excerpt: string;
}

export function buildEmailChunk(
  email: EmailChunkInput,
  config: EmbeddingConfig,
): PreparedEmailChunk | null {
  if (email.isBulk) return null;
  const subject = email.subject?.trim() ?? "";
  const body = email.body.trim();
  if (!subject && !body) return null;

  const sender = email.fromName?.trim()
    ? `${email.fromName.trim()} <${email.fromAddr}>`
    : email.fromAddr;
  const headerLines = [
    subject ? `Subject: ${subject}` : null,
    `From: ${sender}`,
    email.account ? `Account: ${email.account}` : null,
  ].filter(Boolean);
  const header = headerLines.join("\n");

  const budget = Math.max(512, maxInputBytes(config) - 512);
  const full = body ? `${header}\n\n${body}` : header;
  const input = truncateUtf8(full, budget).trim();
  if (!input) return null;

  const excerpt = (body || subject).replace(/\s+/g, " ").trim().slice(0, 400);
  return {
    inputHash: hash(input),
    input,
    excerpt,
  };
}

/**
 * Sync the `email_search_chunks` row(s) for a committed email inside the
 * caller's transaction. Safe when embeddings are disabled: still reads
 * `embeddingConfig()` defensively and skips only if configuration is invalid.
 */
export async function syncEmailSearchChunk(
  db: Db,
  messageId: string,
  email: EmailChunkInput,
  explicitConfig?: EmbeddingConfig,
): Promise<void> {
  let config: EmbeddingConfig;
  try {
    config = explicitConfig ?? embeddingConfig();
  } catch {
    return;
  }
  const cid = configId(config);
  const chunk = buildEmailChunk(email, config);

  if (!chunk) {
    await db
      .delete(s.emailSearchChunks)
      .where(and(eq(s.emailSearchChunks.messageId, messageId), eq(s.emailSearchChunks.configId, cid)));
    return;
  }

  const existing = await db
    .select({ inputHash: s.emailSearchChunks.inputHash })
    .from(s.emailSearchChunks)
    .where(and(eq(s.emailSearchChunks.messageId, messageId), eq(s.emailSearchChunks.configId, cid)));

  for (const row of existing) {
    if (row.inputHash !== chunk.inputHash) {
      await db
        .delete(s.emailSearchChunks)
        .where(
          and(
            eq(s.emailSearchChunks.messageId, messageId),
            eq(s.emailSearchChunks.configId, cid),
            eq(s.emailSearchChunks.inputHash, row.inputHash),
          ),
        );
    }
  }

  await rawRun(
    db,
    `INSERT INTO email_search_chunks(message_id, config_id, input_hash, input, excerpt)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT DO NOTHING`,
    [messageId, cid, chunk.inputHash, chunk.input, chunk.excerpt],
  );
}

// iMessage ingestion adapter.
//
// Active in v1. Every incoming iMessage (including unknown senders) is staged
// in `ingestion_queue` and screened for prompt injection before entering
// `source_records`. Outgoing messages (`isFromMe`) and empty/attachment-only
// bodies are marked `exempt` and committed immediately so they are never
// delayed and never dilute the inbound attack positive rate.
import type { z } from "zod";
import type { Db } from "../../db";
import { rawGet } from "../../db/raw";
import { messageSchema } from "../../sources/schema";
import { putRecord } from "../../sources/store";
import type { IngestionAdapter } from "../types";

export type ImessagePayload = z.infer<typeof messageSchema>;

export const imessageAdapter: IngestionAdapter<ImessagePayload> = {
  kind: "imessage",
  label: "iMessage",
  mode: "active",
  notes: "Screens all incoming iMessages before promotion into source_records; outgoing (isFromMe) and empty-body messages are exempt.",

  parsePayload(raw: unknown): ImessagePayload {
    return messageSchema.parse(raw);
  },

  externalIdOf(payload: ImessagePayload): string {
    return payload.sourceId;
  },

  occurredAtOf(payload: ImessagePayload): Date {
    return new Date(payload.timestamp);
  },

  shouldScan(payload: ImessagePayload) {
    if (payload.isFromMe) {
      return { scan: false, reason: "outgoing_own_message" };
    }
    if (!payload.body.trim()) {
      return { scan: false, reason: "empty_body" };
    }
    return { scan: true };
  },

  extractScreenableText(payload: ImessagePayload): readonly [string, ...string[]] {
    return [payload.body];
  },

  summarizeForReview(payload: ImessagePayload): string {
    const who = payload.senderName ? `${payload.senderName} (${payload.sender})` : payload.sender;
    return `iMessage from ${who}`;
  },

  async commit(db: Db, payload: ImessagePayload): Promise<void> {
    await putRecord("messages", payload.sourceId, payload, payload.timestamp, db);
  },

  async remove(db: Db, externalId: string, occurredAt: Date): Promise<void> {
    // Only tombstone if a live record is actually present in source_records.
    const existing = await rawGet<{ deleted: boolean }>(
      db,
      "SELECT deleted FROM source_records WHERE kind=? AND id=?",
      ["messages", externalId],
    );
    if (!existing || existing.deleted) return;
    await putRecord("messages", externalId, null, occurredAt.toISOString(), db);
  },
};

// Ingestion queue adapter for DB-configured external web pipes (`source_kind = 'pipe'`).
//
// Every item produced by `syndication`, `json_api`, `webhook`, or `search_query`
// pipes enters `ingestion_queue` here so the background screener (Model Armor)
// screens each external item individually before it commits to `pipe_items`.
// False positives on security journalism (e.g. 404 Media, Wired) land on the
// Screening page individually for human Release/Undo rather than poisoning a
// whole morning digest batch.
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { ulid, type Db } from "../../db";
import * as s from "../../db/schema";
import { MAX_BODY_CHARS, MAX_SUMMARY_CHARS, MAX_TITLE_CHARS } from "../../pipes/types";
import type { IngestionAdapter } from "../types";

export const pipeIngestSchema = z.object({
  pipeId: z.string().min(1).max(128),
  pipeSlug: z.string().min(1).max(64),
  pipeTopic: z.string().min(1).max(64).default("general"),
  dedupKey: z.string().min(1).max(512),
  guid: z.string().max(512).nullable().default(null),
  canonicalUrl: z.string().max(2048).nullable().default(null),
  contentHash: z.string().min(1).max(128),
  title: z.string().min(1).max(MAX_TITLE_CHARS),
  url: z.string().max(2048).nullable().default(null),
  author: z.string().max(256).nullable().default(null),
  summary: z.string().max(MAX_SUMMARY_CHARS).nullable().default(null),
  bodyText: z.string().max(MAX_BODY_CHARS).nullable().default(null),
  rawMeta: z.record(z.string(), z.unknown()).default({}),
  publishedAt: z.string().datetime().nullable().default(null),
  fetchedAt: z.string().datetime(),
  retentionDays: z.number().int().min(1).max(365).default(30),
});

export type PipeIngestPayload = z.infer<typeof pipeIngestSchema>;

export function pipeExternalId(pipeId: string, dedupKey: string): string {
  return `${pipeId}:${dedupKey}`;
}

export function parsePipeExternalId(externalId: string): { pipeId: string; dedupKey: string } | null {
  const sep = externalId.indexOf(":");
  if (sep <= 0 || sep >= externalId.length - 1) return null;
  return { pipeId: externalId.slice(0, sep), dedupKey: externalId.slice(sep + 1) };
}

export const pipeAdapter: IngestionAdapter<PipeIngestPayload> = {
  kind: "pipe",
  label: "Ingestion Pipes",
  mode: "active",
  notes:
    "Active adapter for DB-configured web ingestion pipes (RSS/Atom, JSON APIs, webhooks, standing search). Screens external content individually before committing to pipe_items.",

  parsePayload(raw: unknown): PipeIngestPayload {
    return pipeIngestSchema.parse(raw);
  },

  externalIdOf(payload: PipeIngestPayload): string {
    return pipeExternalId(payload.pipeId, payload.dedupKey);
  },

  occurredAtOf(payload: PipeIngestPayload): Date {
    return new Date(payload.publishedAt ?? payload.fetchedAt);
  },

  shouldScan(payload: PipeIngestPayload) {
    const hasText = Boolean(
      payload.title.trim() || payload.summary?.trim() || payload.bodyText?.trim(),
    );
    if (!hasText) {
      return { scan: false, reason: "empty_pipe_item" };
    }
    return { scan: true };
  },

  extractScreenableText(payload: PipeIngestPayload): readonly [string, ...string[]] {
    const parts = [payload.title, payload.summary, payload.bodyText]
      .map((part) => part?.trim() ?? "")
      .filter((part) => part.length > 0);
    if (parts.length === 0) return ["(empty)"];
    return parts as [string, ...string[]];
  },

  summarizeForReview(payload: PipeIngestPayload): string {
    return `${payload.pipeSlug} · ${payload.title.slice(0, 80)}`;
  },

  async commit(db: Db, payload: PipeIngestPayload): Promise<void> {
    const fetchedAt = new Date(payload.fetchedAt);
    const publishedAt = payload.publishedAt ? new Date(payload.publishedAt) : null;
    const expiresAt = new Date(fetchedAt.getTime() + payload.retentionDays * 86_400_000);

    await db
      .insert(s.pipeItems)
      .values({
        id: ulid(fetchedAt.getTime()),
        pipeId: payload.pipeId,
        guid: payload.guid,
        canonicalUrl: payload.canonicalUrl,
        contentHash: payload.contentHash,
        dedupKey: payload.dedupKey,
        title: payload.title,
        url: payload.url,
        author: payload.author,
        summary: payload.summary,
        bodyText: payload.bodyText,
        rawMeta: payload.rawMeta,
        publishedAt,
        fetchedAt,
        expiresAt,
      })
      .onConflictDoUpdate({
        target: [s.pipeItems.pipeId, s.pipeItems.dedupKey],
        set: {
          guid: payload.guid,
          canonicalUrl: payload.canonicalUrl,
          contentHash: payload.contentHash,
          title: payload.title,
          url: payload.url,
          author: payload.author,
          summary: payload.summary,
          bodyText: payload.bodyText,
          rawMeta: payload.rawMeta,
          publishedAt,
          fetchedAt,
          expiresAt,
        },
      });
  },

  async remove(db: Db, externalId: string): Promise<void> {
    const parsed = parsePipeExternalId(externalId);
    if (!parsed) return;
    await db
      .delete(s.pipeItems)
      .where(and(eq(s.pipeItems.pipeId, parsed.pipeId), eq(s.pipeItems.dedupKey, parsed.dedupKey)));
  },
};

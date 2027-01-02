// Semantic story clustering for `pipe_items` using the existing oMLX / Google embedding provider.
//
// Solves cross-source duplication (e.g. The Verge, Wired, NYT, and 404 Media
// all writing separate articles on the same breaking story):
//   - Embeds `title + summary` on clean `pipe_items` when embeddings are enabled.
//   - Clusters items within a digest window above a cosine similarity threshold
//     (default 0.84), picking the richest full-text item as primary and
//     attaching sibling links as `corroboratingUrls`.
import { and, asc, eq, isNull } from "drizzle-orm";
import type { Db } from "../db";
import * as s from "../db/schema";
import {
  embeddingConfig,
  embeddingProvider,
  missingSetup,
  type EmbeddingProvider,
} from "../knowledgeSearch/embedding";

export const DEFAULT_CLUSTER_THRESHOLD = 0.84;

export interface ClusterablePipeItem {
  id: string;
  pipeSlug: string;
  title: string;
  url: string | null;
  canonicalUrl: string | null;
  summary: string | null;
  bodyText: string | null;
  publishedAt: Date | null;
  fetchedAt: Date;
  contentHash: string;
  embedding: Float32Array | null;
}

export interface StoryCluster {
  /** Primary representative item (prefers longest clean body/summary). */
  primary: ClusterablePipeItem;
  /** Additional items covering the same underlying story. */
  siblings: ClusterablePipeItem[];
  /** Deduplicated corroborating source links from sibling articles. */
  corroborating: Array<{ pipeSlug: string; title: string; url: string | null }>;
}

/** Cosine similarity between two unit-normalized (or arbitrary finite) vectors. */
export function cosineSimilarity(a: Float32Array | readonly number[], b: Float32Array | readonly number[]): number {
  if (a.length === 0 || a.length !== b.length) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    const av = a[i]!;
    const bv = b[i]!;
    dot += av * bv;
    normA += av * av;
    normB += bv * bv;
  }
  const denom = Math.sqrt(normA * normB);
  return denom > 0 ? dot / denom : 0;
}

function richnessScore(item: ClusterablePipeItem): number {
  const bodyLen = item.bodyText?.length ?? 0;
  const summaryLen = item.summary?.length ?? 0;
  return bodyLen * 2 + summaryLen;
}

/**
 * Deterministic greedy clustering: groups items with matching `canonicalUrl`
 * OR embedding cosine similarity >= `threshold`. Always selects the richest
 * item (e.g. paid full-text Verge/404 Media) as the cluster's primary item.
 */
export function clusterPipeItems(
  items: readonly ClusterablePipeItem[],
  threshold: number = DEFAULT_CLUSTER_THRESHOLD,
): StoryCluster[] {
  const groups: ClusterablePipeItem[][] = [];

  for (const item of items) {
    let matchedGroup: ClusterablePipeItem[] | null = null;
    for (const group of groups) {
      const anchor = group[0]!;
      const sameUrl =
        Boolean(item.canonicalUrl) &&
        Boolean(anchor.canonicalUrl) &&
        item.canonicalUrl === anchor.canonicalUrl;
      const semanticallySimilar =
        !sameUrl &&
        item.embedding !== null &&
        anchor.embedding !== null &&
        item.embedding.length === anchor.embedding.length &&
        cosineSimilarity(item.embedding, anchor.embedding) >= threshold;

      if (sameUrl || semanticallySimilar) {
        matchedGroup = group;
        break;
      }
    }
    if (matchedGroup) {
      matchedGroup.push(item);
    } else {
      groups.push([item]);
    }
  }

  return groups.map((group) => {
    const sorted = [...group].sort((a, b) => richnessScore(b) - richnessScore(a));
    const [primary, ...siblings] = sorted as [ClusterablePipeItem, ...ClusterablePipeItem[]];
    return {
      primary,
      siblings,
      corroborating: siblings.map((sib) => ({
        pipeSlug: sib.pipeSlug,
        title: sib.title,
        url: sib.url,
      })),
    };
  });
}

/** Best-effort background embedding of unembedded clean `pipe_items` using the configured embedding provider. */
export async function embedPendingPipeItems(
  db: Db,
  options: { limit?: number; provider?: EmbeddingProvider; modelName?: string } = {},
): Promise<{ embedded: number; skipped: boolean }> {
  const limit = options.limit ?? 20;
  let provider = options.provider;
  let modelName = options.modelName;

  if (!provider) {
    const cfg = embeddingConfig();
    if (!cfg.enabled || missingSetup(cfg) !== null) {
      return { embedded: 0, skipped: true };
    }
    provider = embeddingProvider(cfg);
    modelName = `${cfg.provider}:${cfg.model}`;
  }

  const rows = await db
    .select({
      id: s.pipeItems.id,
      title: s.pipeItems.title,
      summary: s.pipeItems.summary,
    })
    .from(s.pipeItems)
    .where(and(isNull(s.pipeItems.embedding)))
    .orderBy(asc(s.pipeItems.fetchedAt))
    .limit(limit);

  let embedded = 0;
  for (const row of rows) {
    const text = [row.title, row.summary ?? ""].filter(Boolean).join("\n").slice(0, 2000);
    if (!text.trim()) continue;
    try {
      const vec = await provider.embed(text, "document");
      await db
        .update(s.pipeItems)
        .set({
          embedding: Float32Array.from(vec),
          embeddingModel: modelName ?? "unknown",
        })
        .where(eq(s.pipeItems.id, row.id));
      embedded += 1;
    } catch {
      // Embedding is best-effort; stop batch on provider outage and retry next cycle
      break;
    }
  }

  return { embedded, skipped: false };
}

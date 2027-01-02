// Per-pipe ingest guards applied identically to polled and webhook items before `ingestion_queue`.
//
// Mitigates:
//   - Zombie backfill storms (maxAgeDays)
//   - Firehose Model Armor quota burn (includeRegex / excludeRegex + maxItemsPerPoll)
//   - Silent feed rot (isPipeStale)
import type { NormalizedPipeItem, PipeIngestGuards } from "./types";

export interface GuardResult {
  kept: NormalizedPipeItem[];
  droppedTooOld: number;
  droppedByFilter: number;
  droppedByCap: number;
}

export function applyIngestGuards(
  items: readonly NormalizedPipeItem[],
  guards: PipeIngestGuards,
  now: Date = new Date(),
): GuardResult {
  const cutoffMs = now.getTime() - guards.maxAgeDays * 86_400_000;
  const includeRe = guards.includeRegex ? new RegExp(guards.includeRegex, "i") : null;
  const excludeRe = guards.excludeRegex ? new RegExp(guards.excludeRegex, "i") : null;

  let droppedTooOld = 0;
  let droppedByFilter = 0;
  const surviving: NormalizedPipeItem[] = [];

  for (const item of items) {
    if (item.publishedAt && item.publishedAt.getTime() < cutoffMs) {
      droppedTooOld += 1;
      continue;
    }
    if (includeRe || excludeRe) {
      const haystack = [item.title, item.summary ?? "", item.bodyText?.slice(0, 1000) ?? ""].join("\n");
      if (includeRe && !includeRe.test(haystack)) {
        droppedByFilter += 1;
        continue;
      }
      if (excludeRe && excludeRe.test(haystack)) {
        droppedByFilter += 1;
        continue;
      }
    }
    surviving.push(item);
  }

  // Sort newest first so capping keeps the freshest items when a feed backfills.
  surviving.sort((a, b) => {
    const at = a.publishedAt?.getTime() ?? now.getTime();
    const bt = b.publishedAt?.getTime() ?? now.getTime();
    return bt - at;
  });

  const cap = guards.maxItemsPerPoll;
  const kept = surviving.slice(0, cap);
  const droppedByCap = Math.max(0, surviving.length - kept.length);

  return { kept, droppedTooOld, droppedByFilter, droppedByCap };
}

/** True when an enabled pipe has exceeded its expected cadence without producing a new item. */
export function isPipeStale(
  pipe: {
    enabled: boolean;
    lastNewItemAt: Date | null;
    createdAt: Date;
    guards: PipeIngestGuards;
  },
  now: Date = new Date(),
): boolean {
  if (!pipe.enabled || !pipe.guards.expectedCadenceDays) return false;
  const baseline = pipe.lastNewItemAt ?? pipe.createdAt;
  const ageDays = (now.getTime() - baseline.getTime()) / 86_400_000;
  return ageDays > pipe.guards.expectedCadenceDays;
}

// Central registry of the four generic ingestion pipe clients plus in-memory dry-run helper.
import { applyIngestGuards } from "../guards";
import {
  DEFAULT_PIPE_GUARDS,
  parsePipeConfig,
  pipeIngestGuardsSchema,
  type NormalizedPipeItem,
  type PipeClient,
  type PipeClientConfig,
  type PipeClientKind,
  type PipeIngestGuards,
} from "../types";
import { jsonApiClient } from "./jsonApi";
import { searchQueryClient } from "./searchQuery";
import { syndicationClient } from "./syndication";
import { normalizeWebhookPayload, webhookClient } from "./webhook";

const CLIENTS: Record<PipeClientKind, PipeClient<any>> = {
  syndication: syndicationClient,
  json_api: jsonApiClient,
  webhook: webhookClient,
  search_query: searchQueryClient,
};

export function getPipeClient(kind: PipeClientKind): PipeClient<PipeClientConfig> {
  return CLIENTS[kind];
}

export interface DryRunSampleItem {
  dedupKey: string;
  title: string;
  url: string | null;
  publishedAt: string | null;
  summaryChars: number;
  bodyChars: number;
}

export interface PipeDryRunResult {
  ok: true;
  kind: PipeClientKind;
  totalFetched: number;
  afterGuards: number;
  droppedTooOld: number;
  droppedByFilter: number;
  droppedByCap: number;
  sample: DryRunSampleItem[];
  note: string;
}

function summarizeSample(items: readonly NormalizedPipeItem[]): DryRunSampleItem[] {
  return items.slice(0, 3).map((item) => ({
    dedupKey: item.dedupKey.slice(0, 120),
    title: item.title.slice(0, 120),
    url: item.url,
    publishedAt: item.publishedAt ? item.publishedAt.toISOString() : null,
    summaryChars: item.summary?.length ?? 0,
    bodyChars: item.bodyText?.length ?? 0,
  }));
}

/**
 * Validate and run a candidate pipe config in memory without touching Postgres
 * or `ingestion_queue`. For `webhook` pipes, pass `sampleWebhookBody` to test
 * the declarative `mapping`.
 */
export async function dryRunPipeConfig(input: {
  kind: PipeClientKind;
  config: unknown;
  guards?: unknown;
  sampleWebhookBody?: string;
  now?: Date;
  signal?: AbortSignal;
  fetcher?: typeof fetch;
}): Promise<PipeDryRunResult> {
  const config = parsePipeConfig(input.kind, input.config);
  const guards: PipeIngestGuards = input.guards
    ? pipeIngestGuardsSchema.parse(input.guards)
    : DEFAULT_PIPE_GUARDS;
  const now = input.now ?? new Date();

  let rawItems: NormalizedPipeItem[];
  if (input.kind === "webhook") {
    if (!input.sampleWebhookBody) {
      return {
        ok: true,
        kind: "webhook",
        totalFetched: 0,
        afterGuards: 0,
        droppedTooOld: 0,
        droppedByFilter: 0,
        droppedByCap: 0,
        sample: [],
        note: "Webhook config is schema-valid. Supply sampleWebhookBody to test JSON path mapping.",
      };
    }
    rawItems = normalizeWebhookPayload(config as any, input.sampleWebhookBody);
  } else {
    const client = getPipeClient(input.kind);
    const fetched = await client.fetch({
      pipeId: "dry-run",
      slug: "dry-run",
      config,
      etag: null,
      lastModified: null,
      cursor: null,
      now,
      signal: input.signal,
      fetcher: input.fetcher,
    });
    rawItems = fetched.items;
  }

  const guarded = applyIngestGuards(rawItems, guards, now);
  return {
    ok: true,
    kind: input.kind,
    totalFetched: rawItems.length,
    afterGuards: guarded.kept.length,
    droppedTooOld: guarded.droppedTooOld,
    droppedByFilter: guarded.droppedByFilter,
    droppedByCap: guarded.droppedByCap,
    sample: summarizeSample(guarded.kept),
    note: "External preview metadata only, untrusted. No records were written to the database.",
  };
}

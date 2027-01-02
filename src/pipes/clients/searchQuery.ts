// Generic Client 4: Standing wide-net search sourcer (`search_query`).
//
// Backed by the existing `tavilyRequest("/search")` helper (`credproxy` ->
// Tavily). Does NOT replace the interactive `tavily_search` / `tavily_extract`
// tools; instead turns repeatable wide-net queries into deterministic, budget-
// capped, deduped, Model Armor-screened `pipe_items` alongside RSS & JSON APIs.
import { tavilyRequest } from "../../tools/tavily";
import {
  buildNormalizedItem,
  searchQueryConfigSchema,
  type NormalizedPipeItem,
  type PipeClient,
  type PipeFetchContext,
  type PipeFetchResult,
  type SearchQueryConfig,
} from "../types";

const record = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);
const text = (value: unknown): string => (typeof value === "string" ? value : "");

/** Budget cursor stored in `ingestion_pipes.cursor` as JSON `{ day: "YYYY-MM-DD", count: N }`. */
interface SearchBudgetCursor {
  day: string;
  count: number;
}

function parseBudgetCursor(raw: string | null, today: string): SearchBudgetCursor {
  if (!raw) return { day: today, count: 0 };
  try {
    const parsed = JSON.parse(raw) as Partial<SearchBudgetCursor>;
    if (parsed.day === today && typeof parsed.count === "number" && parsed.count >= 0) {
      return { day: today, count: parsed.count };
    }
  } catch {
    // Ignore malformed cursor
  }
  return { day: today, count: 0 };
}

export class SearchQueryBudgetExceededError extends Error {
  constructor(slug: string, cap: number) {
    super(`search_query pipe "${slug}" reached its dailyQueryCap (${cap}/day)`);
    this.name = "SearchQueryBudgetExceededError";
  }
}

export const searchQueryClient: PipeClient<SearchQueryConfig> = {
  kind: "search_query",
  configSchema: searchQueryConfigSchema,

  async fetch(ctx: PipeFetchContext<SearchQueryConfig>): Promise<PipeFetchResult> {
    const today = ctx.now.toISOString().slice(0, 10);
    const budget = parseBudgetCursor(ctx.cursor, today);
    if (budget.count >= ctx.config.dailyQueryCap) {
      throw new SearchQueryBudgetExceededError(ctx.slug, ctx.config.dailyQueryCap);
    }

    const body: Record<string, unknown> = {
      query: ctx.config.query,
      max_results: ctx.config.maxResults,
      topic: ctx.config.topic,
      search_depth: ctx.config.searchDepth,
      time_range: ctx.config.timeRange,
      include_answer: false,
      ...(ctx.config.includeDomains?.length ? { include_domains: ctx.config.includeDomains } : {}),
      ...(ctx.config.excludeDomains?.length ? { exclude_domains: ctx.config.excludeDomains } : {}),
    };

    const page = await tavilyRequest("/search", body, ctx.signal);
    const results = (page.results as unknown[]).filter(record);

    const items: NormalizedPipeItem[] = results.map((r) => {
      const url = text(r.url) || null;
      const publishedRaw = text(r.published_date);
      const publishedMs = publishedRaw ? Date.parse(publishedRaw) : Number.NaN;
      const snippet = text(r.content);
      return buildNormalizedItem({
        guid: url,
        url,
        title: text(r.title) || url || "(untitled)",
        summary: snippet.slice(0, 1000) || null,
        bodyText: snippet || null,
        publishedAt: Number.isFinite(publishedMs) ? new Date(publishedMs) : ctx.now,
        rawMeta: {
          source: "tavily_search_pipe",
          query: ctx.config.query,
          ...(typeof r.score === "number" ? { score: r.score } : {}),
        },
      });
    });

    const nextCursor: SearchBudgetCursor = { day: today, count: budget.count + 1 };
    return {
      notModified: false,
      items,
      cursor: JSON.stringify(nextCursor),
    };
  },
};

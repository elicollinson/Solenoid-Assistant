// Generic Client 1: RSS 2.0, Atom 1.0, and JSON Feed (`syndication`).
import { safePublicFetch } from "../ssrf";
import { fetchPipeHttp } from "../transport";
import {
  buildNormalizedItem,
  syndicationConfigSchema,
  type NormalizedPipeItem,
  type PipeClient,
  type PipeFetchContext,
  type PipeFetchResult,
  type SyndicationConfig,
} from "../types";
import { extractArticleTextFromHtml, parseSyndicationFeed } from "../xml";

const STUB_BODY_THRESHOLD = 400;
const MAX_STUB_EXPANSIONS_PER_POLL = 5;

export const syndicationClient: PipeClient<SyndicationConfig> = {
  kind: "syndication",
  configSchema: syndicationConfigSchema,

  async fetch(ctx: PipeFetchContext<SyndicationConfig>): Promise<PipeFetchResult> {
    const res = await fetchPipeHttp({
      authMode: ctx.config.authMode,
      url: ctx.config.url,
      proxyRoute: ctx.config.proxyRoute,
      etag: ctx.etag,
      lastModified: ctx.lastModified,
      accept: "application/rss+xml, application/atom+xml, application/feed+json, application/xml, text/xml;q=0.9, */*;q=0.1",
      signal: ctx.signal,
      fetcher: ctx.fetcher,
    });

    if (res.notModified) {
      return {
        notModified: true,
        items: [],
        etag: res.etag,
        lastModified: res.lastModified,
      };
    }

    const parsed = parseSyndicationFeed(res.body);
    let items: NormalizedPipeItem[] = parsed.items;

    if (ctx.config.contentMode === "readability_if_stub") {
      let expanded = 0;
      const enriched: NormalizedPipeItem[] = [];
      for (const item of items) {
        const bodyLen = Math.max(item.bodyText?.length ?? 0, item.summary?.length ?? 0);
        if (
          expanded < MAX_STUB_EXPANSIONS_PER_POLL &&
          bodyLen < STUB_BODY_THRESHOLD &&
          item.canonicalUrl &&
          item.canonicalUrl.startsWith("https://")
        ) {
          expanded += 1;
          try {
            const page = await safePublicFetch(item.canonicalUrl, {
              headers: { Accept: "text/html,application/xhtml+xml" },
              signal: ctx.signal,
              fetcher: ctx.fetcher,
            });
            if (page.status >= 200 && page.status < 300) {
              const extracted = extractArticleTextFromHtml(page.body);
              if (extracted.length > bodyLen) {
                enriched.push(
                  buildNormalizedItem({
                    guid: item.guid,
                    url: item.url,
                    title: item.title,
                    author: item.author,
                    summary: item.summary,
                    bodyText: extracted,
                    publishedAt: item.publishedAt,
                    rawMeta: { ...item.rawMeta, expandedFromStub: true },
                  }),
                );
                continue;
              }
            }
          } catch {
            // Fall back silently to the feed stub when the target blocks or fails
          }
        }
        enriched.push(item);
      }
      items = enriched;
    }

    return {
      notModified: false,
      items,
      etag: res.etag,
      lastModified: res.lastModified,
    };
  },
};

// Generic Client 2: Declarative HTTP JSON REST API (`json_api`).
//
// Derives normalized items from any JSON list endpoint (NYT API, Hugging Face
// models, OpenRouter models, Greenhouse, Lever, Ashby, etc.) purely via the
// pipe's stored `mapping` paths—zero vendor-specific code.
import { getPath, mapJsonPayloadToItems } from "../pathMapper";
import { fetchPipeHttp } from "../transport";
import {
  jsonApiConfigSchema,
  type JsonApiConfig,
  type PipeClient,
  type PipeFetchContext,
  type PipeFetchResult,
} from "../types";

export const jsonApiClient: PipeClient<JsonApiConfig> = {
  kind: "json_api",
  configSchema: jsonApiConfigSchema,

  async fetch(ctx: PipeFetchContext<JsonApiConfig>): Promise<PipeFetchResult> {
    const queryParams: Record<string, string> = { ...(ctx.config.queryParams ?? {}) };
    if (ctx.config.cursor && ctx.cursor) {
      queryParams[ctx.config.cursor.param] = ctx.cursor;
    }

    const res = await fetchPipeHttp({
      authMode: ctx.config.authMode,
      url: ctx.config.url,
      proxyRoute: ctx.config.proxyRoute,
      queryParams,
      etag: ctx.etag,
      lastModified: ctx.lastModified,
      accept: "application/json",
      signal: ctx.signal,
      fetcher: ctx.fetcher,
    });

    if (res.notModified) {
      return {
        notModified: true,
        items: [],
        etag: res.etag,
        lastModified: res.lastModified,
        cursor: ctx.cursor,
      };
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(res.body);
    } catch {
      throw new Error("json_api pipe response was not valid JSON");
    }

    const items = mapJsonPayloadToItems(parsed, ctx.config.mapping);
    let nextCursor = ctx.cursor;
    if (ctx.config.cursor) {
      const candidate = getPath(parsed, ctx.config.cursor.nextPath);
      if (typeof candidate === "string" || typeof candidate === "number") {
        const s = String(candidate).trim();
        if (s.length > 0) nextCursor = s;
      }
    }

    return {
      notModified: false,
      items,
      etag: res.etag,
      lastModified: res.lastModified,
      cursor: nextCursor,
    };
  },
};

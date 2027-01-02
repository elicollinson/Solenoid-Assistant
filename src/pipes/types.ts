// Shared types and strict Zod schemas for DB-configured ingestion pipes.
//
// Every concrete source (The Verge, 404 Media, NYT API, Hugging Face models,
// Greenhouse/Lever/Ashby job boards, Miniflux/changedetection webhooks, or a
// standing Tavily search query) is represented purely as a validated row in
// `ingestion_pipes` targeting one of four generic pipe clients.
import { z } from "zod";
import { createHash } from "node:crypto";

export const PIPE_CLIENT_KIND = ["syndication", "json_api", "webhook", "search_query"] as const;
export type PipeClientKind = (typeof PIPE_CLIENT_KIND)[number];

export const PIPE_AUTH_MODE = ["none", "credproxy"] as const;
export type PipeAuthMode = (typeof PIPE_AUTH_MODE)[number];

export const PIPE_STATUS = ["idle", "ok", "error", "paused"] as const;
export type PipeStatus = (typeof PIPE_STATUS)[number];

export const PIPE_CREATOR = ["user", "agent", "system"] as const;
export type PipeCreator = (typeof PIPE_CREATOR)[number];

export const PIPE_SLUG_RE = /^[a-z][a-z0-9_-]{1,62}$/;
export const PROXY_ROUTE_RE = /^[a-z0-9][a-z0-9/_-]{0,127}$/;
export const ENV_KEY_RE = /^[A-Z][A-Z0-9_]{1,80}$/;

const httpsUrlSchema = z
  .string()
  .trim()
  .max(2048)
  .refine((value) => {
    try {
      const u = new URL(value);
      return u.protocol === "https:" && !u.username && !u.password;
    } catch {
      return false;
    }
  }, "Must be an absolute HTTPS URL without embedded credentials");

const proxyRouteSchema = z
  .string()
  .trim()
  .regex(PROXY_ROUTE_RE, "Proxy route must match ^[a-z0-9][a-z0-9/_-]{0,127}$")
  .refine((value) => !value.includes(".."), "Proxy route must not contain '..'");

/** Declarative field-path extractor shared by `json_api` and `webhook` clients. */
export const jsonPathMappingSchema = z.strictObject({
  /** Dot-separated path to the array of items; empty string means root array (or single object wrapped as 1 item). */
  itemsPath: z.string().max(128).default(""),
  id: z.string().min(1).max(128),
  title: z.string().min(1).max(128),
  url: z.string().min(1).max(128).optional(),
  /** Bounded `{{field.path}}` URL template when the API omits a direct URL (e.g. `https://huggingface.co/{{id}}`). */
  urlTemplate: z.string().min(1).max(512).optional(),
  author: z.string().min(1).max(128).optional(),
  summary: z.string().min(1).max(128).optional(),
  body: z.string().min(1).max(128).optional(),
  publishedAt: z.string().min(1).max(128).optional(),
  publishedAtFormat: z.enum(["iso", "unix_s", "unix_ms"]).default("iso"),
  tags: z.string().min(1).max(128).optional(),
  stripHtml: z.boolean().default(true),
});
export type JsonPathMapping = z.infer<typeof jsonPathMappingSchema>;

/** Client 1: Generic RSS 2.0 / Atom / JSON Feed client. */
export const syndicationConfigSchema = z
  .strictObject({
    authMode: z.enum(PIPE_AUTH_MODE).default("none"),
    url: httpsUrlSchema.optional(),
    proxyRoute: proxyRouteSchema.optional(),
    contentMode: z.enum(["feed_only", "readability_if_stub"]).default("feed_only"),
  })
  .superRefine((cfg, ctx) => {
    if (cfg.authMode === "none" && !cfg.url) {
      ctx.addIssue({ code: "custom", path: ["url"], message: "Public syndication pipe requires https url" });
    }
    if (cfg.authMode === "credproxy" && !cfg.proxyRoute) {
      ctx.addIssue({ code: "custom", path: ["proxyRoute"], message: "credproxy syndication pipe requires proxyRoute" });
    }
    if (cfg.authMode === "credproxy" && cfg.url) {
      ctx.addIssue({ code: "custom", path: ["url"], message: "Do not store url when authMode is credproxy" });
    }
  });
export type SyndicationConfig = z.infer<typeof syndicationConfigSchema>;

/** Client 2: Generic HTTP JSON REST API + safe declarative path mapper. */
export const jsonApiConfigSchema = z
  .strictObject({
    authMode: z.enum(PIPE_AUTH_MODE).default("none"),
    url: httpsUrlSchema.optional(),
    proxyRoute: proxyRouteSchema.optional(),
    queryParams: z.record(z.string().min(1).max(64), z.string().max(256)).optional(),
    cursor: z
      .strictObject({
        param: z.string().min(1).max(64),
        nextPath: z.string().min(1).max(128),
      })
      .optional(),
    mapping: jsonPathMappingSchema,
  })
  .superRefine((cfg, ctx) => {
    if (cfg.authMode === "none" && !cfg.url) {
      ctx.addIssue({ code: "custom", path: ["url"], message: "Public json_api pipe requires https url" });
    }
    if (cfg.authMode === "credproxy" && !cfg.proxyRoute) {
      ctx.addIssue({ code: "custom", path: ["proxyRoute"], message: "credproxy json_api pipe requires proxyRoute" });
    }
    if (cfg.authMode === "credproxy" && cfg.url) {
      ctx.addIssue({ code: "custom", path: ["url"], message: "Do not store url when authMode is credproxy" });
    }
  });
export type JsonApiConfig = z.infer<typeof jsonApiConfigSchema>;

/** Client 3: Generic HMAC/Bearer push webhook normalizer. */
export const webhookConfigSchema = z.strictObject({
  /** Env var NAME holding the shared secret (never the raw secret itself). */
  secretEnvKey: z.string().regex(ENV_KEY_RE, "Must be an uppercase environment variable name"),
  signatureHeader: z.string().trim().min(1).max(64).default("x-pipe-signature"),
  signatureMode: z.enum(["hmac_sha256", "bearer"]).default("hmac_sha256"),
  mapping: jsonPathMappingSchema,
});
export type WebhookConfig = z.infer<typeof webhookConfigSchema>;

/** Client 4: Budget-capped standing wide-net search via credproxy -> Tavily /search. */
const domainList = z.array(z.string().trim().min(1).max(253)).max(20).optional();
export const searchQueryConfigSchema = z.strictObject({
  query: z.string().trim().min(1).max(400),
  topic: z.enum(["general", "news"]).default("general"),
  searchDepth: z.enum(["basic", "advanced"]).default("basic"),
  timeRange: z.enum(["day", "week"]).default("day"),
  maxResults: z.number().int().min(1).max(20).default(10),
  includeDomains: domainList,
  excludeDomains: domainList,
  /** Hard ceiling on Tavily queries this pipe may fire per 24h window. */
  dailyQueryCap: z.number().int().min(1).max(4).default(1),
});
export type SearchQueryConfig = z.infer<typeof searchQueryConfigSchema>;

export type PipeClientConfig =
  | SyndicationConfig
  | JsonApiConfig
  | WebhookConfig
  | SearchQueryConfig;

export function parsePipeConfig(kind: PipeClientKind, raw: unknown): PipeClientConfig {
  switch (kind) {
    case "syndication":
      return syndicationConfigSchema.parse(raw);
    case "json_api":
      return jsonApiConfigSchema.parse(raw);
    case "webhook":
      return webhookConfigSchema.parse(raw);
    case "search_query":
      return searchQueryConfigSchema.parse(raw);
  }
}

const regexPatternSchema = z
  .string()
  .min(1)
  .max(200)
  .refine((pattern) => {
    try {
      new RegExp(pattern, "i");
      return true;
    } catch {
      return false;
    }
  }, "Must be a valid regular expression");

/** Per-pipe ingest guards applied identically to polled and webhook items before `ingestion_queue`. */
export const pipeIngestGuardsSchema = z.strictObject({
  maxItemsPerPoll: z.number().int().min(1).max(50).default(25),
  maxAgeDays: z.number().int().min(1).max(30).default(14),
  includeRegex: regexPatternSchema.optional(),
  excludeRegex: regexPatternSchema.optional(),
  expectedCadenceDays: z.number().int().min(1).max(90).optional(),
});
export type PipeIngestGuards = z.infer<typeof pipeIngestGuardsSchema>;

export const DEFAULT_PIPE_GUARDS: PipeIngestGuards = {
  maxItemsPerPoll: 25,
  maxAgeDays: 14,
};

export const MIN_POLL_INTERVAL_SECS = 300;
export const MIN_SEARCH_POLL_INTERVAL_SECS = 21_600;

export function minPollIntervalFor(kind: PipeClientKind): number {
  return kind === "search_query" ? MIN_SEARCH_POLL_INTERVAL_SECS : MIN_POLL_INTERVAL_SECS;
}

/** Normalized item emitted by every pipe client before guards & ingestion_queue screening. */
export interface NormalizedPipeItem {
  guid: string | null;
  canonicalUrl: string | null;
  dedupKey: string;
  contentHash: string;
  title: string;
  url: string | null;
  author: string | null;
  summary: string | null;
  bodyText: string | null;
  publishedAt: Date | null;
  rawMeta: Record<string, unknown>;
}

export interface PipeFetchContext<TConfig = PipeClientConfig> {
  pipeId: string;
  slug: string;
  config: TConfig;
  etag: string | null;
  lastModified: string | null;
  cursor: string | null;
  now: Date;
  signal?: AbortSignal;
  /** Optional custom fetch injected by tests. */
  fetcher?: typeof fetch;
}

export interface PipeFetchResult {
  notModified: boolean;
  items: NormalizedPipeItem[];
  etag?: string | null;
  lastModified?: string | null;
  cursor?: string | null;
}

export interface PipeClient<TConfig = PipeClientConfig> {
  readonly kind: PipeClientKind;
  readonly configSchema: z.ZodType<TConfig>;
  fetch(ctx: PipeFetchContext<TConfig>): Promise<PipeFetchResult>;
}

export const MAX_SUMMARY_CHARS = 4_000;
export const MAX_BODY_CHARS = 32_000;
export const MAX_TITLE_CHARS = 500;

const TRACKING_PARAMS = new Set([
  "fbclid",
  "gclid",
  "dclid",
  "mc_cid",
  "mc_eid",
  "ref",
  "ref_src",
  "source",
  "yclid",
]);

/** Canonicalize a public URL for cross-source deduplication. */
export function canonicalizeUrl(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const u = new URL(trimmed);
    if (u.protocol !== "https:" && u.protocol !== "http:") return null;
    u.hash = "";
    u.hostname = u.hostname.toLowerCase();
    for (const key of [...u.searchParams.keys()]) {
      const lower = key.toLowerCase();
      if (lower.startsWith("utm_") || TRACKING_PARAMS.has(lower)) {
        u.searchParams.delete(key);
      }
    }
    u.searchParams.sort();
    // Strip trailing slash on non-root paths for consistent dedup
    if (u.pathname.length > 1 && u.pathname.endsWith("/")) {
      u.pathname = u.pathname.slice(0, -1);
    }
    return u.toString();
  } catch {
    return null;
  }
}

export function computePipeItemHash(parts: {
  title: string;
  canonicalUrl: string | null;
  summary: string | null;
  bodyText: string | null;
}): string {
  return createHash("sha256")
    .update(
      [
        parts.title.trim(),
        parts.canonicalUrl ?? "",
        (parts.summary ?? "").trim(),
        (parts.bodyText ?? "").trim(),
      ].join("\n"),
    )
    .digest("hex");
}

export function buildNormalizedItem(input: {
  guid?: string | null;
  url?: string | null;
  title: string;
  author?: string | null;
  summary?: string | null;
  bodyText?: string | null;
  publishedAt?: Date | null;
  rawMeta?: Record<string, unknown>;
}): NormalizedPipeItem {
  const title = input.title.trim().slice(0, MAX_TITLE_CHARS) || "(untitled)";
  const url = input.url?.trim() ? input.url.trim().slice(0, 2048) : null;
  const canonicalUrl = canonicalizeUrl(url);
  const summary = input.summary?.trim() ? input.summary.trim().slice(0, MAX_SUMMARY_CHARS) : null;
  const bodyText = input.bodyText?.trim() ? input.bodyText.trim().slice(0, MAX_BODY_CHARS) : null;
  const guid = input.guid?.trim() ? input.guid.trim().slice(0, 512) : null;
  const author = input.author?.trim() ? input.author.trim().slice(0, 256) : null;
  const publishedAt =
    input.publishedAt && Number.isFinite(input.publishedAt.getTime()) ? input.publishedAt : null;
  const contentHash = computePipeItemHash({ title, canonicalUrl, summary, bodyText });
  const dedupKey = guid ?? canonicalUrl ?? contentHash;
  return {
    guid,
    canonicalUrl,
    dedupKey,
    contentHash,
    title,
    url,
    author,
    summary,
    bodyText,
    publishedAt,
    rawMeta: input.rawMeta ?? {},
  };
}

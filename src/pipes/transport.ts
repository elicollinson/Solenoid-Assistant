// Unified HTTP transport for pipe clients: public SSRF-guarded fetch OR credproxy route.
//
// When `authMode === "credproxy"`, credentials stay strictly in the Mac Mini's
// Keychain behind `PIPE_PROXY_BASE_URL` (just like SimpleFin and Tavily). The
// container sends only the caller token in `Authorization: Bearer` and refuses
// redirects (`redirect: "error"`). Error messages never echo raw response bodies.
import { loadRuntimeConfig } from "../core/config";
import {
  DEFAULT_PIPE_TIMEOUT_MS,
  MAX_PIPE_RESPONSE_BYTES,
  readBoundedText,
  safePublicFetch,
  type DnsResolver,
} from "./ssrf";
import { PROXY_ROUTE_RE, type PipeAuthMode } from "./types";

const record = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);

export interface PipeHttpRequest {
  authMode: PipeAuthMode;
  url?: string;
  proxyRoute?: string;
  queryParams?: Record<string, string>;
  etag?: string | null;
  lastModified?: string | null;
  accept?: string;
  signal?: AbortSignal;
  fetcher?: typeof fetch;
  resolveDns?: DnsResolver;
}

export interface PipeHttpResponse {
  notModified: boolean;
  status: number;
  url: string;
  body: string;
  etag: string | null;
  lastModified: string | null;
  contentType: string | null;
  retryAfterSeconds: number | null;
}

export function parseRetryAfter(header: string | null, nowMs: number = Date.now()): number | null {
  if (!header) return null;
  const trimmed = header.trim();
  if (/^\d+$/.test(trimmed)) {
    const secs = Number(trimmed);
    return Number.isFinite(secs) && secs >= 0 ? Math.min(secs, 86_400) : null;
  }
  const dateMs = Date.parse(trimmed);
  if (Number.isFinite(dateMs)) {
    const diffSecs = Math.ceil((dateMs - nowMs) / 1000);
    return diffSecs > 0 ? Math.min(diffSecs, 86_400) : null;
  }
  return null;
}

function appendQueryParams(baseUrl: string, params?: Record<string, string>): string {
  if (!params || Object.keys(params).length === 0) return baseUrl;
  const u = new URL(baseUrl);
  for (const [k, v] of Object.entries(params)) {
    u.searchParams.set(k, v);
  }
  return u.toString();
}

export class PipeHttpError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly retryAfterSeconds: number | null = null,
    readonly permanent: boolean = false,
  ) {
    super(message);
    this.name = "PipeHttpError";
  }
}

export async function fetchPipeHttp(req: PipeHttpRequest): Promise<PipeHttpResponse> {
  req.signal?.throwIfAborted();
  const conditionalHeaders: Record<string, string> = {};
  if (req.accept) conditionalHeaders.Accept = req.accept;
  if (req.etag) conditionalHeaders["If-None-Match"] = req.etag;
  if (req.lastModified) conditionalHeaders["If-Modified-Since"] = req.lastModified;

  if (req.authMode === "credproxy") {
    const route = req.proxyRoute?.trim() ?? "";
    if (!PROXY_ROUTE_RE.test(route) || route.includes("..")) {
      throw new Error(`Invalid credproxy route "${route}"`);
    }
    const { proxyBaseUrl, proxyToken } = loadRuntimeConfig().pipes;
    if (!proxyBaseUrl) {
      throw new Error("PIPE_PROXY_BASE_URL is required for credproxy pipes; no request was sent");
    }
    if (!proxyToken) {
      throw new Error("PIPE_PROXY_TOKEN is required for credproxy pipes; no request was sent");
    }
    const targetUrl = appendQueryParams(`${proxyBaseUrl}/${route.replace(/^\/+/, "")}`, req.queryParams);
    const fetcher = req.fetcher ?? fetch;
    const response = await fetcher(targetUrl, {
      method: "GET",
      redirect: "error",
      headers: {
        ...conditionalHeaders,
        Authorization: `Bearer ${proxyToken}`,
      },
      signal: AbortSignal.any([
        AbortSignal.timeout(DEFAULT_PIPE_TIMEOUT_MS),
        ...(req.signal ? [req.signal] : []),
      ]),
    });

    const retryAfterSeconds = parseRetryAfter(response.headers.get("retry-after"));
    if (response.status === 304) {
      return {
        notModified: true,
        status: 304,
        url: targetUrl,
        body: "",
        etag: response.headers.get("etag") ?? req.etag ?? null,
        lastModified: response.headers.get("last-modified") ?? req.lastModified ?? null,
        contentType: response.headers.get("content-type"),
        retryAfterSeconds: null,
      };
    }
    if (!response.ok) {
      const refusal: unknown = await response.json().catch(() => null);
      const reason =
        record(refusal) && typeof refusal.error === "string" && /^[a-z_]{1,40}$/.test(refusal.error)
          ? refusal.error
          : "unknown";
      throw new PipeHttpError(
        `credproxy pipe request failed (${response.status}); reason=${reason}`,
        response.status,
        retryAfterSeconds,
        response.status === 404 || response.status === 410,
      );
    }

    const body = await readBoundedText(response, MAX_PIPE_RESPONSE_BYTES);
    return {
      notModified: false,
      status: response.status,
      url: targetUrl,
      body,
      etag: response.headers.get("etag") ?? null,
      lastModified: response.headers.get("last-modified") ?? null,
      contentType: response.headers.get("content-type"),
      retryAfterSeconds: null,
    };
  }

  // Public HTTPS fetch via SSRF guard
  if (!req.url) {
    throw new Error("Public pipe request requires url");
  }
  const targetUrl = appendQueryParams(req.url, req.queryParams);
  const res = await safePublicFetch(targetUrl, {
    headers: conditionalHeaders,
    signal: req.signal,
    fetcher: req.fetcher,
    resolveDns: req.resolveDns,
  });

  const retryAfterSeconds = parseRetryAfter(res.headers.get("retry-after"));
  if (res.status === 304) {
    return {
      notModified: true,
      status: 304,
      url: res.url,
      body: "",
      etag: res.headers.get("etag") ?? req.etag ?? null,
      lastModified: res.headers.get("last-modified") ?? req.lastModified ?? null,
      contentType: res.headers.get("content-type"),
      retryAfterSeconds: null,
    };
  }
  if (res.status < 200 || res.status >= 300) {
    throw new PipeHttpError(
      `Public pipe fetch failed (${res.status})`,
      res.status,
      retryAfterSeconds,
      res.status === 404 || res.status === 410,
    );
  }
  return {
    notModified: false,
    status: res.status,
    url: res.url,
    body: res.body,
    etag: res.headers.get("etag") ?? null,
    lastModified: res.headers.get("last-modified") ?? null,
    contentType: res.headers.get("content-type"),
    retryAfterSeconds: null,
  };
}

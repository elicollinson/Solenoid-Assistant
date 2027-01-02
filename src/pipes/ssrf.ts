// SSRF protection and bounded HTTP fetching for public (non-credproxy) pipes.
//
// Enforces:
//   - HTTPS only, no embedded username/password
//   - Pre-flight DNS lookup rejecting loopback, RFC1918, link-local/metadata,
//     ULA, IPv4-mapped IPv6, multicast/unspecified, and Tailscale CGNAT (100.64.0.0/10)
//   - Manual redirects (max 3 hops), re-validating every Location target
//   - Bounded response stream read (default 2 MiB) and request timeout (15s)
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";

export const MAX_PIPE_RESPONSE_BYTES = 2 * 1024 * 1024;
export const DEFAULT_PIPE_TIMEOUT_MS = 15_000;
export const MAX_PIPE_REDIRECTS = 3;

export class SsrfBlockedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SsrfBlockedError";
  }
}

export class ResponseTooLargeError extends Error {
  constructor(limitBytes: number) {
    super(`Response exceeded ${limitBytes} byte limit`);
    this.name = "ResponseTooLargeError";
  }
}

export type DnsResolver = (hostname: string) => Promise<readonly string[]>;

async function defaultDnsResolve(hostname: string): Promise<readonly string[]> {
  if (isIP(hostname) !== 0) return [hostname];
  const records = await lookup(hostname, { all: true, verbatim: true });
  return records.map((r) => r.address);
}

function parseIpv4(ip: string): number | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  let value = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const n = Number(part);
    if (n < 0 || n > 255) return null;
    value = ((value << 8) | n) >>> 0;
  }
  return value;
}

function inCidr4(ip: number, base: number, prefix: number): boolean {
  const mask = prefix === 0 ? 0 : (~0 << (32 - prefix)) >>> 0;
  return (ip & mask) === (base & mask);
}

/** True when an IPv4 address belongs to a private, loopback, link-local, Tailscale CGNAT, or reserved range. */
export function isBlockedIpv4(ip: string): boolean {
  const addr = parseIpv4(ip);
  if (addr === null) return true;
  return (
    inCidr4(addr, 0x00000000, 8) || // 0.0.0.0/8 ("this" network)
    inCidr4(addr, 0x0a000000, 8) || // 10.0.0.0/8 (RFC1918)
    inCidr4(addr, 0x64400000, 10) || // 100.64.0.0/10 (CGNAT / Tailscale tailnet)
    inCidr4(addr, 0x7f000000, 8) || // 127.0.0.0/8 (loopback)
    inCidr4(addr, 0xa9fe0000, 16) || // 169.254.0.0/16 (link-local / cloud metadata)
    inCidr4(addr, 0xac100000, 12) || // 172.16.0.0/12 (RFC1918)
    inCidr4(addr, 0xc0000000, 24) || // 192.0.0.0/24 (IETF protocol assignments)
    inCidr4(addr, 0xc0000200, 24) || // 192.0.2.0/24 (TEST-NET-1)
    inCidr4(addr, 0xc0a80000, 16) || // 192.168.0.0/16 (RFC1918)
    inCidr4(addr, 0xc6120000, 15) || // 198.18.0.0/15 (benchmarking)
    inCidr4(addr, 0xe0000000, 4) // 224.0.0.0/4 (multicast + reserved 240/4)
  );
}

/** True when an IPv6 address is loopback, unspecified, link-local, ULA, IPv4-mapped, or multicast. */
export function isBlockedIpv6(raw: string): boolean {
  const lower = raw.toLowerCase().split("%")[0] ?? "";
  if (!lower) return true;
  if (lower === "::" || lower === "::1") return true;
  // IPv4-mapped (::ffff:a.b.c.d or ::ffff:xxxx:xxxx) — reject outright for simplicity & safety
  if (lower.startsWith("::ffff:")) return true;
  // Link-local fe80::/10 (fe80..febf)
  if (/^fe[89ab][0-9a-f]:/.test(lower)) return true;
  // Unique local fc00::/7 (fc.. or fd..)
  if (/^f[cd][0-9a-f]{2}:/.test(lower)) return true;
  // Multicast ff00::/8
  if (lower.startsWith("ff")) return true;
  // Documentation 2001:db8::/32
  if (lower.startsWith("2001:db8:")) return true;
  // Check expanded leading zeros loopback/unspecified
  if (/^(0+:){7}0*1?$/.test(lower)) return true;
  return false;
}

export function isBlockedIp(ip: string): boolean {
  const version = isIP(ip);
  if (version === 4) return isBlockedIpv4(ip);
  if (version === 6) return isBlockedIpv6(ip);
  return true;
}

const BLOCKED_HOSTNAMES = new Set([
  "localhost",
  "localhost.localdomain",
  "host.docker.internal",
  "host.lima.internal",
  "metadata.google.internal",
]);

/** Validate syntax and DNS resolution of a public HTTPS URL before sending any request. */
export async function assertSafePublicUrl(
  rawUrl: string,
  resolveDns: DnsResolver = defaultDnsResolve,
): Promise<URL> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new SsrfBlockedError("Invalid URL");
  }
  if (parsed.protocol !== "https:") {
    throw new SsrfBlockedError(`Only https: URLs are allowed (got ${parsed.protocol})`);
  }
  if (parsed.username || parsed.password) {
    throw new SsrfBlockedError("URLs with embedded credentials are not allowed");
  }
  const hostname = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (
    !hostname ||
    BLOCKED_HOSTNAMES.has(hostname) ||
    hostname.endsWith(".local") ||
    hostname.endsWith(".internal") ||
    hostname.endsWith(".home.arpa") ||
    hostname.endsWith(".ts.net")
  ) {
    throw new SsrfBlockedError(`Host "${hostname}" is not a public destination`);
  }

  let addresses: readonly string[];
  try {
    addresses = await resolveDns(hostname);
  } catch {
    throw new SsrfBlockedError(`Could not resolve host "${hostname}"`);
  }
  if (addresses.length === 0) {
    throw new SsrfBlockedError(`Host "${hostname}" resolved to no addresses`);
  }
  for (const addr of addresses) {
    if (isBlockedIp(addr)) {
      throw new SsrfBlockedError(`Host "${hostname}" resolved to a blocked private/internal IP`);
    }
  }
  return parsed;
}

/** Stream-read a Response body up to `maxBytes`, aborting early if exceeded. */
export async function readBoundedText(
  response: Response,
  maxBytes: number = MAX_PIPE_RESPONSE_BYTES,
): Promise<string> {
  const contentLength = Number(response.headers.get("content-length"));
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    try {
      await response.body?.cancel();
    } catch {
      // ignore cancel errors
    }
    throw new ResponseTooLargeError(maxBytes);
  }
  if (!response.body) {
    const text = await response.text();
    if (Buffer.byteLength(text, "utf8") > maxBytes) throw new ResponseTooLargeError(maxBytes);
    return text;
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel();
          throw new ResponseTooLargeError(maxBytes);
        }
        chunks.push(value);
      }
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks.map((c) => Buffer.from(c.buffer, c.byteOffset, c.byteLength))).toString("utf8");
}

export interface SafeFetchOptions {
  headers?: Record<string, string>;
  signal?: AbortSignal;
  timeoutMs?: number;
  maxBytes?: number;
  maxRedirects?: number;
  fetcher?: typeof fetch;
  resolveDns?: DnsResolver;
}

export interface SafeFetchResult {
  url: string;
  status: number;
  headers: Headers;
  body: string;
}

/** Fetch a public HTTPS URL with SSRF DNS checks on every redirect hop and bounded body read. */
export async function safePublicFetch(
  rawUrl: string,
  options: SafeFetchOptions = {},
): Promise<SafeFetchResult> {
  const fetcher = options.fetcher ?? fetch;
  const resolveDns = options.resolveDns ?? defaultDnsResolve;
  const timeoutMs = options.timeoutMs ?? DEFAULT_PIPE_TIMEOUT_MS;
  const maxBytes = options.maxBytes ?? MAX_PIPE_RESPONSE_BYTES;
  const maxRedirects = options.maxRedirects ?? MAX_PIPE_REDIRECTS;

  let currentUrl = rawUrl;
  for (let hop = 0; hop <= maxRedirects; hop++) {
    const safeUrl = await assertSafePublicUrl(currentUrl, resolveDns);
    const signal = AbortSignal.any([
      AbortSignal.timeout(timeoutMs),
      ...(options.signal ? [options.signal] : []),
    ]);

    const response = await fetcher(safeUrl.toString(), {
      method: "GET",
      redirect: "manual",
      headers: {
        "User-Agent": "SolenoidAssistant/1.0 (+https://github.com/elicollinson/Solenoid-Assistant)",
        ...(options.headers ?? {}),
      },
      signal,
    });

    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get("location");
      try {
        await response.body?.cancel();
      } catch {
        // ignore
      }
      if (!location) {
        throw new Error(`Redirect (${response.status}) missing Location header`);
      }
      if (hop === maxRedirects) {
        throw new Error(`Exceeded maximum redirects (${maxRedirects})`);
      }
      currentUrl = new URL(location, safeUrl).toString();
      continue;
    }

    const body = response.status === 304 ? "" : await readBoundedText(response, maxBytes);
    return {
      url: safeUrl.toString(),
      status: response.status,
      headers: response.headers,
      body,
    };
  }
  throw new Error(`Exceeded maximum redirects (${maxRedirects})`);
}

// SSRF-guarded structural probe for `/create-pipe` and `pipes_probe`.
//
// Inspects a public HTTPS URL and returns bounded structural metadata only
// (discovered RSS/Atom/JSON Feed links, top-level JSON keys & array item keys,
// SPA/paywall heuristics)—never raw HTML or article bodies.
import { safePublicFetch, type DnsResolver } from "./ssrf";
import { decodeEntities, parseSyndicationFeed, stripHtmlToText } from "./xml";

export interface DiscoveredFeedLink {
  url: string;
  type: string;
  title: string | null;
}

export interface PipeProbeResult {
  url: string;
  finalUrl: string;
  status: number;
  contentType: string | null;
  detectedKind: "syndication" | "json_api" | "html_with_feeds" | "html_spa_or_custom" | "unknown";
  recommendedClient: "syndication" | "json_api" | "webhook" | "search_query";
  syndicationFormat?: "rss" | "atom" | "json_feed";
  syndicationItemCount?: number;
  discoveredFeeds: DiscoveredFeedLink[];
  jsonShape?: {
    rootType: "array" | "object" | "primitive";
    topLevelKeys: string[];
    candidateArrayPaths: Array<{ path: string; length: number; sampleItemKeys: string[] }>;
  };
  hints: string[];
  note: string;
}

function discoverHtmlFeeds(html: string, baseUrl: string): DiscoveredFeedLink[] {
  const links = html.match(/<link\b[^>]*>/gi) ?? [];
  const found: DiscoveredFeedLink[] = [];
  const seen = new Set<string>();

  for (const tag of links) {
    const relMatch = /\brel\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(tag);
    const rel = (relMatch?.[1] ?? relMatch?.[2] ?? "").toLowerCase();
    if (!rel.split(/\s+/).includes("alternate")) continue;

    const typeMatch = /\btype\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(tag);
    const type = (typeMatch?.[1] ?? typeMatch?.[2] ?? "").toLowerCase();
    if (
      !type.includes("rss") &&
      !type.includes("atom") &&
      !type.includes("feed+json") &&
      !type.includes("xml")
    ) {
      continue;
    }

    const hrefMatch = /\bhref\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(tag);
    const rawHref = decodeEntities(hrefMatch?.[1] ?? hrefMatch?.[2] ?? "").trim();
    if (!rawHref) continue;

    let resolved: string;
    try {
      const u = new URL(rawHref, baseUrl);
      if (u.protocol !== "https:" && u.protocol !== "http:") continue;
      resolved = u.toString();
    } catch {
      continue;
    }
    if (seen.has(resolved)) continue;
    seen.add(resolved);

    const titleMatch = /\btitle\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(tag);
    const title = titleMatch ? decodeEntities(titleMatch[1] ?? titleMatch[2] ?? "").trim().slice(0, 100) : null;
    found.push({ url: resolved, type, title: title || null });
    if (found.length >= 10) break;
  }
  return found;
}

function inspectJsonShape(value: unknown): PipeProbeResult["jsonShape"] {
  if (Array.isArray(value)) {
    const firstObj = value.find((v) => v && typeof v === "object" && !Array.isArray(v)) as
      | Record<string, unknown>
      | undefined;
    return {
      rootType: "array",
      topLevelKeys: [],
      candidateArrayPaths: [
        {
          path: "",
          length: value.length,
          sampleItemKeys: firstObj ? Object.keys(firstObj).slice(0, 20) : [],
        },
      ],
    };
  }
  if (value && typeof value === "object") {
    const obj = value as Record<string, unknown>;
    const topLevelKeys = Object.keys(obj).slice(0, 25);
    const candidateArrayPaths: Array<{ path: string; length: number; sampleItemKeys: string[] }> = [];
    for (const key of topLevelKeys) {
      const v = obj[key];
      if (Array.isArray(v)) {
        const firstObj = v.find((entry) => entry && typeof entry === "object" && !Array.isArray(entry)) as
          | Record<string, unknown>
          | undefined;
        candidateArrayPaths.push({
          path: key,
          length: v.length,
          sampleItemKeys: firstObj ? Object.keys(firstObj).slice(0, 20) : [],
        });
      } else if (v && typeof v === "object") {
        // Check one level deeper (e.g. `data.items`)
        for (const subKey of Object.keys(v as Record<string, unknown>).slice(0, 15)) {
          const subVal = (v as Record<string, unknown>)[subKey];
          if (Array.isArray(subVal)) {
            const firstObj = subVal.find(
              (entry) => entry && typeof entry === "object" && !Array.isArray(entry),
            ) as Record<string, unknown> | undefined;
            candidateArrayPaths.push({
              path: `${key}.${subKey}`,
              length: subVal.length,
              sampleItemKeys: firstObj ? Object.keys(firstObj).slice(0, 20) : [],
            });
          }
        }
      }
      if (candidateArrayPaths.length >= 6) break;
    }
    return { rootType: "object", topLevelKeys, candidateArrayPaths };
  }
  return { rootType: "primitive", topLevelKeys: [], candidateArrayPaths: [] };
}

export async function probePipeTarget(
  url: string,
  options: { signal?: AbortSignal; fetcher?: typeof fetch; resolveDns?: DnsResolver } = {},
): Promise<PipeProbeResult> {
  const res = await safePublicFetch(url, {
    headers: {
      Accept: "application/rss+xml, application/atom+xml, application/json, text/html;q=0.9, */*;q=0.1",
    },
    signal: options.signal,
    fetcher: options.fetcher,
    resolveDns: options.resolveDns,
  });

  const contentType = res.headers.get("content-type");
  const ctLower = (contentType ?? "").toLowerCase();
  const hints: string[] = [];

  if (res.status < 200 || res.status >= 300) {
    if (res.status === 401 || res.status === 403) {
      hints.push("Target returned 401/403: may require credproxy auth, a subscriber RSS feed, or blocks bots.");
    }
    return {
      url,
      finalUrl: res.url,
      status: res.status,
      contentType,
      detectedKind: "unknown",
      recommendedClient: "search_query",
      discoveredFeeds: [],
      hints,
      note: "Structural probe metadata only, untrusted.",
    };
  }

  // 1. Direct JSON check (JSON Feed vs generic JSON API)
  const trimmed = res.body.trim();
  if (ctLower.includes("json") || trimmed.startsWith("{") || trimmed.startsWith("[")) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (
        parsed &&
        typeof parsed === "object" &&
        !Array.isArray(parsed) &&
        typeof (parsed as Record<string, unknown>).version === "string" &&
        String((parsed as Record<string, unknown>).version).includes("jsonfeed.org") &&
        Array.isArray((parsed as Record<string, unknown>).items)
      ) {
        const feed = parseSyndicationFeed(trimmed);
        return {
          url,
          finalUrl: res.url,
          status: res.status,
          contentType,
          detectedKind: "syndication",
          recommendedClient: "syndication",
          syndicationFormat: "json_feed",
          syndicationItemCount: feed.items.length,
          discoveredFeeds: [],
          hints: ["URL is directly a JSON Feed; use a syndication pipe."],
          note: "Structural probe metadata only, untrusted.",
        };
      }
      const jsonShape = inspectJsonShape(parsed);
      hints.push("URL returns structured JSON; configure a json_api pipe using candidateArrayPaths.");
      return {
        url,
        finalUrl: res.url,
        status: res.status,
        contentType,
        detectedKind: "json_api",
        recommendedClient: "json_api",
        discoveredFeeds: [],
        jsonShape,
        hints,
        note: "Structural probe metadata only, untrusted.",
      };
    } catch {
      // Fall through to XML/HTML checks
    }
  }

  // 2. Direct RSS / Atom XML check
  if (
    ctLower.includes("xml") ||
    ctLower.includes("rss") ||
    ctLower.includes("atom") ||
    /<(rss|feed|rdf:RDF)\b/i.test(trimmed.slice(0, 500))
  ) {
    try {
      const feed = parseSyndicationFeed(trimmed);
      hints.push(`URL is directly a ${feed.format.toUpperCase()} feed with ${feed.items.length} item(s).`);
      return {
        url,
        finalUrl: res.url,
        status: res.status,
        contentType,
        detectedKind: "syndication",
        recommendedClient: "syndication",
        syndicationFormat: feed.format,
        syndicationItemCount: feed.items.length,
        discoveredFeeds: [],
        hints,
        note: "Structural probe metadata only, untrusted.",
      };
    } catch {
      // Fall through
    }
  }

  // 3. HTML page: look for <link rel="alternate"> feeds and SPA/paywall hints
  const discoveredFeeds = discoverHtmlFeeds(res.body, res.url);
  if (discoveredFeeds.length > 0) {
    hints.push(`Discovered ${discoveredFeeds.length} native feed link(s) on this page; prefer syndication.`);
    return {
      url,
      finalUrl: res.url,
      status: res.status,
      contentType,
      detectedKind: "html_with_feeds",
      recommendedClient: "syndication",
      discoveredFeeds,
      hints,
      note: "Structural probe metadata only, untrusted.",
    };
  }

  const plainTextLen = stripHtmlToText(res.body).length;
  const looksSpa = plainTextLen < 400 && /<script\b/i.test(res.body);
  if (looksSpa) {
    hints.push(
      "Page appears to be a client-rendered JS SPA with no native RSS feed. Check for an underlying public JSON API (e.g. Greenhouse/Lever/Ashby) or use a webhook pipe backed by changedetection.io on the Mac Studio.",
    );
  } else {
    hints.push(
      "HTML page has no <link rel='alternate'> feed. Check for a JSON API endpoint, RSSHub route, or webhook watcher.",
    );
  }

  return {
    url,
    finalUrl: res.url,
    status: res.status,
    contentType,
    detectedKind: "html_spa_or_custom",
    recommendedClient: "webhook",
    discoveredFeeds: [],
    hints,
    note: "Structural probe metadata only, untrusted.",
  };
}

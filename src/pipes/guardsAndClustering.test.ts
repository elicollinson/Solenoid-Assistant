import { describe, expect, it } from "bun:test";
import { clusterPipeItems, cosineSimilarity, type ClusterablePipeItem } from "./clustering";
import { applyIngestGuards, isPipeStale } from "./guards";
import { probePipeTarget } from "./probe";
import { buildNormalizedItem } from "./types";

const NOW = new Date("2027-01-02T12:00:00Z");

describe("ingest guards", () => {
  it("drops zombie items older than maxAgeDays, applies regex pre-filters, and caps newest-first", () => {
    const items = [
      buildNormalizedItem({ guid: "old", title: "Staff AI Engineer (2024)", publishedAt: new Date("2026-11-01T00:00:00Z") }),
      buildNormalizedItem({ guid: "junior", title: "Junior Intern Marketing", publishedAt: new Date("2027-01-02T10:00:00Z") }),
      buildNormalizedItem({ guid: "match-1", title: "Staff AI Engineer", publishedAt: new Date("2027-01-01T10:00:00Z") }),
      buildNormalizedItem({ guid: "match-2", title: "Principal AI Systems", publishedAt: new Date("2027-01-02T11:00:00Z") }),
      buildNormalizedItem({ guid: "match-3", title: "Staff AI Platform", publishedAt: new Date("2027-01-02T09:00:00Z") }),
    ];

    const res = applyIngestGuards(
      items,
      {
        maxAgeDays: 14,
        maxItemsPerPoll: 2,
        includeRegex: "staff|principal",
        excludeRegex: "intern",
      },
      NOW,
    );

    expect(res.droppedTooOld).toBe(1);
    expect(res.droppedByFilter).toBe(1);
    expect(res.droppedByCap).toBe(1);
    expect(res.kept.map((i) => i.guid)).toEqual(["match-2", "match-3"]);
  });

  it("detects stale pipes past expectedCadenceDays", () => {
    expect(
      isPipeStale(
        {
          enabled: true,
          lastNewItemAt: new Date("2026-12-20T00:00:00Z"),
          createdAt: new Date("2026-12-01T00:00:00Z"),
          guards: { maxItemsPerPoll: 25, maxAgeDays: 14, expectedCadenceDays: 7 },
        },
        NOW,
      ),
    ).toBe(true);
  });
});

describe("semantic story clustering", () => {
  it("clusters semantically similar cross-source stories and selects the richest full-text article as primary", () => {
    const unit = (v: number[]) => {
      const n = Math.sqrt(v.reduce((s, x) => s + x * x, 0));
      return Float32Array.from(v.map((x) => x / n));
    };

    const stubNyt: ClusterablePipeItem = {
      id: "nyt-1",
      pipeSlug: "nyt-tech",
      title: "Acme Unveils Next-Gen Chip",
      url: "https://nytimes.com/acme-chip",
      canonicalUrl: "https://nytimes.com/acme-chip",
      summary: "Short NYT stub.",
      bodyText: null,
      publishedAt: NOW,
      fetchedAt: NOW,
      contentHash: "h1",
      embedding: unit([0.9, 0.4, 0.1]),
    };

    const fullVerge: ClusterablePipeItem = {
      id: "verge-1",
      pipeSlug: "verge-subscriber",
      title: "Acme's new AI chip explained in full",
      url: "https://theverge.com/acme-chip-explained",
      canonicalUrl: "https://theverge.com/acme-chip-explained",
      summary: "Full Verge breakdown.",
      bodyText: "A".repeat(1500),
      publishedAt: NOW,
      fetchedAt: NOW,
      contentHash: "h2",
      embedding: unit([0.91, 0.39, 0.12]),
    };

    const unrelated: ClusterablePipeItem = {
      id: "404-1",
      pipeSlug: "404media",
      title: "Unrelated Cybersecurity Investigation",
      url: "https://404media.co/cyber",
      canonicalUrl: "https://404media.co/cyber",
      summary: "Different topic.",
      bodyText: "B".repeat(900),
      publishedAt: NOW,
      fetchedAt: NOW,
      contentHash: "h3",
      embedding: unit([0.05, 0.1, 0.99]),
    };

    expect(cosineSimilarity(stubNyt.embedding!, fullVerge.embedding!)).toBeGreaterThan(0.99);
    const clusters = clusterPipeItems([stubNyt, fullVerge, unrelated], 0.84);
    expect(clusters).toHaveLength(2);
    expect(clusters[0]!.primary.id).toBe("verge-1");
    expect(clusters[0]!.corroborating).toHaveLength(1);
    expect(clusters[0]!.corroborating[0]!.pipeSlug).toBe("nyt-tech");
    expect(clusters[1]!.primary.id).toBe("404-1");
  });
});

describe("structural probe", () => {
  const publicDns = async () => ["93.184.216.34"];

  it("discovers RSS/Atom links on HTML pages and recommends syndication", async () => {
    const html = `<!doctype html><html><head>
      <link rel="alternate" type="application/rss+xml" title="Tech Feed" href="/rss/index.xml" />
    </head><body><h1>News</h1></body></html>`;
    const fakeFetch = (async () =>
      new Response(html, { status: 200, headers: { "content-type": "text/html" } })) as unknown as typeof fetch;

    const probed = await probePipeTarget("https://news.example/", { fetcher: fakeFetch, resolveDns: publicDns });
    expect(probed.detectedKind).toBe("html_with_feeds");
    expect(probed.recommendedClient).toBe("syndication");
    expect(probed.discoveredFeeds[0]!.url).toBe("https://news.example/rss/index.xml");
  });

  it("inspects JSON API candidateArrayPaths and recommends json_api", async () => {
    const json = JSON.stringify({ jobs: [{ id: 1, title: "Engineer", jobUrl: "https://co.example/1" }] });
    const fakeFetch = (async () =>
      new Response(json, { status: 200, headers: { "content-type": "application/json" } })) as unknown as typeof fetch;

    const probed = await probePipeTarget("https://api.example/jobs", { fetcher: fakeFetch, resolveDns: publicDns });
    expect(probed.detectedKind).toBe("json_api");
    expect(probed.recommendedClient).toBe("json_api");
    expect(probed.jsonShape?.candidateArrayPaths[0]).toEqual({
      path: "jobs",
      length: 1,
      sampleItemKeys: ["id", "title", "jobUrl"],
    });
  });
});

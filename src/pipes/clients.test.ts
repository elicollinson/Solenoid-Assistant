import { createHmac } from "node:crypto";
import { describe, expect, it } from "bun:test";
import { dryRunPipeConfig } from "./clients/registry";
import { SearchQueryBudgetExceededError, searchQueryClient } from "./clients/searchQuery";
import { normalizeWebhookPayload, verifyWebhookSignature } from "./clients/webhook";
import { getPath, mapJsonPayloadToItems } from "./pathMapper";
import { parseSyndicationFeed } from "./xml";
import { jsonPathMappingSchema, parsePipeConfig, type WebhookConfig } from "./types";

describe("syndication client & XXE-safe parser", () => {
  it("parses RSS 2.0 with CDATA, content:encoded, strips tracking params, and ignores DOCTYPE/XXE", () => {
    const rss = `<?xml version="1.0" encoding="UTF-8"?>
      <!DOCTYPE lolz [ <!ENTITY lol "lol"><!ENTITY lol2 "&lol;&lol;&lol;"> ]>
      <rss version="2.0" xmlns:content="http://purl.org/rss/1.0/modules/content/" xmlns:dc="http://purl.org/dc/elements/1.1/">
        <channel>
          <title>404 Media</title>
          <item>
            <guid>404-article-1</guid>
            <title><![CDATA[Inside a New AI Security Bug &amp; &lol2;]]></title>
            <link>https://www.404media.co/story-1/?utm_source=rss&amp;ref=feed#top</link>
            <dc:creator>Jason Koebler</dc:creator>
            <pubDate>Thu, 01 Jan 2027 12:00:00 GMT</pubDate>
            <description><![CDATA[<p>Short summary.</p>]]></description>
            <content:encoded><![CDATA[<p>Full investigative body.</p><script>alert(1)</script>]]></content:encoded>
            <category>Security</category>
          </item>
        </channel>
      </rss>`;

    const parsed = parseSyndicationFeed(rss);
    expect(parsed.format).toBe("rss");
    expect(parsed.items).toHaveLength(1);
    const [item] = parsed.items;
    // Standard &amp; decoded, custom DTD entity &lol2; NOT expanded!
    expect(item!.title).toBe("Inside a New AI Security Bug & &lol2;");
    expect(item!.canonicalUrl).toBe("https://www.404media.co/story-1");
    expect(item!.author).toBe("Jason Koebler");
    expect(item!.bodyText).toBe("Full investigative body.");
    expect(item!.bodyText).not.toContain("alert(1)");
    expect(item!.rawMeta).toEqual({ tags: ["Security"] });
  });

  it("parses Atom 1.0 feeds (GitHub Releases style)", () => {
    const atom = `<?xml version="1.0" encoding="UTF-8"?>
      <feed xmlns="http://www.w3.org/2005/Atom">
        <entry>
          <id>tag:github.com,2008:Repository/123/v2.0.0</id>
          <title>v2.0.0 Released</title>
          <link rel="alternate" type="text/html" href="https://github.com/org/repo/releases/tag/v2.0.0" />
          <updated>2027-01-01T10:00:00Z</updated>
          <author><name>maintainer</name></author>
          <content type="html">&lt;p&gt;Major performance improvements.&lt;/p&gt;</content>
        </entry>
      </feed>`;

    const parsed = parseSyndicationFeed(atom);
    expect(parsed.format).toBe("atom");
    expect(parsed.items).toHaveLength(1);
    expect(parsed.items[0]!.url).toBe("https://github.com/org/repo/releases/tag/v2.0.0");
    expect(parsed.items[0]!.bodyText).toBe("Major performance improvements.");
  });

  it("rejects storing url when authMode is credproxy", () => {
    expect(() =>
      parsePipeConfig("syndication", {
        authMode: "credproxy",
        url: "https://404media.co/rss?token=secret",
        proxyRoute: "404media",
      }),
    ).toThrow();
  });
});

describe("json_api declarative path mapper (zero vendor-specific code)", () => {
  it("derives NYT Top Stories, Hugging Face, OpenRouter, Greenhouse, Lever, and Ashby purely from config", () => {
    // 1. NYT Top Stories
    const nytItems = mapJsonPayloadToItems(
      { results: [{ uri: "nyt://article/1", title: "AI Chip Race", url: "https://www.nytimes.com/2027/01/01/tech/chips.html", abstract: "Short abstract.", published_date: "2027-01-01T09:00:00Z" }] },
      jsonPathMappingSchema.parse({ itemsPath: "results", id: "uri", title: "title", url: "url", summary: "abstract", publishedAt: "published_date" }),
    );
    expect(nytItems[0]!.title).toBe("AI Chip Race");
    expect(nytItems[0]!.summary).toBe("Short abstract.");

    // 2. Hugging Face Models (root array + urlTemplate)
    const hfItems = mapJsonPayloadToItems(
      [{ id: "org/NewModel-32B", lastModified: "2027-01-01T14:00:00Z", tags: ["text-generation", "safetensors"] }],
      jsonPathMappingSchema.parse({ itemsPath: "", id: "id", title: "id", urlTemplate: "https://huggingface.co/{{id}}", publishedAt: "lastModified", tags: "tags" }),
    );
    expect(hfItems[0]!.url).toBe("https://huggingface.co/org/NewModel-32B");
    expect(hfItems[0]!.rawMeta).toEqual({ tags: ["text-generation", "safetensors"] });

    // 3. OpenRouter Models (unix_s timestamp)
    const orItems = mapJsonPayloadToItems(
      { data: [{ id: "google/gemma-5", name: "Gemma 5", description: "Fast open weights", created: 1798761600 }] },
      jsonPathMappingSchema.parse({ itemsPath: "data", id: "id", title: "name", summary: "description", publishedAt: "created", publishedAtFormat: "unix_s" }),
    );
    expect(orItems[0]!.publishedAt?.toISOString()).toBe("2027-01-01T00:00:00.000Z");

    // 4. Greenhouse job board
    const ghItems = mapJsonPayloadToItems(
      { jobs: [{ id: 987, title: "Staff AI Systems Engineer", absolute_url: "https://boards.greenhouse.io/co/jobs/987", content: "<p>Build distributed inference.</p>", updated_at: "2027-01-01T15:00:00Z" }] },
      jsonPathMappingSchema.parse({ itemsPath: "jobs", id: "id", title: "title", url: "absolute_url", body: "content", publishedAt: "updated_at" }),
    );
    expect(ghItems[0]!.bodyText).toBe("Build distributed inference.");
    expect(ghItems[0]!.guid).toBe("987");

    // 5. Lever job board (unix_ms)
    const leverItems = mapJsonPayloadToItems(
      [{ id: "lev-1", text: "Principal Platform Engineer", hostedUrl: "https://jobs.lever.co/co/lev-1", descriptionPlain: "Own Postgres & Bun.", createdAt: 1798761600000 }],
      jsonPathMappingSchema.parse({ itemsPath: "", id: "id", title: "text", url: "hostedUrl", body: "descriptionPlain", publishedAt: "createdAt", publishedAtFormat: "unix_ms" }),
    );
    expect(leverItems[0]!.url).toBe("https://jobs.lever.co/co/lev-1");

    // 6. Ashby job board
    const ashbyItems = mapJsonPayloadToItems(
      { jobs: [{ id: "ash-1", title: "ML Infra Lead", jobUrl: "https://jobs.ashbyhq.com/co/ash-1", descriptionPlain: "Own oMLX fleets.", publishedAt: "2027-01-01T16:00:00Z" }] },
      jsonPathMappingSchema.parse({ itemsPath: "jobs", id: "id", title: "title", url: "jobUrl", body: "descriptionPlain", publishedAt: "publishedAt" }),
    );
    expect(ashbyItems[0]!.title).toBe("ML Infra Lead");
  });

  it("blocks prototype-pollution segments in getPath", () => {
    expect(getPath({ a: 1 }, "__proto__.polluted")).toBeUndefined();
    expect(getPath({ a: 1 }, "constructor.prototype")).toBeUndefined();
  });
});

describe("webhook client verification & normalization", () => {
  const cfg: WebhookConfig = {
    secretEnvKey: "TEST_PIPE_HOOK_SECRET",
    signatureHeader: "x-miniflux-signature",
    signatureMode: "hmac_sha256",
    mapping: jsonPathMappingSchema.parse({
      itemsPath: "entries",
      id: "id",
      title: "title",
      url: "url",
      body: "content",
      publishedAt: "published_at",
    }),
  };

  it("verifies HMAC-SHA256 signatures in constant time and normalizes payload", async () => {
    const rawBody = JSON.stringify({
      entries: [
        { id: 42, title: "Miniflux Story", url: "https://example.com/42", content: "<p>Full text</p>", published_at: "2027-01-01T12:00:00Z" },
      ],
    });
    const secret = "super-secret-value";
    const sig = createHmac("sha256", secret).update(rawBody, "utf8").digest("hex");

    const ok = verifyWebhookSignature(cfg, rawBody, new Headers({ "x-miniflux-signature": `sha256=${sig}` }), {
      TEST_PIPE_HOOK_SECRET: secret,
    });
    expect(ok).toEqual({ ok: true });

    const bad = verifyWebhookSignature(cfg, rawBody, new Headers({ "x-miniflux-signature": "sha256=deadbeef" }), {
      TEST_PIPE_HOOK_SECRET: secret,
    });
    expect(bad.ok).toBe(false);

    const dry = await dryRunPipeConfig({
      kind: "webhook",
      config: cfg,
      sampleWebhookBody: rawBody,
      now: new Date("2027-01-02T00:00:00Z"),
    });
    expect(dry.totalFetched).toBe(1);
    expect(dry.sample[0]!.title).toBe("Miniflux Story");
    expect(normalizeWebhookPayload(cfg, rawBody)[0]!.bodyText).toBe("Full text");
  });
});

describe("search_query client budget enforcement", () => {
  it("refuses to exceed dailyQueryCap on the same UTC day", async () => {
    await expect(
      searchQueryClient.fetch({
        pipeId: "p1",
        slug: "ai-wide-net",
        config: {
          query: "new open-weight LLM releases",
          topic: "news",
          searchDepth: "basic",
          timeRange: "day",
          maxResults: 5,
          dailyQueryCap: 1,
        },
        etag: null,
        lastModified: null,
        cursor: JSON.stringify({ day: "2027-01-02", count: 1 }),
        now: new Date("2027-01-02T10:00:00Z"),
      }),
    ).rejects.toBeInstanceOf(SearchQueryBudgetExceededError);
  });
});

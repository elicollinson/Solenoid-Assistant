// Zero-dependency, XXE-proof, lenient RSS 2.0 / Atom / JSON Feed parser and HTML stripper.
//
// Deliberately never evaluates <!DOCTYPE> or <!ENTITY> declarations (blocking XXE
// and billion-laughs DoS by construction) and tolerates common real-world feed
// quirks (unescaped ampersands, CDATA sections, content:encoded, dc:creator,
// Atom link rel="alternate").
import { buildNormalizedItem, type NormalizedPipeItem } from "./types";

const NAMED_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  mdash: "—",
  ndash: "–",
  rsquo: "’",
  lsquo: "‘",
  rdquo: "”",
  ldquo: "“",
  hellip: "…",
};

/** Decode standard XML/HTML character entities without ever expanding custom DTD entities. */
export function decodeEntities(input: string): string {
  return input.replace(/&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z]+);/g, (match, code: string) => {
    if (code.startsWith("#x") || code.startsWith("#X")) {
      const cp = Number.parseInt(code.slice(2), 16);
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : match;
    }
    if (code.startsWith("#")) {
      const cp = Number.parseInt(code.slice(1), 10);
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : match;
    }
    return NAMED_ENTITIES[code.toLowerCase()] ?? match;
  });
}

/** Convert HTML snippets/articles into clean, LLM-friendly plain text without DOM overhead. */
export function stripHtmlToText(html: string | null | undefined): string {
  if (!html) return "";
  let text = html;
  // Drop script, style, noscript, svg, nav, footer blocks completely
  text = text.replace(/<(script|style|noscript|svg|template)\b[^>]*>[\s\S]*?<\/\1>/gi, " ");
  // Convert structural breaks into newlines before stripping remaining tags
  text = text.replace(/<\s*br\s*\/?>/gi, "\n");
  text = text.replace(/<\/(p|div|li|h[1-6]|blockquote|tr|article|section)>/gi, "\n\n");
  text = text.replace(/<li\b[^>]*>/gi, "- ");
  // Strip remaining HTML tags
  text = text.replace(/<[^>]+>/g, " ");
  text = decodeEntities(text);
  // Collapse whitespace while preserving paragraph breaks
  text = text.replace(/\r\n?/g, "\n");
  text = text.replace(/[ \t]+\n/g, "\n").replace(/\n[ \t]+/g, "\n");
  text = text.replace(/[ \t]{2,}/g, " ");
  text = text.replace(/\n{3,}/g, "\n\n");
  return text.trim();
}

function unwrapCdata(raw: string): string {
  const trimmed = raw.trim();
  const cdata = /^<!\[CDATA\[([\s\S]*?)\]\]>$/.exec(trimmed);
  if (cdata) return cdata[1] ?? "";
  return decodeEntities(trimmed);
}

/** Extract inner text of the first matching XML tag (supports namespaced tags like `content:encoded`). */
function firstTagText(xml: string, tagNames: readonly string[]): string | null {
  for (const tag of tagNames) {
    const escaped = tag.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const re = new RegExp(`<${escaped}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${escaped}>`, "i");
    const m = re.exec(xml);
    if (m && m[1] !== undefined) {
      const value = unwrapCdata(m[1]).trim();
      if (value) return value;
    }
  }
  return null;
}

/** Extract all inner values for repeated tags (e.g. `<category>`). */
function allTagTexts(xml: string, tagName: string): string[] {
  const escaped = tagName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(`<${escaped}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${escaped}>`, "gi");
  const out: string[] = [];
  let m: RegExpExecArray | null;
  while ((m = re.exec(xml)) !== null) {
    const val = unwrapCdata(m[1] ?? "").trim();
    if (val) out.push(val);
  }
  return out;
}

/** Extract Atom `<link href="..." rel="..." />` preferring rel="alternate" or omitting rel. */
function extractAtomLink(entryXml: string): string | null {
  const linkTags = entryXml.match(/<link\b[^>]*\/?>/gi) ?? [];
  let fallback: string | null = null;
  for (const tag of linkTags) {
    const hrefMatch = /\bhref\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(tag);
    const href = decodeEntities(hrefMatch?.[1] ?? hrefMatch?.[2] ?? "").trim();
    if (!href) continue;
    const relMatch = /\brel\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(tag);
    const rel = (relMatch?.[1] ?? relMatch?.[2] ?? "alternate").toLowerCase();
    if (rel === "alternate") return href;
    if (!fallback && (rel === "" || rel === "via")) fallback = href;
  }
  return fallback;
}

/** Extract Atom `<category term="..." />` labels. */
function extractAtomCategories(entryXml: string): string[] {
  const tags = entryXml.match(/<category\b[^>]*\/?>/gi) ?? [];
  const out: string[] = [];
  for (const tag of tags) {
    const term = /\b(?:term|label)\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(tag);
    const val = decodeEntities(term?.[1] ?? term?.[2] ?? "").trim();
    if (val) out.push(val);
  }
  return out;
}

function parseDate(raw: string | null): Date | null {
  if (!raw) return null;
  const ms = Date.parse(raw.trim());
  return Number.isFinite(ms) ? new Date(ms) : null;
}

function parseJsonFeed(raw: string): NormalizedPipeItem[] | null {
  const trimmed = raw.trim();
  if (!trimmed.startsWith("{")) return null;
  let doc: unknown;
  try {
    doc = JSON.parse(trimmed);
  } catch {
    return null;
  }
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) return null;
  const obj = doc as Record<string, unknown>;
  if (!Array.isArray(obj.items)) return null;
  const items: NormalizedPipeItem[] = [];
  for (const entry of obj.items) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const e = entry as Record<string, unknown>;
    const title = typeof e.title === "string" ? e.title : typeof e.summary === "string" ? e.summary.slice(0, 120) : "(untitled)";
    const url = typeof e.url === "string" ? e.url : typeof e.external_url === "string" ? e.external_url : null;
    const guid = typeof e.id === "string" || typeof e.id === "number" ? String(e.id) : null;
    const summary = typeof e.summary === "string" ? stripHtmlToText(e.summary) : null;
    const bodyText =
      typeof e.content_text === "string"
        ? e.content_text
        : typeof e.content_html === "string"
          ? stripHtmlToText(e.content_html)
          : null;
    const authors = Array.isArray(e.authors)
      ? e.authors
          .map((a) => (a && typeof a === "object" && typeof (a as Record<string, unknown>).name === "string" ? (a as Record<string, unknown>).name : ""))
          .filter(Boolean)
          .join(", ")
      : typeof (e.author as Record<string, unknown> | undefined)?.name === "string"
        ? String((e.author as Record<string, unknown>).name)
        : null;
    const tags = Array.isArray(e.tags) ? e.tags.filter((t): t is string => typeof t === "string") : [];
    items.push(
      buildNormalizedItem({
        guid,
        url,
        title: stripHtmlToText(title),
        author: authors || null,
        summary,
        bodyText,
        publishedAt: parseDate(
          typeof e.date_published === "string"
            ? e.date_published
            : typeof e.date_modified === "string"
              ? e.date_modified
              : null,
        ),
        rawMeta: tags.length ? { tags } : {},
      }),
    );
  }
  return items;
}

/** Parse RSS 2.0, Atom 1.0, or JSON Feed into normalized items. */
export function parseSyndicationFeed(raw: string): {
  format: "rss" | "atom" | "json_feed";
  items: NormalizedPipeItem[];
} {
  // Strip any <!DOCTYPE ...> declaration up front so no entity definitions are ever parsed
  const cleaned = raw.replace(/<!DOCTYPE\b[\s\S]*?>/gi, "");

  const jsonItems = parseJsonFeed(cleaned);
  if (jsonItems) {
    return { format: "json_feed", items: jsonItems };
  }

  // Detect Atom (<feed ...><entry>...</entry></feed>) vs RSS (<item>...</item>)
  const atomEntries = cleaned.match(/<entry\b[^>]*>[\s\S]*?<\/entry>/gi);
  if (atomEntries && atomEntries.length > 0) {
    const items = atomEntries.map((entryXml) => {
      const title = stripHtmlToText(firstTagText(entryXml, ["title"]) ?? "(untitled)");
      const guid = firstTagText(entryXml, ["id"]);
      const url = extractAtomLink(entryXml);
      const authorBlock = firstTagText(entryXml, ["author"]);
      const author = authorBlock ? stripHtmlToText(firstTagText(authorBlock, ["name"]) ?? authorBlock) : null;
      const summaryRaw = firstTagText(entryXml, ["summary"]);
      const contentRaw = firstTagText(entryXml, ["content", "content:encoded"]);
      const summary = summaryRaw ? stripHtmlToText(summaryRaw) : null;
      const bodyText = contentRaw ? stripHtmlToText(contentRaw) : null;
      const publishedAt = parseDate(firstTagText(entryXml, ["published", "updated"]));
      const tags = extractAtomCategories(entryXml);
      return buildNormalizedItem({
        guid,
        url,
        title,
        author,
        summary,
        bodyText,
        publishedAt,
        rawMeta: tags.length ? { tags } : {},
      });
    });
    return { format: "atom", items };
  }

  const rssItems = cleaned.match(/<item\b[^>]*>[\s\S]*?<\/item>/gi);
  if (rssItems && rssItems.length > 0) {
    const items = rssItems.map((itemXml) => {
      const title = stripHtmlToText(firstTagText(itemXml, ["title"]) ?? "(untitled)");
      const guid = firstTagText(itemXml, ["guid"]);
      const url = firstTagText(itemXml, ["link"]) ?? extractAtomLink(itemXml);
      const author = firstTagText(itemXml, ["dc:creator", "author", "creator"]);
      const descRaw = firstTagText(itemXml, ["description", "media:description"]);
      const encodedRaw = firstTagText(itemXml, ["content:encoded", "content"]);
      const summary = descRaw ? stripHtmlToText(descRaw) : null;
      const bodyText = encodedRaw ? stripHtmlToText(encodedRaw) : null;
      const publishedAt = parseDate(firstTagText(itemXml, ["pubDate", "dc:date", "published", "updated"]));
      const tags = allTagTexts(itemXml, "category");
      return buildNormalizedItem({
        guid,
        url,
        title,
        author: author ? stripHtmlToText(author) : null,
        summary,
        bodyText,
        publishedAt,
        rawMeta: tags.length ? { tags } : {},
      });
    });
    return { format: "rss", items };
  }

  // Empty valid feed document (<rss>, <feed>, or <rdf:RDF>)
  if (/<(rss|feed|rdf:RDF)\b/i.test(cleaned)) {
    const format = /<feed\b/i.test(cleaned) ? "atom" : "rss";
    return { format, items: [] };
  }

  throw new Error("Response is not a recognizable RSS, Atom, or JSON Feed document");
}

/** Extract clean main-article text from an HTML page when readability_if_stub is enabled. */
export function extractArticleTextFromHtml(html: string): string {
  // Prefer <article> or <main> container when present so nav/sidebar boilerplate is skipped
  const articleMatch =
    /<article\b[^>]*>([\s\S]*?)<\/article>/i.exec(html) ??
    /<main\b[^>]*>([\s\S]*?)<\/main>/i.exec(html);
  const target = articleMatch?.[1] ?? html;
  const cleaned = target.replace(/<(header|footer|nav|aside)\b[^>]*>[\s\S]*?<\/\1>/gi, " ");
  return stripHtmlToText(cleaned);
}

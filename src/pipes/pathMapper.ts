// Pure, bounded declarative JSON path mapper shared by `json_api` and `webhook` clients.
//
// Evaluates simple dot-separated property/index paths (e.g. `data.jobs`, `author.name`,
// `links.0.href`) with zero `eval`, zero `Function`, and prototype-pollution guards.
import {
  buildNormalizedItem,
  type JsonPathMapping,
  type NormalizedPipeItem,
} from "./types";
import { stripHtmlToText } from "./xml";

const FORBIDDEN_SEGMENTS = new Set(["__proto__", "constructor", "prototype"]);

/** Resolve a dot-separated path against a JSON value safely. */
export function getPath(root: unknown, path: string | undefined): unknown {
  if (path === undefined) return undefined;
  const trimmed = path.trim();
  if (trimmed === "") return root;
  const segments = trimmed.split(".");
  if (segments.length > 16) return undefined;
  let current: unknown = root;
  for (const segment of segments) {
    if (!segment || FORBIDDEN_SEGMENTS.has(segment)) return undefined;
    if (current === null || current === undefined) return undefined;
    if (Array.isArray(current)) {
      const idx = Number(segment);
      if (!Number.isInteger(idx) || idx < 0 || idx >= current.length) return undefined;
      current = current[idx];
    } else if (typeof current === "object") {
      if (!Object.prototype.hasOwnProperty.call(current, segment)) return undefined;
      current = (current as Record<string, unknown>)[segment];
    } else {
      return undefined;
    }
  }
  return current;
}

function asString(value: unknown): string | null {
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : null;
  }
  if (typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }
  return null;
}

function asTags(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value
      .map((entry) => {
        if (typeof entry === "string") return entry.trim();
        if (entry && typeof entry === "object" && typeof (entry as Record<string, unknown>).name === "string") {
          return ((entry as Record<string, unknown>).name as string).trim();
        }
        return "";
      })
      .filter(Boolean)
      .slice(0, 20);
  }
  if (typeof value === "string" && value.trim()) {
    return value
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean)
      .slice(0, 20);
  }
  return [];
}

/** Interpolate a bounded URL template like `https://huggingface.co/{{id}}`. */
export function renderUrlTemplate(template: string, item: unknown): string | null {
  let missing = false;
  const rendered = template.replace(/\{\{\s*([a-zA-Z0-9_.-]+)\s*\}\}/g, (_match, path: string) => {
    const val = asString(getPath(item, path));
    if (!val) {
      missing = true;
      return "";
    }
    // Preserve slashes for repo-style slugs like `meta-llama/Llama-4`, encode unsafe chars
    return val
      .split("/")
      .map((seg) => encodeURIComponent(seg))
      .join("/");
  });
  return missing ? null : rendered;
}

function parseTimestamp(value: unknown, format: "iso" | "unix_s" | "unix_ms"): Date | null {
  if (value === null || value === undefined) return null;
  if (format === "unix_s") {
    const num = typeof value === "number" ? value : Number(value);
    return Number.isFinite(num) && num > 0 ? new Date(num * 1000) : null;
  }
  if (format === "unix_ms") {
    const num = typeof value === "number" ? value : Number(value);
    return Number.isFinite(num) && num > 0 ? new Date(num) : null;
  }
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    return new Date(value > 1e12 ? value : value * 1000);
  }
  if (typeof value === "string" && value.trim()) {
    const ms = Date.parse(value.trim());
    return Number.isFinite(ms) ? new Date(ms) : null;
  }
  return null;
}

/** Normalize a JSON response or webhook payload using a declarative `JsonPathMapping`. */
export function mapJsonPayloadToItems(
  payload: unknown,
  mapping: JsonPathMapping,
): NormalizedPipeItem[] {
  const container = getPath(payload, mapping.itemsPath);
  const rawItems: unknown[] = Array.isArray(container)
    ? container
    : container && typeof container === "object"
      ? [container]
      : [];

  const clean = (raw: string | null): string | null => {
    if (!raw) return null;
    return mapping.stripHtml ? stripHtmlToText(raw) : raw.trim();
  };

  const results: NormalizedPipeItem[] = [];
  for (const raw of rawItems) {
    if (!raw || typeof raw !== "object") continue;
    const id = asString(getPath(raw, mapping.id));
    const title = clean(asString(getPath(raw, mapping.title)));
    if (!title && !id) continue;

    const directUrl = mapping.url ? asString(getPath(raw, mapping.url)) : null;
    const url = directUrl ?? (mapping.urlTemplate ? renderUrlTemplate(mapping.urlTemplate, raw) : null);
    const author = mapping.author ? clean(asString(getPath(raw, mapping.author))) : null;
    const summary = mapping.summary ? clean(asString(getPath(raw, mapping.summary))) : null;
    const bodyText = mapping.body ? clean(asString(getPath(raw, mapping.body))) : null;
    const publishedAt = mapping.publishedAt
      ? parseTimestamp(getPath(raw, mapping.publishedAt), mapping.publishedAtFormat)
      : null;
    const tags = mapping.tags ? asTags(getPath(raw, mapping.tags)) : [];

    results.push(
      buildNormalizedItem({
        guid: id,
        url,
        title: title ?? id ?? "(untitled)",
        author,
        summary,
        bodyText,
        publishedAt,
        rawMeta: tags.length ? { tags } : {},
      }),
    );
  }
  return results;
}

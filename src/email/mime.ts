// MIME parsing and normalization for incoming emails.
//
// Converts raw RFC 5322 email bytes into the canonical `EmailIngestPayload`:
//   - extracts plain text (or strips HTML when text/plain is absent)
//   - splits quoted reply chains into `quotedText` so search and embeddings
//     focus on what this message actually added
//   - detects automated bulk/newsletter mail (`List-Unsubscribe`, `Precedence`)
//   - derives stable, account-scoped `externalId` (deduping across folders/moves
//     via `Message-ID`) and `threadId` (from `References` root / `In-Reply-To`)
//   - keeps attachment metadata only (filename, mimeType, sizeBytes) in v1
import { createHash } from "node:crypto";
import PostalMime from "postal-mime";
import type { EmailIngestPayload } from "../ingestion/adapters/email";
import { extractEmailAddress } from "./spam";

const MAX_BODY_CHARS = 200_000;
const MAX_QUOTED_CHARS = 200_000;
const MAX_SNIPPET_CHARS = 280;

const HTML_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  ndash: "–",
  mdash: "—",
  rsquo: "'",
  lsquo: "'",
  rdquo: '"',
  ldquo: '"',
};

function decodeEntities(text: string): string {
  return text.replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (full, entity: string) => {
    const lower = entity.toLowerCase();
    if (lower in HTML_ENTITIES) return HTML_ENTITIES[lower]!;
    if (lower.startsWith("#x")) {
      const code = Number.parseInt(lower.slice(2), 16);
      return Number.isFinite(code) && code > 0 ? String.fromCodePoint(code) : full;
    }
    if (lower.startsWith("#")) {
      const code = Number.parseInt(lower.slice(1), 10);
      return Number.isFinite(code) && code > 0 ? String.fromCodePoint(code) : full;
    }
    return full;
  });
}

const SKIP_RAW_ELEMENTS = new Set(["head", "style", "script"]);
const BLOCK_CLOSE_TAGS = new Set([
  "p",
  "div",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "tr",
  "section",
  "article",
  "blockquote",
  "header",
  "footer",
]);

function isAsciiLetter(code: number): boolean {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

function isTagNameChar(code: number): boolean {
  return isAsciiLetter(code) || (code >= 48 && code <= 57) || code === 45;
}

function isHtmlSpace(code: number): boolean {
  return code === 32 || code === 9 || code === 10 || code === 12 || code === 13;
}

/** Find the closing `>` of an HTML tag starting at `<`, honoring quoted attribute values. */
function findTagEnd(html: string, start: number): number {
  let quote = 0;
  for (let i = start + 1; i < html.length; i++) {
    const code = html.charCodeAt(i);
    if (quote !== 0) {
      if (code === quote) quote = 0;
      continue;
    }
    if (code === 34 || code === 39) {
      quote = code;
    } else if (code === 62) {
      return i;
    }
  }
  return -1;
}

/**
 * Find the end of a raw-text element (`head`, `style`, `script`), matching
 * closing tags with optional whitespace/attributes like `</script >`.
 */
function findRawElementEnd(html: string, lowerHtml: string, from: number, tagName: string): number {
  const needle = `</${tagName}`;
  let pos = from;
  while (pos < lowerHtml.length) {
    const idx = lowerHtml.indexOf(needle, pos);
    if (idx === -1) return html.length;
    const afterName = idx + needle.length;
    if (afterName >= html.length) return html.length;
    const nextCode = html.charCodeAt(afterName);
    if (nextCode === 62 || nextCode === 47 || isHtmlSpace(nextCode)) {
      const closeEnd = html.indexOf(">", afterName);
      return closeEnd === -1 ? html.length : closeEnd + 1;
    }
    pos = afterName;
  }
  return html.length;
}

/**
 * Convert an HTML email body into readable plain text using a single-pass
 * linear-time HTML tokenizer (no fragile tag-filtering regexes).
 */
export function htmlToPlainText(html: string): string {
  const lowerHtml = html.toLowerCase();
  const out: string[] = [];
  let i = 0;

  while (i < html.length) {
    const lt = html.indexOf("<", i);
    if (lt === -1) {
      out.push(html.slice(i));
      break;
    }
    if (lt > i) out.push(html.slice(i, lt));

    // HTML comment `<!-- ... -->` (or unclosed to EOF).
    if (html.startsWith("<!--", lt)) {
      const end = html.indexOf("-->", lt + 4);
      i = end === -1 ? html.length : end + 3;
      continue;
    }

    // Doctype / declaration / processing instruction `<!...>` or `<?...>`.
    const next = lt + 1 < html.length ? html.charCodeAt(lt + 1) : -1;
    if (next === 33 || next === 63) {
      const end = html.indexOf(">", lt + 2);
      i = end === -1 ? html.length : end + 1;
      continue;
    }

    const closing = next === 47; // '/'
    const nameStart = closing ? lt + 2 : lt + 1;
    if (nameStart >= html.length || !isAsciiLetter(html.charCodeAt(nameStart))) {
      // Bare `<` in text (e.g. `x < 5`), preserve literally.
      out.push("<");
      i = lt + 1;
      continue;
    }

    let nameEnd = nameStart + 1;
    while (nameEnd < html.length && isTagNameChar(html.charCodeAt(nameEnd))) nameEnd++;
    const tagName = lowerHtml.slice(nameStart, nameEnd);
    const tagEnd = findTagEnd(html, lt);
    if (tagEnd === -1) {
      // Unclosed tag at EOF: drop the partial tag safely.
      break;
    }

    if (!closing && SKIP_RAW_ELEMENTS.has(tagName)) {
      const selfClosing = html.charCodeAt(tagEnd - 1) === 47;
      i = selfClosing ? tagEnd + 1 : findRawElementEnd(html, lowerHtml, tagEnd + 1, tagName);
      continue;
    }

    if (!closing) {
      if (tagName === "br") out.push("\n");
      else if (tagName === "li") out.push("\n- ");
      else if (tagName === "td" || tagName === "th") out.push(" ");
    } else if (BLOCK_CLOSE_TAGS.has(tagName)) {
      out.push("\n");
    }

    i = tagEnd + 1;
  }

  return decodeEntities(out.join(""))
    .replace(/\r\n?/g, "\n")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

const QUOTE_HEADER_PATTERNS = [
  /^On .+ wrote:\s*$/i,
  /^-{2,}\s*Original Message\s*-{2,}\s*$/i,
  /^-{2,}\s*Forwarded message\s*-{2,}\s*$/i,
  /^Begin forwarded message:\s*$/i,
  /^From:\s+.+$/i,
];

/**
 * Split a plain-text email into its newly authored body and separated quoted
 * reply chain. Also strips trailing standard `-- ` signature lines from the
 * primary body when unambiguous.
 */
export function splitBodyAndQuoted(plain: string): { body: string; quotedText: string | null } {
  const normalized = plain.replace(/\r\n?/g, "\n").trim();
  if (!normalized) return { body: "", quotedText: null };

  const lines = normalized.split("\n");
  let splitIdx = -1;

  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i]!.trim();

    // Standard Outlook/Apple Mail quote header followed by quoted lines or headers.
    if (QUOTE_HEADER_PATTERNS.some((re) => re.test(trimmed))) {
      // Avoid splitting on an incidental "From: ..." unless followed by Sent/Date/To/Subject.
      if (/^From:\s+/i.test(trimmed)) {
        const lookahead = lines.slice(i + 1, i + 5).join("\n");
        if (!/(Sent|Date|To|Subject):/i.test(lookahead)) continue;
      }
      splitIdx = i;
      break;
    }

    // A block of `> ...` lines starting after at least one non-empty body line.
    if (i > 0 && trimmed.startsWith(">")) {
      const restHasNonQuote = lines.slice(i).some((l) => l.trim().length > 0 && !l.trim().startsWith(">"));
      if (!restHasNonQuote) {
        splitIdx = i;
        break;
      }
    }
  }

  let bodyLines = splitIdx >= 0 ? lines.slice(0, splitIdx) : lines;
  const quotedLines = splitIdx >= 0 ? lines.slice(splitIdx) : [];

  // Trim standard RFC 3676 signature separator ("-- ") near the end of body.
  const sigIdx = bodyLines.findIndex((line, idx) => idx > 0 && line === "-- ");
  if (sigIdx > 0 && bodyLines.length - sigIdx <= 12) {
    bodyLines = bodyLines.slice(0, sigIdx);
  }

  const body = bodyLines.join("\n").replace(/\n{3,}/g, "\n\n").trim().slice(0, MAX_BODY_CHARS);
  const quotedText = quotedLines.length
    ? quotedLines.join("\n").replace(/\n{3,}/g, "\n\n").trim().slice(0, MAX_QUOTED_CHARS) || null
    : null;

  return { body, quotedText };
}

/** Detect newsletters and automated bulk mail from standard RFC headers. */
export function detectBulkHeaders(headers: ReadonlyArray<{ key: string; value: string }>): boolean {
  for (const h of headers) {
    const key = h.key.toLowerCase();
    const val = h.value.toLowerCase();
    if (key === "list-unsubscribe" || key === "list-unsubscribe-post" || key === "list-id") {
      return true;
    }
    if (key === "precedence" && /(bulk|list|junk|auto_reply)/.test(val)) {
      return true;
    }
    if (key === "auto-submitted" && val.trim() !== "no") {
      return true;
    }
    if (key === "x-auto-response-suppress") {
      return true;
    }
  }
  return false;
}

function normalizeMessageId(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const cleaned = raw.trim().replace(/^<|>$/g, "").trim().toLowerCase();
  return cleaned || null;
}

function normalizeSubjectForThread(subject: string | null | undefined): string {
  if (!subject) return "";
  return subject
    .replace(/^(?:\s*(?:re|fwd|fw)\s*(?:\[\d+\])?:\s*)+/gi, "")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

function shortHash(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 24);
}

/**
 * Derive a stable thread identifier scoped to `account`:
 *   1. Root `Message-ID` from `References` header
 *   2. Else `In-Reply-To` header
 *   3. Else own `Message-ID` (so root messages match replies referencing them)
 *   4. Else normalized subject (only when no RFC Message-ID is present)
 */
export function deriveThreadId(params: {
  account: string;
  referencesHdr: string | null;
  inReplyTo: string | null;
  rfcMessageId: string | null;
  subject: string | null;
  fallbackKey: string;
}): string {
  const account = params.account.toLowerCase();
  const refMatches = params.referencesHdr?.match(/<[^<>\s]+>/g) ?? [];
  const rootRef =
    normalizeMessageId(refMatches[0]) ??
    normalizeMessageId(params.inReplyTo) ??
    normalizeMessageId(params.rfcMessageId);
  if (rootRef) {
    return `${account}:thr:${shortHash(rootRef)}`;
  }
  const normSubj = normalizeSubjectForThread(params.subject);
  if (normSubj) {
    return `${account}:subj:${shortHash(normSubj)}`;
  }
  return `${account}:thr:${shortHash(params.fallbackKey)}`;
}

/**
 * Derive a stable message deduplication key scoped to `account`.
 * Prefers `Message-ID` so moving a message between folders or seeing it in both
 * `INBOX` and `[Gmail]/All Mail` deduplicates cleanly to one record.
 */
export function deriveExternalId(params: {
  account: string;
  mailbox: string;
  uidValidity: number;
  uid: number;
  rfcMessageId: string | null;
}): string {
  const account = params.account.toLowerCase();
  const mid = normalizeMessageId(params.rfcMessageId);
  if (mid) {
    return `${account}:mid:${shortHash(mid)}`;
  }
  return `${account}:${params.mailbox}:${params.uidValidity}:${params.uid}`;
}

export interface RawEmailMeta {
  account: string;
  accountAddresses: readonly string[];
  provider: string;
  mailbox: string;
  specialUse?: string | null;
  uidValidity: number;
  uid: number;
  internalDate?: Date;
  flags?: readonly string[];
  labels?: readonly string[];
}

function normalizeFlags(flags: readonly string[] = []): string[] {
  const out = new Set<string>();
  for (const flag of flags) {
    const clean = flag.trim().replace(/^\\/, "").toLowerCase();
    if (clean) out.add(clean);
  }
  return [...out].sort();
}

export async function parseRawEmailToIngest(
  raw: Buffer | Uint8Array | string,
  meta: RawEmailMeta,
): Promise<EmailIngestPayload> {
  const parsed = await PostalMime.parse(raw);

  const fromAddr = extractEmailAddress(parsed.from?.address ?? "unknown@unknown.invalid");
  const fromName = parsed.from?.name?.trim() || null;

  const extractList = (list?: ReadonlyArray<{ address?: string }>): string[] =>
    (list ?? [])
      .map((entry) => (entry.address ? extractEmailAddress(entry.address) : ""))
      .filter((addr) => addr.includes("@"));

  const toAddrs = extractList(parsed.to);
  const ccAddrs = extractList(parsed.cc);
  const bccAddrs = extractList(parsed.bcc);

  const rawText = parsed.text?.trim()
    ? parsed.text
    : parsed.html
      ? htmlToPlainText(parsed.html)
      : "";
  const { body, quotedText } = splitBodyAndQuoted(rawText);
  const subject = parsed.subject?.trim().slice(0, 2_000) || null;
  const snippet = (body || subject || "").replace(/\s+/g, " ").trim().slice(0, MAX_SNIPPET_CHARS) || null;

  const rfcMessageId = parsed.messageId?.trim().slice(0, 1_024) || null;
  const inReplyTo = parsed.inReplyTo?.trim().slice(0, 1_024) || null;
  const referencesHdr = parsed.references?.trim().slice(0, 4_000) || null;

  const ownAddrs = new Set(meta.accountAddresses.map((a) => extractEmailAddress(a)));
  const specialUseLower = meta.specialUse?.trim().toLowerCase() ?? "";
  const mailboxLower = meta.mailbox.trim().toLowerCase();
  const flags = normalizeFlags(meta.flags);

  const isDraft = specialUseLower === "\\drafts" || flags.includes("draft");
  const isSentFolder =
    specialUseLower === "\\sent" ||
    mailboxLower === "sent" ||
    mailboxLower === "sent messages" ||
    mailboxLower === "sent items" ||
    mailboxLower === "[gmail]/sent mail";
  const direction: "inbound" | "outbound" =
    isSentFolder || ownAddrs.has(fromAddr) ? "outbound" : "inbound";

  const isBulk = direction === "inbound" && detectBulkHeaders(parsed.headers ?? []);

  const parsedDate = parsed.date ? new Date(parsed.date) : null;
  const sentAt =
    parsedDate && !Number.isNaN(parsedDate.getTime())
      ? parsedDate
      : meta.internalDate && !Number.isNaN(meta.internalDate.getTime())
        ? meta.internalDate
        : new Date();

  const attachments = (parsed.attachments ?? [])
    .filter((att) => Boolean(att.filename?.trim()))
    .slice(0, 100)
    .map((att) => ({
      filename: att.filename!.trim().slice(0, 512),
      mimeType: att.mimeType?.trim().slice(0, 256) || null,
      sizeBytes: typeof att.content === "string"
        ? Buffer.byteLength(att.content)
        : att.content instanceof ArrayBuffer
          ? att.content.byteLength
          : ArrayBuffer.isView(att.content)
            ? att.content.byteLength
            : null,
    }));

  const account = meta.account.toLowerCase();
  const fallbackKey = `${meta.mailbox}:${meta.uidValidity}:${meta.uid}`;
  const externalId = deriveExternalId({
    account,
    mailbox: meta.mailbox,
    uidValidity: meta.uidValidity,
    uid: meta.uid,
    rfcMessageId,
  });
  const threadId = deriveThreadId({
    account,
    referencesHdr,
    inReplyTo,
    rfcMessageId,
    subject,
    fallbackKey,
  });

  return {
    externalId,
    threadId,
    direction,
    fromAddr,
    fromName,
    toAddrs,
    ccAddrs,
    bccAddrs,
    subject,
    body,
    bodyFormat: "text",
    snippet,
    quotedText,
    rfcMessageId,
    inReplyTo,
    referencesHdr,
    account,
    mailbox: meta.mailbox,
    isBulk,
    flags,
    provider: meta.provider,
    labels: [...(meta.labels ?? [])],
    attachments,
    sentAt: sentAt.toISOString(),
    isDraft,
    hasAttachments: attachments.length > 0,
  };
}

// Generic Client 3: Authenticated HTTP push webhook normalizer (`webhook`).
//
// Receives signed JSON payloads at `POST /api/pipes/webhook/:slug` (e.g. from
// Miniflux, changedetection.io on the Mac Studio, or custom push sources) and
// normalizes them with the same declarative `JsonPathMapping` as `json_api`.
import { createHmac, timingSafeEqual } from "node:crypto";
import { mapJsonPayloadToItems } from "../pathMapper";
import {
  webhookConfigSchema,
  type NormalizedPipeItem,
  type PipeClient,
  type PipeFetchContext,
  type PipeFetchResult,
  type WebhookConfig,
} from "../types";

function constantTimeMatch(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

/** Verify an incoming webhook request against the pipe's env-referenced secret. */
export function verifyWebhookSignature(
  config: WebhookConfig,
  rawBody: string,
  headers: Headers,
  env: Record<string, string | undefined> = process.env,
): { ok: true } | { ok: false; reason: string } {
  const secret = env[config.secretEnvKey]?.trim();
  if (!secret) {
    return { ok: false, reason: `webhook_secret_unset:${config.secretEnvKey}` };
  }

  const presented = headers.get(config.signatureHeader)?.trim();
  if (!presented) {
    return { ok: false, reason: "missing_signature_header" };
  }

  if (config.signatureMode === "bearer") {
    const token = presented.replace(/^Bearer\s+/i, "").trim();
    return constantTimeMatch(token, secret)
      ? { ok: true }
      : { ok: false, reason: "invalid_bearer_token" };
  }

  // HMAC-SHA256 hex (accepts optional `sha256=` prefix used by GitHub/Miniflux)
  const expectedHex = createHmac("sha256", secret).update(rawBody, "utf8").digest("hex");
  const presentedHex = presented.replace(/^sha256=/i, "").trim().toLowerCase();
  return constantTimeMatch(presentedHex, expectedHex)
    ? { ok: true }
    : { ok: false, reason: "invalid_hmac_signature" };
}

export function normalizeWebhookPayload(config: WebhookConfig, rawBody: string): NormalizedPipeItem[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBody);
  } catch {
    throw new Error("Webhook payload was not valid JSON");
  }
  return mapJsonPayloadToItems(parsed, config.mapping);
}

export const webhookClient: PipeClient<WebhookConfig> = {
  kind: "webhook",
  configSchema: webhookConfigSchema,

  async fetch(_ctx: PipeFetchContext<WebhookConfig>): Promise<PipeFetchResult> {
    // Webhooks are push-driven via POST /api/pipes/webhook/:slug, never polled.
    return { notModified: true, items: [] };
  },
};

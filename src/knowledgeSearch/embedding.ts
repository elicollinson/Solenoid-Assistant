import { GoogleGenAI, type GoogleGenAIOptions, type EmbedContentParameters, type EmbedContentResponse } from "@google/genai";
import { GoogleCredentialsError, loadGoogleCredentials } from "../core/googleCredentials";
import { hash } from "../writeHistory/history";
export { hash };
export type EmbeddingConfig = {
  enabled: boolean;
  /** `google` is Vertex, paid per token. `omlx` is the local model server, reached at `baseUrl`. */
  provider: "google" | "omlx";
  project?: string;
  location: string;
  model: string;
  dimensions: number;
  dailyTokens: number;
  /** oMLX only: the OpenAI-style base URL, and the token the caller presents to it. */
  baseUrl?: string;
  apiKey?: string;
};
const GOOGLE_MODELS = ["gemini-embedding-2", "gemini-embedding-001"];
export function embeddingConfig(env: Record<string, string | undefined> = process.env): EmbeddingConfig {
  const provider = env.OKF_EMBEDDING_PROVIDER ?? "google";
  if (provider !== "google" && provider !== "omlx") throw new Error("Invalid OKF embedding provider");
  const model = env.OKF_EMBEDDING_MODEL ?? (provider === "google" ? "gemini-embedding-2" : "");
  const dimensions = Number(env.OKF_EMBEDDING_DIMENSIONS ?? 768);
  const dailyTokens = Number(env.OKF_EMBEDDING_DAILY_TOKENS ?? 100_000);
  const known = provider === "google"
    ? GOOGLE_MODELS.includes(model) && [768, 1536, 3072].includes(dimensions)
    // A local model's name and width are whatever was loaded; the width is checked against every vector it returns.
    : /^[\w.:\/-]{1,200}$/.test(model) && Number.isSafeInteger(dimensions) && dimensions >= 16 && dimensions <= 8192;
  if (!known || !Number.isSafeInteger(dailyTokens) || dailyTokens < 0) {
    throw new Error("Invalid OKF embedding model, dimensions, or daily token budget");
  }
  const location = env.OKF_EMBEDDING_LOCATION ?? "global";
  if (!["global", "us", "eu", "us-central1"].includes(location)) throw new Error("Invalid OKF embedding location");
  return { enabled: env.OKF_EMBEDDINGS_ENABLED === "true", provider, model, dimensions,
    dailyTokens, project: env.OKF_EMBEDDING_PROJECT || env.GOOGLE_CLOUD_PROJECT || env.MODEL_ARMOR_PROJECT_ID || env.GCP_PROJECT, location,
    ...(provider === "omlx" ? { baseUrl: (env.OMLX_BASE_URL ?? env.OPENAI_BASE_URL)?.replace(/\/+$/, ""), apiKey: env.OMLX_API_KEY ?? env.OPENAI_API_KEY } : {}) };
}
/** What the provider still needs before it can be called, as the code a caller reports. */
export const missingSetup = (c: EmbeddingConfig): "missing_project" | "missing_endpoint" | null =>
  c.provider === "google" ? (c.project ? null : "missing_project") : (c.baseUrl ? null : "missing_endpoint");
/** Whether embedding costs nothing and keeps the text on our own machines. */
export const isLocal = (c: EmbeddingConfig) => c.provider === "omlx";
// The Vertex id is unchanged from before there was a second provider, so vectors already held stay valid.
export const configId = (c: EmbeddingConfig) => hash(c.provider === "google"
  ? `vertex:${c.model}:${c.dimensions}:okf-sections-v1:retrieval-v1:f32le-unit`
  : `omlx:${c.model}:${c.dimensions}:okf-sections-v1:plain-v1:f32le-unit`);
/** Conservative UTF-8 byte bound on one formatted input; autoTruncate=false is the server-side guard. */
export const maxInputBytes = (c: EmbeddingConfig) => c.model === "gemini-embedding-001" ? 1900 : 7000;
export const formatInput = (c: EmbeddingConfig, text: string, kind: "document" | "query") =>
  c.model === "gemini-embedding-2" ? (kind === "document" ? `title: OKF memory | text: ${text}` : `task: search result | query: ${text}`) : text;

export class EmbeddingError extends Error {
  constructor(readonly code: string, readonly retryable = false) { super(code); }
}
export interface EmbeddingProvider {
  embed(input: string, kind: "document" | "query"): Promise<number[]>;
}
export function normalize(values: readonly number[], dim: number): number[] {
  if (values.length !== dim || values.some(v => !Number.isFinite(v))) throw new EmbeddingError("invalid_vector");
  const norm = Math.sqrt(values.reduce((s, v) => s + v * v, 0));
  if (!Number.isFinite(norm) || norm === 0) throw new EmbeddingError("invalid_vector");
  return values.map(v => v / norm);
}
/** pgvector's text representation; the SQL driver sends it as a vector literal. */
export function encode(values: readonly number[]): string {
  return `[${values.join(",")}]`;
}
/** Parse the vector literal back into numbers; the SQL driver returns the raw text. */
export function decode(text: string, dim: number): number[] {
  const body = text.trim().replace(/^\[|\]$/g, "");
  const values = body ? body.split(",").map(Number) : [];
  if (values.length !== dim || values.some(v => !Number.isFinite(v))) throw new EmbeddingError("invalid_vector");
  return normalize(values, dim);
}
type EmbedCall = (request: EmbedContentParameters) => Promise<EmbedContentResponse>;
type EmbeddingClient = { models: { embedContent: EmbedCall } };
export function googleEmbeddings(config: EmbeddingConfig, call?: EmbedCall,
  createClient: (options: GoogleGenAIOptions) => EmbeddingClient = options => new GoogleGenAI(options)): EmbeddingProvider {
  // Lazy initialization: disabled/local-only reads never request credentials.
  let client: EmbeddingClient | undefined;
  return { async embed(input, kind) {
    if (!config.enabled) throw new EmbeddingError("disabled");
    if (!config.project) throw new EmbeddingError("missing_project");
    const text = formatInput(config, input, kind);
    if (Buffer.byteLength(text) > maxInputBytes(config)) throw new EmbeddingError("input_too_large");
    try {
      const request: EmbedContentParameters = { model: config.model, contents: text,
        config: { outputDimensionality: config.dimensions, autoTruncate: false,
          ...(config.model === "gemini-embedding-001" ? { taskType: kind === "document" ? "RETRIEVAL_DOCUMENT" : "RETRIEVAL_QUERY" } : {}),
          httpOptions: { timeout: 15_000, retryOptions: { attempts: 1 } } } };
      if (!call && !client) {
        const credentials = loadGoogleCredentials();
        client = createClient({ vertexai: true, project: config.project, location: config.location,
          ...(credentials ? { googleAuthOptions: { credentials } } : {}),
          httpOptions: { apiVersion: "v1" } });
      }
      const response = await (call ? call(request) : client!.models.embedContent(request));
      const result = response.embeddings?.[0];
      if (response.embeddings?.length !== 1 || !result?.values || result.statistics?.truncated) {
        throw new EmbeddingError("invalid_or_truncated_response");
      }
      return normalize(result.values, config.dimensions);
    } catch (error) {
      if (error instanceof EmbeddingError) throw error;
      if (error instanceof GoogleCredentialsError) throw new EmbeddingError("invalid_credentials");
      const status = Number((error as { status?: number })?.status);
      // Provider errors can contain the submitted text. Never persist/message them.
      throw new EmbeddingError(Number.isFinite(status) ? `provider_${status}` : "provider_unavailable",
        !Number.isFinite(status) || status === 429 || status >= 500);
    }
  } };
}

/**
 * Embeddings from the local model server, over its OpenAI-style endpoint. The
 * width is not asked for: not every local model can shorten its vectors, so the
 * configured width has to be the model's own, and a mismatch is an invalid vector.
 */
export function omlxEmbeddings(config: EmbeddingConfig, fetcher: typeof fetch = fetch): EmbeddingProvider {
  return { async embed(input, kind) {
    if (!config.enabled) throw new EmbeddingError("disabled");
    if (!config.baseUrl) throw new EmbeddingError("missing_endpoint");
    const text = formatInput(config, input, kind);
    if (Buffer.byteLength(text) > maxInputBytes(config)) throw new EmbeddingError("input_too_large");
    let response: Response;
    try {
      response = await fetcher(`${config.baseUrl}/embeddings`, {
        method: "POST",
        headers: { "content-type": "application/json", ...(config.apiKey ? { authorization: `Bearer ${config.apiKey}` } : {}) },
        body: JSON.stringify({ model: config.model, input: text }),
        // A model that has to be loaded first is slow to answer once.
        signal: AbortSignal.timeout(60_000),
      });
    } catch { throw new EmbeddingError("provider_unavailable", true); }
    // The body of an error can repeat the submitted text. It is never read.
    if (!response.ok) throw new EmbeddingError(`provider_${response.status}`, response.status === 429 || response.status >= 500);
    let values: unknown;
    try { values = ((await response.json()) as { data?: { embedding?: unknown }[] }).data?.[0]?.embedding; }
    catch { throw new EmbeddingError("invalid_or_truncated_response"); }
    if (!Array.isArray(values)) throw new EmbeddingError("invalid_or_truncated_response");
    return normalize(values as number[], config.dimensions);
  } };
}
export const embeddingProvider = (config: EmbeddingConfig): EmbeddingProvider =>
  config.provider === "omlx" ? omlxEmbeddings(config) : googleEmbeddings(config);

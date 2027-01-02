import { z } from "zod";
import { loadPushoverConfig, type PushoverConfig } from "../pushover/config";

const optionalEnvString = z.preprocess(
  (value) => (typeof value === "string" && value.trim() === "" ? undefined : value),
  z.string().optional(),
);

const MODEL_PROVIDERS = ["omlx", "lmstudio", "openai", "openrouter"] as const;

export type ModelProviderName = (typeof MODEL_PROVIDERS)[number];

export type LogLevelName = "debug" | "info" | "warn" | "error";

export interface ModelRouteConfig {
  provider: ModelProviderName;
  model: string;
}

/** The default Live Duplex model for Gemini Live fallback. */
export const DEFAULT_LIVE_MODEL = "models/gemini-4-live";

/** Default deployed AmphionLive-1.0 MLX instance on the Mac Studio tailnet. */
export const DEFAULT_AMPHIONLIVE_WS_URL = "wss://elis-mac-studio.tailde1d78.ts.net:8443/ws/amphionlive";
export const DEFAULT_AMPHIONLIVE_MODEL = "AmphionLive-1.0-4B-MLX-4bit";
export const DEFAULT_AMPHIONLIVE_VOICE = "serena";
export const DEFAULT_AMPHIONLIVE_OUTPUT_SAMPLE_RATE = 48_000;
export const DEFAULT_HA_ALLOWED_DOMAINS = [
  "light",
  "switch",
  "scene",
  "climate",
  "media_player",
  "timer",
  "fan",
] as const;

const VOICE_PROVIDERS = ["amphionlive", "gemini"] as const;
export type VoiceProviderName = (typeof VOICE_PROVIDERS)[number];

const runtimeConfigSchema = z.object({
  PORT: z.coerce.number().int().min(1).max(65_535).default(3000),
  /**
   * Which interface to listen on. Loopback by default: this server answers
   * questions about the user's messages, contacts, calendar and screenshots,
   * and holds no authentication of its own. Use `tailscale serve` for remote
   * access, or set `HOST=0.0.0.0` for a trusted LAN.
   */
  HOST: optionalEnvString.default("127.0.0.1"),
  LLM_PROVIDER: z.enum(MODEL_PROVIDERS).default("omlx"),
  LLM_ROUTES: optionalEnvString,
  MODEL: optionalEnvString.default("google/gemma-4-26b-a4b"),
  IMAGE_MODEL: optionalEnvString,
  OMLX_BASE_URL: optionalEnvString,
  OMLX_API_KEY: optionalEnvString,
  LMSTUDIO_BASE_URL: optionalEnvString,
  LMSTUDIO_API_KEY: optionalEnvString,
  OPENAI_BASE_URL: optionalEnvString,
  OPENAI_API_KEY: optionalEnvString,
  OPENROUTER_BASE_URL: optionalEnvString.default("https://openrouter.ai/api/v1"),
  OPENROUTER_API_KEY: optionalEnvString,
  OPENROUTER_MODEL: optionalEnvString.default("google/gemma-4-31b-it"),
  MODEL_ARMOR_ENABLED: optionalEnvString.default("true"),
  MODEL_ARMOR_PROJECT_ID: optionalEnvString,
  MODEL_ARMOR_LOCATION: optionalEnvString.default("us-central1"),
  MODEL_ARMOR_TEMPLATE_ID: optionalEnvString.default("base-detector"),
  MODEL_ARMOR_API_KEY: optionalEnvString,
  MODEL_ARMOR_API_ENDPOINT: optionalEnvString,
  MODEL_ARMOR_CREDENTIALS_JSON: optionalEnvString,
  MODEL_ARMOR_CREDENTIALS_BASE64: optionalEnvString,
  PHOENIX_TRACING_ENABLED: optionalEnvString.default("true"),
  PHOENIX_COLLECTOR_ENDPOINT: optionalEnvString.default("http://localhost:6006"),
  PHOENIX_PROJECT_NAME: optionalEnvString.default("solenoid-assistant"),
  /**
   * Structured logging. The console half is always on; the VictoriaLogs half
   * is best-effort and never in the way of a request — see src/core/logging.
   */
  LOG_LEVEL: z.enum(["debug", "info", "warn", "error"]).default("info"),
  /** How the console line is written. `auto` is pretty on a TTY, JSON off it. */
  LOG_FORMAT: z.enum(["auto", "pretty", "json"]).default("auto"),
  /** The `service` field on every record. Each entrypoint sets its own default. */
  LOG_SERVICE: optionalEnvString,
  VICTORIALOGS_ENABLED: optionalEnvString.default("true"),
  VICTORIALOGS_ENDPOINT: optionalEnvString.default("http://localhost:9428"),
  VICTORIALOGS_BATCH_SIZE: z.preprocess(
    (value) => (value === "" ? undefined : value),
    z.coerce.number().int().min(1).max(10_000).default(200),
  ),
  VICTORIALOGS_FLUSH_MS: z.preprocess(
    (value) => (value === "" ? undefined : value),
    z.coerce.number().int().min(50).max(60_000).default(2_000),
  ),
  /** Records held in memory before the oldest are dropped. Bounded on purpose:
   *  a collector that is down must cost memory, not availability. */
  VICTORIALOGS_QUEUE_LIMIT: z.preprocess(
    (value) => (value === "" ? undefined : value),
    z.coerce.number().int().min(100).max(1_000_000).default(10_000),
  ),
  VICTORIALOGS_TIMEOUT_MS: z.preprocess(
    (value) => (value === "" ? undefined : value),
    z.coerce.number().int().min(100).max(60_000).default(5_000),
  ),
  TAVILY_API_KEY: optionalEnvString,
  /** Tavily's REST API base; a credential proxy can stand in for it. */
  TAVILY_BASE_URL: optionalEnvString,
  /** Retired with the MCP client. Read only so a deployment that still sets it
   *  is refused by name instead of quietly falling back to the public API. */
  TAVILY_MCP_URL: optionalEnvString,
  /** The credproxy caller token for the SimpleFin route at SIMPLEFIN_BASE_URL.
   *  Sent as a Bearer header; the real SimpleFin credentials live in the
   *  proxy's Keychain and never in this process. */
  SIMPLEFIN_TOKEN: optionalEnvString,
  /** The credproxy route in front of the org's SimpleFin server — its upstream
   *  is the bridge, and its allowlist is GET /accounts. Unset means the
   *  finance sync is off and the finance tools read an empty snapshot. */
  SIMPLEFIN_BASE_URL: optionalEnvString,
  /** Enable background polling of DB-configured ingestion pipes. */
  PIPE_POLLER_ENABLED: optionalEnvString.default("false"),
  /** The credproxy base URL for authenticated pipe routes (e.g. paid RSS, NYT API). */
  PIPE_PROXY_BASE_URL: optionalEnvString,
  /** The credproxy caller token sent as Authorization: Bearer on credproxy pipe routes. */
  PIPE_PROXY_TOKEN: optionalEnvString,
  // Gemini Live unless a deployment asks for AmphionLive. Chat voice and the
  // satellite endpoint (`/api/voice/satellite`) both follow this.
  VOICE_PROVIDER: z.preprocess(
    (value) => (value === "" ? undefined : value),
    z.enum(VOICE_PROVIDERS).default("gemini"),
  ),
  AMPHIONLIVE_WS_URL: optionalEnvString.default(DEFAULT_AMPHIONLIVE_WS_URL),
  AMPHIONLIVE_MODEL: optionalEnvString.default(DEFAULT_AMPHIONLIVE_MODEL),
  AMPHIONLIVE_VOICE: optionalEnvString.default(DEFAULT_AMPHIONLIVE_VOICE),
  AMPHIONLIVE_LANG: optionalEnvString.default("en"),
  AMPHIONLIVE_OUTPUT_SAMPLE_RATE: z.preprocess(
    (value) => (value === "" ? undefined : value),
    z.coerce.number().int().min(8_000).max(96_000).default(DEFAULT_AMPHIONLIVE_OUTPUT_SAMPLE_RATE),
  ),
  HOME_ASSISTANT_BASE_URL: optionalEnvString,
  HOME_ASSISTANT_TOKEN: optionalEnvString,
  HOME_ASSISTANT_ALLOWED_DOMAINS: optionalEnvString,
  VOICE_SATELLITE_TOKEN: optionalEnvString,
  GEMINI_API_KEY: optionalEnvString,
  /** Gemini API base URL, for a credential proxy; unset uses Google's. */
  GEMINI_BASE_URL: optionalEnvString,
  GEMINI_LIVE_MODEL: optionalEnvString.default(DEFAULT_LIVE_MODEL),
  GEMINI_LIVE_THINKING_LEVEL: z.preprocess(
    (value) => (value === "" ? undefined : value),
    z.enum(["low", "medium", "high"]).default("high"),
  ),
  GEMINI_VOICE: optionalEnvString.default("Sulafat"),
});

export interface RuntimeConfig {
  pushover: PushoverConfig;
  port: number;
  /** The interface to bind. Loopback unless HOST says otherwise. */
  host: string;
  llmProvider: ModelProviderName;
  model: string;
  imageModel: string;
  modelRoutes: [ModelRouteConfig, ...ModelRouteConfig[]];
  omlx: {
    baseUrl: string;
    apiKey?: string;
  };
  lmstudio: {
    baseUrl: string;
    apiKey?: string;
  };
  openai: {
    baseUrl?: string;
    apiKey?: string;
  };
  openrouter: {
    baseUrl: string;
    apiKey?: string;
    model: string;
  };
  modelArmor: {
    enabled: boolean;
    projectId?: string;
    location: string;
    templateId: string;
    apiKey?: string;
    apiEndpoint?: string;
    credentialsJson?: string;
    credentialsBase64?: string;
  };
  phoenix: {
    enabled: boolean;
    collectorEndpoint: string;
    projectName: string;
  };
  logging: {
    level: LogLevelName;
    format: "auto" | "pretty" | "json";
    /** Undefined until an entrypoint names itself; LOG_SERVICE overrides both. */
    service?: string;
    victoriaLogs: {
      enabled: boolean;
      /** Base URL. The ingest path is appended by the sink. */
      endpoint: string;
      batchSize: number;
      flushMs: number;
      queueLimit: number;
      timeoutMs: number;
    };
  };
  tavily: {
    /** A Tavily API key, or the caller token of the proxy at `baseUrl`. Sent
     *  as a Bearer header, never in a URL. */
    apiKey?: string;
    baseUrl: string;
    /** TAVILY_MCP_URL is set and TAVILY_BASE_URL is not: see ../tools/tavily.ts. */
    retiredMcpUrl: boolean;
  };
  simplefin: {
    /** The credproxy caller token for the route at `baseUrl`. Sent as a Bearer
     *  header, never in a URL. */
    token?: string;
    /** Unset until configured: SimpleFin has no public default endpoint, so
     *  the route must be named rather than guessed. */
    baseUrl?: string;
  };
  pipes: {
    /** Whether the background worker polls due `ingestion_pipes`. */
    pollerEnabled: boolean;
    /** Optional credproxy route prefix for authenticated pipe configs (`authMode: "credproxy"`). */
    proxyBaseUrl?: string;
    /** Caller token sent as Authorization: Bearer to `proxyBaseUrl`. */
    proxyToken?: string;
  };
  voiceProvider: VoiceProviderName;
  amphionlive: {
    wsUrl: string;
    model: string;
    voice: string;
    lang: string;
    outputSampleRate: number;
  };
  homeAssistant: {
    baseUrl?: string;
    token?: string;
    allowedDomains: string[];
  };
  voiceSatellite: {
    token?: string;
  };
  gemini: {
    apiKey?: string;
    baseUrl?: string;
    liveModel: string;
    thinkingLevel: "low" | "medium" | "high";
    voice: string;
  };
}

const modelRouteInputSchema = z.object({
  provider: z.enum(MODEL_PROVIDERS),
  model: z.string().trim().min(1),
});

function parseModelRoutes(raw: string): [ModelRouteConfig, ...ModelRouteConfig[]] {
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch (error) {
    throw new Error(
      `LLM_ROUTES must be valid JSON: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const routes = z.array(modelRouteInputSchema).min(1).parse(json);
  return routes.map((route) => ({
    provider: route.provider,
    model: route.model,
  })) as [ModelRouteConfig, ...ModelRouteConfig[]];
}

export function loadRuntimeConfig(
  env: Record<string, string | undefined> = process.env,
): RuntimeConfig {
  const parsed = runtimeConfigSchema.parse(env);
  const primaryDefault: ModelRouteConfig = {
    provider: parsed.LLM_PROVIDER,
    model: parsed.MODEL,
  };
  const modelRoutes: [ModelRouteConfig, ...ModelRouteConfig[]] = parsed.LLM_ROUTES
    ? parseModelRoutes(parsed.LLM_ROUTES)
    : [
        primaryDefault,
        ...(parsed.OPENROUTER_API_KEY && parsed.LLM_PROVIDER !== "openrouter"
          ? [
              {
                provider: "openrouter" as const,
                model: parsed.OPENROUTER_MODEL,
              },
            ]
          : []),
      ];
  const primaryRoute = modelRoutes[0]!;
  const omlxApiKey = parsed.OMLX_API_KEY ?? parsed.OPENAI_API_KEY;
  const lmstudioApiKey = parsed.LMSTUDIO_API_KEY ?? parsed.OPENAI_API_KEY;
  return {
    pushover: loadPushoverConfig(env),
    port: parsed.PORT,
    host: parsed.HOST,
    llmProvider: primaryRoute.provider,
    model: primaryRoute.model,
    imageModel: parsed.IMAGE_MODEL ?? primaryRoute.model,
    modelRoutes,
    omlx: {
      baseUrl: parsed.OMLX_BASE_URL ?? parsed.OPENAI_BASE_URL ?? "http://localhost:8000/v1",
      ...(omlxApiKey ? { apiKey: omlxApiKey } : {}),
    },
    lmstudio: {
      baseUrl: parsed.LMSTUDIO_BASE_URL ?? parsed.OPENAI_BASE_URL ?? "http://localhost:1234/v1",
      ...(lmstudioApiKey ? { apiKey: lmstudioApiKey } : {}),
    },
    openai: {
      ...(parsed.OPENAI_BASE_URL ? { baseUrl: parsed.OPENAI_BASE_URL } : {}),
      ...(parsed.OPENAI_API_KEY ? { apiKey: parsed.OPENAI_API_KEY } : {}),
    },
    openrouter: {
      baseUrl: parsed.OPENROUTER_BASE_URL,
      ...(parsed.OPENROUTER_API_KEY ? { apiKey: parsed.OPENROUTER_API_KEY } : {}),
      model: parsed.OPENROUTER_MODEL,
    },
    modelArmor: {
      enabled: parsed.MODEL_ARMOR_ENABLED !== "false",
      projectId:
        parsed.MODEL_ARMOR_PROJECT_ID ??
        process.env.GOOGLE_CLOUD_PROJECT ??
        process.env.GCP_PROJECT,
      location: parsed.MODEL_ARMOR_LOCATION,
      templateId: parsed.MODEL_ARMOR_TEMPLATE_ID,
      ...(parsed.MODEL_ARMOR_API_KEY ? { apiKey: parsed.MODEL_ARMOR_API_KEY } : {}),
      ...(parsed.MODEL_ARMOR_API_ENDPOINT ? { apiEndpoint: parsed.MODEL_ARMOR_API_ENDPOINT } : {}),
      ...(parsed.MODEL_ARMOR_CREDENTIALS_JSON
        ? { credentialsJson: parsed.MODEL_ARMOR_CREDENTIALS_JSON }
        : {}),
      ...(parsed.MODEL_ARMOR_CREDENTIALS_BASE64
        ? { credentialsBase64: parsed.MODEL_ARMOR_CREDENTIALS_BASE64 }
        : {}),
    },
    phoenix: {
      enabled: parsed.PHOENIX_TRACING_ENABLED !== "false",
      collectorEndpoint: parsed.PHOENIX_COLLECTOR_ENDPOINT,
      projectName: parsed.PHOENIX_PROJECT_NAME,
    },
    logging: {
      level: parsed.LOG_LEVEL,
      format: parsed.LOG_FORMAT,
      ...(parsed.LOG_SERVICE ? { service: parsed.LOG_SERVICE } : {}),
      victoriaLogs: {
        enabled: parsed.VICTORIALOGS_ENABLED !== "false",
        endpoint: parsed.VICTORIALOGS_ENDPOINT.replace(/\/+$/, ""),
        batchSize: parsed.VICTORIALOGS_BATCH_SIZE,
        flushMs: parsed.VICTORIALOGS_FLUSH_MS,
        queueLimit: parsed.VICTORIALOGS_QUEUE_LIMIT,
        timeoutMs: parsed.VICTORIALOGS_TIMEOUT_MS,
      },
    },
    tavily: {
      ...(parsed.TAVILY_API_KEY ? { apiKey: parsed.TAVILY_API_KEY } : {}),
      baseUrl: (parsed.TAVILY_BASE_URL ?? "https://api.tavily.com").replace(/\/+$/, ""),
      retiredMcpUrl: !!parsed.TAVILY_MCP_URL && !parsed.TAVILY_BASE_URL,
    },
    simplefin: {
      ...(parsed.SIMPLEFIN_TOKEN ? { token: parsed.SIMPLEFIN_TOKEN } : {}),
      ...(parsed.SIMPLEFIN_BASE_URL ? { baseUrl: parsed.SIMPLEFIN_BASE_URL.replace(/\/+$/, "") } : {}),
    },
    pipes: {
      pollerEnabled: parsed.PIPE_POLLER_ENABLED === "true",
      ...(parsed.PIPE_PROXY_BASE_URL
        ? { proxyBaseUrl: parsed.PIPE_PROXY_BASE_URL.replace(/\/+$/, "") }
        : {}),
      ...(parsed.PIPE_PROXY_TOKEN ? { proxyToken: parsed.PIPE_PROXY_TOKEN } : {}),
    },
    voiceProvider: parsed.VOICE_PROVIDER,
    amphionlive: {
      wsUrl: parsed.AMPHIONLIVE_WS_URL,
      model: parsed.AMPHIONLIVE_MODEL,
      voice: parsed.AMPHIONLIVE_VOICE,
      lang: parsed.AMPHIONLIVE_LANG,
      outputSampleRate: parsed.AMPHIONLIVE_OUTPUT_SAMPLE_RATE,
    },
    homeAssistant: {
      ...(parsed.HOME_ASSISTANT_BASE_URL
        ? { baseUrl: parsed.HOME_ASSISTANT_BASE_URL.replace(/\/+$/, "") }
        : {}),
      ...(parsed.HOME_ASSISTANT_TOKEN ? { token: parsed.HOME_ASSISTANT_TOKEN } : {}),
      allowedDomains: parsed.HOME_ASSISTANT_ALLOWED_DOMAINS
        ? parsed.HOME_ASSISTANT_ALLOWED_DOMAINS.split(",")
            .map((d) => d.trim().toLowerCase())
            .filter(Boolean)
        : [...DEFAULT_HA_ALLOWED_DOMAINS],
    },
    voiceSatellite: {
      ...(parsed.VOICE_SATELLITE_TOKEN ? { token: parsed.VOICE_SATELLITE_TOKEN } : {}),
    },
    gemini: {
      ...(parsed.GEMINI_API_KEY || process.env.GEMINI_API_KEY
        ? { apiKey: parsed.GEMINI_API_KEY ?? process.env.GEMINI_API_KEY }
        : {}),
      ...(parsed.GEMINI_BASE_URL ? { baseUrl: parsed.GEMINI_BASE_URL } : {}),
      liveModel: parsed.GEMINI_LIVE_MODEL,
      thinkingLevel: parsed.GEMINI_LIVE_THINKING_LEVEL,
      voice: parsed.GEMINI_VOICE,
    },
  };
}

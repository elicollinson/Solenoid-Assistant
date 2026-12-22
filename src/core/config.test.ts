import { describe, expect, test } from "bun:test";
import { loadRuntimeConfig } from "./config";

describe("where it listens", () => {
  // Worth its own test because the cost of getting it wrong is silent. This
  // server reads messages, contacts, calendar and screenshots and authenticates
  // nobody; bound to every interface it offers all of that to whatever network
  // the laptop is on, and nothing about the running app looks any different.
  test("is this machine only, unless something says otherwise", () => {
    expect(loadRuntimeConfig({}).host).toBe("127.0.0.1");
  });

  test("and HOST is how you say otherwise, deliberately", () => {
    expect(loadRuntimeConfig({ HOST: "0.0.0.0" }).host).toBe("0.0.0.0");
  });

  test("an empty HOST is not a way to say 0.0.0.0 by accident", () => {
    // A commented-out line in .env leaves the variable set and empty. That has
    // to read as "unset" rather than as "bind everything".
    expect(loadRuntimeConfig({ HOST: "" }).host).toBe("127.0.0.1");
  });
});

describe("loadRuntimeConfig", () => {
  test("defaults voice provider to Gemini Live; AmphionLive on the Mac Studio tailnet is opt-in", () => {
    const config = loadRuntimeConfig({});
    expect(config.voiceProvider).toBe("gemini");
    expect(config.amphionlive).toEqual({
      wsUrl: "wss://elis-mac-studio.tailde1d78.ts.net:8443/ws/amphionlive",
      model: "AmphionLive-1.0-4B-MLX-4bit",
      voice: "serena",
      lang: "en",
      outputSampleRate: 48_000,
    });
    expect(loadRuntimeConfig({ VOICE_PROVIDER: "amphionlive" }).voiceProvider).toBe("amphionlive");
    expect(loadRuntimeConfig({ VOICE_PROVIDER: "" }).voiceProvider).toBe("gemini");
    expect(() => loadRuntimeConfig({ VOICE_PROVIDER: "unknown" })).toThrow();
    expect(loadRuntimeConfig({ AMPHIONLIVE_VOICE: "ryan", AMPHIONLIVE_OUTPUT_SAMPLE_RATE: "24000" }).amphionlive).toMatchObject({
      voice: "ryan",
      outputSampleRate: 24_000,
    });
  });

  test("defaults voice to Extended Thinking high and validates thinking levels", () => {
    expect(loadRuntimeConfig({}).gemini.liveModel).toBe("models/gemini-4-live");
    expect(loadRuntimeConfig({}).gemini.thinkingLevel).toBe("high");
    expect(loadRuntimeConfig({ GEMINI_LIVE_THINKING_LEVEL: "" }).gemini.thinkingLevel).toBe("high");
    for (const level of ["low", "medium", "high"] as const) {
      expect(loadRuntimeConfig({ GEMINI_LIVE_THINKING_LEVEL: level }).gemini.thinkingLevel).toBe(level);
    }
    expect(() => loadRuntimeConfig({ GEMINI_LIVE_THINKING_LEVEL: "minimal" })).toThrow();
  });

  test("applies one set of runtime defaults", () => {
    const config = loadRuntimeConfig({});
    expect(config.port).toBe(3000);
    expect(config.llmProvider).toBe("omlx");
    expect(config.model).toBe("NemoChonk-Nano-95B-A7B-Preview-oQ4e-mtp");
    expect(config.imageModel).toBe("NemoChonk-Nano-95B-A7B-Preview-oQ4e-mtp");
    expect(config.omlx.baseUrl).toBe("http://localhost:8000/v1");
    expect(config.openrouter.baseUrl).toBe("https://openrouter.ai/api/v1");
    expect(config.openrouter.model).toBe("google/gemma-4-31b-it");
    expect(config.openrouter.apiKey).toBeUndefined();
    expect(config.modelArmor).toEqual({
      enabled: true,
      projectId: undefined,
      location: "us-central1",
      templateId: "base-detector",
    });
    expect(config.modelRoutes).toEqual([{
      provider: "omlx",
      model: "NemoChonk-Nano-95B-A7B-Preview-oQ4e-mtp",
    }]);
  });

  test("normalizes blank optional values and validates the port", () => {
    expect(loadRuntimeConfig({ OMLX_API_KEY: "" }).omlx.apiKey).toBeUndefined();
    expect(loadRuntimeConfig({ OPENAI_API_KEY: "" }).openai.apiKey).toBeUndefined();
    expect(loadRuntimeConfig({ OPENROUTER_API_KEY: "" }).openrouter.apiKey)
      .toBeUndefined();
    expect(() => loadRuntimeConfig({ PORT: "70000" })).toThrow();
    expect(() => loadRuntimeConfig({ LLM_PROVIDER: "unknown" })).toThrow();

    const maConfig = loadRuntimeConfig({
      MODEL_ARMOR_ENABLED: "false",
      MODEL_ARMOR_PROJECT_ID: "my-gcp-proj",
      MODEL_ARMOR_LOCATION: "europe-west1",
      MODEL_ARMOR_TEMPLATE_ID: "custom-template",
      MODEL_ARMOR_API_KEY: "my-api-key",
      MODEL_ARMOR_API_ENDPOINT: "https://custom.endpoint",
    });
    expect(maConfig.modelArmor).toEqual({
      enabled: false,
      projectId: "my-gcp-proj",
      location: "europe-west1",
      templateId: "custom-template",
      apiKey: "my-api-key",
      apiEndpoint: "https://custom.endpoint",
    });
  });

  test("loads an ordered, non-empty model route chain", () => {
    const config = loadRuntimeConfig({
      LLM_ROUTES: JSON.stringify([
        { provider: "openai", model: "qwen/qwen3.5-9b" },
        { provider: "openrouter", model: "google/gemma-4-31b-it:free" },
      ]),
      OPENROUTER_API_KEY: "openrouter-key",
    });
    expect(config.openrouter.apiKey).toBe("openrouter-key");
    expect(config.llmProvider).toBe("openai");
    expect(config.model).toBe("qwen/qwen3.5-9b");
    expect(config.modelRoutes.map(({ provider, model }) => ({ provider, model })))
      .toEqual([
        { provider: "openai", model: "qwen/qwen3.5-9b" },
        { provider: "openrouter", model: "google/gemma-4-31b-it:free" },
      ]);
    expect(() => loadRuntimeConfig({ LLM_ROUTES: "[]" })).toThrow();
    expect(() => loadRuntimeConfig({ LLM_ROUTES: "not-json" })).toThrow(
      /valid JSON/,
    );
  });

  test("loads an OpenAI-compatible endpoint", () => {
    const config = loadRuntimeConfig({
      LLM_PROVIDER: "openai",
      OPENAI_BASE_URL: "http://192.168.0.187:1234/v1",
      OPENAI_API_KEY: "lm-studio",
      MODEL: "qwen/qwen3.5-9b",
    });
    expect(config.llmProvider).toBe("openai");
    expect(config.openai.baseUrl).toBe("http://192.168.0.187:1234/v1");
    expect(config.openai.apiKey).toBe("lm-studio");
    expect(config.model).toBe("qwen/qwen3.5-9b");
    expect(config.imageModel).toBe("qwen/qwen3.5-9b");
  });
});

describe("credential proxy base URLs", () => {
  test("Tavily and Gemini keep their defaults unless overridden", () => {
    expect(loadRuntimeConfig({}).tavily).toEqual({ baseUrl: "https://api.tavily.com", retiredMcpUrl: false });
    expect(loadRuntimeConfig({}).gemini.baseUrl).toBeUndefined();
    const config = loadRuntimeConfig({ TAVILY_BASE_URL: "http://proxy.test:8787/tavily/", GEMINI_BASE_URL: "http://proxy.test:8787/gemini" });
    expect(config.tavily.baseUrl).toBe("http://proxy.test:8787/tavily");
    expect(config.gemini.baseUrl).toBe("http://proxy.test:8787/gemini");
  });

  test("the retired TAVILY_MCP_URL is flagged unless TAVILY_BASE_URL replaces it", () => {
    expect(loadRuntimeConfig({ TAVILY_MCP_URL: "http://proxy.test:8787/tavily" }).tavily.retiredMcpUrl).toBe(true);
    expect(loadRuntimeConfig({ TAVILY_MCP_URL: "http://proxy.test:8787/tavily", TAVILY_BASE_URL: "http://proxy.test:8787/tavily" }).tavily.retiredMcpUrl).toBe(false);
  });

  test("SimpleFin has no default: both the route and the caller token are named or unset", () => {
    expect(loadRuntimeConfig({}).simplefin).toEqual({});
    expect(loadRuntimeConfig({ SIMPLEFIN_TOKEN: "t" }).simplefin).toEqual({ token: "t" });
    const config = loadRuntimeConfig({ SIMPLEFIN_TOKEN: "t", SIMPLEFIN_BASE_URL: "http://proxy.test:8787/simplefin/" });
    expect(config.simplefin).toEqual({ token: "t", baseUrl: "http://proxy.test:8787/simplefin" });
  });
});

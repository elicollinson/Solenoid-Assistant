import type { AmphionSessionTool } from "./amphionLive";

export interface HomeAssistantVoiceConfig {
  baseUrl?: string;
  token?: string;
  allowedDomains: string[];
}

export interface HomeAssistantFetchOptions {
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

const ENTITY_ID_RE = /^[a-z0-9_]+\.[a-z0-9_]+$/;
const MAX_STATE_LIST = 40;

function extractDomain(entityId: string): string | null {
  const trimmed = entityId.trim().toLowerCase();
  if (!ENTITY_ID_RE.test(trimmed)) return null;
  return trimmed.split(".", 1)[0] ?? null;
}

function assertAllowedDomain(entityId: string, allowed: ReadonlySet<string>): { entityId: string; domain: string } {
  const normalized = entityId.trim().toLowerCase();
  const domain = extractDomain(normalized);
  if (!domain) {
    throw new Error(`Invalid entity_id "${entityId}" (expected format "domain.object_id").`);
  }
  if (!allowed.has(domain)) {
    throw new Error(
      `Domain "${domain}" is not allowed from voice satellite tools (allowed: ${[...allowed].join(", ")}).`,
    );
  }
  return { entityId: normalized, domain };
}

/**
 * Builds the compact Home Assistant `session_tools` exposed directly on the
 * AmphionLive 4B frontend for `/api/voice/satellite` (lights, switches, scenes,
 * climate, media players, timers, and state lookups). All other requests fall
 * through to AmphionLive's built-in `delegate` tool -> Inkling.
 */
export function buildHomeAssistantVoiceTools(
  config: HomeAssistantVoiceConfig,
  options?: HomeAssistantFetchOptions,
): AmphionSessionTool[] {
  if (!config.baseUrl) return [];

  const baseUrl = config.baseUrl.replace(/\/+$/, "");
  const allowed = new Set(config.allowedDomains.map((d) => d.trim().toLowerCase()).filter(Boolean));
  const fetchImpl = options?.fetchImpl ?? fetch;
  const timeoutMs = options?.timeoutMs ?? 8_000;

  const haRequest = async (method: "GET" | "POST", path: string, body?: Record<string, unknown>): Promise<unknown> => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const headers: Record<string, string> = { "Content-Type": "application/json" };
      if (config.token) headers.Authorization = `Bearer ${config.token}`;
      const res = await fetchImpl(`${baseUrl}${path}`, {
        method,
        headers,
        ...(body ? { body: JSON.stringify(body) } : {}),
        signal: controller.signal,
      });
      if (!res.ok) {
        const detail = await res.text().catch(() => "");
        throw new Error(`Home Assistant HTTP ${res.status}${detail ? `: ${detail.slice(0, 200)}` : ""}`);
      }
      const text = await res.text();
      if (!text) return { ok: true };
      try {
        return JSON.parse(text);
      } catch {
        return { output: text };
      }
    } finally {
      clearTimeout(timer);
    }
  };

  const allowedList = [...allowed].join(", ");

  return [
    {
      name: "ha_control_device",
      description: `Turn on, turn off, toggle, or adjust a Home Assistant device (${allowedList}).`,
      parameters: {
        type: "object",
        properties: {
          entity_id: { type: "string", description: "Entity ID such as light.office or scene.movie_time" },
          action: { type: "string", enum: ["turn_on", "turn_off", "toggle"] },
          brightness_pct: { type: "number", description: "Optional light brightness percentage (0-100)" },
          temperature: { type: "number", description: "Optional target temperature for climate entities" },
        },
        required: ["entity_id", "action"],
      },
      execute: async (args) => {
        const rawId = typeof args.entity_id === "string" ? args.entity_id : "";
        const action = typeof args.action === "string" ? args.action : "";
        if (!["turn_on", "turn_off", "toggle"].includes(action)) {
          throw new Error(`Unsupported action "${action}".`);
        }
        const { entityId, domain } = assertAllowedDomain(rawId, allowed);
        if (domain === "climate" && typeof args.temperature === "number") {
          await haRequest("POST", "/api/services/climate/set_temperature", {
            entity_id: entityId,
            temperature: args.temperature,
          });
          return { entity_id: entityId, action: "set_temperature", temperature: args.temperature };
        }
        const payload: Record<string, unknown> = { entity_id: entityId };
        if (domain === "light" && action === "turn_on" && typeof args.brightness_pct === "number") {
          payload.brightness_pct = Math.max(0, Math.min(100, Math.round(args.brightness_pct)));
        }
        await haRequest("POST", `/api/services/${domain}/${action}`, payload);
        return { entity_id: entityId, action, ...(payload.brightness_pct !== undefined ? { brightness_pct: payload.brightness_pct } : {}) };
      },
    },
    {
      name: "ha_get_state",
      description: `Read the current state of a Home Assistant entity or list entities in a domain (${allowedList}).`,
      parameters: {
        type: "object",
        properties: {
          entity_id: { type: "string", description: "Optional specific entity_id to read" },
          domain: { type: "string", description: "Optional domain filter (e.g. light, climate, timer)" },
        },
      },
      execute: async (args) => {
        if (typeof args.entity_id === "string" && args.entity_id.trim()) {
          const { entityId } = assertAllowedDomain(args.entity_id, allowed);
          const raw = (await haRequest("GET", `/api/states/${encodeURIComponent(entityId)}`)) as {
            entity_id?: string;
            state?: string;
            attributes?: { friendly_name?: string };
          };
          return {
            entity_id: raw.entity_id ?? entityId,
            state: raw.state ?? "unknown",
            name: raw.attributes?.friendly_name ?? entityId,
          };
        }

        const domainFilter = typeof args.domain === "string" ? args.domain.trim().toLowerCase() : "";
        if (domainFilter && !allowed.has(domainFilter)) {
          throw new Error(`Domain "${domainFilter}" is not allowed (allowed: ${allowedList}).`);
        }
        const all = (await haRequest("GET", "/api/states")) as Array<{
          entity_id?: string;
          state?: string;
          attributes?: { friendly_name?: string };
        }>;
        const filtered = (Array.isArray(all) ? all : [])
          .filter((item) => {
            if (!item.entity_id) return false;
            const d = extractDomain(item.entity_id);
            if (!d || !allowed.has(d)) return false;
            return domainFilter ? d === domainFilter : true;
          })
          .slice(0, MAX_STATE_LIST)
          .map((item) => ({
            entity_id: item.entity_id,
            state: item.state,
            name: item.attributes?.friendly_name ?? item.entity_id,
          }));
        return { count: filtered.length, entities: filtered };
      },
    },
    {
      name: "ha_set_timer",
      description: "Start, pause, cancel, or finish a Home Assistant timer entity.",
      parameters: {
        type: "object",
        properties: {
          entity_id: { type: "string", description: "Timer entity ID (e.g. timer.kitchen)" },
          action: { type: "string", enum: ["start", "pause", "cancel", "finish"] },
          duration: { type: "string", description: "Optional HH:MM:SS duration when action is start" },
        },
        required: ["entity_id", "action"],
      },
      execute: async (args) => {
        const rawId = typeof args.entity_id === "string" ? args.entity_id : "";
        const action = typeof args.action === "string" ? args.action : "";
        if (!["start", "pause", "cancel", "finish"].includes(action)) {
          throw new Error(`Unsupported timer action "${action}".`);
        }
        const { entityId, domain } = assertAllowedDomain(rawId, allowed);
        if (domain !== "timer") {
          throw new Error(`Expected a timer.* entity, got "${entityId}".`);
        }
        const payload: Record<string, unknown> = { entity_id: entityId };
        if (action === "start" && typeof args.duration === "string" && args.duration.trim()) {
          payload.duration = args.duration.trim();
        }
        await haRequest("POST", `/api/services/timer/${action}`, payload);
        return { entity_id: entityId, action, ...(payload.duration ? { duration: payload.duration } : {}) };
      },
    },
    {
      name: "ha_media_control",
      description: "Control playback or volume on a Home Assistant media_player entity.",
      parameters: {
        type: "object",
        properties: {
          entity_id: { type: "string", description: "Media player entity ID (e.g. media_player.living_room)" },
          action: { type: "string", enum: ["play", "pause", "stop", "next", "previous", "volume_set"] },
          volume_level: { type: "number", description: "Volume level 0.0 to 1.0 when action is volume_set" },
        },
        required: ["entity_id", "action"],
      },
      execute: async (args) => {
        const rawId = typeof args.entity_id === "string" ? args.entity_id : "";
        const action = typeof args.action === "string" ? args.action : "";
        const { entityId, domain } = assertAllowedDomain(rawId, allowed);
        if (domain !== "media_player") {
          throw new Error(`Expected a media_player.* entity, got "${entityId}".`);
        }
        const serviceMap: Record<string, string> = {
          play: "media_play",
          pause: "media_pause",
          stop: "media_stop",
          next: "media_next_track",
          previous: "media_previous_track",
          volume_set: "volume_set",
        };
        const service = serviceMap[action];
        if (!service) throw new Error(`Unsupported media action "${action}".`);
        const payload: Record<string, unknown> = { entity_id: entityId };
        if (action === "volume_set") {
          if (typeof args.volume_level !== "number") {
            throw new Error("volume_set requires a numeric volume_level between 0 and 1.");
          }
          payload.volume_level = Math.max(0, Math.min(1, args.volume_level));
        }
        await haRequest("POST", `/api/services/media_player/${service}`, payload);
        return { entity_id: entityId, action, ...(payload.volume_level !== undefined ? { volume_level: payload.volume_level } : {}) };
      },
    },
  ];
}

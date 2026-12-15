import { describe, expect, test } from "bun:test";
import { buildHomeAssistantVoiceTools } from "./homeAssistantVoiceTools";

describe("buildHomeAssistantVoiceTools", () => {
  test("returns empty list when baseUrl is unset", () => {
    expect(buildHomeAssistantVoiceTools({ allowedDomains: ["light"] })).toEqual([]);
  });

  test("controls allowlisted devices and blocks sensitive domains like lock", async () => {
    const calls: Array<{ url: string; method: string; body?: string; auth?: string }> = [];
    const fakeFetch = (async (url: string | URL | Request, init?: RequestInit) => {
      const headers = (init?.headers ?? {}) as Record<string, string>;
      calls.push({
        url: String(url),
        method: init?.method ?? "GET",
        ...(typeof init?.body === "string" ? { body: init.body } : {}),
        ...(headers.Authorization ? { auth: headers.Authorization } : {}),
      });
      return new Response(JSON.stringify([{ entity_id: "light.office", state: "on" }]), { status: 200 });
    }) as unknown as typeof fetch;

    const tools = buildHomeAssistantVoiceTools(
      {
        baseUrl: "http://ha.local:8123/",
        token: "ha-secret",
        allowedDomains: ["light", "timer", "media_player"],
      },
      { fetchImpl: fakeFetch },
    );
    expect(tools.map((t) => t.name)).toEqual([
      "ha_control_device",
      "ha_get_state",
      "ha_set_timer",
      "ha_media_control",
    ]);

    const control = tools.find((t) => t.name === "ha_control_device")!;
    const okRes = await control.execute({ entity_id: "light.office", action: "turn_on", brightness_pct: 80 });
    expect(okRes).toEqual({ entity_id: "light.office", action: "turn_on", brightness_pct: 80 });
    expect(calls[0]).toEqual({
      url: "http://ha.local:8123/api/services/light/turn_on",
      method: "POST",
      body: JSON.stringify({ entity_id: "light.office", brightness_pct: 80 }),
      auth: "Bearer ha-secret",
    });

    // Lock domain must be refused before any network request is made
    await expect(control.execute({ entity_id: "lock.front_door", action: "turn_off" })).rejects.toThrow(
      /not allowed/,
    );
    expect(calls).toHaveLength(1);

    // Timer start
    const timer = tools.find((t) => t.name === "ha_set_timer")!;
    await timer.execute({ entity_id: "timer.kitchen", action: "start", duration: "00:10:00" });
    expect(calls[1]).toEqual({
      url: "http://ha.local:8123/api/services/timer/start",
      method: "POST",
      body: JSON.stringify({ entity_id: "timer.kitchen", duration: "00:10:00" }),
      auth: "Bearer ha-secret",
    });
  });

  test("filters ha_get_state results to allowlisted domains only", async () => {
    const fakeFetch = (async () =>
      new Response(
        JSON.stringify([
          { entity_id: "light.office", state: "on", attributes: { friendly_name: "Office Light" } },
          { entity_id: "lock.front_door", state: "locked", attributes: { friendly_name: "Front Door" } },
          { entity_id: "timer.kitchen", state: "idle", attributes: { friendly_name: "Kitchen Timer" } },
        ]),
        { status: 200 },
      )) as unknown as typeof fetch;

    const tools = buildHomeAssistantVoiceTools(
      { baseUrl: "http://ha.local:8123", allowedDomains: ["light", "timer"] },
      { fetchImpl: fakeFetch },
    );
    const getState = tools.find((t) => t.name === "ha_get_state")!;
    const res = (await getState.execute({})) as { count: number; entities: Array<{ entity_id: string }> };
    expect(res.count).toBe(2);
    expect(res.entities.map((e) => e.entity_id)).toEqual(["light.office", "timer.kitchen"]);
  });
});

// /api/pi/* is a pass-through, so what is tested is the passing: the token is
// added here and never asked of the browser, the daemon's answer comes back as
// it was given, and a deployment without a pi host says so instead of failing.
import { describe, expect, test } from "bun:test";
import { createPiRoutes } from "./pi";

const CONFIG = { url: "http://pi-host:8505", token: "t".repeat(40) };

describe("/api/pi", () => {
  test("without a pi host it is off, not broken", async () => {
    const routes = createPiRoutes(() => null);
    const status = await routes.handle(new Request("http://localhost/api/pi/status"));
    expect(await status.json()).toMatchObject({ configured: false, reachable: false });
    const read = await routes.handle(new Request("http://localhost/api/pi/projects"));
    expect(read.status).toBe(503);
  });

  test("forwards the request with the token, and the answer as it came", async () => {
    const seen: { url: string; auth: string | null; method: string; body: string }[] = [];
    const routes = createPiRoutes(
      () => CONFIG,
      async (url, init) => {
        const headers = new Headers(init?.headers);
        seen.push({
          url,
          auth: headers.get("authorization"),
          method: init?.method ?? "GET",
          body: init?.body ? new TextDecoder().decode(init.body as ArrayBuffer) : "",
        });
        return Response.json({ error: "No project with id p9" }, { status: 404 });
      },
    );
    const response = await routes.handle(
      new Request("http://localhost/api/pi/projects/p9/sessions?x=1", {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer from-the-browser" },
        body: JSON.stringify({ message: "hi" }),
      }),
    );
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: "No project with id p9" });
    expect(seen).toEqual([
      {
        url: "http://pi-host:8505/projects/p9/sessions?x=1",
        auth: `Bearer ${CONFIG.token}`,
        method: "POST",
        body: '{"message":"hi"}',
      },
    ]);
  });

  test("a daemon that is down is a 502 with a sentence, and status says unreachable", async () => {
    const down = async () => {
      throw new TypeError("fetch failed");
    };
    const routes = createPiRoutes(() => CONFIG, down);
    const read = await routes.handle(new Request("http://localhost/api/pi/projects"));
    expect(read.status).toBe(502);
    expect(((await read.json()) as { error: string }).error).toContain("not answering");
    const status = await routes.handle(new Request("http://localhost/api/pi/status"));
    expect(await status.json()).toMatchObject({ configured: true, reachable: false });
  });
});

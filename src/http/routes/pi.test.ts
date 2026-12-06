// /api/pi/* is a pass-through, so what is tested is the passing: the token is
// added here and never asked of the browser, the daemon's answer comes back as
// it was given, and a deployment without a pi host says so instead of failing.
import { describe, expect, test } from "bun:test";
import { Elysia } from "elysia";
import { tmpdir } from "node:os";
import { createPiRoutes } from "./pi";
import { createWebRoutes } from "./web";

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

  // In production the built web app is mounted last with a `GET /*`. That
  // route once answered every pi read with "No route", because the
  // pass-through was an any-method route and those are matched second.
  test("reads reach the daemon with the web app mounted behind them", async () => {
    const seen: string[] = [];
    const app = new Elysia()
      .use(
        createPiRoutes(
          () => CONFIG,
          async (url, init) => {
            seen.push(`${init?.method ?? "GET"} ${url}`);
            return Response.json({ projects: [] });
          },
        ),
      )
      .use(createWebRoutes(tmpdir()));
    for (const [method, path] of [["GET", "/api/pi/projects"], ["GET", "/api/pi/sessions/s1/stream"], ["POST", "/api/pi/sessions/s1/abort"], ["DELETE", "/api/pi/projects/p1"]] as const) {
      const response = await app.handle(new Request(`http://localhost${path}`, { method }));
      expect(response.status).toBe(200);
    }
    expect(seen).toEqual([
      "GET http://pi-host:8505/projects",
      "GET http://pi-host:8505/sessions/s1/stream",
      "POST http://pi-host:8505/sessions/s1/abort",
      "DELETE http://pi-host:8505/projects/p1",
    ]);
  });
});

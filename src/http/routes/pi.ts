// The Code surface's routes: /api/pi/* is the pi host daemon, passed through.
//
// The server adds two things and no logic. It holds the daemon's token, so the
// browser never does; and it is the one origin the browser already talks to,
// so the daemon can stay on the host's loopback with nothing else able to
// reach it. Projects, sessions, the transcript and the live stream are all the
// daemon's own answers (src/pi/hostApp.ts), in the shapes of src/shared/pi.ts.
//
// Like the rest of the UI's API there is no login here: reaching this server
// at all is the permission. That matters more for these routes than most —
// they start a coding agent on the Mac — and is why the server binds to
// loopback and is published only to the tailnet.
import { Elysia } from "elysia";
import { PiHostUnavailable, piHostFetch, piStatus, type Fetcher, type PiHostConfig, piHostConfig } from "../../pi/client";

/** Response headers worth carrying back; everything else is hop-by-hop noise. */
const PASSED_HEADERS = ["content-type", "cache-control", "x-accel-buffering"];

export function createPiRoutes(
  resolveConfig: () => PiHostConfig | null = piHostConfig,
  fetcher: Fetcher = fetch,
) {
  const app = new Elysia({ name: "routes.pi" }).get("/api/pi/status", () => piStatus(resolveConfig(), fetcher), {
    detail: { summary: "Whether this server has a pi host daemon, and whether it answers" },
  });

  const pass = async ({ request, params, set }: { request: Request; params: Record<string, string>; set: { status?: number | string } }) => {
    const url = new URL(request.url);
    const hasBody = request.method !== "GET" && request.method !== "HEAD";
    try {
      const upstream = await piHostFetch(
        `/${params["*"]}${url.search}`,
        {
          method: request.method,
          // Aborting with the browser is what ends a live stream upstream
          // when its tab closes, instead of leaving a subscriber behind.
          signal: request.signal,
          ...(hasBody
            ? {
                body: await request.arrayBuffer(),
                headers: { "content-type": request.headers.get("content-type") ?? "application/json" },
              }
            : {}),
        },
        resolveConfig(),
        fetcher,
      );
      const headers = new Headers();
      for (const name of PASSED_HEADERS) {
        const value = upstream.headers.get(name);
        if (value) headers.set(name, value);
      }
      return new Response(upstream.body, { status: upstream.status, headers });
    } catch (error) {
      if (error instanceof PiHostUnavailable) {
        set.status = error.status;
        return { error: error.message };
      }
      throw error;
    }
  };

  // One route per method, not `.all`. A method-specific route is matched
  // before an any-method one whatever their paths, so with the built web app
  // mounted its `GET /*` answered every read here with "No route" — the page
  // could ask whether pi was set up and nothing else. These are the methods
  // the daemon has (src/pi/hostApp.ts).
  for (const method of ["GET", "POST", "DELETE"] as const) {
    app.route(method, "/api/pi/*", pass, {
      // The body is forwarded as it came; parsing it here would only be to
      // serialise it again.
      parse: "none",
      detail: { summary: `Pass-through to the pi host daemon (${method}): projects, sessions, messages, live stream` },
    });
  }
  return app;
}

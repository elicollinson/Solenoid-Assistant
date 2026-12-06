// How the server reaches the pi host daemon.
//
// Two values, read from the environment each call so a test or a redeploy can
// change them without a restart:
//
//   PI_HOST_URL    e.g. http://127.0.0.1:8505, or http://host.lima.internal:8505
//                  from a container in the VM
//   PI_HOST_TOKEN  the daemon's bearer token
//
// With either unset the Code surface is simply off: pi is a feature of a
// machine that has it, like the Photos library, not something every
// deployment of Solenoid owes an answer for.
import type { PiStatus } from "../shared/pi";

export class PiHostUnavailable extends Error {
  constructor(
    readonly status: 502 | 503,
    message: string,
  ) {
    super(message);
  }
}

export interface PiHostConfig {
  url: string;
  token: string;
}

export function piHostConfig(env: Record<string, string | undefined> = process.env): PiHostConfig | null {
  const url = env.PI_HOST_URL?.trim().replace(/\/+$/, "");
  const token = env.PI_HOST_TOKEN?.trim();
  return url && token ? { url, token } : null;
}

export type Fetcher = (input: string, init?: RequestInit) => Promise<Response>;

/** One request to the daemon. `path` begins with a slash. */
export async function piHostFetch(
  path: string,
  init: RequestInit = {},
  config: PiHostConfig | null = piHostConfig(),
  fetcher: Fetcher = fetch,
): Promise<Response> {
  if (!config) {
    throw new PiHostUnavailable(503, "pi is not set up on this deployment (PI_HOST_URL and PI_HOST_TOKEN are unset)");
  }
  const headers = new Headers(init.headers);
  headers.set("authorization", `Bearer ${config.token}`);
  try {
    return await fetcher(`${config.url}${path}`, { ...init, headers });
  } catch (error) {
    if ((error as Error).name === "AbortError") throw error;
    throw new PiHostUnavailable(502, `The pi host at ${config.url} is not answering`);
  }
}

export async function piHostJson<T>(path: string, init: RequestInit = {}): Promise<T> {
  const response = await piHostFetch(path, {
    ...init,
    ...(init.body ? { headers: { "content-type": "application/json", ...init.headers } } : {}),
  });
  const body = (await response.json().catch(() => ({}))) as T & { error?: string };
  if (!response.ok) throw new Error(body.error ?? `pi host answered ${response.status}`);
  return body;
}

export async function piStatus(
  config: PiHostConfig | null = piHostConfig(),
  fetcher: Fetcher = fetch,
): Promise<PiStatus> {
  if (!config) return { configured: false, reachable: false, detail: "pi is not set up on this deployment." };
  try {
    // An authenticated route, not /health: a daemon that is up but holds a
    // different token is not one this server can use.
    const response = await piHostFetch("/projects", { signal: AbortSignal.timeout(4_000) }, config, fetcher);
    if (response.ok) return { configured: true, reachable: true, detail: null };
    return {
      configured: true,
      reachable: false,
      detail:
        response.status === 401
          ? "The pi host refused this server's token."
          : `The pi host answered ${response.status}.`,
    };
  } catch {
    return { configured: true, reachable: false, detail: "The pi host is not answering. Is the daemon running on the Mac?" };
  }
}

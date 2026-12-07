// Entry point for the pi host daemon: `bun run src/piHost.ts`.
//
// A third process beside the server and the worker, and the only one that
// must run on the Mac itself. pi is a coding agent that works on real folders
// with the user's own tools and credentials; the server may well be in a
// container that can see none of that. So the server asks, and this daemon —
// started by launchd in the user's session — is what actually runs pi.
//
// Everything is configured by environment, all of it optional but the token:
//
//   PI_HOST_TOKEN / PI_HOST_TOKEN_FILE   bearer token callers must present
//   PI_HOST_PORT          8505
//   PI_HOST_BIND          127.0.0.1
//   PI_BINARY             ~/.local/bin/pi
//   PI_HOST_ROOTS         folders projects may live under, ':'-separated ($HOME)
//   PI_HOST_STATE_DIR     where projects.json is kept
//   PI_HOST_MAX_LIVE      pi processes allowed at once (4)
//
// pi's own configuration is not touched or duplicated: the child is started
// with this process's HOME and reads ~/.pi/agent exactly as a terminal would.
import { mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { installShutdownHandler } from "./core/shutdown";
import askUserExtension from "./pi/askUser.extension.txt";
import { createPiHostApp } from "./pi/hostApp";
import { ProjectStore } from "./pi/projects";
import { createSpawnPi } from "./pi/rpc";
import { SessionStore, sessionsDir } from "./pi/sessionFiles";
import { PiSupervisor } from "./pi/supervisor";

const env = process.env;
const home = env.HOME ?? homedir();

async function readToken(): Promise<string | undefined> {
  if (env.PI_HOST_TOKEN) return env.PI_HOST_TOKEN.trim();
  if (!env.PI_HOST_TOKEN_FILE) return undefined;
  const file = Bun.file(env.PI_HOST_TOKEN_FILE);
  return (await file.exists()) ? (await file.text()).trim() : undefined;
}

const say = (message: string) => console.log(`${new Date().toISOString()} pi-host ${message}`);

const token = await readToken();
if (!token || token.length < 32) {
  // Running without one would be a daemon that answers nothing, which looks
  // like a network fault from the other end. Better to not start and say why.
  console.error(
    "pi-host: no usable token. Set PI_HOST_TOKEN or PI_HOST_TOKEN_FILE to a secret of at least 32 characters.",
  );
  process.exit(1);
}

const port = Number(env.PI_HOST_PORT ?? 8505);
const bind = env.PI_HOST_BIND ?? "127.0.0.1";
const binary = env.PI_BINARY ?? join(home, ".local", "bin", "pi");
const roots = (env.PI_HOST_ROOTS ?? home).split(":").filter(Boolean);
const stateDir = env.PI_HOST_STATE_DIR ?? join(home, "Library", "Application Support", "solenoid-pi-host");

if (!(await Bun.file(binary).exists())) {
  console.error(`pi-host: no pi at ${binary}. Install pi, or set PI_BINARY to where it is.`);
  process.exit(1);
}

// The one extension the daemon brings: a way for a session to ask its person
// a question, which pi has none of. Written out fresh on every start so the
// file on disk is always this build's.
const askUser = join(stateDir, "extensions", "ask-user.ts");
await mkdir(join(stateDir, "extensions"), { recursive: true });
await Bun.write(askUser, askUserExtension);

const projects = new ProjectStore(join(stateDir, "projects.json"), roots);
const sessions = new SessionStore(sessionsDir(env));
const supervisor = new PiSupervisor({
  spawn: createSpawnPi(binary, env, ["--extension", askUser]),
  sessions,
  projects,
  ...(env.PI_HOST_MAX_LIVE ? { maxLive: Number(env.PI_HOST_MAX_LIVE) } : {}),
});

const app = createPiHostApp({ token, projects, sessions, supervisor });
// A stream is idle between an agent's tokens for as long as a tool takes.
app.listen({ port, hostname: bind, idleTimeout: 255 });

const loopback = bind === "127.0.0.1" || bind === "::1" || bind === "localhost";
say(`listening on http://${bind}:${port} — ${loopback ? "this machine only" : "REACHABLE FROM THE NETWORK"}`);
say(`pi: ${binary}; sessions: ${sessionsDir(env)}; projects under: ${roots.join(", ")}`);

installShutdownHandler(async () => {
  say("stopping; letting running pi sessions finish their current step");
  await app.stop();
  await supervisor.close();
});

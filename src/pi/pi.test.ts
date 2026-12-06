// The pi host daemon, without pi.
//
// Session files are written by hand in pi's documented format and the process
// is a fake that speaks the RPC records pi was observed to send, so every
// test here is offline and none of them starts an agent.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { mkdtemp, mkdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PiEvent } from "../shared/pi";
import { createPiHostApp } from "./hostApp";
import { ProjectStore, isWithin } from "./projects";
import { childEnv, createSpawnPi, type PiExit, type PiProcess, type PiRecord } from "./rpc";
import { SessionStore, parseSession, sessionTurns } from "./sessionFiles";
import { PiSupervisor } from "./supervisor";

const TOKEN = "t".repeat(40);
const line = (entry: unknown) => JSON.stringify(entry);

/** A session with a tool call, its result, and an abandoned branch. */
const SESSION = [
  line({ type: "session", version: 3, id: "s1", timestamp: "2026-12-01T10:00:00.000Z", cwd: "/work/app" }),
  line({ type: "model_change", id: "a", parentId: null, timestamp: "2026-12-01T10:00:00.000Z", modelId: "m-1" }),
  line({ type: "message", id: "b", parentId: "a", message: { role: "system", content: "", timestamp: 1 } }),
  line({ type: "message", id: "c", parentId: "b", message: { role: "user", content: [{ type: "text", text: "List files" }], timestamp: 2 } }),
  line({ type: "message", id: "x", parentId: "c", message: { role: "assistant", content: [{ type: "text", text: "abandoned" }], timestamp: 3 } }),
  line({
    type: "message",
    id: "d",
    parentId: "c",
    message: {
      role: "assistant",
      model: "m-2",
      timestamp: 4,
      content: [
        { type: "thinking", thinking: "use ls" },
        { type: "toolCall", id: "call_1", name: "bash", arguments: { command: "ls" } },
      ],
    },
  }),
  line({ type: "message", id: "e", parentId: "d", message: { role: "toolResult", toolCallId: "call_1", content: [{ type: "text", text: "a.txt" }], isError: false, timestamp: 5 } }),
  line({ type: "session_info", id: "f", parentId: "e", name: "Listing" }),
  line({ type: "message", id: "g", parentId: "f", message: { role: "assistant", content: [{ type: "text", text: "One file." }], timestamp: 6 } }),
  '{"type":"message","id":"h","parentId":"g","mess', // pi mid-append
].join("\n");

describe("session files", () => {
  const parsed = parseSession("/x/s1.jsonl", SESSION, "2026-12-01T10:05:00.000Z")!;

  test("reads the header, the name and the model that last answered", () => {
    expect(parsed).toMatchObject({ id: "s1", cwd: "/work/app", name: "Listing", model: "m-2", firstPrompt: "List files" });
    expect(parsed.messageCount).toBe(3);
  });

  test("draws the active branch only, with each result folded into its call", () => {
    const turns = sessionTurns(parsed, true);
    expect(turns.map((turn) => turn.id)).toEqual(["user:2", "assistant:4", "assistant:6"]);
    expect(JSON.stringify(turns)).not.toContain("abandoned");
    expect(turns[1]!.blocks).toEqual([
      { kind: "thinking", text: "use ls" },
      { kind: "tool", id: "call_1", name: "bash", args: '{\n  "command": "ls"\n}', state: "done", result: "a.txt", isError: false },
    ]);
  });

  test("is not a session without a header", () => {
    expect(parseSession("/x/y.jsonl", line({ type: "message", id: "a" }), "now")).toBeNull();
  });
});

describe("projects", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await realpath(await mkdtemp(join(tmpdir(), "pi-projects-")));
    await mkdir(join(dir, "allowed", "app"), { recursive: true });
    await mkdir(join(dir, "elsewhere"), { recursive: true });
  });
  afterEach(() => rm(dir, { recursive: true, force: true }));

  test("a sibling with the parent's name as a prefix is not inside it", () => {
    expect(isWithin("/work/app", "/work/app")).toBe(true);
    expect(isWithin("/work/app/src", "/work/app")).toBe(true);
    expect(isWithin("/work/app-two", "/work/app")).toBe(false);
  });

  test("adds a folder under a root once, and refuses one outside", async () => {
    const store = new ProjectStore(join(dir, "state", "projects.json"), [join(dir, "allowed")]);
    const added = await store.add({ path: join(dir, "allowed", "app") });
    expect(added.name).toBe("app");
    expect((await store.add({ path: join(dir, "allowed", "app") })).id).toBe(added.id);
    expect(await store.list()).toHaveLength(1);
    expect(store.add({ path: join(dir, "elsewhere") })).rejects.toThrow("outside the folders");
    expect(store.add({ path: join(dir, "missing") })).rejects.toThrow("not a folder");
    expect((await store.owning(join(dir, "allowed", "app", "src")))?.id).toBe(added.id);
    expect(await store.owning(join(dir, "elsewhere"))).toBeNull();
  });
});

/** A pi process that answers commands and says whatever the test feeds it. */
function fakePi() {
  let listener: (record: PiRecord) => void = () => {};
  let exit!: (exit: PiExit) => void;
  const sent: PiRecord[] = [];
  const process: PiProcess = {
    exited: new Promise<PiExit>((resolve) => (exit = resolve)),
    request: async (command) => {
      sent.push(command);
      return command.type === "get_state" ? { sessionId: "live-1" } : {};
    },
    write: (record) => void sent.push(record),
    onRecord: (next) => void (listener = next),
    close: async () => exit({ code: 0, stderr: "" }),
  };
  return { process, sent, say: (record: PiRecord) => listener(record), die: exit };
}

describe("supervisor and its HTTP surface", () => {
  let dir: string;
  let pi: ReturnType<typeof fakePi>;
  let supervisor: PiSupervisor;
  let app: ReturnType<typeof createPiHostApp>;
  let projectId: string;
  let spawned: { cwd: string; args: string[] }[];

  const call = (path: string, init: RequestInit = {}, token: string | null = TOKEN) =>
    app.handle(
      new Request(`http://localhost${path}`, {
        ...init,
        headers: {
          ...(token ? { authorization: `Bearer ${token}` } : {}),
          ...(init.body ? { "content-type": "application/json" } : {}),
        },
      }),
    );

  beforeEach(async () => {
    dir = await realpath(await mkdtemp(join(tmpdir(), "pi-host-")));
    await mkdir(join(dir, "work", "app"), { recursive: true });
    await mkdir(join(dir, "sessions", "--work-app--"), { recursive: true });
    await writeFile(
      join(dir, "sessions", "--work-app--", "2026_s1.jsonl"),
      SESSION.replace("/work/app", join(dir, "work", "app")),
    );
    const projects = new ProjectStore(join(dir, "projects.json"), [join(dir, "work")]);
    const sessions = new SessionStore(join(dir, "sessions"));
    projectId = (await projects.add({ path: join(dir, "work", "app") })).id;
    pi = fakePi();
    spawned = [];
    supervisor = new PiSupervisor({
      spawn: (options) => {
        spawned.push(options);
        return pi.process;
      },
      sessions,
      projects,
      maxLive: 1,
    });
    app = createPiHostApp({ token: TOKEN, projects, sessions, supervisor });
  });
  afterEach(async () => {
    await supervisor.close();
    await rm(dir, { recursive: true, force: true });
  });

  test("everything but /health needs the token", async () => {
    expect((await call("/health", {}, null)).status).toBe(200);
    expect((await call("/projects", {}, null)).status).toBe(401);
    expect((await call("/projects", {}, "wrong".repeat(8))).status).toBe(401);
    expect((await call("/projects")).status).toBe(200);
  });

  test("lists a project with the sessions pi already has in it", async () => {
    const { projects } = (await (await call("/projects")).json()) as { projects: { sessionCount: number; liveCount: number }[] };
    expect(projects[0]).toMatchObject({ sessionCount: 1, liveCount: 0 });
    const detail = (await (await call("/sessions/s1")).json()) as { turns: unknown[]; model: string };
    expect(detail.turns).toHaveLength(3);
    expect(detail.model).toBe("m-2");
    expect((await call("/sessions/nope")).status).toBe(404);
  });

  test("starting a session runs pi in the project's folder and sends the message", async () => {
    const response = await call(`/projects/${projectId}/sessions`, { method: "POST", body: JSON.stringify({ message: "hello" }) });
    expect(response.status).toBe(201);
    expect(await response.json()).toEqual({ sessionId: "live-1" });
    expect(spawned).toEqual([{ cwd: join(dir, "work", "app"), args: [] }]);
    expect(pi.sent.at(-1)).toEqual({ type: "prompt", message: "hello", streamingBehavior: "steer" });
    // The limit is one, and it is taken.
    expect((await call(`/projects/${projectId}/sessions`, { method: "POST", body: JSON.stringify({ message: "again" }) })).status).toBe(429);
  });

  test("a message to a session with no process opens its file first", async () => {
    await supervisor.prompt("s1", "carry on");
    expect(spawned[0]!.args).toEqual(["--session", join(dir, "sessions", "--work-app--", "2026_s1.jsonl")]);
    expect(pi.sent.at(-1)).toEqual({ type: "prompt", message: "carry on", streamingBehavior: "steer" });
  });

  test("a message during a run is steered rather than refused", async () => {
    await supervisor.start(projectId, "go");
    pi.say({ type: "agent_start" });
    await supervisor.prompt("live-1", "also this");
    expect(pi.sent.at(-1)).toEqual({ type: "prompt", message: "also this", streamingBehavior: "steer" });
  });

  test("subscribers get a snapshot, then the run as it happens", async () => {
    await supervisor.start(projectId, "go");
    const events: PiEvent[] = [];
    supervisor.subscribe("live-1", (event) => events.push(event));
    pi.say({ type: "agent_start" });
    pi.say({ type: "message_start", message: { role: "assistant" } });
    pi.say({ type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "Hi" } });
    pi.say({
      type: "message_update",
      assistantMessageEvent: { type: "toolcall_end", contentIndex: 1, toolCall: { id: "c1", name: "bash", arguments: { command: "ls" } } },
    });

    // Someone arriving now is told what is on screen for everyone else.
    const late: PiEvent[] = [];
    supervisor.subscribe("live-1", (event) => late.push(event));
    expect(late[0]).toMatchObject({ type: "snapshot", state: "running", live: { blocks: [{ kind: "text", text: "Hi" }, { kind: "tool", id: "c1" }] } });

    pi.say({ type: "message_end", message: { role: "assistant", timestamp: 9, content: [{ type: "text", text: "Hi" }, { type: "toolCall", id: "c1", name: "bash", arguments: { command: "ls" } }] } });
    pi.say({ type: "tool_execution_end", toolCallId: "c1", result: { content: [{ type: "text", text: "a.txt" }] }, isError: false });
    pi.say({ type: "agent_settled" });

    expect(events.map((event) => event.type)).toEqual(["snapshot", "state", "delta", "tool", "turn", "tool", "settled", "state"]);
    expect(events[4]).toMatchObject({ type: "turn", turn: { id: "assistant:9" } });
    expect(events[5]).toMatchObject({ type: "tool", block: { id: "c1", name: "bash", state: "done", result: "a.txt" } });
    expect(supervisor.stateOf("live-1")).toBe("idle");
  });

  test("an extension's question holds the session as waiting until it is answered", async () => {
    await supervisor.start(projectId, "go");
    const events: PiEvent[] = [];
    supervisor.subscribe("live-1", (event) => events.push(event));
    pi.say({ type: "extension_ui_request", id: "q1", method: "confirm", title: "Run rm?" });
    pi.say({ type: "extension_ui_request", id: "w", method: "setWidget", widgetKey: "x" });
    expect(supervisor.stateOf("live-1")).toBe("waiting");
    expect(events.filter((event) => event.type === "dialog")).toHaveLength(1);

    const answered = await call("/sessions/live-1/dialogs/q1", { method: "POST", body: JSON.stringify({ confirmed: true }) });
    expect(answered.status).toBe(200);
    expect(pi.sent.at(-1)).toEqual({ type: "extension_ui_response", id: "q1", confirmed: true });
    expect(supervisor.stateOf("live-1")).toBe("idle");
    // Answered once. A second answer has nothing to go to.
    expect((await call("/sessions/live-1/dialogs/q1", { method: "POST", body: JSON.stringify({ confirmed: true }) })).status).toBe(409);
  });

  test("stop empties the queue first, and takes the run's unanswered question with it", async () => {
    await supervisor.start(projectId, "go");
    // Asked before the run, by a command: not the run's, so it outlives it.
    pi.say({ type: "extension_ui_request", id: "cmd", method: "input", title: "Name?" });
    pi.say({ type: "agent_start" });
    pi.say({ type: "extension_ui_request", id: "gate", method: "select", title: "Allow write?", options: ["Allow once", "Block"] });
    const events: PiEvent[] = [];
    supervisor.subscribe("live-1", (event) => events.push(event));
    const answer = pi.process.request;
    pi.process.request = async (command, options) => {
      const data = await answer(command, options);
      return command.type === "clear_queue" ? { steering: ["and then deploy"], followUp: [] } : data;
    };

    await supervisor.abort("live-1");
    // pi carries on with queued messages after an abort unless they are cleared.
    expect(pi.sent.slice(-2).map((record) => record.type)).toEqual(["clear_queue", "abort"]);
    // pi says nothing when the run's question dies; it is withdrawn here.
    expect(events).toContainEqual({ type: "dialog_closed", id: "gate" });
    expect(events).not.toContainEqual({ type: "dialog_closed", id: "cmd" });
    expect(events.find((event) => event.type === "notice")).toMatchObject({ level: "warning", text: expect.stringContaining("and then deploy") });

    // With the other question answered nothing holds the session as waiting.
    supervisor.answer("live-1", "cmd", { value: "x" });
    pi.say({ type: "agent_settled" });
    expect(supervisor.stateOf("live-1")).toBe("idle");
  });

  test("a question the run asked is withdrawn when the run ends without an answer", async () => {
    await supervisor.start(projectId, "go");
    pi.say({ type: "agent_start" });
    pi.say({ type: "extension_ui_request", id: "gate", method: "confirm", title: "Run rm?" });
    expect(supervisor.stateOf("live-1")).toBe("waiting");
    pi.say({ type: "agent_settled" });
    expect(supervisor.stateOf("live-1")).toBe("idle");
    expect(() => supervisor.answer("live-1", "gate", { confirmed: true })).toThrow("no longer waiting");
  });

  test("what pi said with nobody connected is told to the first who connects, once", async () => {
    await supervisor.start(projectId, "go");
    pi.say({ type: "extension_ui_request", id: "n", method: "notify", message: "config ignored", notifyType: "warning" });
    pi.say({ type: "auto_retry_start", attempt: 1, maxAttempts: 3, delayMs: 2000, errorMessage: "529 overloaded" });
    const first: PiEvent[] = [];
    supervisor.subscribe("live-1", (event) => first.push(event));
    expect(first.map((event) => event.type)).toEqual(["snapshot", "notice", "notice"]);
    expect(first[1]).toEqual({ type: "notice", level: "warning", text: "config ignored" });
    expect(first[2]).toMatchObject({ level: "warning", text: expect.stringContaining("529 overloaded") });
    const second: PiEvent[] = [];
    supervisor.subscribe("live-1", (event) => second.push(event));
    expect(second.map((event) => event.type)).toEqual(["snapshot"]);
  });

  test("a process that dies says why and leaves the session openable", async () => {
    await supervisor.start(projectId, "go");
    const events: PiEvent[] = [];
    supervisor.subscribe("live-1", (event) => events.push(event));
    pi.die({ code: 1, stderr: "model unreachable" });
    await pi.process.exited;
    await Promise.resolve();
    expect(events).toContainEqual({ type: "exit", error: "model unreachable" });
    expect(supervisor.isLive("live-1")).toBe(false);
  });

  test("a pi that never answers is given up on, with a reason, and takes no slot", async () => {
    const silent = fakePi();
    silent.process.request = () => new Promise(() => {});
    const impatient = new PiSupervisor({
      spawn: () => silent.process,
      sessions: new SessionStore(join(dir, "sessions")),
      projects: new ProjectStore(join(dir, "projects.json"), [join(dir, "work")]),
      startMs: 20,
    });
    expect(impatient.start(projectId, "go")).rejects.toThrow(/no answer after .* macOS may be waiting for permission/);
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(await impatient.summaries()).toSatisfy((all: { state: string }[]) => all.every((one) => one.state === "idle"));
    await impatient.close();
  });

  test("a folder's commands are asked of pi once, then kept", async () => {
    let asked = 0;
    pi.process.request = async (command) => {
      if (command.type !== "get_commands") return { sessionId: "probe" };
      asked++;
      return {
        commands: [
          { name: "skill:review", description: "Review the diff", source: "skill" },
          { name: "automode", source: "extension" },
          { nonsense: true },
        ],
      };
    };
    const response = await call(`/projects/${projectId}/commands`);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      commands: [
        { name: "automode", description: "", source: "extension" },
        { name: "skill:review", description: "Review the diff", source: "skill" },
      ],
    });
    // Asked in a pi that keeps no session file, in the project's folder.
    expect(spawned).toEqual([{ cwd: join(dir, "work", "app"), args: ["--no-session"] }]);
    await call(`/projects/${projectId}/commands`);
    expect(asked).toBe(1);
    expect((await call("/projects/nope/commands")).status).toBe(404);
  });
});

test("a reply you stopped reads as stopped, not as an error", () => {
  const stopped = parseSession(
    "/x/stop.jsonl",
    [
      JSON.stringify({ type: "session", version: 3, id: "s", timestamp: "2026-01-01T00:00:00.000Z", cwd: "/w" }),
      JSON.stringify({ type: "message", id: "a", parentId: null, timestamp: "2026-01-01T00:00:01.000Z", message: { role: "assistant", content: [], stopReason: "aborted", errorMessage: "This operation was aborted", timestamp: 1 } }),
      JSON.stringify({ type: "message", id: "b", parentId: "a", timestamp: "2026-01-01T00:00:02.000Z", message: { role: "assistant", content: [], stopReason: "error", errorMessage: "529 overloaded", timestamp: 2 } }),
    ].join("\n"),
    "now",
  )!;
  expect(sessionTurns(stopped, true).map((turn) => turn.blocks)).toEqual([
    [{ kind: "text", text: "Stopped." }],
    [{ kind: "text", text: "Error: 529 overloaded" }],
  ]);
});

describe("the pipe to pi", () => {
  test("pi inherits the environment without the daemon's own settings", () => {
    expect(childEnv({ HOME: "/h", PATH: "/bin", PI_HOST_TOKEN: "secret", PI_HOST_TOKEN_FILE: "/t", PI_BINARY: "/pi" })).toEqual({
      HOME: "/h",
      PATH: "/bin",
      PI_BINARY: "/pi",
    });
  });

  test("records from before anyone listened are kept, and every pi gets the daemon's arguments", async () => {
    const dir = mkdtempSync(join(tmpdir(), "solenoid-pi-rpc-"));
    const binary = join(dir, "pi");
    // Says two things at once, as pi does while a session starts, then waits.
    writeFileSync(
      binary,
      `#!/bin/sh\necho '{"type":"extension_error","error":"boom"}'\necho "{\\"type\\":\\"args\\",\\"args\\":\\"$*\\",\\"token\\":\\"$PI_HOST_TOKEN\\"}"\ncat > /dev/null\n`,
      { mode: 0o755 },
    );
    const spawn = createSpawnPi(binary, { PATH: process.env.PATH, PI_HOST_TOKEN: "secret" }, ["--extension", "/x/ask.ts"]);
    const pi = spawn({ cwd: dir, args: ["--no-session"] });
    await new Promise((resolve) => setTimeout(resolve, 300));
    const heard: PiRecord[] = [];
    pi.onRecord((record) => heard.push(record));
    expect(heard).toEqual([
      { type: "extension_error", error: "boom" },
      { type: "args", args: "--mode rpc --extension /x/ask.ts --no-session", token: "" },
    ]);
    await pi.close();
    rmSync(dir, { recursive: true, force: true });
  });
});

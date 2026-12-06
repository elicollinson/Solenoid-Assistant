// The pi host daemon's HTTP surface.
//
// This is what Solenoid's server talks to. It is deliberately small and
// machine-facing: every route but /health needs the bearer token, because the
// daemon listens on the host's loopback and every container in the VM can
// reach that address. Holding the token is what separates Solenoid from the
// rest of them — and what this API hands out is the ability to run a coding
// agent as the user, so an unset token refuses everything (see bearer.ts).
import { Elysia, t } from "elysia";
import { bearerAuthorized } from "../http/bearer";
import { PI_EVENT_TYPES, type PiEvent, type PiProject, type PiSessionDetail } from "../shared/pi";
import { ProjectError, isWithin, type ProjectStore } from "./projects";
import { sessionTurns, type SessionStore } from "./sessionFiles";
import { PiError, type PiSupervisor } from "./supervisor";

export interface PiHostDeps {
  token: string | undefined;
  projects: ProjectStore;
  sessions: SessionStore;
  supervisor: PiSupervisor;
}

function frame(event: PiEvent): string {
  return `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;
}

const errorBody = t.Object({ error: t.String() });

export function createPiHostApp(deps: PiHostDeps) {
  const { projects, sessions, supervisor } = deps;

  const listProjects = async (): Promise<PiProject[]> => {
    const summaries = await supervisor.summaries();
    const stored = await projects.list();
    return stored.map((project) => {
      // A session belongs to the deepest project containing its folder, so a
      // project nested in another does not have its sessions counted twice.
      const mine = summaries.filter((session) => {
        if (!isWithin(session.cwd, project.path)) return false;
        return !stored.some(
          (other) =>
            other.path.length > project.path.length && isWithin(session.cwd, other.path),
        );
      });
      return {
        ...project,
        sessionCount: mine.length,
        lastActiveAt: mine.reduce<string | null>(
          (latest, session) => (!latest || session.updatedAt > latest ? session.updatedAt : latest),
          null,
        ),
        liveCount: mine.filter((session) => session.state !== "idle").length,
      };
    });
  };

  return new Elysia({ name: "pi.host" })
    .get("/health", () => ({ status: "ok" as const }))
    .onBeforeHandle(({ request, set, path }) => {
      if (path === "/health") return;
      if (!bearerAuthorized(request, deps.token)) {
        set.status = 401;
        return { error: "Unauthorized" };
      }
    })
    .onError(({ error, set }) => {
      if (error instanceof PiError) {
        set.status = error.status;
        return { error: error.message };
      }
      if (error instanceof ProjectError) {
        set.status = 400;
        return { error: error.message };
      }
    })
    .get("/projects", async () => ({ projects: await listProjects() }))
    .post(
      "/projects",
      async ({ body, set }) => {
        const project = await projects.add(body);
        set.status = 201;
        return { project };
      },
      { body: t.Object({ path: t.String({ minLength: 1 }), name: t.Optional(t.String()) }) },
    )
    .delete(
      "/projects/:id",
      async ({ params, set }) => {
        if (await projects.remove(params.id)) return { removed: true };
        set.status = 404;
        return { error: `No project with id ${params.id}` };
      },
      { params: t.Object({ id: t.String() }) },
    )
    .get("/projects/:id/commands", async ({ params }) => ({ commands: await supervisor.commands(params.id) }), {
      params: t.Object({ id: t.String() }),
    })
    .get(
      "/projects/:id/sessions",
      async ({ params, set }) => {
        const project = await projects.get(params.id);
        if (!project) {
          set.status = 404;
          return { error: `No project with id ${params.id}` };
        }
        const all = await supervisor.summaries();
        const owned = [];
        for (const session of all) {
          if ((await projects.owning(session.cwd))?.id === project.id) owned.push(session);
        }
        return { sessions: owned };
      },
      { params: t.Object({ id: t.String() }) },
    )
    .post(
      "/projects/:id/sessions",
      async ({ params, body, set }) => {
        const started = await supervisor.start(params.id, body.message);
        set.status = 201;
        return started;
      },
      {
        params: t.Object({ id: t.String() }),
        body: t.Object({ message: t.String({ minLength: 1 }) }),
        response: { 201: t.Object({ sessionId: t.String() }), 404: errorBody },
      },
    )
    .get(
      "/sessions/:id",
      async ({ params, set }): Promise<PiSessionDetail | { error: string }> => {
        const parsed = await sessions.read(params.id);
        if (parsed) {
          const session = supervisor.summarize(parsed);
          return {
            session,
            turns: sessionTurns(parsed, session.state === "idle"),
            model: parsed.model,
          };
        }
        // Started a moment ago: live, and not yet written by pi.
        const fresh = (await supervisor.summaries()).find((session) => session.id === params.id);
        if (fresh) return { session: fresh, turns: [], model: null };
        set.status = 404;
        return { error: `No session with id ${params.id}` };
      },
      { params: t.Object({ id: t.String() }) },
    )
    .post(
      "/sessions/:id/messages",
      async ({ params, body, set }) => {
        await supervisor.prompt(params.id, body.message, body.behavior);
        set.status = 202;
        return { accepted: true };
      },
      {
        params: t.Object({ id: t.String() }),
        body: t.Object({
          message: t.String({ minLength: 1 }),
          behavior: t.Optional(t.Union([t.Literal("steer"), t.Literal("followUp")])),
        }),
      },
    )
    .post(
      "/sessions/:id/abort",
      async ({ params }) => {
        await supervisor.abort(params.id);
        return { aborted: true };
      },
      { params: t.Object({ id: t.String() }) },
    )
    .post(
      "/sessions/:id/dialogs/:dialogId",
      ({ params, body }) => {
        supervisor.answer(params.id, params.dialogId, body);
        return { answered: true };
      },
      {
        params: t.Object({ id: t.String(), dialogId: t.String() }),
        body: t.Object({
          value: t.Optional(t.String()),
          confirmed: t.Optional(t.Boolean()),
          cancelled: t.Optional(t.Boolean()),
        }),
      },
    )
    .get(
      "/sessions/:id/stream",
      ({ params, request }) => {
        const encoder = new TextEncoder();
        let unsubscribe: (() => void) | undefined;
        let heartbeat: Timer | undefined;
        let closed = false;
        const cleanup = () => {
          if (closed) return;
          closed = true;
          clearInterval(heartbeat);
          unsubscribe?.();
        };
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            const push = (text: string) => {
              if (closed) return;
              try {
                controller.enqueue(encoder.encode(text));
              } catch {
                cleanup();
              }
            };
            unsubscribe = supervisor.subscribe(params.id, (event) => push(frame(event)));
            heartbeat = setInterval(() => push(": keepalive\n\n"), 25_000);
            heartbeat.unref?.();
            const onAbort = () => {
              cleanup();
              try {
                controller.close();
              } catch {
                // Already closed.
              }
            };
            if (request.signal.aborted) onAbort();
            else request.signal.addEventListener("abort", onAbort, { once: true });
          },
          cancel: cleanup,
        });
        return new Response(stream, {
          headers: {
            "content-type": "text/event-stream",
            "cache-control": "no-store",
            connection: "keep-alive",
            "x-accel-buffering": "no",
          },
        });
      },
      {
        params: t.Object({ id: t.String() }),
        detail: { summary: `SSE: ${PI_EVENT_TYPES.join(", ")}. A snapshot frame is always first.` },
      },
    );
}

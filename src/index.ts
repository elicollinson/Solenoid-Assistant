import { createKnowledgeRefresh } from "./db/okf/refresh";
import { createSourceRoutes } from "./http/routes/sources";
import { createIngestionRoutes } from "./http/routes/ingestion";
import { createEmailRoutes } from "./http/routes/email";
import { createPipeRoutes } from "./http/routes/pipes";
import { Elysia, t } from "elysia";
import { openapi } from "@elysiajs/openapi";
import { agentRoutes } from "./http/routes/agents";
import { createChatRoutes } from "./http/routes/chat";
import { messageRoutes } from "./http/routes/messages";
import { safetyRoutes } from "./http/routes/safety";
import { screenshotRoutes } from "./http/routes/screenshots";
import { createLogRoutes } from "./http/routes/logs";
import { createInferenceRoutes } from "./http/routes/inference";
import { createPiRoutes } from "./http/routes/pi";
import { createUiRoutes } from "./http/routes/ui";
import { createWebRoutes, findWebBuild } from "./http/routes/web";
import { requestContext } from "./http/requestContext";

// The built web app, when there is one. Absent in development, where Vite
// serves it on :5173 and proxies /api here; present once `bun run build:web`
// has run, which is what lets the installed app talk to one origin.
const webBuild = await findWebBuild(import.meta.dir.replace(/\/src$/, ""));

export const app = new Elysia({
  // Long-running agent endpoints can exceed Elysia's default 30s timeout.
  serve: { idleTimeout: 255, maxRequestBodySize: 24 * 1024 * 1024 },
})
  // First, so every line logged under any route below carries the request id
  // this mints — and so the response carries it back to whoever asked.
  .use(requestContext)
  .use(
    openapi({
      documentation: {
        info: {
          title: "Manual Personal Assistant API",
          version: "0.1.0",
        },
      },
    }),
  )
  .get("/health", () => ({ status: "ok" as const }), {
    detail: { summary: "Health check" },
    response: t.Object({ status: t.Literal("ok") }),
  })
  .use(createSourceRoutes())
  .use(createIngestionRoutes())
  .use(createEmailRoutes())
  .use(createPipeRoutes())
  .use(screenshotRoutes)
  .use(agentRoutes)
  .use(messageRoutes)
  .use(safetyRoutes)
  .use(createUiRoutes(undefined, createKnowledgeRefresh()))
  .use(createChatRoutes())
  .use(createLogRoutes())
  .use(createInferenceRoutes())
  .use(createPiRoutes())
  // Last, and only if built: its wildcard would otherwise answer for routes
  // that belong to the API above it.
  .use(webBuild ? createWebRoutes(webBuild) : new Elysia({ name: "routes.web.absent" }));

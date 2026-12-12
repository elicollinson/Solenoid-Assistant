import { Elysia, t } from "elysia";
import { z } from "zod";
import { loadRuntimeConfig } from "../../core/config";
import { getDb, type Db } from "../../db";
import {
  INGESTION_SOURCE_KIND,
  StubAdapterError,
  enqueueIngestionItems,
  loadIngestionOverview,
} from "../../ingestion";
import { SCREENING_WINDOWS } from "../../shared/screening";
import { bearerAuthorized } from "../bearer";

const enqueueRequestSchema = z.object({
  kind: z.enum(INGESTION_SOURCE_KIND),
  items: z.array(z.unknown()).max(500),
});

/**
 * Routes for the background ingestion & prompt-injection scanning queue:
 * - `GET /api/ingestion/status`: live queue depth, pause/resume gate state,
 *   and per-input-type attack positive rates.
 * - `POST /api/ingestion/enqueue`: bearer-authenticated (`SOURCE_INGEST_TOKEN`)
 *   intake endpoint for collectors (e.g. future email collectors) to stage
 *   batches into any active adapter.
 */
export function createIngestionRoutes(resolveDb: () => Db = getDb) {
  return new Elysia({ name: "routes.ingestion" })
    .get(
      "/api/ingestion/status",
      ({ query }) => {
        let screenerAvailable = true;
        try {
          screenerAvailable = loadRuntimeConfig().modelArmor.enabled;
        } catch {
          screenerAvailable = true;
        }
        return loadIngestionOverview(resolveDb(), {
          window: query.window ?? "30d",
          screenerAvailable,
        });
      },
      {
        query: t.Object({
          window: t.Optional(t.Union(SCREENING_WINDOWS.map((value) => t.Literal(value)))),
        }),
        detail: { summary: "Live ingestion queue status, pause gate state, and per-source attack positive rates" },
      },
    )
    .post(
      "/api/ingestion/enqueue",
      async ({ request }) => {
        if (!bearerAuthorized(request, process.env.SOURCE_INGEST_TOKEN)) {
          return new Response("Unauthorized", { status: 401 });
        }
        try {
          const parsed = enqueueRequestSchema.parse(await request.json());
          return await enqueueIngestionItems(parsed.kind, parsed.items, resolveDb());
        } catch (error) {
          if (error instanceof StubAdapterError) {
            return Response.json({ error: error.message }, { status: 409 });
          }
          return Response.json(
            { error: "Invalid ingestion enqueue request" },
            { status: 400 },
          );
        }
      },
      {
        parse: "none",
        detail: { summary: "Stage a batch of items for an active ingestion queue adapter" },
      },
    );
}

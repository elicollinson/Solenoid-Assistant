// HTTP routes for DB-configured ingestion pipes and authenticated webhook ingress:
//   - GET    /api/pipes                 List pipes with health, stale badge, and item counts
//   - POST   /api/pipes                 Create a validated pipe config
//   - POST   /api/pipes/probe           SSRF-guarded structural probe of a public HTTPS URL
//   - POST   /api/pipes/dry-run         Validate & execute a candidate pipe config in memory
//   - PATCH  /api/pipes/:slug           Update config/guards/schedule or pause/resume
//   - DELETE /api/pipes/:slug           Delete a pipe (cascades pipe_items)
//   - POST   /api/pipes/:slug/poll      Trigger one immediate poll of a non-webhook pipe
//   - POST   /api/pipes/webhook/:slug   HMAC/Bearer-authenticated push ingress
import { Elysia, t } from "elysia";
import { getDb, type Db } from "../../db";
import { dryRunPipeConfig } from "../../pipes/clients/registry";
import { isPipeStale } from "../../pipes/guards";
import { countItemsByPipe, ingestWebhookPayload, pollPipeBySlug } from "../../pipes/poller";
import { probePipeTarget } from "../../pipes/probe";
import {
  InvalidPipeSlugError,
  NoSuchPipeError,
  PipeAlreadyExistsError,
  createPipe,
  deletePipe,
  getPipeBySlug,
  listPipes,
  setPipeEnabled,
  updatePipe,
} from "../../pipes/store";
import { PIPE_CLIENT_KIND } from "../../pipes/types";

export function createPipeRoutes(resolveDb: () => Db = getDb) {
  return new Elysia({ name: "routes.pipes" })
    .get(
      "/api/pipes",
      async ({ query }) => {
        const db = resolveDb();
        const now = new Date();
        const [rows, counts] = await Promise.all([
          listPipes(db, {
            ...(query.topic ? { topic: query.topic } : {}),
            ...(query.enabled === "true" ? { enabledOnly: true } : {}),
          }),
          countItemsByPipe(db),
        ]);
        return {
          pipes: rows.map((row) => ({
            id: row.id,
            slug: row.slug,
            name: row.name,
            description: row.description,
            kind: row.kind,
            topic: row.topic,
            enabled: row.enabled,
            pollIntervalSecs: row.pollIntervalSecs,
            config: row.config,
            guards: row.guards,
            status: row.status,
            stale: isPipeStale(row, now),
            consecutiveFailures: row.consecutiveFailures,
            lastError: row.lastError,
            lastFetchedAt: row.lastFetchedAt?.toISOString() ?? null,
            lastNewItemAt: row.lastNewItemAt?.toISOString() ?? null,
            nextPollAt: row.nextPollAt.toISOString(),
            retentionDays: row.retentionDays,
            createdBy: row.createdBy,
            revision: row.revision,
            itemCount: counts.get(row.id) ?? 0,
          })),
        };
      },
      {
        query: t.Object({
          topic: t.Optional(t.String()),
          enabled: t.Optional(t.String()),
        }),
        detail: { summary: "List DB-configured ingestion pipes with health, stale indicator, and stored item counts" },
      },
    )
    .post(
      "/api/pipes/probe",
      async ({ body, set }) => {
        try {
          return await probePipeTarget(body.url);
        } catch (error) {
          set.status = 400;
          return { error: error instanceof Error ? error.message : String(error) };
        }
      },
      {
        body: t.Object({ url: t.String({ minLength: 1, maxLength: 2048 }) }),
        detail: { summary: "SSRF-guarded structural probe of a public HTTPS URL for feed/JSON discovery" },
      },
    )
    .post(
      "/api/pipes/dry-run",
      async ({ body, set }) => {
        try {
          return await dryRunPipeConfig({
            kind: body.kind,
            config: body.config,
            guards: body.guards,
            sampleWebhookBody: body.sampleWebhookBody,
          });
        } catch (error) {
          set.status = 400;
          return { error: error instanceof Error ? error.message : String(error) };
        }
      },
      {
        body: t.Object({
          kind: t.Union(PIPE_CLIENT_KIND.map((k) => t.Literal(k))),
          config: t.Record(t.String(), t.Unknown()),
          guards: t.Optional(t.Record(t.String(), t.Unknown())),
          sampleWebhookBody: t.Optional(t.String({ maxLength: 100_000 })),
        }),
        detail: { summary: "Validate and run a candidate pipe config in memory without writing to Postgres" },
      },
    )
    .post(
      "/api/pipes",
      async ({ body, set }) => {
        try {
          const row = await createPipe(resolveDb(), {
            slug: body.slug,
            name: body.name,
            description: body.description,
            kind: body.kind,
            topic: body.topic,
            enabled: body.enabled,
            pollIntervalSecs: body.pollIntervalSecs,
            config: body.config,
            guards: body.guards,
            retentionDays: body.retentionDays,
            createdBy: "user",
          });
          set.status = 201;
          return { pipe: row };
        } catch (error) {
          if (error instanceof PipeAlreadyExistsError) {
            set.status = 409;
            return { error: error.message };
          }
          if (error instanceof InvalidPipeSlugError || error instanceof Error) {
            set.status = 400;
            return { error: error.message };
          }
          throw error;
        }
      },
      {
        body: t.Object({
          slug: t.String({ minLength: 2, maxLength: 63 }),
          name: t.String({ minLength: 1, maxLength: 120 }),
          description: t.Optional(t.String({ maxLength: 500 })),
          kind: t.Union(PIPE_CLIENT_KIND.map((k) => t.Literal(k))),
          topic: t.Optional(t.String({ minLength: 1, maxLength: 64 })),
          enabled: t.Optional(t.Boolean()),
          pollIntervalSecs: t.Optional(t.Number()),
          config: t.Record(t.String(), t.Unknown()),
          guards: t.Optional(t.Record(t.String(), t.Unknown())),
          retentionDays: t.Optional(t.Number()),
        }),
        detail: { summary: "Create a validated DB-configured ingestion pipe" },
      },
    )
    .patch(
      "/api/pipes/:slug",
      async ({ params, body, set }) => {
        const db = resolveDb();
        try {
          const existing = await getPipeBySlug(db, params.slug);
          if (!existing) {
            set.status = 404;
            return { error: `No ingestion pipe named "${params.slug}"` };
          }
          let row = existing;
          if (
            body.name !== undefined ||
            body.description !== undefined ||
            body.topic !== undefined ||
            body.pollIntervalSecs !== undefined ||
            body.config !== undefined ||
            body.guards !== undefined ||
            body.retentionDays !== undefined
          ) {
            row = await updatePipe(db, params.slug, {
              name: body.name,
              description: body.description,
              topic: body.topic,
              pollIntervalSecs: body.pollIntervalSecs,
              config: body.config,
              guards: body.guards,
              retentionDays: body.retentionDays,
            });
          }
          if (body.enabled !== undefined) {
            row = await setPipeEnabled(db, params.slug, body.enabled);
          }
          return { pipe: row };
        } catch (error) {
          if (error instanceof NoSuchPipeError) {
            set.status = 404;
            return { error: error.message };
          }
          set.status = 400;
          return { error: error instanceof Error ? error.message : String(error) };
        }
      },
      {
        body: t.Object({
          name: t.Optional(t.String({ minLength: 1, maxLength: 120 })),
          description: t.Optional(t.String({ maxLength: 500 })),
          topic: t.Optional(t.String({ minLength: 1, maxLength: 64 })),
          enabled: t.Optional(t.Boolean()),
          pollIntervalSecs: t.Optional(t.Number()),
          config: t.Optional(t.Record(t.String(), t.Unknown())),
          guards: t.Optional(t.Record(t.String(), t.Unknown())),
          retentionDays: t.Optional(t.Number()),
        }),
        detail: { summary: "Update or pause/resume an ingestion pipe" },
      },
    )
    .delete(
      "/api/pipes/:slug",
      async ({ params, set }) => {
        const deleted = await deletePipe(resolveDb(), params.slug);
        if (!deleted) {
          set.status = 404;
          return { error: `No ingestion pipe named "${params.slug}"` };
        }
        return { deleted: true as const };
      },
      { detail: { summary: "Delete an ingestion pipe and its stored items" } },
    )
    .post(
      "/api/pipes/:slug/poll",
      async ({ params, set }) => {
        try {
          return await pollPipeBySlug(resolveDb(), params.slug);
        } catch (error) {
          const msg = error instanceof Error ? error.message : String(error);
          set.status = msg.startsWith("No ingestion pipe") ? 404 : 400;
          return { error: msg };
        }
      },
      { detail: { summary: "Immediately poll one non-webhook ingestion pipe" } },
    )
    .post(
      "/api/pipes/webhook/:slug",
      async ({ params, request }) => {
        const rawBody = await request.text();
        const result = await ingestWebhookPayload(resolveDb(), params.slug, rawBody, request.headers);
        if (!result.ok) {
          return Response.json({ error: result.error }, { status: result.status });
        }
        return result;
      },
      {
        parse: "none",
        detail: { summary: "Authenticated push webhook ingress for a webhook-kind ingestion pipe" },
      },
    );
}

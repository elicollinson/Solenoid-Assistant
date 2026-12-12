import { Elysia, t } from "elysia";
import { getDb, type Db } from "../../db";
import {
  ScreeningActionError,
  loadScreening,
  loadScreeningEvent,
  releaseScreeningEvent,
  retryScreeningEvent,
  skipScreeningEvent,
  unreleaseScreeningEvent,
} from "../../db/queries/screening";
import {
  SCREENING_OUTCOMES,
  SCREENING_SOURCE_FILTERS,
  SCREENING_WINDOWS,
} from "../../shared/screening";

/**
 * The Screening page: a person looks at what screening withheld and why, views
 * background ingestion queue positive rates by source, and can release a text
 * they have read (ingesting queued items), undo a release, retry a failed
 * ingestion scan, or move a stuck log scan on.
 *
 * The screened text is served to the browser and nowhere else; no tool reads
 * these routes or this table, and no tool can release, retry, or skip.
 */
export function createScreeningRoutes(resolveDb: () => Db = getDb) {
  return new Elysia({ name: "routes.screening" })
    .get("/api/screening", ({ query }) => loadScreening(resolveDb(), query), {
      query: t.Object({
        outcome: t.Optional(t.Union(SCREENING_OUTCOMES.map((value) => t.Literal(value)))),
        source: t.Optional(t.Union(SCREENING_SOURCE_FILTERS.map((value) => t.Literal(value)))),
        window: t.Optional(t.Union(SCREENING_WINDOWS.map((value) => t.Literal(value)))),
        run: t.Optional(t.String({ maxLength: 64 })),
        workflow: t.Optional(t.String({ maxLength: 200 })),
        limit: t.Optional(t.Integer({ minimum: 1, maximum: 100 })),
        offset: t.Optional(t.Integer({ minimum: 0 })),
      }),
      detail: { summary: "What prompt-injection screening withheld, stopped or could not judge, plus ingestion queue metrics" },
    })
    .get("/api/screening/:id", async ({ params, set }) => {
      const event = await loadScreeningEvent(resolveDb(), params.id);
      if (!event) {
        set.status = 404;
        return { error: "No screening event with that id" };
      }
      return event;
    }, {
      params: t.Object({ id: t.String() }),
      detail: { summary: "One screening event, with the text that was screened" },
    })
    .post("/api/screening/:id/:action", async ({ params, set }) => {
      const db = resolveDb();
      try {
        if (params.action === "release") await releaseScreeningEvent(db, params.id);
        else if (params.action === "unrelease") await unreleaseScreeningEvent(db, params.id);
        else if (params.action === "retry") await retryScreeningEvent(db, params.id);
        else await skipScreeningEvent(db, params.id);
      } catch (error) {
        if (!(error instanceof ScreeningActionError)) throw error;
        set.status = 409;
        return { error: error.message };
      }
      return (await loadScreeningEvent(db, params.id))!;
    }, {
      params: t.Object({
        id: t.String(),
        action: t.Union([
          t.Literal("release"),
          t.Literal("unrelease"),
          t.Literal("retry"),
          t.Literal("skip"),
        ]),
      }),
      detail: { summary: "Release a screened text (and ingest if queued), undo a release, retry a failed ingestion scan, or skip a stuck log scan window" },
    });
}

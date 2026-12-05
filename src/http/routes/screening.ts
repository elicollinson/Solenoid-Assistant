import { Elysia, t } from "elysia";
import { getDb, type Db } from "../../db";
import { loadScreening, loadScreeningEvent } from "../../db/queries/screening";
import { SCREENING_OUTCOMES } from "../../shared/screening";

/**
 * The Screening page's reads. Read-only: a person looks at what screening
 * withheld and why. The screened text is served to the browser and nowhere
 * else; no tool reads these routes or this table.
 */
export function createScreeningRoutes(resolveDb: () => Db = getDb) {
  return new Elysia({ name: "routes.screening" })
    .get("/api/screening", ({ query }) => loadScreening(resolveDb(), query), {
      query: t.Object({
        outcome: t.Optional(t.Union(SCREENING_OUTCOMES.map((value) => t.Literal(value)))),
        run: t.Optional(t.String({ maxLength: 64 })),
        workflow: t.Optional(t.String({ maxLength: 200 })),
        limit: t.Optional(t.Integer({ minimum: 1, maximum: 100 })),
        offset: t.Optional(t.Integer({ minimum: 0 })),
      }),
      detail: { summary: "What prompt-injection screening withheld, stopped or could not judge, newest first" },
    })
    .get("/api/screening/:id", ({ params, set }) => {
      const event = loadScreeningEvent(resolveDb(), params.id);
      if (!event) {
        set.status = 404;
        return { error: "No screening event with that id" };
      }
      return event;
    }, {
      params: t.Object({ id: t.String() }),
      detail: { summary: "One screening event, with the text that was screened" },
    });
}

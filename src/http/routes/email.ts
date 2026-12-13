// HTTP routes for email ingestion status and the exposed spam blocklist:
//   - `POST /api/sources/emails/status` (bearer `SOURCE_INGEST_TOKEN`):
//       records per-account sync freshness from the Mac Mini IMAP collector
//   - `GET /api/email/accounts`: list synced email accounts & coverage
//   - `GET /api/email/spam-rules`: list active spam rules and match counts
//   - `POST /api/email/spam-rules`: add an address, domain, or subject rule
//   - `DELETE /api/email/spam-rules/:id`: remove a spam rule
import { Elysia, t } from "elysia";
import { getDb, type Db } from "../../db";
import { EMAIL_SPAM_RULE_KIND, EMAIL_SPAM_RULE_SOURCE } from "../../db/schema/email";
import { emailAccountStatusSchema, listEmailAccounts, recordEmailAccountStatus } from "../../email/accounts";
import {
  SpamRuleValidationError,
  addEmailSpamRule,
  listEmailSpamRules,
  removeEmailSpamRule,
} from "../../email/spam";
import { bearerAuthorized } from "../bearer";

export function createEmailRoutes(resolveDb: () => Db = getDb) {
  return new Elysia({ name: "routes.email" })
    .post(
      "/api/sources/emails/status",
      async ({ request }) => {
        if (!bearerAuthorized(request, process.env.SOURCE_INGEST_TOKEN)) {
          return new Response("Unauthorized", { status: 401 });
        }
        try {
          const parsed = emailAccountStatusSchema.parse(await request.json());
          return await recordEmailAccountStatus(resolveDb(), parsed);
        } catch {
          return Response.json({ error: "Invalid email account status payload" }, { status: 400 });
        }
      },
      {
        parse: "none",
        detail: { summary: "Record per-account sync status from the Mac Mini email collector" },
      },
    )
    .get("/api/email/accounts", async () => {
      const accounts = await listEmailAccounts(resolveDb());
      return { accounts };
    }, {
      detail: { summary: "List configured email accounts, sync freshness, and stored message counts" },
    })
    .get("/api/email/spam-rules", async () => {
      const rules = await listEmailSpamRules(resolveDb());
      return { rules };
    }, {
      detail: { summary: "List active email spam rules and how many incoming messages each has blocked" },
    })
    .post(
      "/api/email/spam-rules",
      async ({ body, set }) => {
        try {
          const result = await addEmailSpamRule(resolveDb(), {
            kind: body.kind,
            pattern: body.pattern,
            reason: body.reason ?? null,
            source: body.source ?? "user",
          });
          set.status = result.created ? 201 : 200;
          return result;
        } catch (error) {
          if (error instanceof SpamRuleValidationError) {
            set.status = 400;
            return { error: error.message };
          }
          throw error;
        }
      },
      {
        body: t.Object({
          kind: t.Union(EMAIL_SPAM_RULE_KIND.map((k) => t.Literal(k))),
          pattern: t.String({ minLength: 1, maxLength: 320 }),
          reason: t.Optional(t.Union([t.String({ maxLength: 500 }), t.Null()])),
          source: t.Optional(t.Union(EMAIL_SPAM_RULE_SOURCE.map((src) => t.Literal(src)))),
        }),
        detail: { summary: "Add an email sender, domain, or subject pattern to the spam blocklist (blocks future mail only)" },
      },
    )
    .delete(
      "/api/email/spam-rules/:id",
      async ({ params, set }) => {
        const removed = await removeEmailSpamRule(resolveDb(), params.id);
        if (!removed) {
          set.status = 404;
          return { error: `No spam rule with id ${params.id}` };
        }
        return { removed: true as const };
      },
      {
        params: t.Object({ id: t.String({ minLength: 1 }) }),
        detail: { summary: "Remove an email spam rule from the blocklist" },
      },
    );
}

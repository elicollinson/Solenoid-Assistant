// Per-account email sync status tracking.
//
// Each IMAP account configured on the Mac Mini collector reports its sync
// result to `POST /api/sources/emails/status`, which updates `email_accounts`
// and advances `source_status` (`kind = 'email'`) so both chat tools and the
// Workflows SourceStatus bar show exact freshness per account.
import { asc, eq, sql } from "drizzle-orm";
import { z } from "zod";
import { getDb, type Db } from "../db";
import { rawRun } from "../db/raw";
import * as s from "../db/schema";

export const emailAccountStatusSchema = z.object({
  id: z.string().trim().min(1).max(128).regex(/^[a-z0-9][a-z0-9._-]*$/i, "Account id must be a slug"),
  address: z.string().trim().min(3).max(320),
  label: z.string().trim().min(1).max(200),
  provider: z.string().trim().max(128).nullable().optional(),
  status: z.enum(["ok", "error"]),
  error: z.string().max(500).nullable().optional(),
  messageCount: z.number().int().nonnegative().optional(),
  coverageFrom: z.string().datetime().nullable().optional(),
  coverageTo: z.string().datetime().nullable().optional(),
  backfillComplete: z.boolean().optional(),
});

export type EmailAccountStatusInput = z.infer<typeof emailAccountStatusSchema>;

export interface EmailAccountView {
  id: string;
  address: string;
  label: string;
  provider: string | null;
  lastAttemptAt: string;
  lastSuccessAt: string | null;
  lastResult: "ok" | "error" | null;
  lastError: string | null;
  messageCount: number;
  storedMessageCount: number;
  coverageFrom: string | null;
  coverageTo: string | null;
  backfillComplete: boolean;
}

export async function recordEmailAccountStatus(
  db: Db,
  input: EmailAccountStatusInput,
  now: Date = new Date(),
): Promise<EmailAccountView> {
  const id = input.id.toLowerCase();
  const address = input.address.toLowerCase();
  const coverageFrom = input.coverageFrom ? new Date(input.coverageFrom) : null;
  const coverageTo = input.coverageTo ? new Date(input.coverageTo) : null;
  const sanitizedError = input.error ? (input.error.split("\n")[0] ?? input.error).slice(0, 500) : null;

  await db.transaction(async (tx) => {
    const [existing] = await tx
      .select()
      .from(s.emailAccounts)
      .where(eq(s.emailAccounts.id, id))
      .limit(1);

    const nextCoverageFrom =
      coverageFrom && existing?.coverageFrom
        ? new Date(Math.min(coverageFrom.getTime(), existing.coverageFrom.getTime()))
        : (coverageFrom ?? existing?.coverageFrom ?? null);
    const nextCoverageTo =
      coverageTo && existing?.coverageTo
        ? new Date(Math.max(coverageTo.getTime(), existing.coverageTo.getTime()))
        : (coverageTo ?? existing?.coverageTo ?? null);

    await tx
      .insert(s.emailAccounts)
      .values({
        id,
        address,
        label: input.label,
        provider: input.provider ?? null,
        lastAttemptAt: now,
        lastSuccessAt: input.status === "ok" ? now : (existing?.lastSuccessAt ?? null),
        lastResult: input.status,
        lastError: input.status === "ok" ? null : sanitizedError,
        messageCount: input.messageCount ?? existing?.messageCount ?? 0,
        coverageFrom: nextCoverageFrom,
        coverageTo: nextCoverageTo,
        backfillComplete: input.backfillComplete ?? existing?.backfillComplete ?? false,
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: s.emailAccounts.id,
        set: {
          address,
          label: input.label,
          provider: input.provider ?? existing?.provider ?? null,
          lastAttemptAt: now,
          ...(input.status === "ok"
            ? { lastSuccessAt: now, lastError: null }
            : { lastError: sanitizedError }),
          lastResult: input.status,
          ...(input.messageCount !== undefined ? { messageCount: input.messageCount } : {}),
          coverageFrom: nextCoverageFrom,
          coverageTo: nextCoverageTo,
          ...(input.backfillComplete !== undefined ? { backfillComplete: input.backfillComplete } : {}),
          updatedAt: now,
        },
      });

    if (input.status === "ok") {
      const fromTs = nextCoverageFrom ?? now;
      const toTs = nextCoverageTo ?? now;
      await rawRun(
        tx,
        `INSERT INTO source_status(kind, collected_at, coverage_from, coverage_to)
         VALUES ('email', ?, ?, ?)
         ON CONFLICT(kind) DO UPDATE SET
           collected_at = excluded.collected_at,
           coverage_from = LEAST(source_status.coverage_from, excluded.coverage_from),
           coverage_to = GREATEST(source_status.coverage_to, excluded.coverage_to)`,
        [now, fromTs, toTs],
      );
    }
  });

  const all = await listEmailAccounts(db);
  return all.find((a) => a.id === id)!;
}

export async function listEmailAccounts(db: Db = getDb()): Promise<EmailAccountView[]> {
  const accounts = await db
    .select()
    .from(s.emailAccounts)
    .orderBy(asc(s.emailAccounts.label), asc(s.emailAccounts.id));

  const counts = await db
    .select({
      account: s.emailMessages.account,
      count: sql<number>`count(*)::int`,
    })
    .from(s.emailMessages)
    .groupBy(s.emailMessages.account);

  const countByAccount = new Map<string, number>();
  for (const row of counts) {
    if (row.account) countByAccount.set(row.account, row.count);
  }

  return accounts.map((a) => ({
    id: a.id,
    address: a.address,
    label: a.label,
    provider: a.provider,
    lastAttemptAt: a.lastAttemptAt.toISOString(),
    lastSuccessAt: a.lastSuccessAt ? a.lastSuccessAt.toISOString() : null,
    lastResult: a.lastResult,
    lastError: a.lastError,
    messageCount: a.messageCount,
    storedMessageCount: countByAccount.get(a.id) ?? 0,
    coverageFrom: a.coverageFrom ? a.coverageFrom.toISOString() : null,
    coverageTo: a.coverageTo ? a.coverageTo.toISOString() : null,
    backfillComplete: a.backfillComplete,
  }));
}

import { check, index, integer, pgTable, text } from "drizzle-orm/pg-core";
import { inList, ts, tsReq } from "./_shared";
import { reminders } from "./reminders";

export const PUSH_STATE = ["pending", "submitting", "accepted", "rejected", "unknown", "cancelled"] as const;
/** Durable send reservations. No credentials or notification body are stored here. */
export const pushDeliveries = pgTable("push_deliveries", {
  id: text().primaryKey().notNull(),
  reminderId: text().references(() => reminders.id, { onDelete: "cascade" }),
  scheduledFor: tsReq(),
  state: text({ enum: PUSH_STATE }).notNull().default("pending"),
  payloadHash: text(),
  attempts: integer().notNull().default(0),
  nextAttemptAt: tsReq(),
  updatedAt: tsReq(),
  providerRequestId: text(),
  errorCode: text(),
}, t => [check("push_state_check", inList(t.state, PUSH_STATE)), index("push_pending").on(t.state, t.nextAttemptAt, t.scheduledFor),
  index("push_reminder").on(t.reminderId)]);

/** A shared provider cooldown across chat and all workers using this database. */
export const pushProviderState = pgTable("push_provider_state", {
  provider: text().primaryKey().notNull(),
  blockedUntil: ts(),
});

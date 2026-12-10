import { pgTable, text, integer, primaryKey, timestamp } from "drizzle-orm/pg-core";

// Operational state only. Evidence lives in issues and transient scan memory.
export const logMonitorScans = pgTable("log_monitor_scans", {
  scope: text().primaryKey().notNull(),
  completedTo: timestamp({ withTimezone: true, mode: "date" }),
  pendingFrom: timestamp({ withTimezone: true, mode: "date" }),
  pendingTo: timestamp({ withTimezone: true, mode: "date" }),
  owner: text(),
  leaseUntil: timestamp({ withTimezone: true, mode: "date" }).notNull().default(new Date(0)),
  /** Set when a read or write of the pending scan failed: that scan may not be marked complete. */
  pendingFailure: timestamp({ withTimezone: true, mode: "date" }),
});
export const logMonitorIncidents = pgTable("log_monitor_incidents", {
  scope: text().notNull(),
  fingerprint: text().notNull(),
  status: text().notNull(), // posting (possibly ambiguous), linked
  issueNumber: integer(),
  issueUrl: text(),
}, t => [primaryKey({ columns: [t.scope, t.fingerprint] })]);

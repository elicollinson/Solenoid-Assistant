// First-class reusable skills persisted in SQLite.
//
// `solenoid-engine` owns skill handling (`open_skill`, `/<slug>` slash
// invocation, and paired tool-group unlocking); this table owns the durable
// content and metadata so built-in and user-created skills share one record.
import type { SkillInputField, SkillOutputField } from "@elicollinson/solenoid-engine";
import { sql } from "drizzle-orm";
import { check, index, integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { boolTrue, inList, json, tsReq } from "./_shared";

export const SKILL_SOURCE = ["builtin", "user"] as const;
export type SkillSource = (typeof SKILL_SOURCE)[number];

export const skills = sqliteTable(
  "skills",
  {
    id: text().primaryKey(),
    slug: text().notNull().unique(),
    title: text().notNull(),
    description: text().notNull(),
    instructions: text().notNull(),
    /** In chat, groups unlocked with the skill. Unattended, the skill's whole tool set. */
    toolGroups: json<string[]>().notNull(),
    slashCommand: boolTrue(),
    enabled: boolTrue(),
    source: text({ enum: SKILL_SOURCE }).notNull().default("user"),
    /** The writes it may attempt unattended, e.g. "collections.write". A declaration, never a grant. */
    capabilities: json<string[]>().notNull().default(sql`'[]'`),
    /** What it takes: plain parameters, and at most one field of content by reference. */
    inputs: json<SkillInputField[]>().notNull().default(sql`'[]'`),
    /** What it answers with unattended. Null: its answer is its text. */
    output: json<SkillOutputField[]>(),
    /** Model calls per turn unattended. The only limit. */
    maxSteps: integer().notNull().default(25),
    /** The skills it may queue as subagents. Empty for a skill that does its own work. */
    subagentSkills: json<string[]>().notNull().default(sql`'[]'`),
    /** Incremented on every edit. */
    revision: integer().notNull().default(1),
    createdAt: tsReq(),
    updatedAt: tsReq(),
  },
  (t) => [
    check("skills_source_check", inList(t.source, SKILL_SOURCE)),
    index("skills_enabled_slug").on(t.enabled, t.slug),
  ],
);

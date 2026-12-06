// Durable SQLite-backed `SkillStore` and CRUD mutations for first-class skills.
import {
  DEFAULT_SKILL_MAX_STEPS,
  SKILL_NAME_RE,
  skillDefinitionProblems,
  skillRefField,
  type HeadlessSkillSource,
  type Skill,
  type SkillInputField,
  type SkillOutputField,
  type SkillStore,
} from "@elicollinson/solenoid-engine";
import { asc, eq } from "drizzle-orm";
import { ulid, type Db } from "./index";
import * as s from "./schema";
import { BUILTIN_SKILLS, BUILTIN_WORKFLOW_SKILLS, type AppSkill } from "../skills/builtins";

export interface SkillRecord extends Skill {
  id: string;
  slug: string;
  title: string;
  toolGroups: string[];
  slashCommand: boolean;
  enabled: boolean;
  source: s.SkillSource;
  capabilities: string[];
  inputs: SkillInputField[];
  output?: SkillOutputField[];
  maxSteps: number;
  onFlaggedOutput: s.OnFlaggedOutput;
  toolBudgets?: Record<string, number>;
  subagentSkills: string[];
  revision: number;
  createdAt: Date;
  updatedAt: Date;
}

/** A skill's declaration is not sound: a field name, a capability or a limit is wrong. */
export class InvalidSkillError extends Error {
  constructor(slug: string, problems: readonly string[]) {
    super(`Skill "${slug}" is not valid: ${problems.join("; ")}.`);
    this.name = "InvalidSkillError";
  }
}

/** Tool groups that only work inside a workflow run: they keep their state against the run. */
const WORKFLOW_ONLY_GROUPS: ReadonlySet<string> = new Set(["logscan", "conversations", "reflection", "synthesis"]);

/**
 * Whether a skill can only run as a workflow: it queues subagents, takes
 * content by reference, or holds a tool group that needs a run to work in.
 * Chat has none of these, so it is not offered such a skill.
 */
export function isWorkflowOnly(skill: Skill): boolean {
  return (
    Boolean(skill.subagentSkills?.length) ||
    skillRefField(skill) !== undefined ||
    Boolean(skill.toolGroups?.some((group) => WORKFLOW_ONLY_GROUPS.has(group)))
  );
}

export class SkillAlreadyExistsError extends Error {
  constructor(slug: string) {
    super(`A skill named "${slug}" already exists.`);
    this.name = "SkillAlreadyExistsError";
  }
}

export class NoSuchSkillError extends Error {
  constructor(slug: string) {
    super(`No skill named "${slug}" exists.`);
    this.name = "NoSuchSkillError";
  }
}

export class InvalidSkillSlugError extends Error {
  constructor(slug: string) {
    super(
      `Invalid skill slug "${slug}": must start with a lowercase letter and contain only a-z, 0-9, _ or -.`,
    );
    this.name = "InvalidSkillSlugError";
  }
}

function normalizeSlug(raw: string): string {
  const slug = raw.trim().toLowerCase();
  if (!SKILL_NAME_RE.test(slug)) {
    throw new InvalidSkillSlugError(raw);
  }
  return slug;
}

function rowToRecord(row: typeof s.skills.$inferSelect): SkillRecord {
  return {
    id: row.id,
    slug: row.slug,
    name: row.slug,
    title: row.title,
    description: row.description,
    instructions: row.instructions,
    toolGroups: Array.isArray(row.toolGroups) ? row.toolGroups : [],
    slashCommand: Boolean(row.slashCommand),
    enabled: Boolean(row.enabled),
    source: row.source,
    capabilities: Array.isArray(row.capabilities) ? row.capabilities : [],
    inputs: Array.isArray(row.inputs) ? row.inputs : [],
    ...(Array.isArray(row.output) && row.output.length ? { output: row.output } : {}),
    maxSteps: row.maxSteps,
    onFlaggedOutput: row.onFlaggedOutput,
    ...(row.toolBudgets && Object.keys(row.toolBudgets).length ? { toolBudgets: row.toolBudgets } : {}),
    subagentSkills: Array.isArray(row.subagentSkills) ? row.subagentSkills : [],
    revision: row.revision,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

/** The unattended fields of a skill, as columns. */
function declaration(skill: Partial<AppSkill>) {
  return {
    ...(skill.onFlaggedOutput !== undefined ? { onFlaggedOutput: skill.onFlaggedOutput } : {}),
    ...(skill.capabilities !== undefined ? { capabilities: unique(skill.capabilities) } : {}),
    ...(skill.inputs !== undefined ? { inputs: [...skill.inputs] } : {}),
    ...(skill.output !== undefined ? { output: skill.output.length ? [...skill.output] : null } : {}),
    ...(skill.maxSteps !== undefined ? { maxSteps: skill.maxSteps } : {}),
    ...(skill.toolBudgets !== undefined ? { toolBudgets: Object.keys(skill.toolBudgets).length ? { ...skill.toolBudgets } : null } : {}),
    ...(skill.subagentSkills !== undefined ? { subagentSkills: unique(skill.subagentSkills) } : {}),
  };
}

const unique = (values: readonly string[]) => [...new Set(values.map((v) => v.trim()).filter(Boolean))];

/** Refuse a declaration that is not sound, before it reaches a row. */
function assertSound(skill: Skill): void {
  const problems = skillDefinitionProblems(skill);
  if (problems.length) throw new InvalidSkillError(skill.name, problems);
}

/**
 * Seed any missing built-in skills into SQLite, and bring an untouched
 * workflow skill up to the text this build ships.
 *
 * Seeding is additive (`onConflictDoNothing` by slug): a skill a person has
 * edited is never overwritten on restart or migration.
 *
 * The two workflow skills are also refreshed, while they are still at
 * revision 1. An edit by a person bumps the revision, so revision 1 means the
 * row is still exactly what an earlier build seeded, and without this a fix to
 * a shipped skill's instructions would reach new databases only. The revision
 * stays 1: the shipped text at revision 1 is what the worker marks approved,
 * so deploying the build is the approval and no second one is asked for.
 * The chat skills are left out because their rows are older than revisions,
 * and one edited back then still reads as revision 1.
 */
export function ensureBuiltinSkills(db: Db, now: Date = new Date()): { added: number; refreshed: number } {
  let added = 0;
  let refreshed = 0;
  db.transaction((tx) => {
    for (const skill of BUILTIN_SKILLS) {
      const existing = tx.select().from(s.skills).where(eq(s.skills.slug, skill.name)).get();
      if (existing) {
        if (!BUILTIN_WORKFLOW_SKILLS.includes(skill) || existing.source !== "builtin" || existing.revision !== 1) continue;
        const shipped = {
          title: skill.title ?? skill.name,
          description: skill.description,
          instructions: skill.instructions,
          toolGroups: [...(skill.toolGroups ?? [])],
          ...declaration(skill),
        };
        const stored = rowToRecord(existing) as unknown as Record<string, unknown>;
        const same = Object.entries(shipped).every(
          ([field, value]) => JSON.stringify(stored[field] ?? null) === JSON.stringify(value ?? null),
        );
        if (same) continue;
        tx.update(s.skills).set({ ...shipped, updatedAt: now }).where(eq(s.skills.id, existing.id)).run();
        refreshed += 1;
        continue;
      }

      tx.insert(s.skills)
        .values({
          id: ulid(now.getTime()),
          slug: skill.name,
          title: skill.title ?? skill.name,
          description: skill.description,
          instructions: skill.instructions,
          toolGroups: [...(skill.toolGroups ?? [])],
          slashCommand: skill.slashCommand ?? true,
          enabled: skill.enabled ?? true,
          source: "builtin",
          ...declaration(skill),
          createdAt: now,
          updatedAt: now,
        })
        .onConflictDoNothing({ target: s.skills.slug })
        .run();
      added += 1;
    }
  });
  return { added, refreshed };
}

/** List all skills (optionally including disabled rows), ordered alphabetically by slug. */
export function listSkills(
  db: Db,
  options: { includeDisabled?: boolean } = {},
): SkillRecord[] {
  const rows = options.includeDisabled
    ? db.select().from(s.skills).orderBy(asc(s.skills.slug)).all()
    : db
        .select()
        .from(s.skills)
        .where(eq(s.skills.enabled, true))
        .orderBy(asc(s.skills.slug))
        .all();
  return rows.map(rowToRecord);
}

/** Read one skill by slug (returns undefined if missing, or if disabled unless requested). */
export function getSkillBySlug(
  db: Db,
  rawSlug: string,
  options: { includeDisabled?: boolean } = {},
): SkillRecord | undefined {
  const slug = rawSlug.trim().toLowerCase();
  if (!slug) return undefined;
  const row = db.select().from(s.skills).where(eq(s.skills.slug, slug)).get();
  if (!row) return undefined;
  if (!options.includeDisabled && !row.enabled) return undefined;
  return rowToRecord(row);
}

export interface CreateSkillInput {
  slug: string;
  title: string;
  description: string;
  instructions: string;
  toolGroups?: readonly string[];
  slashCommand?: boolean;
  enabled?: boolean;
  source?: s.SkillSource;
  capabilities?: readonly string[];
  inputs?: readonly SkillInputField[];
  output?: readonly SkillOutputField[];
  maxSteps?: number;
  onFlaggedOutput?: s.OnFlaggedOutput;
  toolBudgets?: Record<string, number>;
  subagentSkills?: readonly string[];
}

export function createSkill(
  db: Db,
  input: CreateSkillInput,
  now: Date = new Date(),
): SkillRecord {
  const slug = normalizeSlug(input.slug);
  const title = input.title.trim();
  const description = input.description.trim();
  const instructions = input.instructions.trim();
  if (!title) throw new Error("Skill title cannot be empty.");
  if (!description) throw new Error("Skill description cannot be empty.");
  if (!instructions) throw new Error("Skill instructions cannot be empty.");

  const existing = db.select({ id: s.skills.id }).from(s.skills).where(eq(s.skills.slug, slug)).get();
  if (existing) throw new SkillAlreadyExistsError(slug);

  const id = ulid(now.getTime());
  const toolGroups = unique(input.toolGroups ?? []);
  assertSound({ ...input, name: slug, description, instructions });
  db.insert(s.skills)
    .values({
      id,
      slug,
      title,
      description,
      instructions,
      toolGroups,
      slashCommand: input.slashCommand ?? true,
      enabled: input.enabled ?? true,
      source: input.source ?? "user",
      ...declaration(input),
      createdAt: now,
      updatedAt: now,
    })
    .run();

  return getSkillBySlug(db, slug, { includeDisabled: true })!;
}

export interface UpdateSkillPatch {
  title?: string;
  description?: string;
  instructions?: string;
  toolGroups?: readonly string[];
  slashCommand?: boolean;
  enabled?: boolean;
  capabilities?: readonly string[];
  inputs?: readonly SkillInputField[];
  output?: readonly SkillOutputField[];
  maxSteps?: number;
  onFlaggedOutput?: s.OnFlaggedOutput;
  toolBudgets?: Record<string, number>;
  subagentSkills?: readonly string[];
}

/**
 * Change a skill. Every edit that changes what the skill is or does bumps its
 * `revision`: work queued against the old one is not run against the new, and
 * a workflow with this skill in its tree needs approving again. Switching it
 * on or off, or changing its slash command, does not.
 */
export function updateSkill(
  db: Db,
  rawSlug: string,
  patch: UpdateSkillPatch,
  now: Date = new Date(),
): SkillRecord {
  const slug = normalizeSlug(rawSlug);
  const existing = db.select().from(s.skills).where(eq(s.skills.slug, slug)).get();
  if (!existing) throw new NoSuchSkillError(slug);

  const updates: Partial<typeof s.skills.$inferInsert> = { updatedAt: now };
  if (patch.title !== undefined) {
    const title = patch.title.trim();
    if (!title) throw new Error("Skill title cannot be empty.");
    updates.title = title;
  }
  if (patch.description !== undefined) {
    const description = patch.description.trim();
    if (!description) throw new Error("Skill description cannot be empty.");
    updates.description = description;
  }
  if (patch.instructions !== undefined) {
    const instructions = patch.instructions.trim();
    if (!instructions) throw new Error("Skill instructions cannot be empty.");
    updates.instructions = instructions;
  }
  if (patch.toolGroups !== undefined) {
    updates.toolGroups = unique(patch.toolGroups);
  }
  if (patch.slashCommand !== undefined) {
    updates.slashCommand = patch.slashCommand;
  }
  if (patch.enabled !== undefined) {
    updates.enabled = patch.enabled;
  }
  Object.assign(updates, declaration(patch));

  const before = rowToRecord(existing);
  const after = rowToRecord({ ...existing, ...updates } as typeof s.skills.$inferSelect);
  assertSound(after);
  const SUBSTANCE = [
    "title", "description", "instructions", "toolGroups", "capabilities", "inputs", "output", "maxSteps", "onFlaggedOutput", "toolBudgets", "subagentSkills",
  ] as const;
  if (SUBSTANCE.some((field) => JSON.stringify(before[field] ?? null) !== JSON.stringify(after[field] ?? null))) {
    updates.revision = existing.revision + 1;
  }

  db.update(s.skills).set(updates).where(eq(s.skills.id, existing.id)).run();
  return getSkillBySlug(db, slug, { includeDisabled: true })!;
}

export function deleteSkill(db: Db, rawSlug: string): { slug: string; deleted: true } {
  const slug = normalizeSlug(rawSlug);
  const existing = db.select().from(s.skills).where(eq(s.skills.slug, slug)).get();
  if (!existing) throw new NoSuchSkillError(slug);
  if (existing.source === "builtin") {
    throw new Error(
      `Built-in skill "${slug}" cannot be deleted; disable it with skills_update({ slug: "${slug}", enabled: false }) instead.`,
    );
  }
  db.delete(s.skills).where(eq(s.skills.id, existing.id)).run();
  return { slug, deleted: true };
}

/**
 * Synchronous Drizzle implementation of `@elicollinson/solenoid-engine`'s `SkillStore`.
 * Reads live from the SQLite `skills` table on every `list()` / `get()` call so
 * newly created or updated skills take effect immediately.
 */
export class DrizzleSkillStore implements SkillStore {
  constructor(private readonly db: Db) {}

  /** The skills chat can open: enabled, and not ones only a workflow can run. */
  list(): readonly SkillRecord[] {
    return listSkills(this.db, { includeDisabled: false }).filter((skill) => !isWorkflowOnly(skill));
  }

  get(name: string): SkillRecord | undefined {
    const skill = getSkillBySlug(this.db, name, { includeDisabled: false });
    return skill && !isWorkflowOnly(skill) ? skill : undefined;
  }

  listSlashCommands(): Array<{
    name: string;
    title: string;
    description: string;
    source: s.SkillSource;
  }> {
    return this.list()
      .filter((skill) => skill.slashCommand !== false)
      .map((skill) => ({
        name: skill.slug,
        title: skill.title,
        description: skill.description,
        source: skill.source,
      }));
  }
}

/**
 * The skills a workflow run is defined by, read live. Unlike the chat store it
 * answers for a disabled skill too, so the queue can tell "switched off" from
 * "gone", and for skills only a workflow can run.
 */
export function workflowSkillSource(db: Db): { get(name: string): SkillRecord | undefined } {
  const source = { get: (name: string) => getSkillBySlug(db, name, { includeDisabled: true }) };
  return source satisfies HeadlessSkillSource;
}

export { DEFAULT_SKILL_MAX_STEPS };

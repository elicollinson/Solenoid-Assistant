// Which skill a workflow is a run of, and whether a person has approved it.
//
// A workflow is a skill plus bound parameters plus a trigger. Its skill may
// queue others as subagents, so what a person approves is the whole tree: the
// parent skill and every skill it may queue, each with the tool groups it
// holds and the writes it declares.
//
// Two things must be true before a run may start, and both are read here:
//
//   * every capability any skill in the tree declares has an explicit allow or
//     deny (a workflow's own rule, or a global one); and
//   * every skill in the tree is at the revision that was approved. Editing a
//     skill bumps its revision, which puts the workflow back to needing
//     approval.
import { eq, inArray } from "drizzle-orm";
import { skillDefinitionProblems } from "@elicollinson/solenoid-engine";
import type { Db } from "../../db";
import { queryInChunks } from "../../db/_batch";
import * as s from "../../db/schema";
import { getSkillBySlug, type SkillRecord } from "../../db/skills";
import { WORKFLOW_CATALOG, catalogEntry } from "../catalog";
import { resolvePermission } from "../permissions";
type Workflow = typeof s.workflows.$inferSelect;

/** One skill of a workflow's tree, as the approval shows it. */
export interface TreeSkill {
  slug: string;
  title: string;
  description: string;
  /** "parent", or "subagent" for a skill the parent may queue. */
  role: "parent" | "subagent";
  revision: number;
  /** The revision a person approved, or null if this skill was never approved here. */
  approvedRevision: number | null;
  enabled: boolean;
  toolGroups: string[];
  capabilities: Array<{
    capability: string;
    mode: "allow" | "ask" | "deny";
    answered: boolean;
  }>;
  maxSteps: number;
  problems: string[];
}
export interface WorkflowTree {
  skills: TreeSkill[];
  /** Why it cannot run as it stands. Empty when it can. */
  blockers: string[];
  /** True when approving would clear every blocker: nothing is missing or unsound, only unconfirmed. */
  approvable: boolean;
}

/** The skill a workflow's runs are runs of: its own, else the one its catalog entry names. */
export async function workflowSkill(db: Db, workflow: Pick<Workflow, "skillId" | "slug">): Promise<SkillRecord | undefined> {
  if (workflow.skillId) {
    const [row] = await db.select({
      slug: s.skills.slug
    }).from(s.skills).where(eq(s.skills.id, workflow.skillId)).limit(1);
    return row ? getSkillBySlug(db, row.slug, {
      includeDisabled: true
    }) : undefined;
  }
  const named = catalogEntry(workflow.slug)?.skill;
  return named ? getSkillBySlug(db, named, {
    includeDisabled: true
  }) : undefined;
}

/** Whether a workflow has a skill behind it, which is what makes it something that can run. */
export async function isSkillWorkflow(db: Db, workflow: Pick<Workflow, "skillId" | "slug">): Promise<boolean> {
  return (await workflowSkill(db, workflow)) !== undefined;
}

/** Whether each workflow has a skill behind it, using bounded batches for a list. */
export async function hasWorkflowSkills(
  db: Db,
  workflows: readonly Pick<Workflow, "id" | "skillId" | "slug">[],
): Promise<Map<string, boolean>> {
  const ids = [...new Set(workflows.flatMap((workflow) => workflow.skillId ? [workflow.skillId] : []))];
  const idRows = await queryInChunks(ids, (chunk) => db.select({
    id: s.skills.id,
    slug: s.skills.slug,
  }).from(s.skills).where(inArray(s.skills.id, [...chunk])));
  const slugsById = new Map(idRows.map((row) => [row.id, row.slug]));
  const catalogSlugs: string[] = [];
  for (const workflow of workflows) {
    if (!workflow.skillId) {
      const named = catalogEntry(workflow.slug)?.skill;
      if (named) catalogSlugs.push(named);
    }
  }
  // Match getSkillBySlug's normalization when resolving both ID and catalog paths.
  const slugs = [...new Set([...slugsById.values(), ...catalogSlugs]
    .map((slug) => slug.trim().toLowerCase())
    .filter(Boolean))];
  const slugRows = await queryInChunks(slugs, (chunk) => db.select({ slug: s.skills.slug })
    .from(s.skills)
    .where(inArray(s.skills.slug, [...chunk])));
  // getSkillBySlug normalizes the requested slug, then compares it exactly
  // with the stored slug; do not normalize legacy rows here as well.
  const existingSlugs = new Set(slugRows.map((row) => row.slug));
  const present = new Map<string, boolean>();
  for (const workflow of workflows) {
    if (workflow.skillId) {
      const slug = slugsById.get(workflow.skillId)?.trim().toLowerCase();
      present.set(workflow.id, Boolean(slug && existingSlugs.has(slug)));
    } else {
      const named = catalogEntry(workflow.slug)?.skill;
      const slug = named?.trim().toLowerCase();
      present.set(workflow.id, Boolean(slug && existingSlugs.has(slug)));
    }
  }
  return present;
}

/** The tree a workflow's approval covers, and what stands between it and a run. */
export async function workflowTree(db: Db, workflow: Workflow): Promise<WorkflowTree | undefined> {
  const parent = await workflowSkill(db, workflow);
  if (!parent) return undefined;
  const approved = workflow.approvedTree ?? {};
  const blockers: string[] = [];
  let approvable = true;
  const describe = async (skill: SkillRecord, role: TreeSkill["role"]): Promise<TreeSkill> => {
    const problems = skillDefinitionProblems(skill);
    const capabilities = await Promise.all(skill.capabilities.map(async capability => {
      const resolved = await resolvePermission(db, workflow.id, capability);
      const answered = resolved.scope !== "default" && resolved.mode !== "ask";
      if (!answered) {
        blockers.push(`"${capability}" (declared by ${skill.slug}) has no allow or deny yet`);
        approvable = false;
      }
      return {
        capability,
        mode: resolved.mode,
        answered
      };
    }));
    if (!skill.enabled) {
      blockers.push(`the skill ${skill.slug} is switched off`);
      approvable = false;
    }
    if (problems.length) {
      blockers.push(`the skill ${skill.slug} is not sound: ${problems.join("; ")}`);
      approvable = false;
    }
    const approvedRevision = approved[skill.slug] ?? null;
    if (approvedRevision === null) blockers.push(`the skill ${skill.slug} has not been approved for this workflow`);else if (approvedRevision !== skill.revision) blockers.push(`the skill ${skill.slug} has changed since it was approved`);
    return {
      slug: skill.slug,
      title: skill.title,
      description: skill.description,
      role,
      revision: skill.revision,
      approvedRevision,
      enabled: skill.enabled,
      toolGroups: skill.toolGroups,
      capabilities,
      maxSteps: skill.maxSteps,
      problems
    };
  };
  const skills = [await describe(parent, "parent")];
  for (const slug of parent.subagentSkills) {
    const child = await getSkillBySlug(db, slug, {
      includeDisabled: true
    });
    if (!child) {
      blockers.push(`the skill ${slug}, which ${parent.slug} may queue, does not exist`);
      approvable = false;
      continue;
    }
    skills.push(await describe(child, "subagent"));
  }
  return {
    skills,
    blockers,
    approvable
  };
}
export class NotApprovableError extends Error {
  constructor(slug: string, blockers: readonly string[]) {
    super(`Workflow "${slug}" cannot be approved yet: ${blockers.join("; ")}.`);
    this.name = "NotApprovableError";
  }
}

/**
 * Approve the tree as it stands now: every skill at its current revision.
 * Refused while a capability is unanswered or a skill is missing, off or
 * unsound, because approving would not make it runnable.
 */
export async function approveWorkflowTree(db: Db, slug: string, now: Date = new Date()): Promise<WorkflowTree> {
  const [workflow] = await db.select().from(s.workflows).where(eq(s.workflows.slug, slug)).limit(1);
  if (!workflow) throw new NotApprovableError(slug, ["there is no such workflow"]);
  const tree = await workflowTree(db, workflow);
  if (!tree) throw new NotApprovableError(slug, ["it is not run by a skill"]);
  if (!tree.approvable) throw new NotApprovableError(slug, tree.blockers);
  await db.update(s.workflows).set({
    approvedTree: Object.fromEntries(tree.skills.map(skill => [skill.slug, skill.revision])),
    approvedAt: now
  }).where(eq(s.workflows.id, workflow.id));
  return (await workflowTree(db, {
    ...workflow,
    approvedTree: Object.fromEntries(tree.skills.map(skill => [skill.slug, skill.revision]))
  }))!;
}

/**
 * Point each catalogued workflow at the skill its entry names.
 *
 * Additive, like seeding the built-in skills it follows: a workflow already
 * linked is left alone, and so is one a person has approved. A workflow linked
 * here for the first time is approved at the revisions the skills ship with:
 * it is the work this build ships, under the permissions the row already has.
 * An edit to either skill afterwards asks for approval again.
 */
export async function linkCatalogSkills(db: Db, now: Date = new Date()): Promise<{ linked: string[] }> {
  const linked: string[] = [];
  for (const entry of WORKFLOW_CATALOG) {
    const [workflow] = await db.select().from(s.workflows).where(eq(s.workflows.slug, entry.slug)).limit(1);
    const skill = await getSkillBySlug(db, entry.skill, {
      includeDisabled: true
    });
    if (!workflow || !skill || workflow.skillId) continue;
    const tree = await workflowTree(db, {
      ...workflow,
      skillId: skill.id
    });
    await db.update(s.workflows).set({
      skillId: skill.id,
      ...(workflow.approvedTree || !tree ? {} : {
        approvedTree: Object.fromEntries(tree.skills.map(item => [item.slug, item.revision])),
        approvedAt: now
      })
    }).where(eq(s.workflows.id, workflow.id));
    linked.push(entry.slug);
  }
  return {
    linked
  };
}
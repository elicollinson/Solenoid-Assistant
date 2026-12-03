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
import { eq } from "drizzle-orm";
import { skillDefinitionProblems } from "@elicollinson/solenoid-engine";
import type { Db } from "../../db";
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
  capabilities: Array<{ capability: string; mode: "allow" | "ask" | "deny"; answered: boolean }>;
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
export function workflowSkill(db: Db, workflow: Pick<Workflow, "skillId" | "slug">): SkillRecord | undefined {
  if (workflow.skillId) {
    const [row] = db.select({ slug: s.skills.slug }).from(s.skills).where(eq(s.skills.id, workflow.skillId)).limit(1).all();
    return row ? getSkillBySlug(db, row.slug, { includeDisabled: true }) : undefined;
  }
  const named = catalogEntry(workflow.slug)?.skill;
  return named ? getSkillBySlug(db, named, { includeDisabled: true }) : undefined;
}

/** Whether a workflow is run by a skill rather than by code. */
export const isSkillWorkflow = (db: Db, workflow: Pick<Workflow, "skillId" | "slug">): boolean =>
  workflowSkill(db, workflow) !== undefined;

/** The tree a workflow's approval covers, and what stands between it and a run. */
export function workflowTree(db: Db, workflow: Workflow): WorkflowTree | undefined {
  const parent = workflowSkill(db, workflow);
  if (!parent) return undefined;
  const approved = workflow.approvedTree ?? {};
  const blockers: string[] = [];
  let approvable = true;

  const describe = (skill: SkillRecord, role: TreeSkill["role"]): TreeSkill => {
    const problems = skillDefinitionProblems(skill);
    const capabilities = skill.capabilities.map((capability) => {
      const resolved = resolvePermission(db, workflow.id, capability);
      const answered = resolved.scope !== "default" && resolved.mode !== "ask";
      if (!answered) {
        blockers.push(`"${capability}" (declared by ${skill.slug}) has no allow or deny yet`);
        approvable = false;
      }
      return { capability, mode: resolved.mode, answered };
    });
    if (!skill.enabled) {
      blockers.push(`the skill ${skill.slug} is switched off`);
      approvable = false;
    }
    if (problems.length) {
      blockers.push(`the skill ${skill.slug} is not sound: ${problems.join("; ")}`);
      approvable = false;
    }
    const approvedRevision = approved[skill.slug] ?? null;
    if (approvedRevision === null) blockers.push(`the skill ${skill.slug} has not been approved for this workflow`);
    else if (approvedRevision !== skill.revision) blockers.push(`the skill ${skill.slug} has changed since it was approved`);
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
      problems,
    };
  };

  const skills = [describe(parent, "parent")];
  for (const slug of parent.subagentSkills) {
    const child = getSkillBySlug(db, slug, { includeDisabled: true });
    if (!child) {
      blockers.push(`the skill ${slug}, which ${parent.slug} may queue, does not exist`);
      approvable = false;
      continue;
    }
    skills.push(describe(child, "subagent"));
  }
  return { skills, blockers, approvable };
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
export function approveWorkflowTree(db: Db, slug: string, now: Date = new Date()): WorkflowTree {
  const [workflow] = db.select().from(s.workflows).where(eq(s.workflows.slug, slug)).limit(1).all();
  if (!workflow) throw new NotApprovableError(slug, ["there is no such workflow"]);
  const tree = workflowTree(db, workflow);
  if (!tree) throw new NotApprovableError(slug, ["it is not run by a skill"]);
  if (!tree.approvable) throw new NotApprovableError(slug, tree.blockers);
  db.update(s.workflows)
    .set({ approvedTree: Object.fromEntries(tree.skills.map((skill) => [skill.slug, skill.revision])), approvedAt: now })
    .where(eq(s.workflows.id, workflow.id))
    .run();
  return workflowTree(db, { ...workflow, approvedTree: Object.fromEntries(tree.skills.map((skill) => [skill.slug, skill.revision])) })!;
}

/**
 * Point each catalogued workflow that has moved to a skill at that skill.
 *
 * Additive, like seeding the built-in skills it follows: a workflow already
 * linked is left alone, and so is one a person has approved. A workflow linked
 * here for the first time is approved at the revisions the skills ship with:
 * it is the same work the code workflow did, under the permissions it already
 * has. An edit to either skill afterwards asks for approval again.
 */
export function linkCatalogSkills(db: Db, now: Date = new Date()): { linked: string[] } {
  const linked: string[] = [];
  for (const entry of WORKFLOW_CATALOG) {
    if (!entry.skill) continue;
    const [workflow] = db.select().from(s.workflows).where(eq(s.workflows.slug, entry.slug)).limit(1).all();
    const skill = getSkillBySlug(db, entry.skill, { includeDisabled: true });
    if (!workflow || !skill || workflow.skillId) continue;
    const tree = workflowTree(db, { ...workflow, skillId: skill.id });
    db.update(s.workflows)
      .set({
        skillId: skill.id,
        ...(workflow.approvedTree || !tree
          ? {}
          : { approvedTree: Object.fromEntries(tree.skills.map((item) => [item.slug, item.revision])), approvedAt: now }),
      })
      .where(eq(s.workflows.id, workflow.id))
      .run();
    linked.push(entry.slug);
  }
  return { linked };
}

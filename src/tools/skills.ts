// The `skills` tool group: read, create, update, and delete first-class
// reusable skills stored in the local SQLite `skills` table.
import { SKILL_NAME_RE } from "@elicollinson/solenoid-engine";
import { z } from "zod";
import { defineTool } from "../core/tools";
import { defineToolGroup } from "../core/toolGroups";
import { describeTable } from "../db/schemaDoc";
import * as s from "../db/schema";
import {
  createSkill,
  deleteSkill,
  getSkillBySlug,
  listSkills,
  updateSkill,
} from "../db/skills";
import { TOOL_GROUP_CATALOG, type ToolGroupContext } from "./groups";

const slugSchema = z
  .string()
  .trim()
  .toLowerCase()
  .regex(
    SKILL_NAME_RE,
    "Must start with a lowercase letter and contain only a-z, 0-9, _ or - (e.g. 'morning-briefing')",
  );

const paramValue = z.union([z.string(), z.number(), z.boolean()]);
const inputFieldSchema = z.union([
  z.strictObject({
    name: z.string().min(1),
    label: z.string().min(1),
    kind: z.enum(["text", "number", "boolean"]),
    required: z.boolean().optional(),
    default: paramValue
      .optional()
      .describe("The value a run gets when none is given, of the input's own kind. Leave the field out when there is no default: an optional input with none is simply absent from the run. Never the text 'false', 'none' or an empty string to mean no default."),
    help: z.string().optional(),
  }).refine(
    (field) => field.default === undefined || (field.kind === "text" ? typeof field.default === "string" && !["", "false", "none", "null"].includes(field.default.trim().toLowerCase()) : typeof field.default === field.kind),
    { message: "default must be a value of the input's kind. Leave default out when the input has none.", path: ["default"] },
  ),
  z.strictObject({
    name: z.string().min(1),
    label: z.string().min(1),
    kind: z.literal("ref"),
    accepts: z.array(z.enum(["text", "image", "audio"])).min(1),
    required: z.boolean().optional(),
    max: z.number().int().min(1).max(100).optional(),
    help: z.string().optional(),
  }),
]);
const outputFieldSchema = z.union([
  z.strictObject({
    name: z.string().min(1),
    kind: z.enum(["text", "number", "boolean"]),
    description: z.string().optional(),
    required: z.boolean().optional(),
  }),
  z.strictObject({
    name: z.string().min(1),
    kind: z.literal("enum"),
    values: z.array(z.string().min(1)).min(1),
    description: z.string().optional(),
    required: z.boolean().optional(),
  }),
]);

/**
 * The fields that say how a skill runs unattended, as a workflow or as a
 * subagent of one. All optional: a skill used only in chat needs none.
 */
const unattendedFields = {
  capabilities: z
    .array(z.string().regex(/^[a-z][a-z0-9-]*\.write$/, "A capability looks like 'collections.write'"))
    .optional()
    .describe("The writes this skill may attempt when it runs unattended, e.g. ['collections.write']. Declaring one grants nothing: the person approves each separately. A write not declared here is refused."),
  inputs: z
    .array(inputFieldSchema)
    .optional()
    .describe("What the skill takes. Plain parameters are kind text, number or boolean. Content (an image, a block of text) is one field of kind 'ref' with the media it accepts; content is never a parameter."),
  output: z
    .array(outputFieldSchema)
    .optional()
    .describe("What the skill answers with when it runs unattended. A field of kind 'enum' is tallied for the workflow that queued it. Omit for a skill whose answer is its text."),
  maxSteps: z
    .number()
    .int()
    .min(1)
    .max(200)
    .optional()
    .describe("Model calls per turn when it runs unattended. The only limit: there is no time limit. Defaults to 25."),
  onFlaggedOutput: z
    .enum(["withhold", "stop"])
    .optional()
    .describe("What a tool result flagged as a prompt injection does to an unattended run: 'withhold' keeps the result from the model and carries on (the default); 'stop' ends the run there. Use 'stop' for a skill whose whole input is other people's text."),
  toolBudgets: z
    .record(z.string(), z.number().int().min(1).max(1000))
    .optional()
    .describe("The most calls one unattended run may make to the tools of a group, by group name, e.g. {\"tavily\": 6}. A call past the budget is answered with the budget being spent and is not run. Omit for no limit beyond maxSteps."),
  subagentSkills: z
    .array(slugSchema)
    .optional()
    .describe("Slugs of the skills this one may queue as subagents. Only a workflow's parent skill names any."),
};

export function skillsGroup(context: ToolGroupContext) {
  // Read from the catalog when the group is built, not kept by hand: a group
  // added there is at once one a skill may name. Inside the factory because
  // ./groups.ts imports this file.
  const toolGroupsSchema = z
    .array(z.enum(Object.keys(TOOL_GROUP_CATALOG) as [string, ...string[]]))
    .describe("Solenoid tool groups the skill uses. In chat they unlock with the skill; when the skill runs unattended they are its whole tool set. Empty for a pure prose skill.");

  return defineToolGroup({
    name: "skills",
    title: "Reusable skills",
    summary:
      "Read, create, update, or remove reusable Solenoid skills and slash commands stored in the local skills table.",
    purpose:
      "Skills are reusable playbooks stored in SQLite that Solenoid can load on demand via open_skill or invoke directly via /<slug> in chat. Each skill holds a concise trigger description, full instructions, and optional paired tool groups. A skill is also the definition of a workflow's work: the same record says which writes it may attempt unattended, what it takes, what it answers with and which skills it may queue as subagents.",
    guidance:
      "Always call skills_list before creating a new skill to avoid duplicates and match existing conventions. Creating, updating, or deleting a skill is a write and will pause for the user's explicit approval. Built-in skills may be updated or disabled but cannot be deleted. Editing a skill bumps its revision: work already queued against it fails as 'skill changed', and any workflow with it in its tree needs approving again before it runs. A skill never grants itself anything: capabilities only declare what it may attempt.",
    shape: {
      singular: "skill",
      spine: describeTable(s.skills, {
        id: null,
        slug: "Unique lowercase identifier used by open_skill and /<slug> slash commands",
        title: "Short human-readable display name shown in the slash picker",
        description: "One-line trigger description visible before the skill is opened",
        instructions: "Full playbook loaded on demand when the skill is opened or invoked",
        toolGroups: "JSON list of Solenoid tool group names unlocked alongside this skill",
        slashCommand: "Whether /<slug> direct invocation is enabled in chat",
        enabled: "Whether the skill is active and discoverable",
        source: "'builtin' for seeded defaults or 'user' for custom skills",
        capabilities: "JSON list of the writes it may attempt unattended, e.g. collections.write; a declaration, not a grant",
        inputs: "JSON list of its input fields: plain parameters, and at most one 'ref' field for content",
        output: "JSON list of the fields of its unattended answer, or null when its answer is its text",
        maxSteps: "Model calls per turn when it runs unattended",
        toolBudgets: "JSON map of tool group to the most calls one unattended run may make to it",
        onFlaggedOutput: "What a flagged tool result does to a run of it: withhold keeps the result from the model and carries on, stop ends the run",
        subagentSkills: "JSON list of skill slugs it may queue as subagents",
        revision: "Incremented on every edit to what the skill is or does",
        createdAt: null,
        updatedAt: null,
      }),
    },
    tools: [
      defineTool({
        name: "skills_list",
        kind: "read",
        description:
          "List reusable skills stored in SQLite (slug, title, description, toolGroups, slashCommand, enabled, source). Omit full instructions to keep results compact; call skills_get to inspect one skill in full.",
        schema: z.strictObject({
          includeDisabled: z
            .boolean()
            .optional()
            .describe("Include disabled skills too (defaults to false)"),
        }),
        execute: async ({ includeDisabled }) => ({
          skills: (await listSkills(context.db, { includeDisabled: Boolean(includeDisabled) })).map(
            (skill) => ({
              slug: skill.slug,
              title: skill.title,
              description: skill.description,
              toolGroups: skill.toolGroups,
              slashCommand: skill.slashCommand,
              enabled: skill.enabled,
              source: skill.source,
              capabilities: skill.capabilities,
              subagentSkills: skill.subagentSkills,
              revision: skill.revision,
            }),
          ),
        }),
      }),
      defineTool({
        name: "skills_get",
        kind: "read",
        description:
          "Read one reusable skill by slug, including its full instructions and paired toolGroups.",
        schema: z.strictObject({
          slug: slugSchema.describe("Slug of the skill to inspect"),
          includeDisabled: z.boolean().optional(),
        }),
        execute: async ({ slug, includeDisabled }) => {
          const skill = await getSkillBySlug(context.db, slug, {
            includeDisabled: Boolean(includeDisabled),
          });
          if (!skill) {
            return { found: false, error: `No skill named "${slug}" found.` };
          }
          return {
            found: true,
            skill: {
              slug: skill.slug,
              title: skill.title,
              description: skill.description,
              instructions: skill.instructions,
              toolGroups: skill.toolGroups,
              slashCommand: skill.slashCommand,
              enabled: skill.enabled,
              source: skill.source,
              capabilities: skill.capabilities,
              inputs: skill.inputs,
              output: skill.output ?? null,
              maxSteps: skill.maxSteps,
              subagentSkills: skill.subagentSkills,
              revision: skill.revision,
            },
          };
        },
      }),
      defineTool({
        name: "skills_create",
        kind: "write",
        description:
          "Save a new reusable skill into the local skills table so it becomes available via open_skill and /<slug> in chat. Always inspect existing skills first and describe the skill clearly before calling.",
        schema: z.strictObject({
          slug: slugSchema.describe("Unique lowercase slug, e.g. 'weekly-review'"),
          title: z.string().trim().min(1).max(120).describe("Short display title"),
          description: z
            .string()
            .trim()
            .min(1)
            .max(500)
            .describe("Clear one-line description of what this skill does and when to trigger it"),
          instructions: z
            .string()
            .trim()
            .min(1)
            .max(20_000)
            .describe("Full procedural playbook instructions"),
          toolGroups: toolGroupsSchema.optional().default([]),
          slashCommand: z
            .boolean()
            .optional()
            .default(true)
            .describe("Expose as /<slug> in the chat slash picker (defaults to true)"),
          ...unattendedFields,
        }),
        execute: async (args) => {
          const created = await createSkill(context.db, args);
          return {
            created: true,
            slug: created.slug,
            title: created.title,
            slashCommand: created.slashCommand,
            toolGroups: created.toolGroups,
            capabilities: created.capabilities,
            revision: created.revision,
          };
        },
      }),
      defineTool({
        name: "skills_update",
        kind: "write",
        description:
          "Update an existing skill's title, description, instructions, paired toolGroups, slashCommand flag, or enabled state.",
        schema: z.strictObject({
          slug: slugSchema.describe("Slug of the existing skill to update"),
          title: z.string().trim().min(1).max(120).optional(),
          description: z.string().trim().min(1).max(500).optional(),
          instructions: z.string().trim().min(1).max(20_000).optional(),
          toolGroups: toolGroupsSchema.optional(),
          slashCommand: z.boolean().optional(),
          enabled: z.boolean().optional(),
          ...unattendedFields,
        }),
        execute: async ({ slug, ...patch }) => {
          const updated = await updateSkill(context.db, slug, patch);
          return {
            updated: true,
            slug: updated.slug,
            title: updated.title,
            enabled: updated.enabled,
            slashCommand: updated.slashCommand,
            toolGroups: updated.toolGroups,
            capabilities: updated.capabilities,
            revision: updated.revision,
          };
        },
      }),
      defineTool({
        name: "skills_delete",
        kind: "write",
        description:
          "Permanently delete a user-created skill by slug. Built-in skills cannot be deleted (disable them via skills_update instead).",
        schema: z.strictObject({
          slug: slugSchema.describe("Slug of the user-created skill to delete"),
        }),
        execute: ({ slug }) => deleteSkill(context.db, slug),
      }),
    ],
  });
}

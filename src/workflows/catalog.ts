// What this service can actually run, described rather than executed.
//
// One entry per workflow with real code behind it. This file is deliberately
// import-light — types and literals only — because three very different places
// read it and none of them should drag in an agent, a model route or an ONNX
// session just to answer "what is on the list":
//
//   * src/workflows/sync.ts writes these rows into the `workflows` table, so
//     the Workflows surface lists them beside the design's fixtures;
//   * src/db/queries/workflows.ts marks a row runnable and hands the detail
//     pane the arguments its trigger form draws;
//   * src/workflows/registry.ts pairs each slug with the function that runs it.
//
// The split is the point: the catalog says what exists, the registry says what
// happens. A workflow missing from the registry is a list entry with a disabled
// Run button rather than a button that throws.
import type { WorkflowInputField } from "../shared/workflows";

export type { WorkflowInputField, WorkflowInputKind } from "../shared/workflows";

export interface WriteCapabilityInfo {
  capability: string;
  label: string;
  description: string;
  tools: readonly string[];
}

export const KNOWN_WRITE_CAPABILITIES: readonly WriteCapabilityInfo[] = [
  {
    capability: "collections.write",
    label: "Collections",
    description: "Save screenshot discoveries and source receipts to Collections",
    tools: ["collections_save_screenshot"],
  },
  { capability: "github.write", label: "GitHub Incidents", description: "Create evidence-based log incident issues in the configured repository", tools: ["github_create_incident", "github_file_incident"] },
  {
    capability: "okf.write",
    label: "OKF Memory",
    description: "Write facts, summaries, and memories to the local OKF store",
    tools: ["okf_create", "okf_patch", "okf_move", "okf_deprecate", "okf_apply_reflection"],
  },
  {
    capability: "calendar.write",
    label: "Calendar Events",
    description: "Create, modify, move, and cancel calendar events",
    tools: [
      "calendar_create_event",
      "calendar_update_event",
      "calendar_delete_event",
      "calendar_move_event",
      "calendar_cancel_event",
    ],
  },
  {
    capability: "reminders.write",
    label: "Reminders",
    description: "Create, update, delete, and complete reminders",
    tools: [
      "reminders_create",
      "reminders_update",
      "reminders_delete",
      "reminders_mark_complete",
    ],
  },
  {
    capability: "recommendations.write",
    label: "Recommendations",
    description: "Propose, archive, and update recommendations",
    tools: [
      "recommendations_create",
      "recommendations_archive",
      "recommendations_update_confidence",
      "recommendations_annotate",
      "recommendations_snooze",
    ],
  },
  {
    capability: "activity.write",
    label: "Activity Notes",
    description: "Annotate and log notes to activity items",
    tools: ["activity_annotate"],
  },
  {
    capability: "workflows.write",
    label: "Workflow Control",
    description: "Pause workflows, adjust schedules, or set instructions",
    tools: [
      "workflows_pause",
      "workflows_set_instructions",
      "workflows_set_summary",
      "workflows_set_schedule",
      "workflows_set_permissions",
    ],
  },
  {
    capability: "skills.write",
    label: "Reusable Skills",
    description: "Create, update, or remove reusable skills and slash commands",
    tools: ["skills_create", "skills_update", "skills_delete"],
  },
];

const CAPABILITIES_BY_NAME = new Map(KNOWN_WRITE_CAPABILITIES.map((c) => [c.capability, c]));

export function writeCapabilityInfo(capability: string): WriteCapabilityInfo {
  const existing = CAPABILITIES_BY_NAME.get(capability);
  if (existing) return existing;
  const family = capability.replace(/\.write$/, "");
  return {
    capability,
    label: `${family.charAt(0).toUpperCase()}${family.slice(1)} Write`,
    description: `Write tools in the ${family} family`,
    tools: [],
  };
}

export interface WorkflowCatalogEntry {
  /** Stable, URL-safe, and the primary key the UI routes on. */
  slug: string;
  name: string;
  /** What it is for, in one line. Drawn where a workflow has no run to
   *  summarise yet, which is every one of these on a fresh database. */
  description: string;
  trigger: "schedule" | "on_demand";
  /** The words the table's cadence column shows. */
  cadence: string;
  /** Set only where a schedule genuinely fires it. */
  rrule: string | null;
  /**
   * What this workflow may do unaccompanied, as it SHIPS.
   *
   * Seeded into `workflow_permissions` on the first `db:sync-workflows` and
   * never touched again — the same bargain as `rrule`, and for the same reason:
   * the row is a decision somebody made and this file does not get to overrule
   * it on the next sync.
   *
   * A capability nobody lists is `ask` (see ../workflows/permissions.ts), so
   * every entry below is a write this service ALREADY makes on its own. Writing
   * them down is the point: they were implicit, which meant there was nothing
   * to revoke and nothing to read.
   */
  permissions?: readonly { capability: string; mode: "allow" | "ask" | "deny" }[];
  inputs: readonly WorkflowInputField[];
  /**
   * The skill a run of this workflow is a run of, once it has moved off the
   * code in ./registry.ts. Its row is linked to that skill when the built-in
   * skills are seeded (see ../workflows/v2/link.ts), and from then on a run is
   * a parent agent queueing subagents rather than a function call.
   */
  skill?: string;
}

/** A field with the nulls filled in, so an entry below reads as its own shape. */
function field(
  name: string,
  label: string,
  options: Partial<Omit<WorkflowInputField, "name" | "label">> = {},
): WorkflowInputField {
  return {
    name,
    label,
    kind: options.kind ?? "text",
    required: options.required ?? false,
    placeholder: options.placeholder ?? null,
    default: options.default ?? null,
    help: options.help ?? null,
  };
}

export const WORKFLOW_CATALOG: readonly WorkflowCatalogEntry[] = [
  { slug: "okf-reflection", name: "Memory reflection", description: "Connect related memories and update OKF with cited syntheses, preserving original accounts.", trigger: "on_demand", cadence: "On demand", rrule: null, permissions: [{ capability: "okf.write", mode: "allow" }], inputs: [] },
  {
    slug: "log-monitoring",
    name: "Service log monitoring",
    description: "Analyze all VictoriaLogs services together, correlate failures, and file actionable incidents with sanitized evidence and duplicate prevention.",
    trigger: "schedule",
    cadence: "Hourly",
    rrule: "FREQ=HOURLY;BYMINUTE=0",
    permissions: [{ capability: "github.write", mode: "allow" }],
    skill: "log-monitoring",
    inputs: [field("dryRun", "Dry run", { kind: "text", default: "false", help: "Preview incidents without publishing or advancing scan progress." })],
  },
  {
    slug: "message-extraction",
    name: "iMessage extraction",
    description:
      "Read the iMessage window, screen every conversation for injected instructions, pull out action items and summaries, and offer what is worth keeping to memory.",
    trigger: "on_demand",
    cadence: "On demand",
    rrule: null,
    // It ends by handing what survived the grader to `okfManagerAgent`, which
    // holds okf_create/patch/move/deprecate. That is the whole point of the
    // workflow, so it ships allowed — and is now a rule you can turn off.
    permissions: [{ capability: "okf.write", mode: "allow" }],
    inputs: [
      field("start", "From", {
        kind: "datetime",
        help: "Leave both blank and I read the last 24 hours.",
      }),
      field("end", "To", { kind: "datetime", help: "Defaults to now." }),
    ],
  },
  {
    slug: "screenshot-classification",
    name: "Screenshot classification",
    description:
      "Describe the screenshots taken in a window with the vision model, one at a time, and classify each as a book, film, show, game, music — or reject it. Reads the Photos library; writes nothing.",
    trigger: "on_demand",
    cadence: "On demand",
    rrule: null,
    // None, and the description says why: the classifier agent holds no tools
    // at all. "Writes nothing" is a claim this makes enforceable rather than
    // merely true today.
    inputs: [
      field("start", "From", {
        kind: "datetime",
        help: "Leave both blank and I go through the last 24 hours.",
      }),
      field("end", "To", { kind: "datetime", help: "Defaults to now." }),
    ],
  },
  {
    slug: "screenshot-ingestion",
    name: "Screenshot ingestion",
    description:
      "Go through the screenshots taken in a window, oldest first, one at a time: classify each, source a content card for everything that isn't rejected, and save it into your app-owned Collections. Screenshots already in Collections are passed over.",
    trigger: "on_demand",
    cadence: "On demand",
    rrule: null,
    // Web search is a read (../tools/tavily.ts) and is never gated.
    permissions: [{ capability: "collections.write", mode: "allow" }],
    skill: "screenshot-ingestion",
    inputs: [
      field("start", "From", {
        kind: "datetime",
        help: "Leave both blank and I go through the last 24 hours.",
      }),
      field("end", "To", { kind: "datetime", help: "Defaults to now." }),
    ],
  },
  {
    slug: "safety-classification",
    name: "Prompt-injection screen",
    description:
      "Chunk a piece of text and score every chunk for injected instructions, reporting the most concerning one.",
    trigger: "on_demand",
    cadence: "On demand",
    rrule: null,
    inputs: [
      field("input", "Text to screen", {
        kind: "textarea",
        required: true,
        placeholder: "Paste whatever you want me to look at.",
      }),
      field("maxLength", "Words per chunk", { kind: "number", default: 40 }),
    ],
  },
  {
    slug: "weather-briefing",
    name: "Weather briefing",
    description:
      "The demo tool-using agent: look up a city's weather and write it up.",
    trigger: "schedule",
    cadence: "Daily, 07:00",
    // The schedule this one SHIPS with. Seeded into `workflow_schedules` on the
    // first `db:sync-workflows` and never touched again — the row is the truth
    // after that, and moving it through the screen or by asking the agent is a
    // decision this file does not get to overrule on the next restart.
    rrule: "FREQ=DAILY;BYHOUR=7;BYMINUTE=0",
    inputs: [field("city", "City", { required: true, default: "San Francisco" })],
  },
];

const BY_SLUG = new Map(WORKFLOW_CATALOG.map((entry) => [entry.slug, entry]));

/** The entry for a slug, or undefined for a workflow with no code behind it. */
export function catalogEntry(slug: string): WorkflowCatalogEntry | undefined {
  return BY_SLUG.get(slug);
}

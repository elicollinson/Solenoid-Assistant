// What this service can actually run, described rather than executed.
//
// One entry per workflow this build ships. This file is deliberately
// import-light — types and literals only — because three very different places
// read it and none of them should drag in an agent, a model route or an ONNX
// session just to answer "what is on the list":
//
//   * src/workflows/sync.ts writes these rows into the `workflows` table, so
//     the Workflows surface lists them beside the design's fixtures;
//   * src/db/queries/workflows.ts hands the detail pane the description and
//     the arguments its trigger form draws;
//   * src/workflows/v2/link.ts points each row at the skill its entry names.
//
// The catalog says what exists and the skill says what happens: a run is a
// parent agent working from that skill, queued to the worker. A row with no
// skill behind it is a list entry with a disabled Run button rather than a
// button that throws.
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
    tools: ["okf_create", "okf_patch", "okf_move", "okf_deprecate", "okf_apply_reflection", "okf_save_reflection"],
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
  {
    capability: "email.write",
    label: "Email Spam List",
    description: "Add or remove sender, domain, and subject rules on the email spam blocklist",
    tools: ["email_spam_add", "email_spam_remove"],
  },
  {
    capability: "pipes.write",
    label: "Ingestion Pipes",
    description: "Create, update, pause, or delete DB-configured web/RSS/API ingestion pipes",
    tools: ["pipes_create", "pipes_update", "pipes_set_enabled", "pipes_delete"],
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
   * The skill a run of this workflow is a run of. Its row is linked to that
   * skill when the built-in skills are seeded (see ../workflows/v2/link.ts),
   * and a run is a parent agent working from it, queueing subagents where the
   * skill names any.
   */
  skill: string;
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
  { slug: "okf-reflection", name: "Memory reflection", description: "Connect related memories and update OKF with cited syntheses, preserving original accounts.", trigger: "on_demand", cadence: "On demand", rrule: null, permissions: [{ capability: "okf.write", mode: "allow" }], inputs: [], skill: "memory-reflection" },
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
    // It ends by writing what is worth keeping to memory. That is the whole
    // point of the workflow, so it ships allowed — and is a rule you can turn
    // off.
    permissions: [{ capability: "okf.write", mode: "allow" }],
    skill: "message-extraction",
    inputs: [
      field("start", "From", {
        kind: "datetime",
        help: "Leave both blank and I read the last 24 hours.",
      }),
      field("end", "To", { kind: "datetime", help: "Defaults to now." }),
    ],
  },
  {
    slug: "email-extraction",
    name: "Email extraction",
    description:
      "Read synced email threads across accounts in a window (excluding bulk mail), pull out action items, bookings, and summaries, and offer durable facts to memory.",
    trigger: "on_demand",
    cadence: "On demand",
    rrule: null,
    permissions: [{ capability: "okf.write", mode: "allow" }],
    skill: "email-extraction",
    inputs: [
      field("start", "From", {
        kind: "datetime",
        help: "Leave both blank and I read the last 24 hours.",
      }),
      field("end", "To", { kind: "datetime", help: "Defaults to now." }),
      field("account", "Account", {
        kind: "text",
        placeholder: "All accounts",
        help: "Optional account slug (e.g. icloud, gmail-personal). Leave blank for every account.",
      }),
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
    slug: "web-digest",
    name: "Web & feed digest",
    description:
      "Triage new pre-screened items from DB-configured ingestion pipes (RSS/Atom, JSON APIs, webhooks, standing searches) in two stages, write a dated digest to OKF, and propose Recommendations for actionable hits.",
    trigger: "on_demand",
    cadence: "On demand",
    rrule: null,
    permissions: [
      { capability: "okf.write", mode: "allow" },
      { capability: "recommendations.write", mode: "allow" },
    ],
    skill: "web-digest",
    inputs: [
      field("topic", "Topic", {
        kind: "text",
        placeholder: "news",
        help: "Logical pipe topic to digest (e.g. news, ai-models, jobs). Leave blank for all enabled pipes.",
      }),
      field("focus", "Focus", {
        kind: "text",
        required: true,
        default: "major tech news, AI developments, and actionable updates",
        help: "What matters most for this digest or tracker.",
      }),
      field("since", "From", {
        kind: "datetime",
        help: "Leave blank to resume from the workflow watermark (or last 24 hours on first run).",
      }),
      field("until", "To", { kind: "datetime", help: "Defaults to now." }),
    ],
  },
];

const BY_SLUG = new Map(WORKFLOW_CATALOG.map((entry) => [entry.slug, entry]));

/** The entry for a slug, or undefined for a workflow this build does not ship. */
export function catalogEntry(slug: string): WorkflowCatalogEntry | undefined {
  return BY_SLUG.get(slug);
}

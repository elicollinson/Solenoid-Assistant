// First-class SQLite skills store, built-in seeding, `skills` tool group,
// `GET /api/chat/skills` route, and end-to-end `SessionCoordinator` integration
// (direct `/<slug>` invocation + autonomous `open_skill` discovery).
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AppSettingsSchema,
  OPEN_SKILL,
  createHarness,
  toolName,
  type ChatMessage,
  type ChatOptions,
  type ChatProvider,
} from "@elicollinson/solenoid-engine";
import { createChatProfile } from "../agents/chat";
import { SessionCoordinator } from "../chat/coordinator";
import { DrizzleCheckpointStore } from "./chatCheckpoints";
import type { Db } from "./index";
import { createTestDb } from "./test";
import * as s from "./schema";
import { startConversation } from "./mutations/chat";
import {
  DrizzleSkillStore,
  InvalidSkillError,
  InvalidSkillSlugError,
  NoSuchSkillError,
  SkillAlreadyExistsError,
  createSkill,
  deleteSkill,
  ensureBuiltinSkills,
  getSkillBySlug,
  listSkills,
  updateSkill,
  workflowSkillSource,
} from "./skills";
import { createChatRoutes } from "../http/routes/chat";
import type { ChatEvent } from "../shared/chat";
import { compileToolGroup } from "../tools/groupAdapter";
import { skillsGroup } from "../tools/skills";

type ScriptStep =
  | ChatMessage
  | ((messages: ChatMessage[], opts: ChatOptions) => ChatMessage | Promise<ChatMessage>);

class ScriptedProvider implements ChatProvider {
  readonly providerName = "scripted";
  readonly calls: ChatMessage[][] = [];
  readonly offered: string[][] = [];

  constructor(private readonly steps: ScriptStep[]) {}

  async chat(messages: ChatMessage[], opts: ChatOptions): Promise<ChatMessage> {
    this.calls.push(messages.map((m) => ({ ...m })));
    this.offered.push(opts.tools.map((t) => t.function.name));
    const step = this.steps.shift();
    if (!step) throw new Error(`ScriptedProvider exhausted at call ${this.calls.length}`);
    const msg = typeof step === "function" ? await step(messages, opts) : step;
    if (msg.content) opts.onDelta?.({ type: "text", text: msg.content });
    return msg;
  }
}

class EventCollector {
  readonly events: ChatEvent[] = [];
  private readonly waiters: Array<{
    predicate: (event: ChatEvent) => boolean;
    resolve: (event: ChatEvent) => void;
    reject: (err: Error) => void;
    timer: ReturnType<typeof setTimeout>;
  }> = [];

  readonly listener = (event: ChatEvent): void => {
    this.events.push(event);
    for (let i = this.waiters.length - 1; i >= 0; i--) {
      const waiter = this.waiters[i]!;
      if (waiter.predicate(event)) {
        clearTimeout(waiter.timer);
        this.waiters.splice(i, 1);
        waiter.resolve(event);
      }
    }
  };

  waitFor<T extends ChatEvent = ChatEvent>(
    predicate: (event: ChatEvent) => event is T,
    timeoutMs = 5_000,
    fromIndex = 0,
  ): Promise<T> {
    for (let i = fromIndex; i < this.events.length; i++) {
      const existing = this.events[i]!;
      if (predicate(existing)) return Promise.resolve(existing);
    }
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error(`Timed out waiting for ChatEvent (seen: ${this.events.map((e) => e.type).join(", ")})`));
      }, timeoutMs);
      this.waiters.push({
        predicate,
        resolve: resolve as (event: ChatEvent) => void,
        reject,
        timer,
      });
    });
  }
}

let dir: string;
let db: Db;
let teardown: () => Promise<void>;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "solenoid-skills-"));
  const t = await createTestDb("skills");
  db = t.db;
  teardown = t.teardown;
});

afterEach(async () => {
  await teardown();
  rmSync(dir, { recursive: true, force: true });
});

describe("SQLite skills store and built-in seeding", () => {
  test("ensureBuiltinSkills seeds the built-ins once without overwriting user edits", async () => {
    const first = await ensureBuiltinSkills(db);
    expect(first.added).toBe(14);

    const listed = await listSkills(db);
    expect(listed.map((s) => s.slug)).toEqual(["create-skill", "create-workflow", "digest-conversations", "digest-email-threads", "email-extraction", "extract-conversation", "extract-email-thread", "ingest-screenshot", "intro", "log-monitoring", "memory-reflection", "message-extraction", "reflect-memories", "screenshot-ingestion"]);
    expect(listed.every((s) => s.source === "builtin" && s.enabled)).toBe(true);
    // The two chat can open are slash commands; the two a workflow runs are not.
    expect(listed.filter((s) => s.slashCommand).map((s) => s.slug)).toEqual(["create-skill", "create-workflow", "intro"]);
    expect((await getSkillBySlug(db, "create-skill"))?.toolGroups).toEqual(["skills"]);
    expect((await getSkillBySlug(db, "intro"))?.toolGroups).toEqual(["workflows", "skills"]);

    // User customizes a built-in skill; re-running ensureBuiltinSkills leaves it untouched.
    await updateSkill(db, "intro", { title: "My custom intro", description: "Custom intro description." });
    const second = await ensureBuiltinSkills(db);
    expect(second.added).toBe(0);
    expect((await getSkillBySlug(db, "intro"))?.title).toBe("My custom intro");
    expect((await getSkillBySlug(db, "intro"))?.description).toBe("Custom intro description.");
  });

  test("a skill only a workflow can run is seeded with its declaration and is not offered to chat", async () => {
    await ensureBuiltinSkills(db);
    const child = (await getSkillBySlug(db, "ingest-screenshot"))!;
    expect(child.capabilities).toEqual(["collections.write"]);
    expect(child.inputs).toEqual([{ name: "screenshot", label: "Screenshot", kind: "ref", accepts: ["image"], required: true }]);
    expect(child.output?.[0]).toMatchObject({ name: "outcome", kind: "enum", values: ["saved", "rejected"] });
    expect(child.revision).toBe(1);
    expect((await getSkillBySlug(db, "screenshot-ingestion"))!.subagentSkills).toEqual(["ingest-screenshot"]);

    // It takes content by reference, or queues subagents: chat has neither.
    const chat = new DrizzleSkillStore(db);
    expect((await chat.list()).map((s) => s.slug)).toEqual(["create-skill", "create-workflow", "intro"]);
    expect(await chat.get("ingest-screenshot")).toBeUndefined();
    expect((await chat.listSlashCommands()).map((s) => s.name)).toEqual(["create-skill", "create-workflow", "intro"]);
    // The workflow runtime sees them, switched off or not.
    await updateSkill(db, "ingest-screenshot", { enabled: false });
    expect((await workflowSkillSource(db).get("ingest-screenshot"))?.enabled).toBe(false);
  });

  test("an edit to what a skill is or does bumps its revision; switching it off does not", async () => {
    await ensureBuiltinSkills(db);
    expect((await updateSkill(db, "intro", { enabled: false })).revision).toBe(1);
    expect((await updateSkill(db, "intro", { slashCommand: false })).revision).toBe(1);
    expect((await updateSkill(db, "intro", { instructions: "Say hello, briefly." })).revision).toBe(2);
    // Saving the same thing again is not an edit.
    expect((await updateSkill(db, "intro", { instructions: "Say hello, briefly." })).revision).toBe(2);
    expect((await updateSkill(db, "intro", { capabilities: ["reminders.write"] })).revision).toBe(3);
    expect((await updateSkill(db, "intro", { maxSteps: 10 })).revision).toBe(4);
  });

  test("a declaration that is not sound never reaches a row", async () => {
    await ensureBuiltinSkills(db);
    await expect(updateSkill(db, "intro", { capabilities: ["reminders"] })).rejects.toThrow(InvalidSkillError);
    await expect(updateSkill(db, "intro", { maxSteps: 0 })).rejects.toThrow(/maxSteps/);
    await expect(
      createSkill(db, {
        slug: "two-refs",
        title: "Two refs",
        description: "Takes content through two fields, which a skill may not.",
        instructions: "Do something with both.",
        inputs: [
          { name: "a", label: "A", kind: "ref", accepts: ["text"] },
          { name: "b", label: "B", kind: "ref", accepts: ["image"] },
        ],
      }),
    ).rejects.toThrow(/at most one input/);
    expect(await getSkillBySlug(db, "two-refs")).toBeUndefined();
    expect((await getSkillBySlug(db, "intro"))?.capabilities).toEqual([]);
  });

  test("CRUD mutations validate slugs, guard built-ins from deletion, and update live DrizzleSkillStore", async () => {
    await ensureBuiltinSkills(db);
    const store = new DrizzleSkillStore(db);

    await expect(
      createSkill(db, {
        slug: "Not Valid!",
        title: "Bad",
        description: "Bad slug",
        instructions: "Nope",
      }),
    ).rejects.toThrow(InvalidSkillSlugError);

    const created = await createSkill(db, {
      slug: "Morning-Brief",
      title: "Morning briefing",
      description: "Summarize today's schedule and reminders.",
      instructions: "Check calendar and reminders, then write a concise morning summary.",
      toolGroups: ["calendar", "reminders", "calendar"],
    });
    expect(created.slug).toBe("morning-brief");
    expect(created.toolGroups).toEqual(["calendar", "reminders"]);
    expect(created.source).toBe("user");
    expect((await store.get("morning-brief"))?.title).toBe("Morning briefing");

    // Duplicate slug rejected.
    await expect(
      createSkill(db, {
        slug: "morning-brief",
        title: "Dup",
        description: "Dup",
        instructions: "Dup",
      }),
    ).rejects.toThrow(SkillAlreadyExistsError);

    // Disabling hides from store.list()/get()/listSlashCommands() while keeping row inspectable.
    await updateSkill(db, "morning-brief", { enabled: false });
    expect(await store.get("morning-brief")).toBeUndefined();
    expect((await store.list()).map((s) => s.name)).not.toContain("morning-brief");
    expect((await store.listSlashCommands()).map((s) => s.name)).not.toContain("morning-brief");
    expect((await getSkillBySlug(db, "morning-brief", { includeDisabled: true }))?.enabled).toBe(false);

    // Turning slashCommand off hides from slash picker while keeping enabled for open_skill.
    await updateSkill(db, "morning-brief", { enabled: true, slashCommand: false });
    expect(await store.get("morning-brief")).toBeDefined();
    expect((await store.listSlashCommands()).map((s) => s.name)).not.toContain("morning-brief");

    // Built-ins cannot be deleted, user skills can.
    await expect(deleteSkill(db, "intro")).rejects.toThrow(/cannot be deleted/i);
    expect(await deleteSkill(db, "morning-brief")).toEqual({ slug: "morning-brief", deleted: true });
    await expect(deleteSkill(db, "morning-brief")).rejects.toThrow(NoSuchSkillError);
  });
});

describe("skills tool group & GET /api/chat/skills route", () => {
  test("skillsGroup exposes read + write tools and strips writes cleanly in readOnly mode", async () => {
    await ensureBuiltinSkills(db);
    const context = { db, okf: { root: join(dir, "okf"), actor: "skills/test" } };
    const full = compileToolGroup(skillsGroup(context), { readOnly: false });
    const ro = compileToolGroup(skillsGroup(context), { readOnly: true });

    expect(full.tools.map(toolName)).toEqual([
      "skills_list",
      "skills_get",
      "skills_create",
      "skills_update",
      "skills_delete",
    ]);
    expect(ro.tools.map(toolName)).toEqual(["skills_list", "skills_get"]);
    expect(ro.briefing).not.toContain("skills_create");
    expect(ro.briefing).not.toContain("skills_update");
    expect(ro.briefing).not.toContain("skills_delete");

    const listTool = full.tools.find((t) => toolName(t) === "skills_list")!;
    const createTool = full.tools.find((t) => toolName(t) === "skills_create")!;
    const getTool = full.tools.find((t) => toolName(t) === "skills_get")!;
    const toolCtx = {
      signal: new AbortController().signal,
      offered: new Map(),
      messages: [],
      commit() {},
    };

    // An input's default is a real value of its kind, or it is left out.
    const withInput = (input: Record<string, unknown>) =>
      createTool.schema.safeParse({ slug: "x-skill", title: "X", description: "d", instructions: "i", inputs: [{ name: "start", label: "From", ...input }] }).success;
    expect(withInput({ kind: "text" })).toBe(true);
    expect(withInput({ kind: "text", default: "today" })).toBe(true);
    expect(withInput({ kind: "boolean", default: false })).toBe(true);
    expect(withInput({ kind: "text", default: "false" })).toBe(false);
    expect(withInput({ kind: "text", default: "" })).toBe(false);
    expect(withInput({ kind: "number", default: "3" })).toBe(false);

    const initialList = (await listTool.execute({}, toolCtx)) as {
      skills: Array<{ slug: string }>;
    };
    expect(initialList.skills.map((s) => s.slug)).toEqual(["create-skill", "create-workflow", "digest-conversations", "digest-email-threads", "email-extraction", "extract-conversation", "extract-email-thread", "ingest-screenshot", "intro", "log-monitoring", "memory-reflection", "message-extraction", "reflect-memories", "screenshot-ingestion"]);

    const created = (await createTool.execute(
      {
        slug: "trip-prep",
        title: "Trip prep",
        description: "Assemble a checklist before travel.",
        instructions: "Inspect calendar and reminders for the trip window.",
        toolGroups: ["calendar", "reminders"],
        slashCommand: true,
      },
      toolCtx,
    )) as { created: boolean; slug: string };
    expect(created).toMatchObject({ created: true, slug: "trip-prep" });

    const fetched = (await getTool.execute({ slug: "trip-prep" }, toolCtx)) as {
      found: boolean;
      skill: { instructions: string; toolGroups: string[] };
    };
    expect(fetched.found).toBe(true);
    expect(fetched.skill.toolGroups).toEqual(["calendar", "reminders"]);
    expect(fetched.skill.instructions).toContain("calendar and reminders");
  });

  test("GET /api/chat/skills returns enabled slash-invocable skills only", async () => {
    await ensureBuiltinSkills(db);
    await createSkill(db, {
      slug: "silent-skill",
      title: "Background only",
      description: "Loaded autonomously only.",
      instructions: "Run quietly.",
      slashCommand: false,
    });
    await createSkill(db, {
      slug: "disabled-skill",
      title: "Off",
      description: "Disabled skill.",
      instructions: "Off.",
      enabled: false,
    });

    const routes = createChatRoutes(() => db, () => {
      throw new Error("no agent needed");
    });
    const res = await routes.handle(new Request("http://localhost/api/chat/skills"));
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      skills: Array<{ name: string; title: string; description: string; source: string }>;
    };
    expect(body.skills.map((s) => s.name)).toEqual(["create-skill", "create-workflow", "intro"]);
    expect(body.skills[0]?.title.length).toBeGreaterThan(0);
    expect(body.skills[0]?.description.length).toBeGreaterThan(0);
  });
});

describe("SessionCoordinator end-to-end skill invocation & autonomous open_skill", () => {
  test("direct /intro and /create-skill slash commands inject skill instructions and unlock paired tool groups", async () => {
    await ensureBuiltinSkills(db);
    const provider = new ScriptedProvider([
      { role: "assistant", content: "Here is what Solenoid can do for you." },
      {
        role: "assistant",
        content: "",
        toolCalls: [{ id: "tc-list-1", name: "skills_list", arguments: {} }],
      },
      { role: "assistant", content: "I checked your existing skills — ready to design weekly-digest." },
    ]);

    const settings = AppSettingsSchema.parse({
      screening: { enabled: false },
      checkpoints: { enabled: true },
      device: { id: "server-1", name: "solenoid-server" },
    });
    const harness = await createHarness(settings, {
      checkpointStore: new DrizzleCheckpointStore(db),
      routes: [{ client: provider, model: "scripted-chat" }],
      screener: null,
      baseTools: [],
    });
    const context = { db, okf: { root: join(dir, "okf"), actor: "chat/test" } };
    const coordinator = new SessionCoordinator({
      db,
      harness,
      profileFactory: () =>
        createChatProfile(context, {
          routes: [{ client: provider, model: "scripted-chat" }],
          canSpawn: false,
          screening: false,
        }),
    });

    const conversationId = await startConversation(db);
    const collector = new EventCollector();
    const unsub = coordinator.subscribe(conversationId, collector.listener);

    try {
      // Turn 1: /intro injects built-in intro skill context without mutating messages[0].
      await coordinator.send(conversationId, "/intro");
      const firstMsg = await collector.waitFor(
        (e): e is Extract<ChatEvent, { type: "message" }> => e.type === "message",
      );
      expect(firstMsg.body).toBe("Here is what Solenoid can do for you.");

      const turn1Messages = provider.calls[0]!;
      expect(turn1Messages[0]?.role).toBe("system");
      const turn1User = turn1Messages.findLast((m) => m.role === "user");
      expect(String(turn1User?.content)).toContain("intro");
      expect(String(turn1User?.content)).toContain("explicitly invoked");
      expect(provider.offered[0]).toContain(OPEN_SKILL);

      // Turn 2: /create-skill unlocks the paired `skills` tool group immediately on Turn 1!
      const fromIdx = collector.events.length;
      await coordinator.send(conversationId, "/create-skill weekly digest");
      const secondMsg = await collector.waitFor(
        (e): e is Extract<ChatEvent, { type: "message" }> => e.type === "message",
        5_000,
        fromIdx,
      );
      expect(secondMsg.body).toContain("weekly-digest");

      // messages[0] stayed byte-identical across turns (KV-cache prefix preserved).
      expect(provider.calls[1]![0]?.content).toBe(turn1Messages[0]?.content);
      // Paired `skills` tools were unlocked immediately for `/create-skill`.
      expect(provider.offered[1]).toContain("skills_list");
      expect(provider.offered[1]).toContain("skills_create");
    } finally {
      unsub();
      await coordinator.close();
    }
  });

  test("autonomous open_skill loads instructions, unlocks paired tools, and emits opened 'skill:<slug>'", async () => {
    await ensureBuiltinSkills(db);
    const provider = new ScriptedProvider([
      {
        role: "assistant",
        content: "",
        toolCalls: [{ id: "tc-open-skill", name: OPEN_SKILL, arguments: { skill: "create-skill" } }],
      },
      {
        role: "assistant",
        content: "",
        toolCalls: [{ id: "tc-skills-list", name: "skills_list", arguments: {} }],
      },
      { role: "assistant", content: "Let's draft your new reusable skill together." },
    ]);

    const settings = AppSettingsSchema.parse({
      screening: { enabled: false },
      checkpoints: { enabled: true },
      device: { id: "server-1", name: "solenoid-server" },
    });
    const harness = await createHarness(settings, {
      checkpointStore: new DrizzleCheckpointStore(db),
      routes: [{ client: provider, model: "scripted-chat" }],
      screener: null,
      baseTools: [],
    });
    const context = { db, okf: { root: join(dir, "okf"), actor: "chat/test" } };
    const coordinator = new SessionCoordinator({
      db,
      harness,
      profileFactory: () =>
        createChatProfile(context, {
          routes: [{ client: provider, model: "scripted-chat" }],
          canSpawn: false,
          screening: false,
        }),
    });

    const conversationId = await startConversation(db);
    const collector = new EventCollector();
    const unsub = coordinator.subscribe(conversationId, collector.listener);

    try {
      await coordinator.send(conversationId, "Can we build a reusable skill for my Monday prep?");
      const finalMsg = await collector.waitFor(
        (e): e is Extract<ChatEvent, { type: "message" }> => e.type === "message",
      );

      // Before open_skill, `skills_list` is not offered yet; right after open_skill it IS offered!
      expect(provider.offered[0]).toContain(OPEN_SKILL);
      expect(provider.offered[0]).not.toContain("skills_list");
      expect(provider.offered[1]).toContain("skills_list");
      expect(provider.offered[1]).toContain("skills_create");

      // Translator emitted `opened` for `skill:create-skill`, formatted note cleanly, and excluded open_skill from calls.
      expect(
        collector.events.some((e) => e.type === "opened" && e.group === "skill:create-skill"),
      ).toBe(true);
      expect(finalMsg.note).toBe("opened skill create-skill");
      expect(finalMsg.toolSummary).toContain("skills.list");
      expect(finalMsg.toolSummary).not.toContain("open_skill");
    } finally {
      unsub();
      await coordinator.close();
    }
  });
});

describe("refreshing a shipped workflow skill", () => {
  const stale = async (slug: string) => {
    await db.update(s.skills).set({ instructions: "An earlier build's instructions.", maxSteps: 12 }).where(eq(s.skills.slug, slug));
  };

  test("an unedited workflow skill is brought up to the shipped text, at the same revision", async () => {
    await ensureBuiltinSkills(db);
    await stale("ingest-screenshot");

    expect(await ensureBuiltinSkills(db)).toEqual({ added: 0, refreshed: 1 });
    const child = (await getSkillBySlug(db, "ingest-screenshot"))!;
    expect(child.instructions).toContain("budget of six searches");
    expect(child.maxSteps).toBe(20);
    // Still the revision the worker marks approved, so no second approval is asked for.
    expect(child.revision).toBe(1);
    // And nothing to do the next time.
    expect(await ensureBuiltinSkills(db)).toEqual({ added: 0, refreshed: 0 });
  });

  test("one a person has edited is left alone", async () => {
    await ensureBuiltinSkills(db);
    await updateSkill(db, "ingest-screenshot", { instructions: "Mine now." });

    expect((await ensureBuiltinSkills(db)).refreshed).toBe(0);
    expect((await getSkillBySlug(db, "ingest-screenshot"))?.instructions).toBe("Mine now.");
  });

  test("a chat skill is never refreshed", async () => {
    await ensureBuiltinSkills(db);
    await stale("intro");

    expect((await ensureBuiltinSkills(db)).refreshed).toBe(0);
    expect((await getSkillBySlug(db, "intro"))?.instructions).toBe("An earlier build's instructions.");
  });
});

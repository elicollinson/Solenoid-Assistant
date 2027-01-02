import { describe, expect, it } from "bun:test";
import { skillDefinitionProblems } from "@elicollinson/solenoid-engine";
import { getIngestionAdapter } from "../ingestion/registry";
import {
  COARSE_TRIAGE_BATCH_SKILL,
  CREATE_PIPE_SKILL,
  DIGEST_WEB_ITEMS_SKILL,
  TRIAGE_WEB_ITEM_SKILL,
  WEB_DIGEST_SKILL,
} from "../skills/builtins";
import { KNOWN_WRITE_CAPABILITIES, catalogEntry } from "../workflows/catalog";
import { compileToolGroup } from "./groupAdapter";
import { TOOL_GROUP_CATALOG } from "./groups";
import { pipesGroup } from "./pipes";

describe("pipes tool group, skills, and ingestion adapter contracts", () => {
  it("registers pipes in TOOL_GROUP_CATALOG and compiles cleanly in read-only mode without leaking write tool names", () => {
    expect(TOOL_GROUP_CATALOG.pipes).toBe(pipesGroup);
    const fakeDb = {} as any;
    const full = compileToolGroup(pipesGroup({ db: fakeDb }), { readOnly: false });
    const ro = compileToolGroup(pipesGroup({ db: fakeDb }), { readOnly: true });

    const fullNames = full.tools.map((t) => t.definition.function.name);
    const roNames = ro.tools.map((t) => t.definition.function.name);

    expect(fullNames).toContain("pipes_create");
    expect(fullNames).toContain("pipes_probe");
    expect(fullNames).toContain("pipes_dry_run");
    expect(roNames).toContain("pipes_list");
    expect(roNames).toContain("pipes_probe");
    expect(roNames).not.toContain("pipes_create");
    expect(roNames).not.toContain("pipes_update");
    expect(roNames).not.toContain("pipes_set_enabled");
    expect(roNames).not.toContain("pipes_delete");
  });

  it("registers pipes.write capability and web-digest workflow catalog entry", () => {
    const cap = KNOWN_WRITE_CAPABILITIES.find((c) => c.capability === "pipes.write");
    expect(cap?.tools).toEqual(["pipes_create", "pipes_update", "pipes_set_enabled", "pipes_delete"]);
    const wf = catalogEntry("web-digest");
    expect(wf?.skill).toBe("web-digest");
  });

  it("declares sound built-in pipe authoring and digest skills", () => {
    for (const skill of [
      CREATE_PIPE_SKILL,
      WEB_DIGEST_SKILL,
      COARSE_TRIAGE_BATCH_SKILL,
      TRIAGE_WEB_ITEM_SKILL,
      DIGEST_WEB_ITEMS_SKILL,
    ]) {
      expect(skillDefinitionProblems(skill)).toEqual([]);
    }
    expect(WEB_DIGEST_SKILL.toolGroups).toEqual(["pipes"]);
    expect(TRIAGE_WEB_ITEM_SKILL.toolBudgets).toEqual({ tavily: 2 });
  });

  it("registers active pipe adapter in ingestion_queue registry", () => {
    const adapter = getIngestionAdapter("pipe");
    expect(adapter.mode).toBe("active");
    const payload = adapter.parsePayload({
      pipeId: "p1",
      pipeSlug: "404media",
      pipeTopic: "news",
      dedupKey: "k1",
      contentHash: "abc",
      title: "Investigative Story",
      summary: "Summary text",
      fetchedAt: "2027-01-02T10:00:00Z",
    });
    expect(adapter.externalIdOf(payload)).toBe("p1:k1");
    expect(adapter.shouldScan(payload)).toEqual({ scan: true });
    expect(adapter.extractScreenableText(payload)).toEqual(["Investigative Story", "Summary text"]);
    expect(adapter.summarizeForReview(payload)).toBe("404media · Investigative Story");
  });
});

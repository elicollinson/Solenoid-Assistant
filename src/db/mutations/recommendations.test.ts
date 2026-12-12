// The six things that can happen to a suggestion, and what the surface reads
// back afterwards.
//
// Each test writes through the mutation and then asks the same query the screen
// asks, because the pair is the contract: a suggestion adopted here that the
// list still draws on "Waiting on you", or one withdrawn that still counts in
// the rail, is the bug worth catching. The same bargain ./workflows.test.ts
// strikes with the workflow table.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { type Db } from "../index";
import { createTestDb } from "../test";
import * as s from "../schema";
import { loadRecommendation, loadRecommendations } from "../queries/recommendations";
import { loadHome } from "../queries/home";
import {
  NoSuchRecommendationError,
  RecommendationSettledError,
  type RecommendationRevision,
  answerRecommendation,
  forgetRecommendation,
  proposeRecommendation,
  reviseRecommendation,
  supersedeRecommendation,
  withdrawRecommendation,
} from "./recommendations";

let db: Db;
let teardown: () => Promise<void>;

const NOW = new Date("2026-08-25T13:20:00Z");

/** A whole one, so each test can settle it without restating the draft. */
const propose = async (over: RecommendationRevision = {}) =>
  await proposeRecommendation(
    db,
    {
      title: "Let me settle vendor differences under £50 myself",
      blurb: "I asked you about fourteen of these last quarter and you approved every one.",
      confidence: "strong",
      prose: ["Every reconciliation run turned up a handful.", "I could have inferred a threshold."],
      restraint: "I did not apply this while waiting.",
      basisLabel: "14 approvals · 0 rejections",
      scopeLabel: "Vendor reconciliation",
      scopeOkfUri: "okf:policy/spend-floor",
      from: "6 runs",
      effect: [["Questions I'd stop asking", "roughly 12 a quarter"]],
      affirm: "Set the floor at £50",
      quiet: "Keep asking me",
      ...over,
    },
    NOW,
  );

const one = async (id: string) => await loadRecommendation(db, id, NOW);
const rows = async () => (await loadRecommendations(db, NOW)).rows;
const railCount = async () =>
  (await loadHome(db, NOW)).rail.groups.flatMap((g) => g.items)
    .find((i) => i.label === "Recommendations")?.count ?? 0;

beforeEach(async () => {
  ({ db, teardown } = await createTestDb("recommendations-mutations"));
});

afterEach(async () => {
  await teardown();
});

describe("proposing", () => {
  test("lands on the shelf that is waiting on you, with everything it was given", async () => {
    const id = await propose();
    const rec = await one(id);

    expect(rec?.group).toBe("Waiting on you");
    expect(rec?.state).toBe("attention");
    expect(rec?.blurb).toStartWith("I asked you about fourteen");
    expect(rec?.prose.length).toBe(2);
    expect(rec?.restraint).toBe("I did not apply this while waiting.");
    expect(rec?.basis).toBe("14 approvals · 0 rejections");
    expect(rec?.scope).toBe("okf:policy/spend-floor");
    expect(rec?.effect).toEqual([{ label: "Questions I'd stop asking", value: "roughly 12 a quarter" }]);
    expect(rec?.meta).toContainEqual({ label: "From", value: "6 runs" });
    expect(rec?.actions.map((a) => a.label)).toEqual(["Set the floor at £50", "Keep asking me"]);
  });

  test("opens the question behind it, so the rail and the aside both see it", async () => {
    const id = await propose();
    expect(await railCount()).toBe(1);

    const [decision] = await db.select().from(s.decisions).where(eq(s.decisions.subjectId, id));
    expect(decision?.state).toBe("open");
    expect(decision?.blocking).toBe(false);
    // The aside's card is this sentence, not the whole account.
    expect(decision?.body).toStartWith("I asked you about fourteen");
    expect((await loadHome(db, NOW)).aside.worthALook?.id).toBe(id);
  });

  test("a title is the least it can be, and the surface draws only what it has", async () => {
    const id = await proposeRecommendation(db, { title: "Read the overnight mail first" }, NOW);
    const rec = await one(id);
    expect(rec?.title).toBe("Read the overnight mail first");
    expect(rec?.actions).toEqual([]);
    expect(rec?.effect).toEqual([]);
    // With no blurb the aside falls back to the title rather than drawing blank.
    expect((await loadHome(db, NOW)).aside.worthALook?.body).toBe("Read the overnight mail first");
  });

  test("refuses one word without the other, and a title that is only whitespace", async () => {
    await expect(proposeRecommendation(db, { title: "t", affirm: "Do it" }, NOW)).rejects.toThrow(/both words/);
    await expect(proposeRecommendation(db, { title: "t", quiet: "Leave it" }, NOW)).rejects.toThrow(/both words/);
    await expect(proposeRecommendation(db, { title: "   " }, NOW)).rejects.toThrow(/needs a title/);
    expect(await rows()).toEqual([]);
  });
});

describe("revising", () => {
  test("changes what it is given and leaves the rest alone", async () => {
    const id = await propose();
    await reviseRecommendation(db, id, { blurb: "Fourteen approvals, no rejections.", confidence: "weak" }, NOW);

    const rec = await one(id);
    expect(rec?.blurb).toBe("Fourteen approvals, no rejections.");
    expect(rec?.meta.find((p) => p.label === "Confidence")?.value).toBe("Weak");
    // Untouched.
    expect(rec?.prose.length).toBe(2);
    expect(rec?.basis).toBe("14 approvals · 0 rejections");
  });

  test("a list given replaces the list that was there rather than adding to it", async () => {
    const id = await propose();
    await reviseRecommendation(db, id, { prose: ["One paragraph now."], effect: [["Runs affected", "Tuesdays only"]] }, NOW);

    const rec = await one(id);
    expect(rec?.prose).toEqual(["One paragraph now."]);
    expect(rec?.effect).toEqual([{ label: "Runs affected", value: "Tuesdays only" }]);
  });

  test("rewriting the two words replaces the pair rather than colliding with it", async () => {
    const id = await propose();
    await reviseRecommendation(db, id, { affirm: "Set the floor at £80", quiet: "Keep asking" }, NOW);
    expect((await one(id))?.actions.map((a) => a.label)).toEqual(["Set the floor at £80", "Keep asking"]);
  });

  test("the aside's copy of the line moves with the line", async () => {
    const id = await propose();
    await reviseRecommendation(db, id, { blurb: "Fourteen approvals, no rejections." }, NOW);
    expect((await loadHome(db, NOW)).aside.worthALook?.body).toBe("Fourteen approvals, no rejections.");
  });

  test("is refused once it has been answered", async () => {
    const id = await propose();
    await answerRecommendation(db, id, "adopted", {}, NOW);
    await expect(reviseRecommendation(db, id, { title: "something else" }, NOW)).rejects.toThrow(RecommendationSettledError);
  });
});

describe("answering", () => {
  test("adopting moves it to Standing, marks it in force and takes its buttons away", async () => {
    const id = await propose();
    await answerRecommendation(db, id, "adopted", { basisLabel: "6 runs since" }, new Date("2026-08-26T13:00:00Z"));

    const rec = await one(id);
    expect(rec?.group).toBe("Standing");
    expect(rec?.state).toBe("done");
    expect(rec?.actions).toEqual([]);
    expect(rec?.meta[0]).toEqual({ label: "Adopted", value: "Aug 26, 09:00" });
    expect(rec?.meta.find((p) => p.label === "Confidence")?.value).toBe("In force");
    // Your answer and its date come first; only the clause after them is stored.
    expect(rec?.basis).toBe("adopted aug 26 · 6 runs since");
  });

  test("declining sets it aside and stays quiet about it", async () => {
    const id = await propose();
    await answerRecommendation(db, id, "declined", {}, NOW);

    const rec = await one(id);
    expect(rec?.group).toBe("Set aside");
    // Something you turned down is quiet; it is not a failure.
    expect(rec?.state).toBe("idle");
    expect(rec?.meta.find((p) => p.label === "Confidence")?.value).toBe("Declined");
  });

  test("closes the question everywhere it was being asked", async () => {
    const id = await propose();
    expect(await railCount()).toBe(1);
    await answerRecommendation(db, id, "adopted", {}, NOW);

    expect(await railCount()).toBe(0);
    expect((await loadHome(db, NOW)).aside.worthALook).toBeNull();
    const [decision] = await db.select().from(s.decisions).where(eq(s.decisions.subjectId, id));
    expect(decision?.state).toBe("resolved");
    expect(decision?.resolvedBy).toBe("user");
  });

  test("records which of the two words was pressed, long after the buttons are gone", async () => {
    const id = await propose();
    await answerRecommendation(db, id, "declined", {}, NOW);

    const [decision] = await db.select().from(s.decisions).where(eq(s.decisions.subjectId, id));
    const [chosen] = await db.select().from(s.actions).where(eq(s.actions.id, decision?.chosenActionId ?? ""));
    expect(chosen?.label).toBe("Keep asking me");
    expect(chosen?.stance).toBe("quiet");
    expect(chosen?.invokedBy).toBe("user");
  });

  test("keeps the rule it became, so the agent can say later what has used it", async () => {
    const id = await propose();
    await answerRecommendation(db, id, "adopted", { outcome: "Six runs have used it." }, NOW);
    const [stored] = await db.select().from(s.recommendations).where(eq(s.recommendations.id, id));
    expect(stored?.decidedBy).toBe("user");
    const [outcome] = await db.select().from(s.narratives).where(eq(s.narratives.slot, "outcome"));
    expect(outcome?.text).toBe("Six runs have used it.");
  });

  test("cannot be answered twice, or answered at all when it is not there", async () => {
    const id = await propose();
    await answerRecommendation(db, id, "adopted", {}, NOW);
    await expect(answerRecommendation(db, id, "declined", {}, NOW)).rejects.toThrow(RecommendationSettledError);
    await expect(answerRecommendation(db, "nope", "adopted", {}, NOW)).rejects.toThrow(NoSuchRecommendationError);
  });
});

describe("withdrawing", () => {
  test("sets it aside as dropped rather than as something you turned down", async () => {
    const id = await propose();
    await withdrawRecommendation(db, id, "The pattern broke: two of the fourteen came back.", NOW);

    const rec = await one(id);
    expect(rec?.group).toBe("Set aside");
    // Not idle: something you declined is quiet, something I took back is not.
    expect(rec?.state).toBe("failed");
    expect(rec?.basis).toBe("dropped today · 14 approvals · 0 rejections");
    expect(await railCount()).toBe(0);
  });

  test("dismisses the question rather than resolving it — nobody answered it", async () => {
    const id = await propose();
    await withdrawRecommendation(db, id, undefined, NOW);
    const [decision] = await db.select().from(s.decisions).where(eq(s.decisions.subjectId, id));
    expect(decision?.state).toBe("dismissed");
    expect(decision?.resolvedBy).toBe("agent");
    expect(decision?.chosenActionId).toBeNull();
  });

  test("is refused once you have answered it — your answer is not the agent's to undo", async () => {
    const id = await propose();
    await answerRecommendation(db, id, "declined", {}, NOW);
    await expect(withdrawRecommendation(db, id, undefined, NOW)).rejects.toThrow(RecommendationSettledError);
  });
});

describe("superseding", () => {
  test("sets the old one aside and points the new one at what it grew out of", async () => {
    const old = await propose();
    const fresh = await propose({ title: "Let me settle vendor differences under £80 myself" });
    await supersedeRecommendation(db, old, fresh, "Folded into a wider floor.", NOW);

    expect((await one(old))?.group).toBe("Set aside");
    expect((await one(old))?.meta.find((p) => p.label === "Confidence")?.value).toBe("Superseded");
    expect((await one(fresh))?.group).toBe("Waiting on you");

    const [edge] = await db.select().from(s.links).where(eq(s.links.rel, "supersedes"));
    expect(edge?.fromId).toBe(fresh);
    expect(edge?.toId).toBe(old);
  });

  test("refuses to make one supersede itself, or to name one that is not there", async () => {
    const id = await propose();
    await expect(supersedeRecommendation(db, id, id, undefined, NOW)).rejects.toThrow(/cannot supersede itself/);
    await expect(supersedeRecommendation(db, id, "nope", undefined, NOW)).rejects.toThrow(NoSuchRecommendationError);
    expect((await one(id))?.group).toBe("Waiting on you");
  });
});

describe("forgetting", () => {
  test("takes the account, the pairs, the buttons and the question with it", async () => {
    const id = await propose();
    const kept = await propose({ title: "Move inbox triage to 05:30 on Tuesdays" });

    await forgetRecommendation(db, id);

    expect(await one(id)).toBeNull();
    expect((await rows()).map((r) => r.id)).toEqual([kept]);
    expect(await db.select().from(s.narratives).where(eq(s.narratives.subjectId, id))).toEqual([]);
    expect(await db.select().from(s.attributes).where(eq(s.attributes.subjectId, id))).toEqual([]);
    expect(await db.select().from(s.actions).where(eq(s.actions.subjectId, id))).toEqual([]);
    expect(await db.select().from(s.decisions).where(eq(s.decisions.subjectId, id))).toEqual([]);
  });

  test("leaves no orphan behind for the aside to keep asking about", async () => {
    const id = await propose();
    await forgetRecommendation(db, id);

    // The decision is its own entity and does not cascade from the suggestion,
    // so an unhandled delete would leave its `entities` row alive and
    // `v_needs_you` drawing a question nothing can open.
    expect(await db.select().from(s.entities)).toEqual([]);
    expect((await loadHome(db, NOW)).aside.waiting).toEqual([]);
    expect(await railCount()).toBe(0);
  });

  test("an id this database has never heard of", async () => {
    await expect(forgetRecommendation(db, "nope")).rejects.toThrow(NoSuchRecommendationError);
  });
});

import { describe, expect, test } from "bun:test";
import { writePairs, writeProse, type Tx } from "./_shared";

function recordingTx() {
  const batches: unknown[][] = [];
  const tx = {
    delete: () => ({ where: () => Promise.resolve() }),
    insert: () => ({
      values: (rows: unknown[]) => {
        batches.push(rows);
        return Promise.resolve();
      },
    }),
  } as unknown as Tx;
  return { tx, batches };
}

describe("shared write batching", () => {
  test("bounds narrative and attribute inserts across batch boundaries", async () => {
    const { tx, batches } = recordingTx();
    const now = new Date();

    await writeProse(tx, "subject", {
      account: Array.from({ length: 1001 }, (_, i) => `paragraph ${i}`),
    }, now);
    expect(batches.map((rows) => rows.length)).toEqual([500, 500, 1]);

    batches.length = 0;
    await writePairs(tx, "subject", "meta", Array.from({ length: 1001 }, (_, i) => [`label ${i}`, "value"] as const));
    expect(batches.map((rows) => rows.length)).toEqual([500, 500, 1]);
  });
});

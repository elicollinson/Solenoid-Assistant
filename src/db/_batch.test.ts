import { describe, expect, test } from "bun:test";
import { DB_IN_CHUNK_SIZE, queryInChunks } from "./_batch";

describe("queryInChunks", () => {
  test("does not start a query for an empty input", async () => {
    let calls = 0;
    const rows = await queryInChunks<number, number>([], async () => {
      calls++;
      return [1];
    });
    expect(rows).toEqual([]);
    expect(calls).toBe(0);
  });

  test("bounds each query and preserves input order", async () => {
    const values = Array.from({ length: DB_IN_CHUNK_SIZE * 2 + 1 }, (_, index) => index);
    const sizes: number[] = [];
    let active = 0;
    let maxActive = 0;
    const rows = await queryInChunks(values, async (chunk) => {
      sizes.push(chunk.length);
      active++;
      maxActive = Math.max(maxActive, active);
      await Promise.resolve();
      active--;
      return chunk.map((value) => value * 2);
    });
    expect(sizes).toEqual([DB_IN_CHUNK_SIZE, DB_IN_CHUNK_SIZE, 1]);
    expect(maxActive).toBe(1);
    expect(rows).toEqual(values.map((value) => value * 2));
  });
});

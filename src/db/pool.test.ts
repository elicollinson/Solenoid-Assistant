import { expect, test } from "bun:test";
import { sql } from "drizzle-orm";
import { openDb } from "./index";
import { testDatabaseUrl } from "./test";

// The runtime's connection pool, not our code. On Bun 1.3.6 to 1.3.14 a burst
// of parallel queries of uneven length left pooled connections that never
// served again, and whatever was queued on them never returned: the server
// kept answering /health while every database-backed request hung
// (2026-12-19, a voice session running some twenty tool calls at once).
// Fixed in Bun 1.4.0. On an affected runtime this test times out.
test("a burst of parallel queries of uneven length all return", async () => {
  const db = openDb(testDatabaseUrl(), { max: 10 });
  try {
    for (let round = 0; round < 4; round++) {
      const burst: Promise<unknown>[] = [];
      for (let i = 0; i < 12; i++) {
        burst.push(db.execute(sql`select pg_sleep(${(i % 4) * 0.1})`));
        for (let j = 0; j < 12; j++) burst.push(db.execute(sql`select ${j}::int as j, repeat('x', 20000) as filler`));
      }
      expect(await Promise.all(burst)).toHaveLength(12 * 13);
    }
  } finally {
    // Not awaited: on an affected runtime closing waits on the stranded queries too.
    void db.$client.close();
  }
}, 20_000);

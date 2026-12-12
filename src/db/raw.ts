// Async raw-query helpers replacing bun:sqlite's .query().all()/.get()/.run().
// Call sites keep their `?` placeholders; the shim rewrites them to $N.
import { sql } from "drizzle-orm";

export interface Executable {
  execute: (query: any) => Promise<any>;
}

function build(query: string, params: unknown[]) {
  const parts = query.split("?");
  const chunks = [];
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    if (part) chunks.push(sql.raw(part));
    if (i < params.length) chunks.push(sql`${params[i]}`);
  }
  return sql.join(chunks);
}

export async function rawAll<T = any>(db: Executable, query: string, params: unknown[] = []): Promise<T[]> {
  const rows = await db.execute(build(query, params));
  // drizzle's execute returns either the row array directly or { rows }.
  if (Array.isArray(rows)) return rows as T[];
  if (rows && typeof rows === "object" && Array.isArray((rows as any).rows)) return (rows as any).rows as T[];
  if (rows && typeof rows === "object" && Array.isArray((rows as any).values)) return (rows as any).values as T[];
  return [] as T[];
}

export async function rawGet<T = any>(db: Executable, query: string, params: unknown[] = []): Promise<T | null> {
  const rows = await rawAll<T>(db, query, params);
  return rows[0] ?? null;
}

/** Runs a statement; resolves to the number of rows it affected (or returned). */
export async function rawRun(db: Executable, query: string, params: unknown[] = []): Promise<number> {
  const rows = await db.execute(build(query, params));
  if (Array.isArray(rows)) return (rows as { count?: number }).count ?? rows.length;
  return 0;
}

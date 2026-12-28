/** Keep each SQL IN list below the driver/database parameter limits. */
export const DB_IN_CHUNK_SIZE = 500;

/**
 * Run a query for each bounded chunk, sequentially, preserving chunk order.
 * Callers must deduplicate keys that identify a result subject; rows from
 * different chunks are concatenated rather than globally re-sorted.
 */
export async function queryInChunks<T, R>(
  values: readonly T[],
  query: (chunk: readonly T[]) => PromiseLike<readonly R[]>,
): Promise<R[]> {
  const rows: R[] = [];
  for (let start = 0; start < values.length; start += DB_IN_CHUNK_SIZE) {
    for (const row of await query(values.slice(start, start + DB_IN_CHUNK_SIZE))) {
      rows.push(row);
    }
  }
  return rows;
}

import { isDeepStrictEqual } from "node:util";

/**
 * Whether two values are the same JSON document. Key order does not count:
 * jsonb does not keep it, so a value read back from the database rarely
 * stringifies the way it did when it was written.
 */
export function sameJson(a: unknown, b: unknown): boolean {
  const plain = (value: unknown) => (value === undefined ? null : JSON.parse(JSON.stringify(value)));
  return isDeepStrictEqual(plain(a), plain(b));
}

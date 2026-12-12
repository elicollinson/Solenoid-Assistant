// Screenshot ingestion adapter (TODO / stub).
//
// Image-based prompt-injection screening is not implemented yet. Until a
// multimodal / image-capable screener is wired into `solenoid-security`,
// screenshots continue to flow through `source_candidates` and
// `src/sources/consumer.ts`.
//
// To activate screenshots on this queue later:
//   1. Add image-capable screening support to the worker / screener.
//   2. Change `mode` to `"active"`, parse `photoSchema`, and promote accepted
//      assets into `source_records` inside `commit()`.
import type { IngestionAdapter } from "../types";

export class StubAdapterError extends Error {
  constructor(kind: string, notes: string) {
    super(`Ingestion adapter "${kind}" is not active yet: ${notes}`);
    this.name = "StubAdapterError";
  }
}

const NOTES =
  "TODO: Image-based prompt-injection screening is not implemented yet. Screenshots continue through source_candidates / src/sources/consumer.ts.";

export const screenshotAdapter: IngestionAdapter<Record<string, unknown>> = {
  kind: "screenshot",
  label: "Screenshots",
  mode: "stub",
  notes: NOTES,

  parsePayload(): Record<string, unknown> {
    throw new StubAdapterError("screenshot", NOTES);
  },
  externalIdOf(): string {
    throw new StubAdapterError("screenshot", NOTES);
  },
  occurredAtOf(): Date {
    throw new StubAdapterError("screenshot", NOTES);
  },
  shouldScan() {
    throw new StubAdapterError("screenshot", NOTES);
  },
  extractScreenableText(): readonly [string, ...string[]] {
    throw new StubAdapterError("screenshot", NOTES);
  },
  summarizeForReview(): string {
    return "Screenshot";
  },
  async commit(): Promise<void> {
    throw new StubAdapterError("screenshot", NOTES);
  },
};

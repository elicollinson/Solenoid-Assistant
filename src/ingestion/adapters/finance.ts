// Financial transaction ingestion adapter (TODO / stub).
//
// SimpleFin account and transaction sync currently writes directly to
// `finance_accounts` and `finance_transactions` via `src/finance/sync.ts`.
// To screen institution-supplied transaction fields (`description`, `payee`,
// `memo`) through this queue later:
//   1. Change `mode` to `"active"` and validate SimpleFin transaction rows.
//   2. Route `syncFinance` transaction upserts through `enqueueIngestionItems("finance", ...)`.
import type { IngestionAdapter } from "../types";
import { StubAdapterError } from "./screenshot";

const NOTES =
  "TODO: Financial transaction text screening (SimpleFin description/payee/memo) is planned for a future phase; syncFinance writes directly for now.";

export const financeAdapter: IngestionAdapter<Record<string, unknown>> = {
  kind: "finance",
  label: "Financial data",
  mode: "stub",
  notes: NOTES,

  parsePayload(): Record<string, unknown> {
    throw new StubAdapterError("finance", NOTES);
  },
  externalIdOf(): string {
    throw new StubAdapterError("finance", NOTES);
  },
  occurredAtOf(): Date {
    throw new StubAdapterError("finance", NOTES);
  },
  shouldScan() {
    throw new StubAdapterError("finance", NOTES);
  },
  extractScreenableText(): readonly [string, ...string[]] {
    throw new StubAdapterError("finance", NOTES);
  },
  summarizeForReview(): string {
    return "Financial transaction";
  },
  async commit(): Promise<void> {
    throw new StubAdapterError("finance", NOTES);
  },
};

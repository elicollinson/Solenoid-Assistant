// Central registry of all ingestion queue adapters.
//
// Self-documenting: every content type that enters (or is planned to enter)
// the background scanning queue is listed here once, alongside its mode
// (`active` vs `stub`) and policy notes. Contacts are intentionally absent:
// address-book cards are never scanned and write directly to `source_records`.
import { emailAdapter } from "./adapters/email";
import { financeAdapter } from "./adapters/finance";
import { imessageAdapter } from "./adapters/imessage";
import { pipeAdapter } from "./adapters/pipe";
import { screenshotAdapter } from "./adapters/screenshot";
import {
  INGESTION_SOURCE_KIND,
  type IngestionAdapter,
  type IngestionAdapterMeta,
  type IngestionSourceKind,
} from "./types";

const ADAPTERS: Record<IngestionSourceKind, IngestionAdapter<any>> = {
  imessage: imessageAdapter,
  email: emailAdapter,
  screenshot: screenshotAdapter,
  finance: financeAdapter,
  pipe: pipeAdapter,
};

/** Look up the adapter for a source kind. */
export function getIngestionAdapter(kind: IngestionSourceKind): IngestionAdapter<any> {
  return ADAPTERS[kind];
}

/** Ordered metadata for every registered source kind (active and stub). */
export function listIngestionAdapters(): IngestionAdapterMeta[] {
  return INGESTION_SOURCE_KIND.map((kind) => {
    const adapter = ADAPTERS[kind];
    return {
      kind: adapter.kind,
      label: adapter.label,
      mode: adapter.mode,
      notes: adapter.notes,
    };
  });
}

/** Source kinds currently accepting items into `ingestion_queue`. */
export function activeIngestionKinds(): IngestionSourceKind[] {
  return INGESTION_SOURCE_KIND.filter((kind) => ADAPTERS[kind].mode === "active");
}

import { z } from "zod";
import { HistoryConflict } from "../writeHistory/history";

export const synthesisSchema = z.object({
  identity: z.enum(["same", "uncertain", "different"]),
  identityReason: z.string().min(1).max(1000),
  claims: z
    .array(
      z.object({
        kind: z.enum(["fact", "connection", "difference"]),
        text: z.string().min(1).max(1200),
        evidence: z
          .array(z.object({ sourceId: z.string(), quote: z.string().min(1).max(1500) }))
          .min(1)
          .max(6),
      }),
    )
    .min(1)
    .max(16),
});
export type DreamSynthesis = z.infer<typeof synthesisSchema>;
export interface SynthesisSource {
  id: string;
  title: string;
  body: string;
}
export function validateSynthesis(
  value: unknown,
  sources: SynthesisSource[],
): DreamSynthesis {
  const result = synthesisSchema.parse(value);
  if (result.identity === "different") {
    throw new HistoryConflict(
      "Selected memories concern different entities; keep them separate",
    );
  }
  const covered = new Set<string>();
  for (const claim of result.claims) {
    for (const evidence of claim.evidence) {
      const source = sources.find((s) => s.id === evidence.sourceId);
      if (!source || !evidence.quote.trim() || !source.body.includes(evidence.quote)) {
        throw new HistoryConflict("Synthesis contains unsupported source evidence");
      }
      covered.add(source.id);
    }
    if (claim.kind !== "fact" && new Set(claim.evidence.map((e) => e.sourceId)).size < 2) {
      throw new HistoryConflict(
        "A connection or difference needs evidence from multiple sources",
      );
    }
  }
  if (sources.some((s) => !covered.has(s.id))) {
    throw new HistoryConflict("Synthesis omitted a selected source");
  }
  return result;
}

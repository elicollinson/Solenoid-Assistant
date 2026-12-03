// Public tracing surface. Everything the rest of the codebase (and future
// subclasses) needs is re-exported here so nothing outside src/core/tracing
// imports OpenTelemetry or OpenInference packages directly.
export { initTracing, shutdownTracing, tracingEnabled } from "./init";
export {
  withSpanKind,
  safeJson,
  safeMessagesJson,
  inputMessageAttributes,
  outputMessageAttributes,
  llmRequestAttributes,
  SemanticConventions,
  SpanStatusCode,
} from "./spans";
export type { SpanKind, Attributes, Span } from "./spans";
export { tracedChat, traceProvider, TracedChatProvider } from "./tracedProvider";
import { setSession } from "@arizeai/openinference-core";
import { context } from "@opentelemetry/api";

export { setSession };

/**
 * Run `fn` with every span it starts carrying `session.id`, so traces that
 * belong together (a workflow run's parent and each of its subagents) can be
 * read as one session in Phoenix. See `ContextAttributesProcessor` in ./init.ts.
 */
export function withTraceSession<T>(sessionId: string, fn: () => T): T {
  return context.with(setSession(context.active(), { sessionId }), fn);
}

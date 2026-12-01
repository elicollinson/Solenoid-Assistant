// Tracing backend setup. This is the ONE file that knows which OTel/Phoenix
// packages are behind our tracing — swap the backend here and nothing else
// in the codebase changes (everything goes through the global tracer API).
import { getAttributesFromContext } from "@arizeai/openinference-core";
import { getDefaultSpanProcessor, register } from "@arizeai/phoenix-otel";
import type { Context } from "@opentelemetry/api";
import { loadRuntimeConfig, type RuntimeConfig } from "../config";

/**
 * Copies what was set on the OpenInference context (a session id, above all)
 * onto every span started under it.
 *
 * The engine and this app make spans with the plain OpenTelemetry tracer, which
 * knows nothing of that context, so without this a `session.id` set around a
 * workflow run would reach no span and Phoenix could not group the parent's
 * trace with its children's.
 */
class ContextAttributesProcessor {
  onStart(span: { setAttributes(attributes: Record<string, unknown>): unknown }, parentContext: Context): void {
    const attributes = getAttributesFromContext(parentContext);
    if (Object.keys(attributes).length) span.setAttributes(attributes);
  }
  onEnd(): void {}
  forceFlush(): Promise<void> {
    return Promise.resolve();
  }
  shutdown(): Promise<void> {
    return Promise.resolve();
  }
}

let provider: { shutdown(): Promise<void> } | undefined;

export function tracingEnabled(config: RuntimeConfig = loadRuntimeConfig()): boolean {
  return config.phoenix.enabled;
}

// Idempotent. When disabled, register() never runs, so trace.getTracer()
// hands out OTel's no-op tracer and every span helper silently does nothing.
export function initTracing(config: RuntimeConfig = loadRuntimeConfig()): void {
  if (!tracingEnabled(config) || provider) return;
  const target = { url: config.phoenix.collectorEndpoint, batch: true };
  provider = register({
    projectName: config.phoenix.projectName,
    ...target,
    // The context copier first, so the attributes are on the span before it is exported.
    spanProcessors: [
      new ContextAttributesProcessor() as unknown as ReturnType<typeof getDefaultSpanProcessor>,
      getDefaultSpanProcessor(target),
    ],
  });
}

// Flush queued spans (batch processor) before process exit.
export async function shutdownTracing(): Promise<void> {
  await provider?.shutdown().catch(() => {});
  provider = undefined;
}

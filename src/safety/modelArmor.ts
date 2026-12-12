import type { Screener } from "@elicollinson/solenoid-engine";
import {
  ModelArmorScanner as SecurityModelArmorScanner,
  authoredText,
  createSecurity,
} from "@elicollinson/solenoid-security";
import { loadRuntimeConfig, type RuntimeConfig } from "../core/config";
import { getDb } from "../db";
import { recordScreening } from "./screeningRecord";
import {
  ModelArmorScanner,
  type ModelArmorAssessment,
  type ModelArmorScannerOptions,
  type PromptTextParts,
} from "./modelArmorCore";

export function createModelArmorScanner(
  config: RuntimeConfig = loadRuntimeConfig(),
): ModelArmorScanner {
  return new ModelArmorScanner({
    projectId: config.modelArmor.projectId,
    location: config.modelArmor.location,
    templateId: config.modelArmor.templateId,
    apiKey: config.modelArmor.apiKey,
    apiEndpoint: config.modelArmor.apiEndpoint,
    credentialsJson: config.modelArmor.credentialsJson,
    credentialsBase64: config.modelArmor.credentialsBase64,
    fetchFn: (input, init) => globalThis.fetch(input, init),
  });
}

/**
 * Build the raw `@elicollinson/solenoid-security` `Screener` backed by
 * `ModelArmorScanner` and the singleton `authoredText` registry, WITHOUT
 * writing `screening_events` side-effect rows.
 *
 * Used by the background ingestion scanning worker (which writes
 * `screening_events`, `ingestion_scan_events`, and `ingestion_queue` updates
 * atomically in one transaction). Returns `undefined` when Model Armor is
 * explicitly disabled (`MODEL_ARMOR_ENABLED=false`).
 */
export function createRawSecurityScreener(
  config: RuntimeConfig = loadRuntimeConfig(),
): Screener | undefined {
  if (!config.modelArmor.enabled) return undefined;
  const scanner = new SecurityModelArmorScanner({
    projectId: config.modelArmor.projectId,
    location: config.modelArmor.location,
    templateId: config.modelArmor.templateId,
    apiKey: config.modelArmor.apiKey,
    apiEndpoint: config.modelArmor.apiEndpoint,
    credentialsJson: config.modelArmor.credentialsJson,
    credentialsBase64: config.modelArmor.credentialsBase64,
    fetchFn: (input, init) => globalThis.fetch(input, init),
  });
  return createSecurity({ provider: scanner, authoredText }).screen;
}

/**
 * Build a solenoid-engine `Screener` backed by `@elicollinson/solenoid-security`'s
 * `ModelArmorScanner` and singleton `authoredText` registry, recording what it
 * withholds, stops or cannot judge (see ./screeningRecord.ts). Returns `undefined`
 * when Model Armor is explicitly disabled in config (`MODEL_ARMOR_ENABLED=false`).
 */
export function createSecurityScreener(
  config: RuntimeConfig = loadRuntimeConfig(),
): Screener | undefined {
  const raw = createRawSecurityScreener(config);
  if (!raw) return undefined;
  // Every answer that is not "allow" is written down for a person to review.
  return recordScreening(raw, getDb);
}

let defaultScanner: ModelArmorScanner | undefined;

function getDefaultScanner(): ModelArmorScanner {
  defaultScanner ??= createModelArmorScanner();
  return defaultScanner;
}

export async function inspectPromptInjection(
  parts: PromptTextParts,
): Promise<ModelArmorAssessment> {
  return getDefaultScanner().assess(parts);
}

export async function containsPromptInjection(
  parts: PromptTextParts,
): Promise<boolean> {
  return getDefaultScanner().containsPromptInjection(parts);
}

export async function disposeModelArmor(): Promise<void> {
  const scanner = defaultScanner;
  defaultScanner = undefined;
  await scanner?.dispose();
}

export {
  ModelArmorScanner,
  type ModelArmorAssessment,
  type ModelArmorScannerOptions,
  type PromptTextParts,
};

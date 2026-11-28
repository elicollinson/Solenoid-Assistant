// Screenshot classifier agent with web search capability.
//
// Holds the two Tavily reads from ../tools/tavily.ts directly, with no loader
// in front of them: looking things up is this agent's whole job. Nothing is
// connected until a tool is called, so the resource has nothing to close.

import type { ModelRouteChain } from "@elicollinson/solenoid-engine";
import { loadRuntimeConfig, type RuntimeConfig } from "../core/config";
import { AssistantAgent } from "../core/engine";
import { createModelRoutes } from "../core/providerFactory";
import {
  ClassificationResultSchema,
  classifierWithSearchPrompt,
  type ClassificationResult,
} from "../prompts";
import { createSecurityScreener } from "../safety/modelArmor";
import { tavilyGroup } from "../tools/tavily";
import { agentResource, type AgentResource } from "./resource";

export interface CreateClassifierAgentOptions {
  /** Override the system prompt. */
  systemPrompt?: string;
  /** Override the model. */
  model?: string;
  /** Override the complete ordered model route chain. */
  routes?: ModelRouteChain;
  /** Runtime dependency override, primarily for app composition and tests. */
  config?: RuntimeConfig;
}

/**
 * Creates a screenshot classifier agent with Tavily's search and extract tools.
 */
export async function createClassifierAgent(
  opts: CreateClassifierAgentOptions = {},
): Promise<AgentResource> {
  const config = opts.config ?? loadRuntimeConfig();
  const agent = new AssistantAgent({
    name: "screenshot-classifier",
    routes: opts.routes ?? createModelRoutes(config, { primaryModel: opts.model }),
    systemPrompt: opts.systemPrompt ?? classifierWithSearchPrompt,
    tools: tavilyGroup().tools,
    screen: createSecurityScreener(config),
  });
  return agentResource(agent);
}

export { ClassificationResultSchema, type ClassificationResult };

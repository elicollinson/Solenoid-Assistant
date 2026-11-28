// Content card sourcing agent with live web tools.
//
// Holds the two Tavily reads from ../tools/tavily.ts directly, to source
// structured media content cards.

import type { ModelRouteChain } from "@elicollinson/solenoid-engine";
import { loadRuntimeConfig, type RuntimeConfig } from "../core/config";
import { AssistantAgent } from "../core/engine";
import { createModelRoutes } from "../core/providerFactory";
import {
  contentCardSchema,
  contentCardSourcingPrompt,
  type ContentCard,
} from "../prompts";
import { createSecurityScreener } from "../safety/modelArmor";
import { tavilyGroup } from "../tools/tavily";
import { agentResource, type AgentResource } from "./resource";

export interface CreateContentCardSourcingOptions {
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
 * Creates a content card sourcing agent with Tavily's search and extract tools.
 */
export async function createContentCardSourcingAgent(
  opts: CreateContentCardSourcingOptions = {},
): Promise<AgentResource> {
  const config = opts.config ?? loadRuntimeConfig();
  const agent = new AssistantAgent({
    name: "content-card-sourcing",
    routes: opts.routes ?? createModelRoutes(config, { primaryModel: opts.model }),
    systemPrompt: opts.systemPrompt ?? contentCardSourcingPrompt,
    tools: tavilyGroup().tools,
    screen: createSecurityScreener(config),
  });
  return agentResource(agent);
}

export { contentCardSchema, type ContentCard };

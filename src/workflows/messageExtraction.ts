import {
  AgentAbortedError,
  isPromptInjectionDetectedError,
  isPromptInjectionScreeningError,
  type Agent,
} from "@elicollinson/solenoid-engine";
import { createImessageConversationAgent } from "../agents/imessageIntake";
import { okfManagerAgent } from "../agents/okfManager";
import { loadRuntimeConfig } from "../core/config";
import { AssistantAgent, isGuardrailDetectedError } from "../core/engine";
import { log } from "../core/logger";
import { createModelRoutes } from "../core/providerFactory";
import {
  conversationExtractionPrompt,
  imessageIntakeSchema,
  memoryGraderPrompt,
  memoryGraderSchema,
  memoryGraderSystemPrompt,
  okfManagerResultSchema,
  type ImessageIntakeResult,
  type OkfManagerResult,
} from "../prompts";
import { createSecurityScreener } from "../safety/modelArmor";
import {
  readAllTrustedMessageWindow,
  type TrustedMessageView,
  type TrustedMessageWindowResult,
} from "../tools/imessage";
import { runIsolated } from "../utils/fanout";

const MEMORY_PASS_THRESHOLD = 7;
const runtimeConfig = loadRuntimeConfig();

const memoryGraderAgent = new AssistantAgent({
  name: "memory-grader",
  routes: createModelRoutes(runtimeConfig),
  systemPrompt: memoryGraderSystemPrompt,
  screen: createSecurityScreener(runtimeConfig),
});

export interface MessageExtractionParams {
  start?: Date;
  end?: Date;
}

export interface MessageExtractionResult extends Omit<ImessageIntakeResult, "memoryContext"> {
  memoryContext: string[];
  okfUpdate: OkfManagerResult | "none";
  screening: {
    processedConversations: number;
    quarantinedConversations: number;
    failedConversations: number;
    quarantinedMemoryUpdates?: number;
    failedMemoryUpdates?: number;
  };
}

export interface MessageExtractionDependencies {
  signal?: AbortSignal;
  intake?: Agent;
  grader?: Agent;
  okfManager?: Agent;
  retrieveMessages?: (
    params: MessageExtractionParams,
  ) => Promise<TrustedMessageWindowResult>;
}

const NEVER_ABORTED = new AbortController().signal;

function ensureActive(signal: AbortSignal): void {
  if (!signal.aborted) return;
  throw new AgentAbortedError();
}

interface Conversation {
  id: string;
  messages: TrustedMessageView[];
  priorChunkSummary?: string;
}

type ConversationOutcome = "processed" | "quarantined" | "failed";
interface MessageExtractionChunkResult extends MessageExtractionResult {
  conversationOutcomes: { id: string; outcome: ConversationOutcome }[];
}

const MAX_MESSAGES_PER_CHUNK = 50;
const MAX_PRIOR_SUMMARY_CHARS = 2_000;

interface GroupedConversations {
  conversations: Conversation[];
  invalidSources: number;
}

function groupConversations(messages: TrustedMessageView[]): GroupedConversations {
  const grouped = new Map<string, TrustedMessageView[]>();
  let invalidSources = 0;
  for (const message of messages) {
    // The database can contain messages without a chat identifier. Keep each
    // such source separate and out of the model boundary: assigning a shared
    // fallback key would merge unrelated conversations, while passing an empty
    // key would make runIsolated reject every valid sibling before execution.
    const conversationId: unknown = message.conversationId;
    if (typeof conversationId !== "string" || conversationId.trim().length === 0) {
      invalidSources++;
      continue;
    }
    const existing = grouped.get(conversationId);
    if (existing) existing.push(message);
    else grouped.set(conversationId, [message]);
  }
  return {
    conversations: [...grouped].map(([id, conversationMessages]) => ({
      id,
      messages: conversationMessages,
    })),
    invalidSources,
  };
}

// A chunk is the unit awaited by extractMessages. Split conversations first so
// even one long thread can never turn the 50-message target into a soft limit.
function* conversationBatches(conversations: Conversation[]): Generator<Conversation[]> {
  let batch: Conversation[] = [];
  let messageCount = 0;
  for (const conversation of conversations) {
    for (let offset = 0; offset < conversation.messages.length; offset += MAX_MESSAGES_PER_CHUNK) {
      const messages = conversation.messages.slice(offset, offset + MAX_MESSAGES_PER_CHUNK);
      if (batch.length > 0 && messageCount + messages.length > MAX_MESSAGES_PER_CHUNK) {
        yield batch;
        batch = [];
        messageCount = 0;
      }
      batch.push({ id: conversation.id, messages });
      messageCount += messages.length;
      if (messageCount === MAX_MESSAGES_PER_CHUNK) {
        yield batch;
        batch = [];
        messageCount = 0;
      }
    }
  }
  if (batch.length > 0) yield batch;
}

function boundedPriorSummary(summary: string | undefined): string | undefined {
  if (!summary) return undefined;
  if (summary.length <= MAX_PRIOR_SUMMARY_CHARS) return summary;
  const marker = "\n[…summary bounded…]\n";
  const half = Math.floor((MAX_PRIOR_SUMMARY_CHARS - marker.length) / 2);
  return `${summary.slice(0, half)}${marker}${summary.slice(-(MAX_PRIOR_SUMMARY_CHARS - marker.length - half))}`;
}

export async function extractMessages(
  params: MessageExtractionParams = {},
  dependencies: MessageExtractionDependencies = {},
): Promise<MessageExtractionResult> {
  const signal = dependencies.signal ?? NEVER_ABORTED;
  ensureActive(signal);
  // Take one chronological snapshot so a long run cannot shift its own window.
  const retrieved = await (dependencies.retrieveMessages ?? readAllTrustedMessageWindow)(params);
  ensureActive(signal);
  const grouped = groupConversations(retrieved.messages);
  const result: MessageExtractionResult = {
    actionItems: [],
    conversationSummaries: [],
    memoryContext: [],
    okfUpdate: "none",
    screening: {
      processedConversations: 0,
      quarantinedConversations: 0,
      failedConversations: grouped.invalidSources,
    },
  };
  const priorSummaries = new Map<string, string>();
  const conversationOutcomes = new Map<string, ConversationOutcome>();
  if (grouped.invalidSources > 0) {
    log.warn("messageExtraction: messages without valid conversation identifiers skipped", {
      skipped: grouped.invalidSources,
      total: retrieved.messages.length,
    });
  }
  for (const conversations of conversationBatches(grouped.conversations)) {
    ensureActive(signal);
    // Finish extraction, grading, and the OKF write before starting the next
    // chunk. Only the existing conversation/grading fanout within a chunk remains.
    const chunk = await extractMessageChunk(
      conversations.map((conversation) => ({
        ...conversation,
        priorChunkSummary: boundedPriorSummary(priorSummaries.get(conversation.id)),
      })),
      dependencies,
      priorSummaries,
    );
    ensureActive(signal);
    result.actionItems.push(...chunk.actionItems);
    result.conversationSummaries.push(...chunk.conversationSummaries);
    result.memoryContext.push(...chunk.memoryContext);
    for (const { id, outcome } of chunk.conversationOutcomes) {
      const previous = conversationOutcomes.get(id);
      if (
        !previous ||
        outcome === "quarantined" ||
        (outcome === "failed" && previous === "processed")
      ) {
        conversationOutcomes.set(id, outcome);
      }
    }
    if (chunk.screening.quarantinedMemoryUpdates) {
      result.screening.quarantinedMemoryUpdates =
        (result.screening.quarantinedMemoryUpdates ?? 0) +
        chunk.screening.quarantinedMemoryUpdates;
    }
    if (chunk.screening.failedMemoryUpdates) {
      result.screening.failedMemoryUpdates =
        (result.screening.failedMemoryUpdates ?? 0) + chunk.screening.failedMemoryUpdates;
    }
    if (chunk.okfUpdate !== "none") {
      if (result.okfUpdate === "none") result.okfUpdate = chunk.okfUpdate;
      else {
        result.okfUpdate.actionsTaken.push(...chunk.okfUpdate.actionsTaken);
        result.okfUpdate.resultSummary += "\n" + chunk.okfUpdate.resultSummary;
      }
    }
  }
  for (const outcome of conversationOutcomes.values()) {
    if (outcome === "processed") result.screening.processedConversations++;
    else if (outcome === "quarantined") result.screening.quarantinedConversations++;
    else result.screening.failedConversations++;
  }
  return result;
}

async function extractMessageChunk(
  conversations: Conversation[],
  dependencies: MessageExtractionDependencies,
  priorSummaries: Map<string, string>,
): Promise<MessageExtractionChunkResult> {
  const signal = dependencies.signal ?? NEVER_ABORTED;
  ensureActive(signal);
  const intakeAgent = dependencies.intake ?? createImessageConversationAgent(runtimeConfig);
  const extraction = await runIsolated({
    items: conversations,
    key: (conversation) => conversation.id,
    concurrency: 8,
    name: "imessage-conversation-extraction",
    execute: (conversation) =>
      intakeAgent.runStructured(
        conversationExtractionPrompt(conversation),
        imessageIntakeSchema,
        { signal },
      ),
  });
  ensureActive(signal);

  if (extraction.failed > 0) {
    log.warn("messageExtraction: conversation extraction failures", {
      failed: extraction.failed,
      total: conversations.length,
    });
  }
  if (extraction.quarantined > 0) {
    log.warn("messageExtraction: conversations quarantined", {
      quarantined: extraction.quarantined,
      total: conversations.length,
    });
  }

  const successful = extraction.results.flatMap((result) =>
    result.status === "fulfilled"
      ? [{ conversation: conversations[result.index]!, value: result.value }]
      : [],
  );
  for (const { conversation, value } of successful) {
    if (value.conversationSummaries.length === 0) continue;
    priorSummaries.set(
      conversation.id,
      boundedPriorSummary(value.conversationSummaries.join("\n"))!,
    );
  }
  const extracted: ImessageIntakeResult = {
    actionItems: successful.flatMap(({ value }) => value.actionItems),
    conversationSummaries: successful.flatMap(
      ({ value }) => value.conversationSummaries,
    ),
    memoryContext: successful.flatMap(({ value }) => value.memoryContext),
  };

  const graded = await runIsolated({
    items: extracted.memoryContext,
    key: (_output, index) => index,
    concurrency: 8,
    name: "message-memory-grading",
    execute: (output) =>
      (dependencies.grader ?? memoryGraderAgent).runStructured(
        memoryGraderPrompt({ output }),
        memoryGraderSchema,
        { signal },
      ),
  });
  ensureActive(signal);
  if (graded.failed > 0 || graded.quarantined > 0) {
    log.warn("messageExtraction: memory grades withheld", {
      failed: graded.failed,
      quarantined: graded.quarantined,
      total: graded.results.length,
    });
  }

  const memoryContext: string[] = [];

  // Keep source provenance through the write stage. Never combine conversations
  // in a writer invocation, or a detection cannot be contained to its source.
  let okfUpdate: OkfManagerResult | "none" = "none";
  let quarantinedMemoryUpdates = 0;
  let memoryOffset = 0;
  let failedMemoryUpdates = 0;
  const failedWrites = new Set<string>();
  for (const { conversation: source, value: conversation } of successful) {
    ensureActive(signal);
    const memories = conversation.memoryContext.filter((_, index) => {
      const grade = graded.results[memoryOffset + index];
      if (grade?.status !== "fulfilled") return false;
      return (
        (grade.value.memoryRelevance + grade.value.memoryActionability) / 2 >
        MEMORY_PASS_THRESHOLD
      );
    });
    memoryOffset += conversation.memoryContext.length;
    if (memories.length === 0) continue;
    try {
      // Await every writer: separate conversations may update the same OKF entry.
      const update = await (dependencies.okfManager ?? okfManagerAgent).runStructured(
        `Update the okf with these memories:\n${memories.map((memory) => `- ${memory}`).join("\n")}`,
        okfManagerResultSchema,
        { signal },
      );
      ensureActive(signal);
      memoryContext.push(...memories);
      if (okfUpdate === "none") okfUpdate = update;
      else {
        okfUpdate.actionsTaken.push(...update.actionsTaken);
        okfUpdate.resultSummary += "\n" + update.resultSummary;
      }
    } catch (error) {
      ensureActive(signal);
      // Do not retry a writer invocation: it may have already changed files.
      // Preserve cancellation and fail closed when screening is unavailable.
      if (error instanceof AgentAbortedError || isPromptInjectionScreeningError(error)) {
        throw error;
      }
      if (!isGuardrailDetectedError(error)) {
        failedMemoryUpdates++;
        failedWrites.add(source.id);
        log.warn(
          "messageExtraction: conversation memory update failed; continuing without replay",
          {
            errorType: error instanceof Error ? error.name : "UnknownError",
            partialWritesPossible: true,
          },
        );
        continue;
      }
      quarantinedMemoryUpdates++;
      log.warn("messageExtraction: conversation memory update quarantined", {
        boundary: error.boundary,
        classification: isPromptInjectionDetectedError(error)
          ? "prompt_injection"
          : "content_safety",
      });
    }
  }

  return {
    ...extracted,
    memoryContext,
    okfUpdate,
    screening: {
      processedConversations: extraction.completed,
      quarantinedConversations: extraction.quarantined,
      failedConversations: extraction.failed,
      ...(quarantinedMemoryUpdates ? { quarantinedMemoryUpdates } : {}),
      ...(failedMemoryUpdates ? { failedMemoryUpdates } : {}),
    },
    conversationOutcomes: extraction.results.map((result) => ({
      id: conversations[result.index]!.id,
      outcome: failedWrites.has(conversations[result.index]!.id)
        ? "failed"
        : result.status === "fulfilled"
          ? "processed"
          : result.status === "quarantined"
            ? "quarantined"
            : "failed",
    })),
  };
}

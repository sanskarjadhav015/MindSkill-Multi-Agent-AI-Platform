import { getmodel } from "../config/llmModels.js";
import { getMemory } from "../config/memory.js";
import { checkAgentLimit } from "../config/agentLimit.js";
import { createChatAgentRunner } from "../utils/chatContext.js";

/**
 * ============================================================================
 * 1. CHAT AGENT
 * ============================================================================
 * Responsibilities:
 * - General conversational Q&A, explanations, follow-ups, and DSA assistance.
 * - Consumes Task 1 shared context (`conversationHistory`, `conversationSummary`,
 *   `deliverableContext`, `contextMetadata`) without duplicating memory fetches.
 * - Ingests verified, sanitized web search results pipelined from Search Agent.
 * - Rate limit: 20 req/min | Credit Cost: 1 credit
 * ============================================================================
 */
export const createChatAgent = (deps = {}) =>
    createChatAgentRunner({
        getmodelFn: getmodel,
        getMemoryFn: getMemory,
        checkAgentLimitFn: checkAgentLimit,
        ...deps
    });

export const chatAgent = createChatAgent();

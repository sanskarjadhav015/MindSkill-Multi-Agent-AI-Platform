import { searchTool } from "../config/tavily.js";
import { checkAgentLimit } from "../config/agentLimit.js";
import { getmodel } from "../config/llmModels.js";
import { createSearchAgentRunner } from "../utils/searchContext.js";

/**
 * ============================================================================
 * 2. SEARCH AGENT (Tavily AI Search Engine)
 * ============================================================================
 * Responsibilities:
 * - Resolves conversational follow-up queries using Task 1 shared state.
 * - Executes live web queries via Tavily AI Search (`searchTool`).
 * - Sanitizes URLs, snippets, and images against secrets and prompt injection.
 * - Pipelines bounded `searchResults` & `images` downstream to the Chat Agent.
 * - Rate limit: 10 req/min | Credit Cost: 5 credits
 * ============================================================================
 */
export const createSearchAgent = (deps = {}) =>
    createSearchAgentRunner({
        searchToolFn: searchTool,
        checkAgentLimitFn: checkAgentLimit,
        getmodelFn: getmodel,
        ...deps
    });

export const searchAgent = createSearchAgent();
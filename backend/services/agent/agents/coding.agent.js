import { getmodel } from "../config/llmModels.js";
import { getMemory } from "../config/memory.js";
import { getMessages } from "../utils/getMessages.js";
import { checkAgentLimit } from "../config/agentLimit.js";
import {
    CODING_ERROR_CODES,
    analyzeProjectOutput,
    createCodingAgentRunner,
    extractProjectFiles
} from "../utils/codingContext.js";

export { CODING_ERROR_CODES, analyzeProjectOutput, extractProjectFiles };

/**
 * ============================================================================
 * PRODUCTION-GRADE CODING AGENT (`coding.agent.js`)
 * ============================================================================
 * Production LangGraph entrypoint for the Coding Agent:
 * - Binds production LLM registry, Redis/Mongo memory, rate limits, and the
 *   validated project extractor from `codingContext.js`.
 * - Never fabricates dummy fallback template files when generation fails.
 * - Rate limit: 1 req/min | Credit Cost: 10 credits
 * ============================================================================
 */

/**
 * Dependency-injectable Coding Agent factory wired to production LLM/memory helpers.
 */
export const createCodingAgent = (deps = {}) =>
    createCodingAgentRunner({
        getmodelFn: getmodel,
        getMemoryFn: getMemory,
        getMessagesFn: getMessages,
        checkAgentLimitFn: checkAgentLimit,
        extractFilesFn: extractProjectFiles,
        ...deps
    });

export const codingAgent = createCodingAgent();

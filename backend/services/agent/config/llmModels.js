import {
    CLASSIFICATION_TASK_PROFILES,
    CLASSIFICATION_TIMEOUTS_MS,
    DEFAULT_GEMINI_MODEL,
    STANDARD_PROVIDER_ORDER,
    VISION_PROVIDER_ORDER,
    buildFallbackChainFromRegistry,
    createClassificationModels,
    createGeminiModel,
    createGroqModel,
    createLlmRegistry,
    createOpenRouterModel,
    resolveGeminiModelName,
    resolveProviderCandidates
} from "./llmModelRegistry.js";

/**
 * ============================================================================
 * MULTI-PROVIDER LLM REGISTRY WITH AUTOMATIC CASCADING FAILOVER (`llmModels.js`)
 * ============================================================================
 *
 * High-Availability Architecture:
 * - Automatically falls back to secondary/tertiary providers if the primary
 *   experiences 401 Unauthorized, 429 Rate Limits, 500/503 Downtime, or Network Timeouts.
 * - Providers with missing/placeholder API keys are excluded at startup instead
 *   of being included and failing on every request.
 * - Separates lightweight classification chains (router, coding intent, search
 *   query resolution) with per-provider timeoutMs and bounded output tokens from
 *   full-capacity generation chains (chat, coding, pdf, ppt, pdfRag, vision,
 *   imageAnalyzer).
 *
 * Provider Priority Matrices:
 * 1. Classification (router, intent, search) & Generation (chat, coding, pdf, ppt, vision, pdfRag):
 *    Primary: OpenRouter DeepSeek -> Fallback 1: Gemini 3.5 Flash-Lite -> Fallback 2: Groq
 * 2. Image Analyzer (Multimodal OCR / Vision):
 *    Primary: OpenRouter -> Fallback 1: Gemini 3.5 Flash-Lite
 * ============================================================================
 */

export {
    CLASSIFICATION_TASK_PROFILES,
    CLASSIFICATION_TIMEOUTS_MS,
    DEFAULT_GEMINI_MODEL,
    STANDARD_PROVIDER_ORDER,
    VISION_PROVIDER_ORDER,
    buildFallbackChainFromRegistry,
    createClassificationModels,
    createGeminiModel,
    createGroqModel,
    createLlmRegistry,
    createOpenRouterModel,
    resolveGeminiModelName,
    resolveProviderCandidates
};

const activeRegistry = createLlmRegistry({ env: process.env });

export const getProviderCandidates = (
    orderedKeys,
    providerMap = activeRegistry.generationModels.registry,
    providerTimeoutsMs = null
) => resolveProviderCandidates(orderedKeys, providerMap, providerTimeoutsMs);

export const buildFallbackChain = (
    providerOrder,
    chainName,
    overrideCandidates = null,
    options = {}
) =>
    buildFallbackChainFromRegistry(providerOrder, chainName, {
        providerMap: activeRegistry.generationModels.registry,
        ...options,
        overrideCandidates
    });

/**
 * Resolves the optimal failover-enabled LLM instance for a given agent or
 * classification task ("router", "intent", "search", "chat", "coding", etc.).
 *
 * @param {string} agent - Target agent or classification role name
 * @returns {Promise<Runnable>} Failover-equipped LangChain Runnable
 */
export const getmodel = activeRegistry.getmodel;

/**
 * Reports which providers are actually configured, for startup diagnostics
 * or a /health endpoint. Never throws.
 */
export const getProviderHealth = activeRegistry.getProviderHealth;

export default getmodel;

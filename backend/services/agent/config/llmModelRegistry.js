import { ChatGroq } from "@langchain/groq";
import { ChatGoogleGenerativeAI } from "@langchain/google-genai";
import { ChatOpenRouter } from "@langchain/openrouter";
import { instrumentLlmRunnable, sanitizeErrorMessage } from "../../../shared/utils/aiObservability.js";

/**
 * ============================================================================
 * PURE MULTI-PROVIDER LLM REGISTRY & CLASSIFICATION PROFILES (`llmModelRegistry.js`)
 * ============================================================================
 * Zero side effects on import so tests can validate provider order, timeouts,
 * temperatures, and provider-specific output token options without live API keys.
 *
 * Provider Order (preserved identically):
 * - Generation (chat, coding, pdf, ppt, vision, pdfRag): OpenRouter -> Gemini -> Groq
 * - Multimodal Image OCR/Inspection (imageAnalyzer): OpenRouter -> Gemini
 * - Classification (router, intent, search): OpenRouter -> Gemini -> Groq
 * ============================================================================
 */

export const DEFAULT_GEMINI_MODEL = "gemini-3.5-flash-lite";
export const STANDARD_PROVIDER_ORDER = Object.freeze(["openrouter", "gemini", "groq"]);
export const VISION_PROVIDER_ORDER = Object.freeze(["openrouter", "gemini"]);

export const CLASSIFICATION_TIMEOUTS_MS = Object.freeze({
    openrouter: 4_000,
    gemini: 4_000,
    groq: 3_500
});

/**
 * Provider-specific lightweight classification configurations:
 * - ChatOpenRouter uses `maxTokens` (maps to `max_tokens`) and `temperature`.
 * - ChatGoogleGenerativeAI uses constructor `maxOutputTokens` and `temperature`
 *   (ignores runtime call options for those fields).
 * - ChatGroq uses constructor `maxTokens` (maps to `max_completion_tokens`),
 *   `temperature`, `timeout`, and `reasoningEffort` (to avoid reasoning tokens
 *   starving short completions on `openai/gpt-oss-120b`).
 */
export const CLASSIFICATION_TASK_PROFILES = Object.freeze({
    router: Object.freeze({
        chainName: "router",
        temperature: 0,
        groqReasoningEffort: "low",
        outputTokens: Object.freeze({
            openrouter: 32,
            gemini: 32,
            groq: 128
        }),
        timeoutsMs: CLASSIFICATION_TIMEOUTS_MS
    }),
    intent: Object.freeze({
        chainName: "intent",
        temperature: 0,
        groqReasoningEffort: "low",
        outputTokens: Object.freeze({
            openrouter: 128,
            gemini: 128,
            groq: 256
        }),
        timeoutsMs: CLASSIFICATION_TIMEOUTS_MS
    }),
    search: Object.freeze({
        chainName: "search",
        temperature: 0,
        groqReasoningEffort: "low",
        outputTokens: Object.freeze({
            openrouter: 256,
            gemini: 256,
            groq: 384
        }),
        timeoutsMs: CLASSIFICATION_TIMEOUTS_MS
    })
});

export const resolveGeminiModelName = (env = process.env) => {
    const configured = env?.GEMINI_MODEL?.trim();
    return configured || DEFAULT_GEMINI_MODEL;
};

export const resolveDefaultTimeoutMs = (env = process.env) =>
    Number(env?.LLM_REQUEST_TIMEOUT_MS) || 15_000;

export const resolveDefaultMaxRetries = (env = process.env) =>
    Number(env?.LLM_MAX_RETRIES) || 0;

/**
 * Returns true only if a real-looking API key is configured.
 * Prevents providers from silently entering the fallback chain with a
 * "dummy-key" placeholder that will fail on every single request.
 */
export const hasValidKey = (envVar, env = process.env) => {
    const value = env?.[envVar];
    return Boolean(value && value.trim().length > 0 && value !== "dummy-key");
};

export const createGroqModel = ({
    env = process.env,
    temperature = 0.2,
    maxTokens = undefined,
    reasoningEffort = undefined,
    timeoutMs = resolveDefaultTimeoutMs(env),
    maxRetries = resolveDefaultMaxRetries(env),
    GroqClass = ChatGroq,
    logger = console
} = {}) => {
    if (!hasValidKey("GROQ_API_KEY", env)) {
        logger.warn("[LLM Init] Skipping Groq: GROQ_API_KEY not configured.");
        return null;
    }
    try {
        return new GroqClass({
            model: "openai/gpt-oss-120b",
            apiKey: env.GROQ_API_KEY,
            temperature,
            ...(Number.isFinite(maxTokens) && maxTokens > 0 ? { maxTokens } : {}),
            ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
            maxRetries,
            timeout: timeoutMs
        });
    } catch (e) {
        logger.warn("[LLM Init] Groq initialization failed:", sanitizeErrorMessage(e));
        return null;
    }
};

export const createGeminiModel = ({
    env = process.env,
    temperature = 0.2,
    maxOutputTokens = undefined,
    timeoutMs = resolveDefaultTimeoutMs(env),
    maxRetries = resolveDefaultMaxRetries(env),
    GeminiClass = ChatGoogleGenerativeAI,
    logger = console
} = {}) => {
    if (!hasValidKey("GOOGLE_API_KEY", env)) {
        logger.warn("[LLM Init] Skipping Gemini: GOOGLE_API_KEY not configured.");
        return null;
    }
    try {
        return new GeminiClass({
            model: resolveGeminiModelName(env),
            apiKey: env.GOOGLE_API_KEY,
            temperature,
            ...(Number.isFinite(maxOutputTokens) && maxOutputTokens > 0 ? { maxOutputTokens } : {}),
            maxRetries,
            timeout: timeoutMs
        });
    } catch (e) {
        logger.warn("[LLM Init] Gemini initialization failed:", sanitizeErrorMessage(e));
        return null;
    }
};

export const createOpenRouterModel = ({
    env = process.env,
    temperature = 0.2,
    maxTokens = 32000,
    timeoutMs = resolveDefaultTimeoutMs(env),
    maxRetries = resolveDefaultMaxRetries(env),
    OpenRouterClass = ChatOpenRouter,
    logger = console
} = {}) => {
    if (!hasValidKey("OPENROUTER_API_KEY", env)) {
        logger.warn("[LLM Init] Skipping OpenRouter: OPENROUTER_API_KEY not configured.");
        return null;
    }
    try {
        return new OpenRouterClass({
            model: "deepseek/deepseek-chat",
            apiKey: env.OPENROUTER_API_KEY,
            temperature,
            ...(Number.isFinite(maxTokens) && maxTokens > 0 ? { maxTokens } : {}),
            maxRetries,
            timeout: timeoutMs
        });
    } catch (e) {
        logger.warn("[LLM Init] OpenRouter initialization failed:", sanitizeErrorMessage(e));
        return null;
    }
};

const buildProviderRegistryMap = ({
    env = process.env,
    groqRunnable,
    geminiRunnable,
    openrouterRunnable
}) => ({
    openrouter: {
        provider: "openrouter",
        model: "deepseek/deepseek-chat",
        runnable: openrouterRunnable
    },
    gemini: {
        provider: "gemini",
        model: resolveGeminiModelName(env),
        runnable: geminiRunnable
    },
    groq: {
        provider: "groq",
        model: "openai/gpt-oss-120b",
        runnable: groqRunnable
    }
});

/**
 * Selects configured provider candidates in exact `orderedKeys` sequence,
 * attaching optional per-provider `timeoutMs` when provided.
 */
export const resolveProviderCandidates = (
    orderedKeys,
    providerMap,
    providerTimeoutsMs = null
) =>
    orderedKeys
        .map((key) => {
            const entry = providerMap?.[key];
            if (!entry || !entry.runnable) return null;
            const timeoutMs = providerTimeoutsMs?.[key];
            return {
                ...entry,
                ...(Number.isFinite(timeoutMs) && timeoutMs > 0 ? { timeoutMs } : {})
            };
        })
        .filter(Boolean);

/**
 * Builds a resilient Runnable chain with ordered failover candidates and
 * real per-provider observability tracking.
 */
export const buildFallbackChainFromRegistry = (
    providerOrder,
    chainName,
    {
        providerMap,
        providerTimeoutsMs = null,
        overrideCandidates = null,
        instrumentFn = instrumentLlmRunnable,
        logger = console
    } = {}
) => {
    const validCandidates = Array.isArray(overrideCandidates)
        ? overrideCandidates.filter((entry) => Boolean(entry && entry.runnable))
        : resolveProviderCandidates(providerOrder, providerMap, providerTimeoutsMs);

    if (validCandidates.length === 0) {
        throw new Error(
            `[LLM Init] No valid LLM providers configured for chain "${chainName}". ` +
            `Check that at least one of GROQ_API_KEY, GOOGLE_API_KEY, OPENROUTER_API_KEY is set.`
        );
    }

    if (validCandidates.length < providerOrder.length) {
        logger.warn(
            `[LLM Init] Chain "${chainName}" is running with ${validCandidates.length}/${providerOrder.length} providers ` +
            `(missing providers were excluded due to absent API keys).`
        );
    }

    const primary = validCandidates[0];
    return instrumentFn(primary.runnable, {
        agentName: chainName,
        operation: "llm.invoke",
        primaryProvider: primary.provider,
        primaryModel: primary.model,
        candidates: validCandidates
    });
};

/**
 * Builds dedicated lightweight classification models for one classification task
 * profile (router, intent, or search query resolution).
 */
export const createClassificationModels = (
    profile,
    {
        env = process.env,
        GroqClass = ChatGroq,
        GeminiClass = ChatGoogleGenerativeAI,
        OpenRouterClass = ChatOpenRouter,
        logger = console
    } = {}
) => {
    const temperature = profile.temperature ?? 0;
    const timeoutsMs = profile.timeoutsMs || CLASSIFICATION_TIMEOUTS_MS;
    const outputTokens = profile.outputTokens || {};
    const maxRetries = resolveDefaultMaxRetries(env);

    const openrouterRunnable = createOpenRouterModel({
        env,
        temperature,
        maxTokens: outputTokens.openrouter,
        timeoutMs: timeoutsMs.openrouter,
        maxRetries,
        OpenRouterClass,
        logger
    });

    const geminiRunnable = createGeminiModel({
        env,
        temperature,
        maxOutputTokens: outputTokens.gemini,
        timeoutMs: timeoutsMs.gemini,
        maxRetries,
        GeminiClass,
        logger
    });

    const groqRunnable = createGroqModel({
        env,
        temperature,
        maxTokens: outputTokens.groq,
        reasoningEffort: profile.groqReasoningEffort,
        timeoutMs: timeoutsMs.groq,
        maxRetries,
        GroqClass,
        logger
    });

    return {
        openrouter: openrouterRunnable,
        gemini: geminiRunnable,
        groq: groqRunnable,
        registry: buildProviderRegistryMap({
            env,
            openrouterRunnable,
            geminiRunnable,
            groqRunnable
        })
    };
};

/**
 * Testable factory constructing both generation chains (unchanged configuration)
 * and isolated lightweight classification chains with per-provider timeouts.
 */
export const createLlmRegistry = ({
    env = process.env,
    GroqClass = ChatGroq,
    GeminiClass = ChatGoogleGenerativeAI,
    OpenRouterClass = ChatOpenRouter,
    instrumentFn = instrumentLlmRunnable,
    logger = console
} = {}) => {
    const modelDeps = { env, GroqClass, GeminiClass, OpenRouterClass, logger };

    // 1. Existing Generation Models & Chains (limits/timeouts preserved)
    const groq = createGroqModel(modelDeps);
    const gemini = createGeminiModel(modelDeps);
    const openrouter = createOpenRouterModel(modelDeps);
    const generationRegistry = buildProviderRegistryMap({
        env,
        groqRunnable: groq,
        geminiRunnable: gemini,
        openrouterRunnable: openrouter
    });

    const defaultChain = buildFallbackChainFromRegistry(STANDARD_PROVIDER_ORDER, "default", {
        providerMap: generationRegistry,
        instrumentFn,
        logger
    });
    const codingChain = buildFallbackChainFromRegistry(STANDARD_PROVIDER_ORDER, "coding", {
        providerMap: generationRegistry,
        instrumentFn,
        logger
    });
    const visionChain = buildFallbackChainFromRegistry(VISION_PROVIDER_ORDER, "vision", {
        providerMap: generationRegistry,
        instrumentFn,
        logger
    });
    const ragChain = buildFallbackChainFromRegistry(STANDARD_PROVIDER_ORDER, "pdfRag", {
        providerMap: generationRegistry,
        instrumentFn,
        logger
    });

    // 2. Dedicated Lightweight Classification Models & Chains
    const routerModels = createClassificationModels(CLASSIFICATION_TASK_PROFILES.router, modelDeps);
    const intentModels = createClassificationModels(CLASSIFICATION_TASK_PROFILES.intent, modelDeps);
    const searchModels = createClassificationModels(CLASSIFICATION_TASK_PROFILES.search, modelDeps);

    const routerChain = buildFallbackChainFromRegistry(STANDARD_PROVIDER_ORDER, "router", {
        providerMap: routerModels.registry,
        providerTimeoutsMs: CLASSIFICATION_TASK_PROFILES.router.timeoutsMs,
        instrumentFn,
        logger
    });
    const intentChain = buildFallbackChainFromRegistry(STANDARD_PROVIDER_ORDER, "intent", {
        providerMap: intentModels.registry,
        providerTimeoutsMs: CLASSIFICATION_TASK_PROFILES.intent.timeoutsMs,
        instrumentFn,
        logger
    });
    const searchQueryChain = buildFallbackChainFromRegistry(STANDARD_PROVIDER_ORDER, "search", {
        providerMap: searchModels.registry,
        providerTimeoutsMs: CLASSIFICATION_TASK_PROFILES.search.timeoutsMs,
        instrumentFn,
        logger
    });

    const agentChainMap = {
        coding: codingChain,
        imageAnalyzer: visionChain,
        pdfRag: ragChain,
        "pdf-rag": ragChain,
        chat: defaultChain,
        image: defaultChain,
        vision: defaultChain,
        pdf: defaultChain,
        ppt: defaultChain,
        router: routerChain,
        "router.classification": routerChain,
        intent: intentChain,
        "coding.intent": intentChain,
        search: searchQueryChain,
        searchQuery: searchQueryChain,
        "search.query_resolution": searchQueryChain
    };

    const getmodel = async (agent) => agentChainMap[agent] ?? defaultChain;

    const getProviderHealth = () => ({
        groq: Boolean(groq),
        gemini: Boolean(gemini),
        openrouter: Boolean(openrouter)
    });

    return {
        generationModels: { groq, gemini, openrouter, registry: generationRegistry },
        classificationModels: {
            router: routerModels,
            intent: intentModels,
            search: searchModels
        },
        chains: {
            defaultChain,
            codingChain,
            visionChain,
            ragChain,
            routerChain,
            intentChain,
            searchQueryChain
        },
        agentChainMap,
        getmodel,
        getProviderHealth
    };
};

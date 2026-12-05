import { AsyncLocalStorage } from "node:async_hooks";
import { mlflowTracker as defaultMlflowTracker } from "./mlflowTracker.js";

/**
 * ============================================================================
 * CENTRALIZED AI OBSERVABILITY & METRICS (`aiObservability.js`)
 * ============================================================================
 * - Tracks logical request metrics (byAgent) and per-provider attempt metrics
 *   (byProvider) with zero double-counting and full concurrency isolation.
 * - Supports real ordered provider fallback chains directly without relying on
 *   synthetic response properties.
 * - Emits non-blocking parent (logical AI request) and child (per-provider
 *   attempt) MLflow runs via `mlflowTracker` when enabled, failing open always.
 * - Distinguishes input, output, reasoning, and provider-reported total tokens.
 * - Coordinates with outer withTimeout() via OUTER_TIMEOUT_SYMBOL so timeouts
 *   are captured exactly once without double-counting or unhandled rejections.
 * - Never logs prompts, completions, user data, API keys, or secrets.
 * ============================================================================
 */

export const OUTER_TIMEOUT_SYMBOL = Symbol.for("mindskill.ai.outerTimeout");

export const aiRequestContext = new AsyncLocalStorage();

let activeMlflowTracker = defaultMlflowTracker;

export const setMlflowTracker = (tracker) => {
    activeMlflowTracker = tracker || defaultMlflowTracker;
};

export const resetMlflowTracker = () => {
    activeMlflowTracker = defaultMlflowTracker;
};

export const getMlflowTracker = () => activeMlflowTracker;

export const runWithAiContext = (ctx = {}, fn) => {
    const parent = aiRequestContext.getStore() || {};
    const next = { ...parent, ...ctx };
    if (Object.hasOwn(ctx || {}, "defaultAgentName")) {
        delete next.defaultAgentName;
        if (!parent.agentName && !ctx?.agentName && ctx?.defaultAgentName) {
            next.agentName = ctx.defaultAgentName;
        }
    }
    return aiRequestContext.run(next, fn);
};

const DEFAULT_MODEL_PRICING_PER_1M = {
    "deepseek/deepseek-chat": { input: 0.27, output: 1.10 },
    "openai/gpt-oss-120b": { input: 0.15, output: 0.60 },
    // Official Google AI Standard Paid Tier (per 1M tokens in USD)
    "gemini-3.5-flash-lite": { input: 0.30, output: 2.50 },
    "gemini-3.5-flash": { input: 0.10, output: 0.40 },
    "gemini-2.5-flash": { input: 0.10, output: 0.40 },
    "gemini-2.0-flash": { input: 0.10, output: 0.40 }
};

export const normalizeModelName = (model) => {
    if (typeof model !== "string") return "";
    return model.trim().replace(/^models\//i, "");
};

export const getModelPricingTable = () => {
    const normalizedTable = { ...DEFAULT_MODEL_PRICING_PER_1M };
    try {
        if (process.env.AI_MODEL_PRICING_JSON) {
            const custom = JSON.parse(process.env.AI_MODEL_PRICING_JSON);
            if (custom && typeof custom === "object" && !Array.isArray(custom)) {
                for (const [key, value] of Object.entries(custom)) {
                    normalizedTable[key] = value;
                    const normalizedKey = normalizeModelName(key);
                    if (normalizedKey) {
                        normalizedTable[normalizedKey] = value;
                    }
                }
            }
        }
    } catch {
        // Ignore malformed override
    }
    return normalizedTable;
};

const MAX_SANITIZED_ERROR_LEN = 240;

/**
 * Strips API keys, authorization headers, secret query params, and excessive payload
 * text from error values so provider diagnostics can be logged safely.
 */
export const sanitizeErrorMessage = (err) => {
    const raw = typeof err === "string"
        ? err
        : (typeof err?.message === "string" ? err.message : "");
    if (!raw) return "Unknown provider error";

    let sanitized = raw
        .replace(/([?&](?:key|api_key|apikey|token|access_token|secret)=)[^&\s"']+/gi, "$1[REDACTED]")
        .replace(/((?:Bearer|Basic)\s+)[A-Za-z0-9._\-~+/]+=*/gi, "$1[REDACTED]")
        .replace(/((?:authorization|x-api-key|x-goog-api-key|api-key|apikey)\s*[:=]\s*["']?)[^\s"',}]+/gi, "$1[REDACTED]")
        .replace(/\b(?:AIza[0-9A-Za-z_-]{10,}|sk-[A-Za-z0-9_-]{10,}|gsk_[A-Za-z0-9_-]{10,}|tvly-[A-Za-z0-9_-]{10,})\b/g, "[REDACTED]")
        .replace(/\s+/g, " ")
        .trim();

    if (sanitized.length > MAX_SANITIZED_ERROR_LEN) {
        sanitized = `${sanitized.slice(0, MAX_SANITIZED_ERROR_LEN - 3)}...`;
    }
    return sanitized || "Unknown provider error";
};

const extractSafeErrorStatus = (err) => {
    const candidates = [err?.status, err?.statusCode, err?.response?.status, err?.code];
    for (const value of candidates) {
        if (typeof value === "number" && Number.isInteger(value) && value >= 100 && value <= 599) {
            return value;
        }
        if (typeof value === "string" && /^[A-Z0-9_.-]{2,32}$/i.test(value)) {
            return value;
        }
    }
    return null;
};

const createSanitizedChainError = ({ attemptErrors, firstError, chainTimedOut }) => {
    const summary = attemptErrors
        .map((a) => `${a.provider}${a.status !== null ? ` [${a.status}]` : ""}: ${a.errorMessage}`)
        .join(" | ");
    const message = attemptErrors.length > 1
        ? `All LLM providers failed (${summary})`
        : (summary || sanitizeErrorMessage(firstError));

    const safeError = new Error(message);
    safeError.name = chainTimedOut ? "TimeoutError" : (firstError?.name || "Error");
    const firstStatus = attemptErrors[0]?.status;
    if (firstStatus !== null && firstStatus !== undefined) {
        safeError.status = firstStatus;
    }
    if (typeof firstError?.code === "string" && /^[A-Z0-9_.-]{2,32}$/i.test(firstError.code)) {
        safeError.code = firstError.code;
    }
    safeError.providerErrors = attemptErrors;
    return safeError;
};

const NETWORK_ERROR_CODES = new Set([
    "ECONNREFUSED",
    "ECONNRESET",
    "ECONNABORTED",
    "ENOTFOUND",
    "EAI_AGAIN",
    "EPIPE",
    "ERR_NETWORK",
    "UND_ERR_CONNECT_TIMEOUT",
    "UND_ERR_HEADERS_TIMEOUT"
]);

/**
 * Maps provider/network/timeout errors into a closed, non-PII category enum
 * safe to transmit to MLflow without exposing raw error text or credentials.
 */
export const classifyAiError = (err, { timedOut = false, timeoutSource = null } = {}) => {
    if (timeoutSource === "orchestration") return "ORCHESTRATION_TIMEOUT";
    if (timedOut || isTimeoutError(err)) return "PROVIDER_TIMEOUT";

    const status = extractSafeErrorStatus(err);
    if (status === 429) return "RATE_LIMIT_429";
    if (status === 401) return "AUTH_401";
    if (status === 403) return "FORBIDDEN_403";
    if (status === 404) return "MODEL_NOT_FOUND_404";
    if (status === 400 || status === 422) return "INVALID_REQUEST_400";
    if (typeof status === "number" && status >= 500 && status <= 599) return "PROVIDER_5XX";
    if (typeof status === "string" && NETWORK_ERROR_CODES.has(status.toUpperCase())) {
        return "NETWORK_ERROR";
    }

    const msg = typeof err?.message === "string" ? err.message : "";
    if (/\b429\b|rate\s*limit|too\s+many\s+requests|quota\s+exceeded/i.test(msg)) return "RATE_LIMIT_429";
    if (/\b401\b|unauthorized|invalid\s+api\s+key|authentication/i.test(msg)) return "AUTH_401";
    if (/\b403\b|forbidden|permission\s+denied/i.test(msg)) return "FORBIDDEN_403";
    if (/\b404\b|model.*not\s+found/i.test(msg)) return "MODEL_NOT_FOUND_404";
    if (/\b(?:500|502|503|504)\b|service\s+unavailable|bad\s+gateway|internal\s+server\s+error/i.test(msg)) {
        return "PROVIDER_5XX";
    }
    if (/fetch\s+failed|econnrefused|econnreset|enotfound|network\s+error|socket\s+hang\s+up/i.test(msg)) {
        return "NETWORK_ERROR";
    }
    if (err?.name === "AbortError" || /\baborted\b/i.test(msg)) return "ABORTED";

    return "UNKNOWN_ERROR";
};

const isFiniteNum = (v) => typeof v === "number" && Number.isFinite(v) && v >= 0;

const buildTokenUsageResult = ({
    inputTokens,
    outputTokens,
    reasoningTokens,
    providerTotalTokens
}) => {
    const totalTokens = providerTotalTokens !== null
        ? providerTotalTokens
        : (inputTokens !== null && outputTokens !== null ? inputTokens + outputTokens : null);
    const tokenDiscrepancy = Boolean(
        providerTotalTokens !== null &&
        inputTokens !== null &&
        outputTokens !== null &&
        providerTotalTokens > inputTokens + outputTokens
    );

    return {
        inputTokens,
        outputTokens,
        reasoningTokens,
        providerTotalTokens,
        totalTokens,
        tokenDiscrepancy,
        tokenSource: "provider_reported",
        tokenStatus: "known"
    };
};

export const extractTokenUsage = (response) => {
    try {
        const um = response?.usage_metadata;
        if (um && (isFiniteNum(um.input_tokens) || isFiniteNum(um.output_tokens) || isFiniteNum(um.total_tokens))) {
            const inputTokens = isFiniteNum(um.input_tokens) ? um.input_tokens : null;
            const outputTokens = isFiniteNum(um.output_tokens) ? um.output_tokens : null;
            const reasoningTokens = isFiniteNum(um.output_token_details?.reasoning)
                ? um.output_token_details.reasoning
                : isFiniteNum(response?.response_metadata?.usage?.completion_tokens_details?.reasoning_tokens)
                    ? response.response_metadata.usage.completion_tokens_details.reasoning_tokens
                    : null;
            const providerTotalTokens = isFiniteNum(um.total_tokens) ? um.total_tokens : null;
            return buildTokenUsageResult({
                inputTokens,
                outputTokens,
                reasoningTokens,
                providerTotalTokens
            });
        }

        const tu = response?.response_metadata?.tokenUsage;
        if (tu && (isFiniteNum(tu.promptTokens) || isFiniteNum(tu.completionTokens) || isFiniteNum(tu.totalTokens))) {
            const inputTokens = isFiniteNum(tu.promptTokens) ? tu.promptTokens : null;
            const outputTokens = isFiniteNum(tu.completionTokens) ? tu.completionTokens : null;
            const reasoningTokens = isFiniteNum(tu.completionTokensDetails?.reasoningTokens)
                ? tu.completionTokensDetails.reasoningTokens
                : null;
            const providerTotalTokens = isFiniteNum(tu.totalTokens) ? tu.totalTokens : null;
            return buildTokenUsageResult({
                inputTokens,
                outputTokens,
                reasoningTokens,
                providerTotalTokens
            });
        }

        const ru = response?.response_metadata?.usage;
        if (ru && (isFiniteNum(ru.prompt_tokens) || isFiniteNum(ru.completion_tokens) || isFiniteNum(ru.total_tokens))) {
            const inputTokens = isFiniteNum(ru.prompt_tokens) ? ru.prompt_tokens : null;
            const outputTokens = isFiniteNum(ru.completion_tokens) ? ru.completion_tokens : null;
            const reasoningTokens = isFiniteNum(ru.completion_tokens_details?.reasoning_tokens)
                ? ru.completion_tokens_details.reasoning_tokens
                : null;
            const providerTotalTokens = isFiniteNum(ru.total_tokens) ? ru.total_tokens : null;
            return buildTokenUsageResult({
                inputTokens,
                outputTokens,
                reasoningTokens,
                providerTotalTokens
            });
        }
    } catch {
        // Fall through to unknown
    }
    return {
        inputTokens: null,
        outputTokens: null,
        reasoningTokens: null,
        providerTotalTokens: null,
        totalTokens: null,
        tokenDiscrepancy: false,
        tokenSource: "unknown",
        tokenStatus: "unknown"
    };
};

export const estimateCostUsd = (model, tokenUsage) => {
    if (!model || !tokenUsage || tokenUsage.tokenStatus !== "known") {
        return { estimatedCostUsd: null, pricingStatus: "unknown" };
    }
    if (tokenUsage.inputTokens === null && tokenUsage.outputTokens === null) {
        return { estimatedCostUsd: null, pricingStatus: "unknown" };
    }
    const table = getModelPricingTable();
    const rawKey = typeof model === "string" ? model.trim() : "";
    const normalizedKey = normalizeModelName(rawKey);
    const pricing = (rawKey && Object.hasOwn(table, rawKey) ? table[rawKey] : undefined)
        ?? (normalizedKey && Object.hasOwn(table, normalizedKey) ? table[normalizedKey] : undefined);
    if (
        !pricing ||
        typeof pricing !== "object" ||
        !Number.isFinite(pricing.input) ||
        !Number.isFinite(pricing.output) ||
        pricing.input < 0 ||
        pricing.output < 0
    ) {
        return { estimatedCostUsd: null, pricingStatus: "unknown" };
    }

    const input = tokenUsage.inputTokens || 0;
    const output = tokenUsage.outputTokens || 0;
    const additiveReasoning =
        isFiniteNum(tokenUsage.reasoningTokens) &&
        isFiniteNum(tokenUsage.providerTotalTokens) &&
        tokenUsage.providerTotalTokens >= input + output + tokenUsage.reasoningTokens
            ? tokenUsage.reasoningTokens
            : 0;

    const cost =
        (input / 1_000_000) * pricing.input +
        ((output + additiveReasoning) / 1_000_000) * pricing.output;
    return { estimatedCostUsd: Number(cost.toFixed(8)), pricingStatus: "known" };
};

const createBucket = () => ({
    calls: 0,
    successes: 0,
    failures: 0,
    timeouts: 0,
    fallbacks: 0,
    fallbackSuccesses: 0,
    totalLatencyMs: 0,
    avgLatencyMs: 0,
    inputTokens: 0,
    outputTokens: 0,
    reasoningTokens: 0,
    providerTotalTokens: 0,
    totalTokens: 0,
    unknownTokenCalls: 0,
    tokenDiscrepancyCalls: 0,
    estimatedCostUsd: 0
});

const metricsState = {
    byAgent: {},
    byProvider: {}
};

export const resetAiMetrics = () => {
    metricsState.byAgent = {};
    metricsState.byProvider = {};
};

export const getAiMetricsSnapshot = () => JSON.parse(JSON.stringify(metricsState));

const updateBucket = (bucket, data) => {
    bucket.calls += 1;
    if (data.success) bucket.successes += 1;
    else bucket.failures += 1;
    if (data.timedOut) bucket.timeouts += 1;
    if (data.fallbackAttempted) {
        bucket.fallbacks += 1;
        if (data.success) bucket.fallbackSuccesses += 1;
    }
    bucket.totalLatencyMs += data.durationMs || 0;
    bucket.avgLatencyMs = bucket.calls > 0 ? Number((bucket.totalLatencyMs / bucket.calls).toFixed(2)) : 0;

    if (data.tokenStatus === "known") {
        if (isFiniteNum(data.inputTokens)) bucket.inputTokens += data.inputTokens;
        if (isFiniteNum(data.outputTokens)) bucket.outputTokens += data.outputTokens;
        if (isFiniteNum(data.reasoningTokens)) bucket.reasoningTokens += data.reasoningTokens;
        if (isFiniteNum(data.providerTotalTokens)) bucket.providerTotalTokens += data.providerTotalTokens;
        if (isFiniteNum(data.totalTokens)) bucket.totalTokens += data.totalTokens;
        if (data.tokenDiscrepancy) bucket.tokenDiscrepancyCalls += 1;
    } else {
        bucket.unknownTokenCalls += 1;
    }

    if (typeof data.estimatedCostUsd === "number") {
        bucket.estimatedCostUsd = Number((bucket.estimatedCostUsd + data.estimatedCostUsd).toFixed(8));
    }
};

const ensureAgentBucket = (agentName) => {
    const key = agentName || "unknown";
    if (!metricsState.byAgent[key]) metricsState.byAgent[key] = createBucket();
    return metricsState.byAgent[key];
};

const ensureProviderBucket = (providerName) => {
    const key = providerName || "unknown";
    if (!metricsState.byProvider[key]) metricsState.byProvider[key] = createBucket();
    return metricsState.byProvider[key];
};

const emitObservabilityLog = (event) => {
    try {
        if (process.env.NODE_ENV !== "test" || process.env.AI_OBS_LOG_IN_TEST === "true") {
            console.log(`[AI_OBS] ${JSON.stringify(event)}`);
        }
    } catch {
        // Never allow logging failure to impact AI execution
    }
};

const emitFallbackWarn = (details) => {
    try {
        if (process.env.NODE_ENV !== "test" || process.env.AI_OBS_LOG_IN_TEST === "true") {
            console.warn(`[AI_OBS_FALLBACK] ${JSON.stringify(details)}`);
        }
    } catch {
        // Never allow logging failure to impact AI execution
    }
};

const toFiniteMetric = (value) => (typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined);

/**
 * Converts a sanitized observability event (and its per-provider attempt array)
 * into a privacy-safe MLflow parent + nested child runs payload.
 * Never includes prompts, completions, documents, images, emails, raw user IDs,
 * or raw error messages, and never invents zero values for unknown tokens/costs.
 */
export const buildMlflowRunSpec = (event = {}) => {
    const startTimeMs = Number.isInteger(event.startTimeMs) && event.startTimeMs > 0
        ? event.startTimeMs
        : (Date.parse(event.startTime) || Date.now());
    const durationMs = toFiniteMetric(event.durationMs);
    const endTimeMs = Number.isInteger(event.endTimeMs) && event.endTimeMs >= startTimeMs
        ? event.endTimeMs
        : startTimeMs + (durationMs ?? 0);

    const agentName = event.agentName || "unknown";
    const operation = event.operation || "llm.invoke";
    const stage = event.stage || operation;
    const provider = event.finalProvider || event.provider || "unknown";
    const modelName = event.finalModel || event.model || "unknown";
    const tokenStatus = event.tokenStatus === "known" ? "known" : "unknown";
    const tokenSource = tokenStatus === "known" ? (event.tokenSource || "provider_reported") : "unknown";
    const pricingStatus = event.pricingStatus === "known" ? "known" : "unknown";
    const attempts = Array.isArray(event.providerAttempts) ? event.providerAttempts : [];

    const parentMetrics = {
        ...(durationMs !== undefined ? { latency_ms: durationMs } : {}),
        attempt_count: attempts.length > 0 ? attempts.length : (toFiniteMetric(event.attempts) ?? 1)
    };
    if (tokenStatus === "known") {
        if (isFiniteNum(event.inputTokens)) parentMetrics.input_tokens = event.inputTokens;
        if (isFiniteNum(event.outputTokens)) parentMetrics.output_tokens = event.outputTokens;
        if (isFiniteNum(event.totalTokens)) parentMetrics.total_tokens = event.totalTokens;
        if (isFiniteNum(event.reasoningTokens)) parentMetrics.reasoning_tokens = event.reasoningTokens;
    }
    if (pricingStatus === "known" && isFiniteNum(event.estimatedCostUsd)) {
        parentMetrics.estimated_cost_usd = event.estimatedCostUsd;
    }

    const children = attempts.map((attempt, idx) => {
        const attemptNum = Number.isInteger(attempt?.attemptNumber) && attempt.attemptNumber > 0
            ? attempt.attemptNumber
            : idx + 1;
        const attemptStartMs = Number.isInteger(attempt?.startTimeMs) && attempt.startTimeMs > 0
            ? attempt.startTimeMs
            : startTimeMs;
        const attemptDuration = toFiniteMetric(attempt?.durationMs);
        const attemptEndMs = Number.isInteger(attempt?.endTimeMs) && attempt.endTimeMs >= attemptStartMs
            ? attempt.endTimeMs
            : attemptStartMs + (attemptDuration ?? 0);
        const attemptSuccess = Boolean(attempt?.success);
        const attemptTokenStatus = attempt?.tokenStatus === "known" ? "known" : "unknown";
        const attemptTokenSource = attemptTokenStatus === "known"
            ? (attempt.tokenSource || "provider_reported")
            : "unknown";
        const attemptPricingStatus = attempt?.pricingStatus === "known" ? "known" : "unknown";

        const childMetrics = {
            ...(attemptDuration !== undefined ? { latency_ms: attemptDuration } : {}),
            fallback_attempt: attemptNum
        };
        if (attemptTokenStatus === "known") {
            if (isFiniteNum(attempt.inputTokens)) childMetrics.input_tokens = attempt.inputTokens;
            if (isFiniteNum(attempt.outputTokens)) childMetrics.output_tokens = attempt.outputTokens;
            if (isFiniteNum(attempt.totalTokens)) childMetrics.total_tokens = attempt.totalTokens;
            if (isFiniteNum(attempt.reasoningTokens)) childMetrics.reasoning_tokens = attempt.reasoningTokens;
        }
        if (attemptPricingStatus === "known" && isFiniteNum(attempt.estimatedCostUsd)) {
            childMetrics.estimated_cost_usd = attempt.estimatedCostUsd;
        }

        const attemptProvider = attempt?.provider || "unknown";
        const attemptErrorType = attemptSuccess
            ? "NONE"
            : (attempt?.errorType || classifyAiError(
                { name: attempt?.errorName, status: attempt?.errorStatus },
                { timedOut: Boolean(attempt?.timedOut) }
            ));

        return {
            runName: `${agentName}:attempt-${attemptNum}:${attemptProvider}`,
            startTime: attemptStartMs,
            endTime: attemptEndMs,
            status: attemptSuccess ? "FINISHED" : "FAILED",
            params: {
                agent_name: agentName,
                operation,
                stage,
                provider: attemptProvider,
                model_name: attempt?.model || "unknown",
                status: attemptSuccess ? "success" : "failure",
                error_type: attemptErrorType,
                fallback_attempt: String(attemptNum),
                is_fallback: String(Boolean(attempt?.fallbackAttempted ?? idx > 0)),
                token_source: attemptTokenSource,
                token_status: attemptTokenStatus,
                pricing_status: attemptPricingStatus
            },
            metrics: childMetrics,
            tags: {
                run_type: "provider_attempt",
                service: event.service || "agent",
                environment: process.env.NODE_ENV || "development",
                request_id: event.requestId || "none",
                timed_out: String(Boolean(attempt?.timedOut)),
                error_status: attempt?.errorStatus !== null && attempt?.errorStatus !== undefined
                    ? String(attempt.errorStatus)
                    : "none",
                token_discrepancy: String(Boolean(attempt?.tokenDiscrepancy))
            }
        };
    });

    const parentSuccess = Boolean(event.success);
    const parentErrorType = parentSuccess
        ? "NONE"
        : (event.errorType || classifyAiError(
            { name: event.errorName, status: event.providerAttempts?.[0]?.errorStatus },
            { timedOut: Boolean(event.timedOut), timeoutSource: event.timeoutSource || null }
        ));

    return {
        runName: `${agentName}:${stage}`,
        startTime: startTimeMs,
        endTime: endTimeMs,
        status: parentSuccess ? "FINISHED" : "FAILED",
        params: {
            agent_name: agentName,
            operation,
            stage,
            provider,
            model_name: modelName,
            primary_provider: event.provider || "unknown",
            primary_model: event.model || "unknown",
            final_provider: provider,
            final_model: modelName,
            status: parentSuccess ? "success" : "failure",
            final_outcome: event.finalOutcome || (parentSuccess ? "success" : "error"),
            error_type: parentErrorType,
            fallback_attempted: String(Boolean(event.fallbackAttempted)),
            timeout_source: event.timeoutSource || "none",
            token_source: tokenSource,
            token_status: tokenStatus,
            pricing_status: pricingStatus
        },
        metrics: parentMetrics,
        tags: {
            run_type: "agent_request",
            service: event.service || "agent",
            environment: process.env.NODE_ENV || "development",
            request_id: event.requestId || "none",
            timed_out: String(Boolean(event.timedOut)),
            token_discrepancy: String(Boolean(event.tokenDiscrepancy)),
            fallback_provider: event.fallbackProvider || "none",
            fallback_model: event.fallbackModel || "none"
        },
        children
    };
};

const emitToMlflow = (event, trackerOverride = null) => {
    try {
        const tracker = trackerOverride || activeMlflowTracker;
        if (!tracker || typeof tracker.enqueueRun !== "function") return;
        if (typeof tracker.isEnabled === "function" && !tracker.isEnabled()) return;
        const spec = buildMlflowRunSpec(event);
        const res = tracker.enqueueRun(spec);
        if (res && typeof res.then === "function") {
            res.catch(() => {});
        }
    } catch {
        // Fail open: MLflow tracking must never block or crash AI execution
    }
};

export const recordAiEvent = (event, options = {}) => {
    try {
        const ctx = aiRequestContext.getStore() || {};
        const tokenStatus = event?.tokenStatus === "known" ? "known" : "unknown";
        const pricingStatus = event?.pricingStatus === "known" ? "known" : "unknown";
        const normalizedEvent = {
            ...event,
            requestId: event?.requestId !== undefined ? event.requestId : (ctx.requestId ?? null),
            service: event?.service || "agent",
            agentName: event?.agentName || ctx.agentName || "unknown",
            operation: event?.operation || "llm.invoke",
            stage: event?.stage || event?.operation || "llm.invoke",
            tokenStatus,
            tokenSource: tokenStatus === "known" ? (event?.tokenSource || "provider_reported") : "unknown",
            pricingStatus,
            estimatedCostUsd: pricingStatus === "known" ? event?.estimatedCostUsd ?? null : null
        };
        updateBucket(ensureAgentBucket(normalizedEvent.agentName), normalizedEvent);
        updateBucket(ensureProviderBucket(normalizedEvent.finalProvider || normalizedEvent.provider), normalizedEvent);
        emitObservabilityLog(normalizedEvent);
        emitToMlflow(normalizedEvent, options?.tracker || null);
    } catch {
        // Never allow observability to break AI execution
    }
};

/**
 * Wraps a non-LLM AI step (external search API, embedding, retrieval, image generation)
 * with fail-open latency, status, sanitized error category, and AsyncLocalStorage
 * agent/request attribution while NEVER inventing tokens or costs and NEVER modifying
 * return values or thrown errors.
 */
export const runObservedAiOperation = async (
    {
        agentName = null,
        defaultAgentName = "default",
        operation = "external_api",
        stage = null,
        provider = "unknown",
        model = "unknown",
        suppressNestedKey = null,
        tracker = null
    } = {},
    fn
) => {
    const ctx = aiRequestContext.getStore() || {};
    const resolvedAgent = agentName || ctx.agentName || defaultAgentName;
    const resolvedStage = stage || ctx.stage || operation;
    const requestId = ctx.requestId ?? null;
    const startTime = new Date().toISOString();
    const startTimeMs = Date.now();

    const execute = async () => {
        if (suppressNestedKey) {
            const suppressedMap = {
                ...(ctx._suppressedAiOps || {}),
                [suppressNestedKey]: true
            };
            return await aiRequestContext.run(
                {
                    ...ctx,
                    agentName: resolvedAgent,
                    stage: resolvedStage,
                    _suppressedAiOps: suppressedMap
                },
                fn
            );
        }
        return await fn();
    };

    try {
        const result = await execute();
        const endTimeMs = Date.now();
        recordAiEvent(
            {
                requestId,
                service: "agent",
                agentName: resolvedAgent,
                provider,
                model,
                finalProvider: provider,
                finalModel: model,
                operation,
                stage: resolvedStage,
                startTime,
                startTimeMs,
                endTimeMs,
                durationMs: endTimeMs - startTimeMs,
                success: true,
                timedOut: false,
                timeoutSource: null,
                fallbackAttempted: false,
                fallbackProvider: null,
                fallbackModel: null,
                attempts: 1,
                providerAttempts: [],
                inputTokens: null,
                outputTokens: null,
                reasoningTokens: null,
                providerTotalTokens: null,
                totalTokens: null,
                tokenDiscrepancy: false,
                tokenSource: "unknown",
                tokenStatus: "unknown",
                estimatedCostUsd: null,
                pricingStatus: "unknown",
                errorType: "NONE",
                finalOutcome: "success"
            },
            { tracker }
        );
        return result;
    } catch (err) {
        const endTimeMs = Date.now();
        const timedOut = isTimeoutError(err);
        const errorType = classifyAiError(err, {
            timedOut,
            timeoutSource: timedOut ? "provider" : null
        });
        recordAiEvent(
            {
                requestId,
                service: "agent",
                agentName: resolvedAgent,
                provider,
                model,
                finalProvider: provider,
                finalModel: model,
                operation,
                stage: resolvedStage,
                startTime,
                startTimeMs,
                endTimeMs,
                durationMs: endTimeMs - startTimeMs,
                success: false,
                timedOut,
                timeoutSource: timedOut ? "provider" : null,
                fallbackAttempted: false,
                fallbackProvider: null,
                fallbackModel: null,
                attempts: 1,
                providerAttempts: [],
                inputTokens: null,
                outputTokens: null,
                reasoningTokens: null,
                providerTotalTokens: null,
                totalTokens: null,
                tokenDiscrepancy: false,
                tokenSource: "unknown",
                tokenStatus: "unknown",
                estimatedCostUsd: null,
                pricingStatus: "unknown",
                finalOutcome: timedOut ? "timeout" : "error",
                errorType,
                errorName: err?.name || "Error",
                errorStatus: extractSafeErrorStatus(err),
                errorMessage: sanitizeErrorMessage(err)
            },
            { tracker }
        );
        throw err;
    }
};

/**
 * Instruments a search/external tool instance in place (preserving prototype & `this`)
 * so standalone invocations are observed while nested runner calls don't double-count.
 */
export const instrumentExternalTool = (
    tool,
    {
        defaultAgentName = "search",
        operation = "external_api.search",
        defaultStage = "search.tavily",
        provider = "tavily",
        model = "tavily-search",
        suppressKey = "externalTool",
        tracker = null
    } = {}
) => {
    if (!tool || typeof tool.invoke !== "function") return tool;
    if (tool._mindskillInstrumented) return tool;

    const origInvoke = tool.invoke.bind(tool);
    tool.invoke = (...args) => {
        const ctx = aiRequestContext.getStore() || {};
        if (suppressKey && ctx._suppressedAiOps?.[suppressKey]) {
            return origInvoke(...args);
        }
        return runObservedAiOperation(
            {
                defaultAgentName,
                operation,
                stage: ctx.stage || defaultStage,
                provider,
                model,
                tracker
            },
            () => origInvoke(...args)
        );
    };
    tool._mindskillInstrumented = true;
    return tool;
};

/**
 * Instruments a LangChain Embeddings instance in place (preserving prototype & `this`)
 * so standalone `embedDocuments`/`embedQuery` calls are observed while outer RAG spans
 * suppress duplicate nested recording.
 */
export const instrumentEmbeddings = (
    emb,
    {
        defaultAgentName = "pdfRag",
        operation = "embedding",
        provider = "gemini",
        model = "gemini-embedding-001",
        suppressKey = "embedding",
        tracker = null
    } = {}
) => {
    if (!emb || typeof emb !== "object") return emb;
    if (emb._mindskillInstrumented) return emb;

    if (typeof emb.embedDocuments === "function") {
        const origEmbedDocuments = emb.embedDocuments.bind(emb);
        emb.embedDocuments = (...args) => {
            const ctx = aiRequestContext.getStore() || {};
            if (suppressKey && ctx._suppressedAiOps?.[suppressKey]) {
                return origEmbedDocuments(...args);
            }
            return runObservedAiOperation(
                {
                    defaultAgentName,
                    operation,
                    stage: ctx.stage || "embedding.documents",
                    provider,
                    model: emb.model || emb.modelName || model,
                    tracker
                },
                () => origEmbedDocuments(...args)
            );
        };
    }

    if (typeof emb.embedQuery === "function") {
        const origEmbedQuery = emb.embedQuery.bind(emb);
        emb.embedQuery = (...args) => {
            const ctx = aiRequestContext.getStore() || {};
            if (suppressKey && ctx._suppressedAiOps?.[suppressKey]) {
                return origEmbedQuery(...args);
            }
            return runObservedAiOperation(
                {
                    defaultAgentName,
                    operation,
                    stage: ctx.stage || "embedding.query",
                    provider,
                    model: emb.model || emb.modelName || model,
                    tracker
                },
                () => origEmbedQuery(...args)
            );
        };
    }

    emb._mindskillInstrumented = true;
    return emb;
};

const isTimeoutError = (err) =>
    /timed out|timeout/i.test(err?.message || "") || err?.code === "ETIMEDOUT" || err?.name === "AbortError";

const resolvePositiveTimeoutMs = (value) =>
    typeof value === "number" && Number.isFinite(value) && value > 0 ? value : null;

const resolveAttemptTimeoutMs = (
    candidate,
    { callAttemptTimeoutMs = null, configAttemptTimeoutMs = null, configTimeoutMs = null } = {}
) =>
    resolvePositiveTimeoutMs(candidate?.timeoutMs) ??
    resolvePositiveTimeoutMs(candidate?.timeout) ??
    resolvePositiveTimeoutMs(callAttemptTimeoutMs) ??
    resolvePositiveTimeoutMs(configAttemptTimeoutMs) ??
    resolvePositiveTimeoutMs(configTimeoutMs);

/**
 * Instruments a single model or an ordered list of fallback provider candidates.
 * Tracks per-provider attempts in `byProvider` and per-request totals in `byAgent`
 * without double-counting or corrupting concurrent async calls.
 * Supports optional per-candidate `timeoutMs` / `attemptTimeoutMs` so stalled
 * providers time out with `PROVIDER_TIMEOUT` and advance cleanly to fallbacks.
 */
export const instrumentLlmRunnable = (
    runnable,
    {
        agentName = "default",
        operation = "llm.invoke",
        primaryProvider = "unknown",
        primaryModel = "unknown",
        candidates = null,
        attemptTimeoutMs = null,
        timeoutMs = null,
        tracker = null
    } = {}
) => {
    const candidateList = Array.isArray(candidates) && candidates.length > 0
        ? candidates.filter((c) => c && c.runnable && typeof c.runnable.invoke === "function")
        : (runnable && typeof runnable.invoke === "function"
            ? [{ provider: primaryProvider, model: primaryModel, runnable }]
            : []);

    if (candidateList.length === 0) return runnable;

    const primary = candidateList[0];
    const baseRunnable = runnable || primary.runnable;

    return {
        ...baseRunnable,
        invoke: (input, options = {}) => {
            const startTime = new Date().toISOString();
            const requestStartMs = Date.now();
            const ctx = aiRequestContext.getStore() || {};
            const requestId = ctx.requestId || null;
            const resolvedAgent = ctx.agentName || agentName;
            const resolvedOperation = ctx.operation || operation;
            const resolvedStage = ctx.stage || options?.metadata?.stage || resolvedOperation;

            const abortController = new AbortController();
            let settled = false;
            let activeCandidate = primary;
            let activeAttemptStartMs = requestStartMs;
            let activeAttemptIndex = 0;
            const attemptSummaries = [];
            const attemptErrors = [];

            const execPromise = (async () => {
                let firstError;

                for (let idx = 0; idx < candidateList.length; idx += 1) {
                    if (settled) {
                        return undefined;
                    }
                    if (abortController.signal.aborted || options?.signal?.aborted) {
                        if (firstError === undefined) {
                            firstError = options?.signal?.reason || abortController.signal.reason || new Error("AI request aborted");
                        }
                        break;
                    }

                    const candidate = candidateList[idx];
                    activeCandidate = candidate;
                    activeAttemptIndex = idx;
                    activeAttemptStartMs = Date.now();

                    const perAttemptTimeoutMs = resolveAttemptTimeoutMs(candidate, {
                        callAttemptTimeoutMs: options?.attemptTimeoutMs,
                        configAttemptTimeoutMs: attemptTimeoutMs,
                        configTimeoutMs: timeoutMs
                    });

                    const attemptController = new AbortController();
                    const signalCleanups = [];
                    let attemptTimer = null;
                    let attemptTimedOutByTimer = false;
                    let attemptTimeoutErr = null;
                    let rejectRaceAbort = null;

                    const racePromises = [];
                    const outerAbortRacePromise = new Promise((_, reject) => {
                        rejectRaceAbort = reject;
                    });
                    outerAbortRacePromise.catch(() => {});
                    racePromises.push(outerAbortRacePromise);

                    const attachAbortSource = (sig) => {
                        if (!sig) return;
                        const onAbort = () => {
                            const reason = sig.reason instanceof Error
                                ? sig.reason
                                : new Error(typeof sig.reason === "string" ? sig.reason : "AI request aborted");
                            if (!attemptController.signal.aborted) {
                                attemptController.abort(reason);
                            }
                            if (typeof rejectRaceAbort === "function") {
                                rejectRaceAbort(reason);
                            }
                        };
                        if (sig.aborted) {
                            onAbort();
                            return;
                        }
                        if (typeof sig.addEventListener === "function") {
                            sig.addEventListener("abort", onAbort, { once: true });
                            signalCleanups.push(() => sig.removeEventListener("abort", onAbort));
                        }
                    };

                    attachAbortSource(abortController.signal);
                    attachAbortSource(options?.signal);

                    if (perAttemptTimeoutMs !== null) {
                        const timerRacePromise = new Promise((_, reject) => {
                            attemptTimer = setTimeout(() => {
                                attemptTimedOutByTimer = true;
                                attemptTimeoutErr = new Error(
                                    `LLM provider "${candidate.provider}" attempt ${idx + 1} timed out after ${perAttemptTimeoutMs}ms`
                                );
                                attemptTimeoutErr.name = "TimeoutError";
                                attemptTimeoutErr.code = "ETIMEDOUT";
                                if (!attemptController.signal.aborted) {
                                    attemptController.abort(attemptTimeoutErr);
                                }
                                reject(attemptTimeoutErr);
                            }, perAttemptTimeoutMs);
                        });
                        timerRacePromise.catch(() => {});
                        racePromises.push(timerRacePromise);
                    }

                    const { attemptTimeoutMs: _ignoredAttemptTimeoutMs, ...forwardedOptions } = options || {};
                    const attemptOptions = {
                        ...forwardedOptions,
                        signal: attemptController.signal
                    };

                    const candidatePromise = Promise.resolve().then(() =>
                        candidate.runnable.invoke(input, attemptOptions)
                    );
                    // Prevent unhandled rejections if an abandoned provider rejects after timeout wins
                    candidatePromise.catch(() => {});

                    try {
                        const response = await Promise.race([candidatePromise, ...racePromises]);

                        if (settled) {
                            return response;
                        }
                        settled = true;

                        const attemptEndMs = Date.now();
                        const attemptDurationMs = attemptEndMs - activeAttemptStartMs;
                        const totalDurationMs = attemptEndMs - requestStartMs;
                        const rawFinalModel =
                            response?.response_metadata?.model_name ||
                            response?.response_metadata?.model ||
                            candidate.model;
                        const finalModel = normalizeModelName(rawFinalModel) || candidate.model;
                        // Respect explicit _aiProvider hint only when using a single opaque runnable
                        const finalProvider =
                            candidateList.length === 1 && response?._aiProvider
                                ? response._aiProvider
                                : candidate.provider;
                        const fallbackAttempted = Boolean(
                            idx > 0 ||
                            (finalProvider !== primary.provider && primary.provider !== "unknown" && finalProvider !== "unknown")
                        );
                        const tokens = extractTokenUsage(response);
                        const cost = estimateCostUsd(finalModel, tokens);

                        updateBucket(ensureProviderBucket(finalProvider), {
                            success: true,
                            timedOut: false,
                            fallbackAttempted,
                            durationMs: attemptDurationMs,
                            ...tokens,
                            ...cost
                        });

                        attemptSummaries.push({
                            attemptNumber: idx + 1,
                            provider: finalProvider,
                            model: finalModel,
                            success: true,
                            timedOut: false,
                            fallbackAttempted,
                            startTimeMs: activeAttemptStartMs,
                            endTimeMs: attemptEndMs,
                            durationMs: attemptDurationMs,
                            errorType: "NONE",
                            errorStatus: null,
                            ...tokens,
                            ...cost
                        });

                        const agentEvent = {
                            requestId,
                            service: "agent",
                            agentName: resolvedAgent,
                            provider: primary.provider,
                            model: primary.model,
                            finalProvider,
                            finalModel,
                            operation: resolvedOperation,
                            stage: resolvedStage,
                            startTime,
                            startTimeMs: requestStartMs,
                            endTimeMs: attemptEndMs,
                            durationMs: totalDurationMs,
                            success: true,
                            timedOut: false,
                            timeoutSource: null,
                            fallbackAttempted,
                            fallbackProvider: fallbackAttempted ? finalProvider : null,
                            fallbackModel: fallbackAttempted ? finalModel : null,
                            attempts: attemptSummaries.length,
                            providerAttempts: attemptSummaries,
                            ...tokens,
                            ...cost,
                            errorType: "NONE",
                            finalOutcome: "success"
                        };

                        updateBucket(ensureAgentBucket(resolvedAgent), agentEvent);
                        emitObservabilityLog(agentEvent);
                        emitToMlflow(agentEvent, tracker);

                        return response;
                    } catch (err) {
                        if (settled) {
                            return undefined;
                        }

                        const effectiveErr = attemptTimedOutByTimer && attemptTimeoutErr ? attemptTimeoutErr : err;
                        const attemptEndMs = Date.now();
                        const attemptDurationMs = attemptEndMs - activeAttemptStartMs;
                        const attemptTimedOut = attemptTimedOutByTimer || isTimeoutError(effectiveErr);
                        const errorName = effectiveErr?.name || "Error";
                        const errorStatus = extractSafeErrorStatus(effectiveErr);
                        const errorMessage = sanitizeErrorMessage(effectiveErr);
                        const errorType = classifyAiError(effectiveErr, { timedOut: attemptTimedOut });
                        if (firstError === undefined) firstError = effectiveErr;

                        const failedAttemptData = {
                            success: false,
                            timedOut: attemptTimedOut,
                            fallbackAttempted: idx > 0,
                            durationMs: attemptDurationMs,
                            tokenStatus: "unknown",
                            estimatedCostUsd: null
                        };

                        updateBucket(ensureProviderBucket(candidate.provider), failedAttemptData);
                        attemptSummaries.push({
                            attemptNumber: idx + 1,
                            provider: candidate.provider,
                            model: candidate.model,
                            success: false,
                            timedOut: attemptTimedOut,
                            fallbackAttempted: idx > 0,
                            startTimeMs: activeAttemptStartMs,
                            endTimeMs: attemptEndMs,
                            durationMs: attemptDurationMs,
                            errorName,
                            errorStatus,
                            errorMessage,
                            errorType,
                            inputTokens: null,
                            outputTokens: null,
                            reasoningTokens: null,
                            providerTotalTokens: null,
                            totalTokens: null,
                            tokenDiscrepancy: false,
                            tokenSource: "unknown",
                            tokenStatus: "unknown",
                            estimatedCostUsd: null,
                            pricingStatus: "unknown"
                        });
                        attemptErrors.push({
                            provider: candidate.provider,
                            model: candidate.model,
                            status: errorStatus,
                            errorName,
                            errorMessage,
                            errorType,
                            timedOut: attemptTimedOut
                        });

                        if (idx + 1 < candidateList.length) {
                            emitFallbackWarn({
                                requestId,
                                agentName: resolvedAgent,
                                failedProvider: candidate.provider,
                                failedModel: candidate.model,
                                nextProvider: candidateList[idx + 1].provider,
                                nextModel: candidateList[idx + 1].model,
                                timedOut: attemptTimedOut,
                                errorName,
                                errorStatus,
                                errorMessage,
                                errorType
                            });
                        }
                    } finally {
                        if (attemptTimer !== null) {
                            clearTimeout(attemptTimer);
                            attemptTimer = null;
                        }
                        for (const cleanup of signalCleanups) {
                            try {
                                cleanup();
                            } catch {
                                // Never allow abort listener cleanup to affect execution
                            }
                        }
                    }
                }

                const chainTimedOut = attemptSummaries.some((a) => a.timedOut) || isTimeoutError(firstError);
                const safeError = createSanitizedChainError({ attemptErrors, firstError, chainTimedOut });

                if (!settled) {
                    settled = true;
                    const failureEndMs = Date.now();
                    const totalDurationMs = failureEndMs - requestStartMs;
                    const fallbackAttempted = attemptSummaries.length > 1;
                    const finalErrorType =
                        attemptSummaries[attemptSummaries.length - 1]?.errorType ||
                        classifyAiError(firstError, {
                            timedOut: chainTimedOut,
                            timeoutSource: chainTimedOut ? "provider" : null
                        });

                    const failureEvent = {
                        requestId,
                        service: "agent",
                        agentName: resolvedAgent,
                        provider: primary.provider,
                        model: primary.model,
                        finalProvider: activeCandidate.provider,
                        finalModel: activeCandidate.model,
                        operation: resolvedOperation,
                        stage: resolvedStage,
                        startTime,
                        startTimeMs: requestStartMs,
                        endTimeMs: failureEndMs,
                        durationMs: totalDurationMs,
                        success: false,
                        timedOut: chainTimedOut,
                        timeoutSource: chainTimedOut ? "provider" : null,
                        fallbackAttempted,
                        fallbackProvider: fallbackAttempted ? activeCandidate.provider : null,
                        fallbackModel: fallbackAttempted ? activeCandidate.model : null,
                        attempts: attemptSummaries.length,
                        providerAttempts: attemptSummaries,
                        inputTokens: null,
                        outputTokens: null,
                        reasoningTokens: null,
                        providerTotalTokens: null,
                        totalTokens: null,
                        tokenDiscrepancy: false,
                        tokenSource: "unknown",
                        tokenStatus: "unknown",
                        estimatedCostUsd: null,
                        pricingStatus: "unknown",
                        finalOutcome: chainTimedOut ? "timeout" : "error",
                        errorType: finalErrorType,
                        errorName: safeError.name,
                        errorMessage: safeError.message
                    };

                    updateBucket(ensureAgentBucket(resolvedAgent), failureEvent);
                    emitObservabilityLog(failureEvent);
                    emitToMlflow(failureEvent, tracker);
                }

                throw safeError;
            })();

            execPromise[OUTER_TIMEOUT_SYMBOL] = (timeoutErr) => {
                if (settled) return;
                settled = true;
                abortController.abort(timeoutErr);

                const timeoutEndMs = Date.now();
                const totalDurationMs = timeoutEndMs - requestStartMs;
                const activeDurationMs = timeoutEndMs - activeAttemptStartMs;
                const fallbackAttempted = activeAttemptIndex > 0 || attemptSummaries.length > 0;
                const safeTimeoutMessage = sanitizeErrorMessage(timeoutErr);

                updateBucket(ensureProviderBucket(activeCandidate.provider), {
                    success: false,
                    timedOut: true,
                    fallbackAttempted: activeAttemptIndex > 0,
                    durationMs: activeDurationMs,
                    tokenStatus: "unknown",
                    estimatedCostUsd: null
                });

                attemptSummaries.push({
                    attemptNumber: activeAttemptIndex + 1,
                    provider: activeCandidate.provider,
                    model: activeCandidate.model,
                    success: false,
                    timedOut: true,
                    fallbackAttempted: activeAttemptIndex > 0,
                    startTimeMs: activeAttemptStartMs,
                    endTimeMs: timeoutEndMs,
                    durationMs: activeDurationMs,
                    errorName: timeoutErr?.name || "TimeoutError",
                    errorStatus: extractSafeErrorStatus(timeoutErr),
                    errorMessage: safeTimeoutMessage,
                    errorType: "ORCHESTRATION_TIMEOUT",
                    inputTokens: null,
                    outputTokens: null,
                    reasoningTokens: null,
                    providerTotalTokens: null,
                    totalTokens: null,
                    tokenDiscrepancy: false,
                    tokenSource: "unknown",
                    tokenStatus: "unknown",
                    estimatedCostUsd: null,
                    pricingStatus: "unknown"
                });

                const timeoutEvent = {
                    requestId,
                    service: "agent",
                    agentName: resolvedAgent,
                    provider: primary.provider,
                    model: primary.model,
                    finalProvider: activeCandidate.provider,
                    finalModel: activeCandidate.model,
                    operation: resolvedOperation,
                    stage: resolvedStage,
                    startTime,
                    startTimeMs: requestStartMs,
                    endTimeMs: timeoutEndMs,
                    durationMs: totalDurationMs,
                    success: false,
                    timedOut: true,
                    timeoutSource: "orchestration",
                    fallbackAttempted,
                    fallbackProvider: fallbackAttempted ? activeCandidate.provider : null,
                    fallbackModel: fallbackAttempted ? activeCandidate.model : null,
                    attempts: attemptSummaries.length,
                    providerAttempts: attemptSummaries,
                    inputTokens: null,
                    outputTokens: null,
                    reasoningTokens: null,
                    providerTotalTokens: null,
                    totalTokens: null,
                    tokenDiscrepancy: false,
                    tokenSource: "unknown",
                    tokenStatus: "unknown",
                    estimatedCostUsd: null,
                    pricingStatus: "unknown",
                    finalOutcome: "timeout",
                    errorType: "ORCHESTRATION_TIMEOUT",
                    errorName: timeoutErr?.name || "TimeoutError",
                    errorMessage: safeTimeoutMessage
                };

                updateBucket(ensureAgentBucket(resolvedAgent), timeoutEvent);
                emitObservabilityLog(timeoutEvent);
                emitToMlflow(timeoutEvent, tracker);
            };

            return execPromise;
        }
    };
};

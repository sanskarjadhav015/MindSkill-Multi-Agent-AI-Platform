import redis from "../../../shared/redis/redis.js";

/**
 * ============================================================================
 * SLIDING-WINDOW PER-AGENT RATE LIMITING (`agentLimit.js`)
 * ============================================================================
 * Purpose:
 * - Prevents API abuse and runaway LLM costs by limiting requests per agent per user.
 * - Key format: `rate:${userId}:${agent}`
 * - Time window: 60 seconds
 * - Executes INCR + conditional EXPIRE + TTL atomically in a single Redis Lua
 *   round trip to eliminate INCR/EXPIRE race conditions and orphaned keys.
 * - Falls back safely to sequential INCR/EXPIRE/TTL on script-only errors while
 *   still throwing HTTP 503 when Redis itself is unavailable.
 * - Throws HTTP 429 error with exact retryAfter time when limit is exceeded.
 * ============================================================================
 */

export const AGENT_RATE_LIMIT_WINDOW_SECONDS = 60;

export const AGENT_LIMIT_LUA_SCRIPT = `
local count = redis.call("INCR", KEYS[1])
local ttl = redis.call("TTL", KEYS[1])
local window = tonumber(ARGV[1])
if count == 1 or ttl < 0 then
    redis.call("EXPIRE", KEYS[1], window)
    ttl = window
end
return { count, ttl }
`;

// Per-minute request limits per agent type (Heavy compute/document agents capped at 1 req/min)
const Limits = {
    chat: Number(process.env.LIMIT_CHAT) || 20,
    coding: Number(process.env.LIMIT_CODING) || 1,
    pdf: Number(process.env.LIMIT_PDF) || 1,
    pdfRag: Number(process.env.LIMIT_PDF_RAG) || 1,
    rag: Number(process.env.LIMIT_RAG) || 1,
    ppt: Number(process.env.LIMIT_PPT) || 1,
    image: Number(process.env.LIMIT_IMAGE) || 5,
    vision: Number(process.env.LIMIT_VISION) || 5,
    imageAnalyzer: Number(process.env.LIMIT_IMAGE_ANALYZER) || 5,
    search: Number(process.env.LIMIT_SEARCH) || 10
};

const isRedisClientReady = (client) => {
    if (!client) return false;
    if (client.status === "end") return false;
    if (client.options?.enableOfflineQueue === false && client.status && client.status !== "ready") {
        return false;
    }
    return true;
};

const CONNECTION_ERROR_RE =
    /ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENOTFOUND|EPIPE|Connection is closed|Stream isn't writeable|Command timed out|enableOfflineQueue|READONLY|LOADING|CLUSTERDOWN/i;

const SCRIPT_ELIGIBLE_ERROR_RE =
    /NOSCRIPT|unknown command|ERR\b|NOPERM|EVAL|script|Malformed Lua/i;

const shouldFallbackToSequential = (err, client) => {
    if (!client || typeof client.incr !== "function" || typeof client.expire !== "function" || typeof client.ttl !== "function") {
        return false;
    }
    const msg = `${err?.code || ""} ${err?.message || err || ""}`;
    if (CONNECTION_ERROR_RE.test(msg)) {
        return false;
    }
    return SCRIPT_ELIGIBLE_ERROR_RE.test(msg);
};

const runSequentialFallback = async (redisClient, key, windowSeconds) => {
    const count = Number(await redisClient.incr(key));
    if (count === 1) {
        await redisClient.expire(key, windowSeconds);
    }
    let ttl = Number(await redisClient.ttl(key));
    if (!Number.isFinite(ttl) || ttl < 0) {
        await redisClient.expire(key, windowSeconds);
        ttl = windowSeconds;
    }
    return { count, ttl };
};

const buildUnavailableError = () => {
    const error = new Error("Rate limit service temporarily unavailable. Please try again shortly.");
    error.status = 503;
    return error;
};

export const createCheckAgentLimit = (defaultDeps = {}) => async (userId, agent = "chat", callDeps = {}) => {
    if (!userId) {
        return { remaining: 999, limit: 999 };
    }

    const deps = { ...defaultDeps, ...callDeps };
    const redisClient = deps.redisClient !== undefined ? deps.redisClient : redis;
    const limitsMap = deps.limits || Limits;
    const windowSeconds = Number(deps.windowSeconds) || AGENT_RATE_LIMIT_WINDOW_SECONDS;
    const max = limitsMap[agent] ?? limitsMap["chat"] ?? 20;
    const key = `rate:${userId}:${agent}`;

    if (!isRedisClientReady(redisClient)) {
        console.warn("[AgentLimit] Redis client not ready during rate limit check:", redisClient?.status || "missing");
        throw buildUnavailableError();
    }

    let count;
    let ttl;
    try {
        if (typeof redisClient.eval === "function") {
            try {
                const rawResult = await redisClient.eval(AGENT_LIMIT_LUA_SCRIPT, 1, key, windowSeconds);
                const parsedCount = Number(rawResult?.[0]);
                const parsedTtl = Number(rawResult?.[1]);
                if (!Array.isArray(rawResult) || !Number.isFinite(parsedCount) || parsedCount < 1 || !Number.isFinite(parsedTtl)) {
                    const malformedErr = new Error("Malformed Lua rate limit result");
                    throw malformedErr;
                }
                count = parsedCount;
                ttl = Math.max(0, parsedTtl);
            } catch (evalErr) {
                if (deps.allowFallback !== false && shouldFallbackToSequential(evalErr, redisClient)) {
                    console.warn("[AgentLimit] Lua eval fallback to sequential commands:", evalErr?.message || evalErr);
                    ({ count, ttl } = await runSequentialFallback(redisClient, key, windowSeconds));
                } else {
                    throw evalErr;
                }
            }
        } else if (typeof redisClient.incr === "function") {
            ({ count, ttl } = await runSequentialFallback(redisClient, key, windowSeconds));
        } else {
            throw new Error("Redis client lacks eval and incr");
        }
    } catch (redisErr) {
        console.warn("[AgentLimit] Redis unavailable during rate limit check:", redisErr?.message || redisErr);
        throw buildUnavailableError();
    }

    // Exceeded limit check
    if (count > max) {
        const safeTtl = Math.max(0, Number.isFinite(ttl) ? ttl : windowSeconds);
        const minutes = Math.floor(safeTtl / 60);
        const seconds = safeTtl % 60;
        const time = minutes > 0 ? `${minutes}m ${seconds}s` : `${seconds}s`;
        const reqText = max === 1 ? "1 request/minute" : `${max} requests/minute`;
        const error = new Error(`You have reached the ${agent} limit (${reqText}). Please try again in ${time}.`);
        error.status = 429;
        error.data = {
            success: false,
            agent,
            limit: max,
            remainingTime: safeTtl,
            retryAfter: time,
            message: `You have reached the ${agent} limit (${reqText}). Try again in ${time}.`
        };
        throw error;
    }

    return {
        remaining: Math.max(0, max - count),
        limit: max
    };
};

/**
 * Checks and increments rate limit for a specific user and agent.
 * @param {string} userId - Authenticated user identifier
 * @param {string} agent - Agent identifier (e.g. "coding", "chat")
 * @param {object} [deps] - Optional dependency overrides for testing
 */
export const checkAgentLimit = createCheckAgentLimit();

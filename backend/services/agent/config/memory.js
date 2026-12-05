import redis from "../../../shared/redis/redis.js";
import { getMessages } from "../utils/getMessages.js";
import { sanitizeErrorMessage } from "../../../shared/utils/aiObservability.js";
import {
    DEFAULT_MAX_HISTORY_MESSAGES,
    buildConversationContext,
    createEmptyContext,
    isExplicitErrorResponse,
    normalizeHistory
} from "../utils/contextBuilder.js";

/**
 * ============================================================================
 * SLIDING-WINDOW CONVERSATION MEMORY LAYER (Redis + MongoDB Hydration)
 * ============================================================================
 * Features:
 * - Caches up to `MEMORY_MAX_MESSAGES` (default 20) normalized messages under
 *   `messages-${userId}-${conversationId}`.
 * - Always written with a 24-hour TTL (`EX: 86400`) to prevent Redis leaks.
 * - Hydrates from Chat Service MongoDB on cache miss OR corrupt cache entries
 *   for BOTH reads (`getMemory`) and writes (`addMessage`) so partial appends
 *   never overwrite older history.
 * - Serializes in-process Redis read-modify-write per `(userId, conversationId)`
 *   to avoid race conditions and deduplicates concurrent Mongo hydration.
 * ============================================================================
 */

export const MEMORY_TTL_SECONDS = 24 * 60 * 60;
export const MEMORY_MAX_MESSAGES = DEFAULT_MAX_HISTORY_MESSAGES;

const memoryWriteLocks = new Map();

export const buildMemoryKey = (userId, conversationId) => {
    if (!userId || !conversationId) {
        throw new Error("Both userId and conversationId are required for conversation memory");
    }
    return `messages-${userId}-${conversationId}`;
};

const withMemoryLock = async (key, fn) => {
    const prev = memoryWriteLocks.get(key) || Promise.resolve();
    let release;
    const current = new Promise((resolve) => {
        release = resolve;
    });
    const chained = prev.then(() => current);
    memoryWriteLocks.set(key, chained);

    try {
        await prev;
        return await fn();
    } finally {
        release();
        if (memoryWriteLocks.get(key) === chained) {
            memoryWriteLocks.delete(key);
        }
    }
};

const isRedisClientUsable = (client) => {
    if (!client || typeof client.get !== "function" || typeof client.set !== "function") {
        return false;
    }
    if (client.status === "end") {
        return false;
    }
    if (client.options?.enableOfflineQueue === false && client.status && client.status !== "ready") {
        return false;
    }
    return true;
};

const toStoredEntry = (msg) => ({
    role: msg.role,
    content: msg.content,
    ...(msg.timestamp ? { timestamp: msg.timestamp } : {}),
    ...(msg.artifactsSummary ? { artifactsSummary: msg.artifactsSummary } : {})
});

const safeRedisRead = async (redisClient, key) => {
    if (!isRedisClientUsable(redisClient)) {
        return { ok: false, hit: false, corrupt: false, messages: null };
    }
    try {
        const cached = await redisClient.get(key);
        if (cached === null || cached === undefined) {
            return { ok: true, hit: false, corrupt: false, messages: null };
        }
        try {
            const parsed = JSON.parse(cached);
            if (!Array.isArray(parsed)) {
                return { ok: true, hit: false, corrupt: true, messages: null };
            }
            return { ok: true, hit: true, corrupt: false, messages: parsed };
        } catch {
            return { ok: true, hit: false, corrupt: true, messages: null };
        }
    } catch (redisErr) {
        console.warn("[Agent Memory] Redis read failed, falling back to Chat Service:", sanitizeErrorMessage(redisErr));
        return { ok: false, hit: false, corrupt: false, messages: null };
    }
};

const safeRedisWrite = async (redisClient, key, messages, ttlSeconds = MEMORY_TTL_SECONDS, maxMessages = MEMORY_MAX_MESSAGES) => {
    if (!isRedisClientUsable(redisClient)) {
        return false;
    }
    try {
        const bounded = Array.isArray(messages)
            ? messages.slice(-maxMessages).map(toStoredEntry)
            : [];
        await redisClient.set(key, JSON.stringify(bounded), "EX", ttlSeconds);
        return true;
    } catch (redisErr) {
        console.warn("[Agent Memory] Redis cache write failed:", sanitizeErrorMessage(redisErr));
        return false;
    }
};

/**
 * Normalizes authoritative messages (provided or fetched from MongoDB) and
 * best-effort populates the Redis sliding-window cache with 24h TTL.
 */
export const hydrateMemoryCache = async (conversationId, userId, rawMessages = null, deps = {}) => {
    if (!userId || !conversationId) {
        return [];
    }

    const redisClient = deps.redisClient !== undefined ? deps.redisClient : redis;
    const fetchMessagesFn = deps.fetchMessagesFn || getMessages;
    const maxMessages = Number(deps.maxMessages) || MEMORY_MAX_MESSAGES;
    const ttlSeconds = Number(deps.ttlSeconds) || MEMORY_TTL_SECONDS;
    const key = buildMemoryKey(userId, conversationId);

    let sourceMessages = rawMessages;
    if (!Array.isArray(sourceMessages)) {
        try {
            sourceMessages = await fetchMessagesFn(conversationId, userId, deps.requestId || null);
        } catch (fetchErr) {
            console.warn("[Agent Memory] Chat Service fetch failed during hydration:", sanitizeErrorMessage(fetchErr));
            return [];
        }
    }

    if (!Array.isArray(sourceMessages)) {
        return [];
    }

    const normalized = normalizeHistory(sourceMessages).slice(-maxMessages);
    await safeRedisWrite(redisClient, key, normalized, ttlSeconds, maxMessages);
    return normalized;
};

/**
 * Retrieves normalized conversation memory from Redis cache, falling back to MongoDB.
 * @param {string} conversationId
 * @param {string} userId
 * @param {object} [deps]
 */
export const getMemory = async (conversationId, userId, deps = {}) => {
    if (!userId || !conversationId) {
        return [];
    }

    const redisClient = deps.redisClient !== undefined ? deps.redisClient : redis;
    const maxMessages = Number(deps.maxMessages) || MEMORY_MAX_MESSAGES;
    const key = buildMemoryKey(userId, conversationId);

    const readRes = await safeRedisRead(redisClient, key);
    if (readRes.hit && Array.isArray(readRes.messages)) {
        return normalizeHistory(readRes.messages).slice(-maxMessages);
    }

    // Cache miss, corrupt JSON, or Redis unavailable: hydrate from Chat Service MongoDB
    return hydrateMemoryCache(conversationId, userId, null, deps);
};

const normalizeAdditionEntry = (entry) => {
    if (!entry || typeof entry !== "object") return null;
    const role = entry.role;
    const content = entry.content;
    const extra = entry.extra && typeof entry.extra === "object" ? entry.extra : entry;

    const normalizedRole = typeof role === "string" ? role.trim().toLowerCase() : "";
    const hasDeliverables =
        (Array.isArray(extra?.artifacts) && extra.artifacts.length > 0) ||
        (Array.isArray(extra?.images) && extra.images.length > 0) ||
        (typeof extra?.artifactsSummary === "string" && extra.artifactsSummary.trim().length > 0);

    if (normalizedRole === "assistant" && !hasDeliverables && isExplicitErrorResponse(content)) {
        return null;
    }

    const normalizedAdditions = normalizeHistory([
        {
            role,
            content,
            artifacts: extra?.artifacts,
            images: extra?.images,
            artifactsSummary: extra?.artifactsSummary,
            ...(extra?.timestamp ? { timestamp: extra.timestamp } : {})
        }
    ]);
    return normalizedAdditions.length > 0 ? normalizedAdditions[0] : null;
};

/**
 * Appends an ordered batch of normalized messages to the active Redis conversation
 * sliding window using ONE lock acquisition, ONE Redis read (hydrating from MongoDB
 * on miss/corrupt unless `seedMessages` is supplied), and ONE Redis write with 24h TTL.
 * Preserves order, blocks explicit error replies, deduplicates recent tail, and enforces FIFO cap.
 */
export const addMessages = async (conversationId, entries = [], userId, deps = {}) => {
    if (!userId || !conversationId || !Array.isArray(entries) || entries.length === 0) {
        return false;
    }

    const redisClient = deps.redisClient !== undefined ? deps.redisClient : redis;
    const fetchMessagesFn = deps.fetchMessagesFn || getMessages;
    const maxMessages = Number(deps.maxMessages) || MEMORY_MAX_MESSAGES;
    const ttlSeconds = Number(deps.ttlSeconds) || MEMORY_TTL_SECONDS;

    const newEntries = [];
    for (const rawEntry of entries) {
        const normalized = normalizeAdditionEntry(rawEntry);
        if (normalized) {
            newEntries.push(normalized);
        }
    }
    if (newEntries.length === 0) {
        return false;
    }

    if (!isRedisClientUsable(redisClient)) {
        return false;
    }

    const key = buildMemoryKey(userId, conversationId);

    return withMemoryLock(key, async () => {
        try {
            const readRes = await safeRedisRead(redisClient, key);
            let messages = [];
            let hydratedFromMongo = false;

            if (readRes.hit && Array.isArray(readRes.messages)) {
                messages = normalizeHistory(readRes.messages);
            } else if (Array.isArray(deps.seedMessages)) {
                messages = normalizeHistory(deps.seedMessages);
                hydratedFromMongo = true;
            } else {
                // Hydrate from MongoDB before appending so cache miss never discards prior turns
                try {
                    const fetched = await fetchMessagesFn(conversationId, userId, deps.requestId || null);
                    if (Array.isArray(fetched)) {
                        messages = normalizeHistory(fetched);
                        hydratedFromMongo = true;
                    }
                } catch (fetchErr) {
                    console.warn("[Agent Memory] Hydration during addMessages failed:", sanitizeErrorMessage(fetchErr));
                }
            }

            for (const newEntry of newEntries) {
                const recentTail = hydratedFromMongo ? messages.slice(-2) : messages.slice(-1);
                const isDuplicate = recentTail.some(
                    (m) => m.role === newEntry.role && m.content === newEntry.content
                );
                if (!isDuplicate) {
                    messages.push(newEntry);
                }
                hydratedFromMongo = false;
            }

            while (messages.length > maxMessages) {
                messages.shift();
            }

            return await safeRedisWrite(redisClient, key, messages, ttlSeconds, maxMessages);
        } catch (err) {
            console.warn("[Agent Memory] Redis addMessages failed:", sanitizeErrorMessage(err));
            return false;
        }
    });
};

/**
 * Appends a normalized message to the active Redis conversation sliding window.
 * On cache miss or corrupt JSON, hydrates from MongoDB first so existing turns
 * are never overwritten, enforces the 20-message FIFO cap, and refreshes 24h TTL.
 * @param {string} conversationId
 * @param {string} role - "user" | "assistant"
 * @param {string} content - message text
 * @param {string} userId
 * @param {object} [extra] - optional artifacts/images metadata or dependency overrides
 * @param {object} [deps] - optional dependency overrides for testing
 */
export const addMessage = async (conversationId, role, content, userId, extra = {}, deps = {}) => {
    const resolvedDeps = {
        ...(extra && (extra.redisClient !== undefined || extra.fetchMessagesFn || extra.ttlSeconds || extra.maxMessages || extra.requestId || extra.seedMessages !== undefined)
            ? extra
            : {}),
        ...deps
    };

    return addMessages(
        conversationId,
        [{ role, content, extra }],
        userId,
        resolvedDeps
    );
};

/**
 * Unified shared conversation context loader used by the Agent Controller.
 * Prefers authoritative MongoDB messages when already loaded during ownership
 * verification (preventing duplicate Chat Service calls) and repairs stale/missing
 * Redis cache in the background while never failing the request on context errors.
 */
export const loadConversationContext = async (
    {
        conversationId,
        userId,
        mongoMessages = null,
        currentPrompt: _currentPrompt = "",
        requestId = null
    } = {},
    deps = {}
) => {
    if (!userId || !conversationId) {
        return createEmptyContext("empty");
    }

    const redisClient = deps.redisClient !== undefined ? deps.redisClient : redis;
    const maxMessages = Number(deps.maxMessages) || MEMORY_MAX_MESSAGES;
    const ttlSeconds = Number(deps.ttlSeconds) || MEMORY_TTL_SECONDS;
    const contextOptions = deps.contextOptions || {};

    try {
        if (Array.isArray(mongoMessages)) {
            const source = mongoMessages.length > 0 ? "mongodb" : "empty";
            const context = buildConversationContext(mongoMessages, {
                ...contextOptions,
                source
            });

            if (mongoMessages.length > 0 && isRedisClientUsable(redisClient)) {
                const key = buildMemoryKey(userId, conversationId);
                await withMemoryLock(key, async () => {
                    const existing = await safeRedisRead(redisClient, key);
                    const normalizedWindow = normalizeHistory(mongoMessages).slice(-maxMessages);
                    const existingNorm = existing.hit && Array.isArray(existing.messages)
                        ? normalizeHistory(existing.messages).slice(-maxMessages)
                        : null;
                    const existingLast = existingNorm?.[existingNorm.length - 1];
                    const windowLast = normalizedWindow[normalizedWindow.length - 1];
                    const needsSync =
                        !existing.hit ||
                        existing.corrupt ||
                        !existingNorm ||
                        existingNorm.length !== normalizedWindow.length ||
                        (normalizedWindow.length > 0 &&
                            (existingLast?.role !== windowLast?.role ||
                                existingLast?.content !== windowLast?.content));

                    if (needsSync) {
                        await safeRedisWrite(redisClient, key, normalizedWindow, ttlSeconds, maxMessages);
                    }
                });
            }

            return context;
        }

        const fallbackMessages = await getMemory(conversationId, userId, {
            ...deps,
            requestId
        });
        return buildConversationContext(fallbackMessages, {
            ...contextOptions,
            source: fallbackMessages.length > 0 ? "redis" : "empty"
        });
    } catch (err) {
        console.warn("[Agent Memory] Failed to load shared conversation context:", sanitizeErrorMessage(err));
        return createEmptyContext("empty");
    }
};
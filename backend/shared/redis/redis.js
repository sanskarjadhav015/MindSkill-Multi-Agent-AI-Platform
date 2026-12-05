import Redis from "ioredis";

/**
 * ============================================================================
 * SHARED REDIS CLIENT
 * ============================================================================
 * Purpose:
 * - Shared ioredis connection instance used across services.
 * - Fails predictably when Redis is unavailable (`enableOfflineQueue: false`,
 *   bounded `commandTimeout` and `maxRetriesPerRequest`) instead of queueing
 *   commands indefinitely in memory.
 * - Preserves automatic background reconnection via `retryStrategy`.
 * ============================================================================
 */
export const createRedisClient = (
    url = process.env.REDIS_URL || "redis://localhost:6379",
    overrides = {}
) => {
    let lastLoggedError = 0;

    const client = new Redis(url, {
        connectTimeout: Number(process.env.REDIS_CONNECT_TIMEOUT_MS) || 3000,
        commandTimeout: Number(process.env.REDIS_COMMAND_TIMEOUT_MS) || 2000,
        maxRetriesPerRequest: Number(process.env.REDIS_MAX_RETRIES_PER_REQUEST ?? 1),
        enableOfflineQueue: false,
        retryStrategy(times) {
            // Exponential backoff capped at 5 seconds
            return Math.min(times * 500, 5000);
        },
        ...overrides
    });

    client.on("connect", () => {
        console.log("[Redis] Connected successfully to Redis server");
    });

    client.on("error", (err) => {
        const now = Date.now();
        // Throttle repeated connection refused logs to once every 10 seconds
        if (now - lastLoggedError > 10000) {
            lastLoggedError = now;
            if (err.code === "ECONNREFUSED") {
                console.warn("[Redis] Connection refused. Please ensure Redis server or container is running.");
            } else {
                console.error("[Redis] Connection error:", err.message || err);
            }
        }
    });

    return client;
};

const redis = createRedisClient();

export default redis;

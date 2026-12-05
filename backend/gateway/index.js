import "../shared/utils/loadEnv.js";
import redis from "../shared/redis/redis.js";
import { validateGatewaySecretConfig } from "../shared/middleware/gatewayAuth.js";
import { registerHealthEndpoints, registerGracefulShutdown } from "../shared/utils/lifecycle.js";
import { createGatewayApp, registerGatewayErrorMiddleware, waitForRedisReady } from "./app.js";

/**
 * ============================================================================
 * MINDSKILL API GATEWAY SERVICE — PERIMETER DEFENSE HARDENED
 * ============================================================================
 * Initialization order:
 * 1. `loadEnv.js` loads service-local `.env` + shared `backend/.env` fallback
 *    before importing `redis.js` or reading security settings.
 * 2. Bounded readiness check awaits Redis `"ready"` (if enabled) prior to
 *    creating Redis-backed rate limiters, avoiding boot-time `SCRIPT LOAD`
 *    errors without blocking indefinitely when Redis is unreachable.
 * ============================================================================
 */
const port = process.env.PORT || 5000;

if (process.env.DISABLE_REDIS_RATE_LIMIT !== "true") {
    const redisReady = await waitForRedisReady(redis);
    if (!redisReady) {
        console.warn("[Gateway] Redis was not ready within startup wait window; starting with fail-open rate limiting until Redis connects.");
    }
}

const { app } = createGatewayApp({ redisClient: redis, includeHealthAndErrorHandlers: false });

// Health & readiness endpoints (registered before centralized error middleware)
registerHealthEndpoints(app, { service: "gateway", checkRedis: true, redis });
registerGatewayErrorMiddleware(app);

const server = app.listen(port, () => {
    console.log(`Gateway started at ${port}`);
    validateGatewaySecretConfig("gateway");
});

registerGracefulShutdown({ name: "gateway", server, redis });

export { app, server, createGatewayApp, waitForRedisReady };
export default app;

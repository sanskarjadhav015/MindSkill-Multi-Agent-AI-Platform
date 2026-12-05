import express from "express";
import proxy from "express-http-proxy";
import cors from "cors";
import cookieParser from "cookie-parser";
import morgan from "morgan";
import helmet from "helmet";
import { rateLimit } from "express-rate-limit";
import { RedisStore } from "rate-limit-redis";

import { getCurrentUser } from "./controllers/user.controller.js";
import protect from "./middleware/auth.middleware.js";
import { requireMetricsAccess } from "./middleware/metricsAuth.js";
import { proxyWithHeader } from "./utils/proxyWithHeader.js";
import { registerHealthEndpoints } from "../shared/utils/lifecycle.js";
import { requestIdMiddleware } from "../shared/utils/requestId.js";

const DEFAULT_REDIS_STARTUP_WAIT_MS = 2000;

/**
 * Waits up to `timeoutMs` for an `ioredis` client to emit `"ready"`.
 * Resolves `true` if connected cleanly, or `false` on timeout / closed stream so
 * Gateway startup stays bounded and never hangs when Redis is unavailable.
 */
export const waitForRedisReady = (
    redisClient,
    timeoutMs = Number(process.env.REDIS_STARTUP_WAIT_MS) ||
        Math.min(Number(process.env.REDIS_CONNECT_TIMEOUT_MS) || 3000, DEFAULT_REDIS_STARTUP_WAIT_MS)
) => {
    if (!redisClient) return Promise.resolve(false);
    if (redisClient.status === "ready") return Promise.resolve(true);
    if (redisClient.status === "end") return Promise.resolve(false);

    const boundedMs = Math.max(0, Number(timeoutMs) || 0);
    if (boundedMs === 0) return Promise.resolve(false);

    return new Promise((resolve) => {
        let settled = false;
        const cleanup = () => {
            clearTimeout(timer);
            if (typeof redisClient.off === "function") {
                redisClient.off("ready", onReady);
                redisClient.off("end", onEnd);
            } else if (typeof redisClient.removeListener === "function") {
                redisClient.removeListener("ready", onReady);
                redisClient.removeListener("end", onEnd);
            }
        };

        const finish = (ready) => {
            if (settled) return;
            settled = true;
            cleanup();
            resolve(ready);
        };

        const onReady = () => finish(true);
        const onEnd = () => finish(false);

        const timer = setTimeout(() => finish(redisClient.status === "ready"), boundedMs);
        if (typeof timer.unref === "function") timer.unref();

        redisClient.on("ready", onReady);
        redisClient.on("end", onEnd);
    });
};

/**
 * Defers RedisStore Lua script preloading (`SCRIPT LOAD`) until the shared
 * client is `"ready"` when Redis was unreachable past startup timeout, avoiding
 * boot-time `enableOfflineQueue: false` crashes while failing open cleanly.
 */
const attachReadinessGuard = (store, redisClient, prefix) => {
    if (redisClient.status === "ready") return store;

    const originalInit = store.init.bind(store);
    const originalIncrement = store.increment.bind(store);
    const originalGet = store.get.bind(store);
    let storedOptions = null;
    let initPromise = null;
    let readyListenerAttached = false;

    const ensureInitialized = () => {
        if (!storedOptions) return Promise.resolve();
        if (!initPromise) {
            initPromise = Promise.resolve(originalInit(storedOptions)).catch((err) => {
                initPromise = null;
                throw err;
            });
        }
        return initPromise;
    };

    const scheduleOnReady = () => {
        if (readyListenerAttached || typeof redisClient.once !== "function") return;
        readyListenerAttached = true;
        redisClient.once("ready", () => {
            readyListenerAttached = false;
            ensureInitialized().catch((err) => {
                console.warn(
                    `[RateLimit] Deferred RedisStore init failed (${prefix || "default"}):`,
                    err?.message || err
                );
            });
        });
    };

    store.init = async (options) => {
        storedOptions = options;
        store.windowMs = options.windowMs;
        if (redisClient.status === "ready") {
            return ensureInitialized();
        }
        scheduleOnReady();
    };

    store.increment = async (key) => {
        if (redisClient.status !== "ready") {
            throw new Error("Redis rate-limit store is not ready");
        }
        if (!initPromise) {
            await ensureInitialized();
        }
        return originalIncrement(key);
    };

    store.get = async (key) => {
        if (redisClient.status !== "ready") {
            throw new Error("Redis rate-limit store is not ready");
        }
        if (!initPromise) {
            await ensureInitialized();
        }
        return originalGet(key);
    };

    return store;
};

export const createRateLimiter = ({
    redisClient,
    windowMs,
    limit,
    message,
    keyGenerator,
    skip,
    prefix,
    disableRedisRateLimit = process.env.DISABLE_REDIS_RATE_LIMIT === "true"
}) => {
    let store;
    if (!disableRedisRateLimit && redisClient) {
        try {
            store = new RedisStore({
                sendCommand: (...args) => redisClient.call(...args),
                prefix: prefix ? `rl:${prefix}:` : "rl:default:"
            });
            attachReadinessGuard(store, redisClient, prefix);
        } catch (e) {
            console.warn(
                `[RateLimit] Failed to initialize RedisStore for ${prefix}, falling back to MemoryStore:`,
                e.message
            );
        }
    }

    return rateLimit({
        windowMs,
        limit,
        standardHeaders: "draft-7",
        legacyHeaders: false,
        passOnStoreError: true, // Fail open on rate limiting store errors to prevent blocking users if Redis is temporarily unreachable
        validate: false,
        store,
        keyGenerator,
        skip,
        handler: (req, res) => {
            return res.status(429).json({
                message: message || "Too many requests, please try again later"
            });
        }
    });
};

export const registerGatewayErrorMiddleware = (app) => {
    app.use((err, req, res, next) => {
        const statusCode = err.status || err.statusCode || 500;
        if (statusCode >= 500) {
            console.error(`[Gateway Server Error] ${req.method} ${req.originalUrl}:`, err.message || err);
        }
        const message = statusCode === 413
            ? "Payload too large"
            : statusCode < 500
                ? (err.message || "Bad request")
                : "Internal server error";
        return res.status(statusCode).json({
            message,
            ...(req.requestId ? { requestId: req.requestId } : {})
        });
    });
};

export const createGatewayApp = ({
    redisClient = null,
    disableRedisRateLimit = process.env.DISABLE_REDIS_RATE_LIMIT === "true",
    authMiddleware = protect,
    metricsAccessMiddleware = requireMetricsAccess,
    services = {},
    includeHealthAndErrorHandlers = true
} = {}) => {
    const app = express();

    const authServiceUrl = services.auth ?? process.env.AUTH_SERVICE;
    const chatServiceUrl = services.chat ?? process.env.CHAT_SERVICE;
    const agentServiceUrl = services.agent ?? process.env.AGENT_SERVICE;
    const billingServiceUrl = services.billing ?? process.env.BILLING_SERVICE;

    // 1. Disable Express fingerprinting & attach correlation ID
    app.disable("x-powered-by");
    app.use(requestIdMiddleware("gateway"));

    // 2. Trust Proxy configuration (Safe deployment topology handling)
    const trustProxyEnv = process.env.TRUST_PROXY;
    const trustProxySetting = trustProxyEnv !== undefined
        ? (trustProxyEnv === "true" ? 1 : trustProxyEnv === "false" ? false : isNaN(Number(trustProxyEnv)) ? trustProxyEnv : Number(trustProxyEnv))
        : (process.env.NODE_ENV === "production" ? 1 : "loopback");

    app.set("trust proxy", trustProxySetting);

    // 3. Security Headers via Helmet
    app.use(helmet({
        contentSecurityPolicy: false,
        crossOriginEmbedderPolicy: false,
        hsts: process.env.NODE_ENV === "production" ? {
            maxAge: 31536000,
            includeSubDomains: true
        } : false
    }));

    // 4. Cross-Origin Resource Sharing (CORS) setup
    const isProduction = process.env.NODE_ENV === "production";
    const allowedOrigins = [
        process.env.FRONTEND_URL,
        !isProduction ? "http://localhost:5173" : null,
        !isProduction ? "http://localhost:5174" : null,
        !isProduction ? "http://127.0.0.1:5173" : null,
        !isProduction ? "http://127.0.0.1:5174" : null
    ].filter(Boolean);

    const isAllowedOrigin = (origin) => {
        if (!origin) return true;
        if (allowedOrigins.includes(origin)) return true;
        if (!isProduction && /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(origin)) {
            return true;
        }
        return false;
    };

    const corsOptions = {
        origin: (origin, callback) => {
            if (isAllowedOrigin(origin)) {
                return callback(null, true);
            }
            return callback(null, false);
        },
        credentials: true,
        methods: ["GET", "POST", "PUT", "DELETE", "PATCH", "OPTIONS"],
        allowedHeaders: ["Content-Type", "Authorization", "Cookie"],
        optionsSuccessStatus: 200
    };

    app.use(cors(corsOptions));

    // 5. HTTP Request Logger (Dev format for dev, combined for production, muted for tests)
    const morganFormat = process.env.NODE_ENV === "production" ? "combined" : "dev";
    app.use(morgan(morganFormat, {
        skip: () => process.env.NODE_ENV === "test"
    }));

    // 6. Cookie parser for extracting session UUIDs
    app.use(cookieParser());

    // 7. Multi-Tier Rate Limiters (preserve exact limits, windows, prefixes, and middleware order)
    const globalLimiter = createRateLimiter({
        redisClient,
        disableRedisRateLimit,
        windowMs: 15 * 60 * 1000,
        limit: 100,
        message: "Too many requests from this IP, please try again after 15 minutes",
        prefix: "global",
        skip: (req) => {
            return req.path === "/api/billing/webhook" || req.originalUrl === "/api/billing/webhook";
        }
    });
    app.use(globalLimiter);

    const authLoginLimiter = createRateLimiter({
        redisClient,
        disableRedisRateLimit,
        windowMs: 15 * 60 * 1000,
        limit: 10,
        message: "Too many login attempts from this IP, please try again after 15 minutes",
        prefix: "auth"
    });

    const agentLimiter = createRateLimiter({
        redisClient,
        disableRedisRateLimit,
        windowMs: 60 * 1000,
        limit: 10,
        message: "Too many agent execution requests, please slow down",
        prefix: "agent",
        keyGenerator: (req) => req.user?.userId ? `user:${req.user.userId}` : (req.ip || "unknown")
    });

    const webhookLimiter = createRateLimiter({
        redisClient,
        disableRedisRateLimit,
        windowMs: 60 * 1000,
        limit: 120,
        message: "Too many webhook requests from this IP",
        prefix: "webhook"
    });

    const billingLimiter = createRateLimiter({
        redisClient,
        disableRedisRateLimit,
        windowMs: 60 * 1000,
        limit: 30,
        message: "Too many billing requests, please try again later",
        prefix: "billing",
        keyGenerator: (req) => req.user?.userId ? `user:${req.user.userId}` : (req.ip || "unknown")
    });

    // Explicit public Auth routes proxy
    app.post("/api/auth/login", authLoginLimiter, proxy(authServiceUrl, {
        limit: "64kb",
        timeout: 30000,
        proxyReqPathResolver: () => "/login",
        proxyReqOptDecorator: (proxyReqOpts, srcReq) => {
            delete proxyReqOpts.headers["x-user-id"];
            delete proxyReqOpts.headers["x-internal-secret"];
            delete proxyReqOpts.headers["x-gateway-secret"];
            delete proxyReqOpts.headers["authorization"];
            delete proxyReqOpts.headers["cookie"];
            if (srcReq?.requestId) proxyReqOpts.headers["x-request-id"] = srcReq.requestId;
            return proxyReqOpts;
        },
        proxyErrorHandler: (err, res, next) => {
            if (err && (err.code === "ETIMEDOUT" || err.code === "ECONNRESET")) {
                return res.status(504).json({ message: "Gateway timeout: authentication service took too long to respond" });
            }
            next(err);
        }
    }));

    const logoutProxyOpts = {
        timeout: 30000,
        proxyReqPathResolver: () => "/logout",
        proxyReqOptDecorator: (proxyReqOpts, srcReq) => {
            delete proxyReqOpts.headers["x-user-id"];
            delete proxyReqOpts.headers["x-internal-secret"];
            delete proxyReqOpts.headers["x-gateway-secret"];
            delete proxyReqOpts.headers["authorization"];
            delete proxyReqOpts.headers["cookie"];
            if (srcReq?.requestId) proxyReqOpts.headers["x-request-id"] = srcReq.requestId;
            return proxyReqOpts;
        },
        proxyErrorHandler: (err, res, next) => {
            if (err && (err.code === "ETIMEDOUT" || err.code === "ECONNRESET")) {
                return res.status(504).json({ message: "Gateway timeout: authentication service took too long to respond" });
            }
            next(err);
        }
    };

    app.post("/api/auth/logout", proxy(authServiceUrl, logoutProxyOpts));

    // Explicit public Razorpay Webhook Ingress
    app.post("/api/billing/webhook", webhookLimiter, proxy(billingServiceUrl, {
        parseReqBody: false,
        limit: "1mb",
        timeout: 30000,
        proxyReqPathResolver: () => "/webhook",
        proxyReqOptDecorator: (proxyReqOpts, srcReq) => {
            delete proxyReqOpts.headers["x-user-id"];
            delete proxyReqOpts.headers["x-internal-secret"];
            delete proxyReqOpts.headers["x-gateway-secret"];
            delete proxyReqOpts.headers["authorization"];
            delete proxyReqOpts.headers["cookie"];
            if (srcReq?.requestId) proxyReqOpts.headers["x-request-id"] = srcReq.requestId;
            return proxyReqOpts;
        },
        proxyErrorHandler: (err, res, next) => {
            if (err && (err.code === "ETIMEDOUT" || err.code === "ECONNRESET")) {
                return res.status(504).json({ message: "Gateway timeout: billing service took too long to respond" });
            }
            next(err);
        }
    }));

    // Protected microservices proxies
    app.use("/api/chat", authMiddleware, proxyWithHeader(chatServiceUrl, { timeout: 30000 }));
    app.use(
        "/api/agent/metrics",
        authMiddleware,
        metricsAccessMiddleware,
        agentLimiter,
        proxyWithHeader(agentServiceUrl, {
            timeout: 10000,
            proxyReqPathResolver: (req) => `/metrics${req.url === "/" ? "" : req.url}`,
            proxyReqOptDecorator: (proxyReqOpts) => {
                proxyReqOpts.headers["x-user-role"] = "admin";
                return proxyReqOpts;
            }
        })
    );
    app.use("/api/agent", authMiddleware, agentLimiter, proxyWithHeader(agentServiceUrl, { timeout: 120000 }));
    app.use("/api/billing", authMiddleware, billingLimiter, proxyWithHeader(billingServiceUrl, { timeout: 30000 }));

    // Endpoint to retrieve active authenticated user's session profile
    app.get("/api/me", authMiddleware, getCurrentUser);

    // Root health check endpoint
    app.get("/", (req, res) => {
        res.json({ message: "hello from Gateway" });
    });

    if (includeHealthAndErrorHandlers) {
        registerHealthEndpoints(app, { service: "gateway", checkRedis: true, redis: redisClient });
        registerGatewayErrorMiddleware(app);
    }

    return {
        app,
        limiters: {
            globalLimiter,
            authLoginLimiter,
            agentLimiter,
            webhookLimiter,
            billingLimiter
        }
    };
};

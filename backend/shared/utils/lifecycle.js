/**
 * ============================================================================
 * SHARED SERVICE LIFECYCLE & HEALTH UTILITIES
 * ============================================================================
 * - registerHealthEndpoints: Standardized /health (liveness) & /ready (readiness)
 * - registerGracefulShutdown: Idempotent SIGTERM/SIGINT drain with grace timeout
 * ============================================================================
 */

export const registerHealthEndpoints = (app, { service, checkMongo = false, checkRedis = false, mongoose = null, redis = null } = {}) => {
    app.get("/health", (_req, res) => {
        res.status(200).json({ status: "ok", service });
    });

    app.get("/ready", async (_req, res) => {
        try {
            if (checkMongo && mongoose) {
                if (mongoose.connection?.readyState !== 1) {
                    return res.status(503).json({ status: "not_ready", service });
                }
            }
            if (checkRedis && redis) {
                if (redis.status !== "ready") {
                    return res.status(503).json({ status: "not_ready", service });
                }
            }
            return res.status(200).json({ status: "ready", service });
        } catch {
            return res.status(503).json({ status: "not_ready", service });
        }
    });
};

export const registerGracefulShutdown = ({
    name = "service",
    server,
    mongoose = null,
    redis = null,
    onBeforeClose = null,
    onAfterClose = null,
    graceMs = Number(process.env.SHUTDOWN_GRACE_MS) || 10000,
    processObj = process,
    exit = process.exit,
    logger = console
} = {}) => {
    let shutdownPromise = null;

    const shutdown = async (signal) => {
        if (shutdownPromise) return shutdownPromise;

        shutdownPromise = (async () => {
            const shutdownStartedAt = Date.now();
            logger?.log?.(`[${name}] Received ${signal}. Starting graceful shutdown...`);

            const forceTimer = setTimeout(() => {
                logger?.error?.(`[${name}] Graceful shutdown timed out after ${graceMs}ms. Forcing exit.`);
                exit(1);
            }, graceMs);
            if (forceTimer.unref) forceTimer.unref();

            try {
                if (typeof onBeforeClose === "function") {
                    await onBeforeClose();
                }

                if (server && typeof server.close === "function") {
                    await new Promise((resolve) => server.close(() => resolve()));
                }

                if (mongoose && mongoose.connection && mongoose.connection.readyState !== 0) {
                    await mongoose.connection.close(false);
                }

                if (redis) {
                    if (typeof redis.quit === "function") {
                        await redis.quit().catch(() => {
                            if (typeof redis.disconnect === "function") redis.disconnect();
                        });
                    } else if (typeof redis.disconnect === "function") {
                        redis.disconnect();
                    }
                }

                if (typeof onAfterClose === "function") {
                    const elapsedMs = Date.now() - shutdownStartedAt;
                    const remainingGraceMs = Math.max(0, graceMs - elapsedMs);
                    try {
                        await onAfterClose({ signal, remainingGraceMs });
                    } catch (afterErr) {
                        logger?.error?.(
                            `[${name}] Error during post-close shutdown hook:`,
                            afterErr?.message || afterErr
                        );
                    }
                }

                clearTimeout(forceTimer);
                logger?.log?.(`[${name}] Graceful shutdown complete.`);
                exit(0);
            } catch (err) {
                clearTimeout(forceTimer);
                logger?.error?.(`[${name}] Error during graceful shutdown:`, err?.message || err);
                exit(1);
            }
        })();

        return shutdownPromise;
    };

    const onSigterm = () => shutdown("SIGTERM");
    const onSigint = () => shutdown("SIGINT");

    if (processObj && typeof processObj.on === "function") {
        processObj.on("SIGTERM", onSigterm);
        processObj.on("SIGINT", onSigint);
    }

    const dispose = () => {
        if (processObj && typeof processObj.off === "function") {
            processObj.off("SIGTERM", onSigterm);
            processObj.off("SIGINT", onSigint);
        } else if (processObj && typeof processObj.removeListener === "function") {
            processObj.removeListener("SIGTERM", onSigterm);
            processObj.removeListener("SIGINT", onSigint);
        }
    };

    return { shutdown, dispose };
};

import {
    mlflowTracker as defaultMlflowTracker,
    DEFAULT_MLFLOW_SHUTDOWN_TIMEOUT_MS,
    sanitizeTrackingText
} from "../../../shared/utils/mlflowTracker.js";
import { registerGracefulShutdown } from "../../../shared/utils/lifecycle.js";

const parsePositiveInt = (value) => {
    const num = Number(value);
    return Number.isFinite(num) && num > 0 ? Math.floor(num) : null;
};

/**
 * Resolves a bounded MLflow shutdown drain budget that stays within any remaining
 * service graceful-shutdown window.
 */
export const resolveMlflowShutdownTimeoutMs = ({
    timeoutMs = null,
    remainingGraceMs = null,
    env = process.env
} = {}) => {
    const baseMs =
        parsePositiveInt(timeoutMs) ??
        parsePositiveInt(env?.MLFLOW_SHUTDOWN_TIMEOUT_MS) ??
        DEFAULT_MLFLOW_SHUTDOWN_TIMEOUT_MS;

    if (typeof remainingGraceMs === "number" && Number.isFinite(remainingGraceMs) && remainingGraceMs > 0) {
        if (remainingGraceMs <= 200) {
            return Math.max(10, Math.floor(remainingGraceMs));
        }
        return Math.min(baseMs, Math.floor(remainingGraceMs - 200));
    }

    return baseMs;
};

/**
 * Creates an idempotent, bounded-timeout, fail-open MLflow shutdown hook for the
 * Agent service graceful shutdown lifecycle.
 */
export const createMlflowShutdownHook = ({
    tracker = defaultMlflowTracker,
    timeoutMs = null,
    env = process.env,
    logger = console
} = {}) => {
    let pendingPromise = null;
    let settledResult = null;

    return async ({ remainingGraceMs = null } = {}) => {
        if (settledResult) {
            return { ...settledResult, alreadyShutdown: true };
        }
        if (pendingPromise) {
            return pendingPromise;
        }

        const effectiveTimeoutMs = resolveMlflowShutdownTimeoutMs({
            timeoutMs,
            remainingGraceMs,
            env
        });

        pendingPromise = (async () => {
            if (!tracker || typeof tracker.shutdown !== "function") {
                const missingResult = {
                    flushed: 0,
                    failed: 0,
                    remaining: 0,
                    skipped: true,
                    timedOut: false,
                    alreadyShutdown: false
                };
                settledResult = missingResult;
                return missingResult;
            }

            if (typeof tracker.isEnabled === "function" && !tracker.isEnabled()) {
                let disabledResult = null;
                try {
                    disabledResult = await tracker.shutdown({ timeoutMs: effectiveTimeoutMs });
                } catch {
                    disabledResult = null;
                }
                const normalizedDisabled = {
                    flushed: disabledResult?.flushed ?? 0,
                    failed: disabledResult?.failed ?? 0,
                    remaining: disabledResult?.remaining ?? 0,
                    skipped: true,
                    timedOut: false,
                    alreadyShutdown: false
                };
                settledResult = normalizedDisabled;
                return normalizedDisabled;
            }

            let guardTimer = null;
            try {
                const shutdownCall = Promise.resolve().then(() =>
                    tracker.shutdown({ timeoutMs: effectiveTimeoutMs })
                );
                // Prevent unhandled rejection if a custom injected tracker rejects after timeout wins
                shutdownCall.catch(() => {});

                const timeoutGuard = new Promise((resolve) => {
                    guardTimer = setTimeout(() => {
                        logger?.warn?.(
                            `[agent] MLflow shutdown timed out after ${effectiveTimeoutMs}ms; continuing service exit.`
                        );
                        resolve({
                            flushed: 0,
                            failed: 0,
                            remaining: tracker?.getStatus?.()?.queueSize ?? 0,
                            skipped: false,
                            timedOut: true,
                            alreadyShutdown: false
                        });
                    }, effectiveTimeoutMs + 25);
                });

                const result = await Promise.race([shutdownCall, timeoutGuard]);
                const normalized = {
                    flushed: result?.flushed ?? 0,
                    failed: result?.failed ?? 0,
                    remaining: result?.remaining ?? 0,
                    skipped: Boolean(result?.skipped),
                    timedOut: Boolean(result?.timedOut),
                    alreadyShutdown: false
                };
                settledResult = normalized;
                return normalized;
            } catch (err) {
                const safeErr = sanitizeTrackingText(err?.message || "Unknown error", { maxChars: 200 });
                logger?.warn?.("[agent] MLflow shutdown hook failed (fail-open):", safeErr);
                const failedResult = {
                    flushed: 0,
                    failed: 0,
                    remaining: tracker?.getStatus?.()?.queueSize ?? 0,
                    skipped: false,
                    timedOut: false,
                    alreadyShutdown: false
                };
                settledResult = failedResult;
                return failedResult;
            } finally {
                clearTimeout(guardTimer);
            }
        })();

        try {
            return await pendingPromise;
        } finally {
            pendingPromise = null;
        }
    };
};

/**
 * Registers SIGTERM/SIGINT graceful shutdown for the Agent service, preserving
 * HTTP/Mongo/Redis shutdown order while flushing queued MLflow tracking runs
 * with a bounded timeout after active requests drain.
 */
export const registerAgentGracefulShutdown = ({
    name = "agent",
    server,
    mongoose = null,
    redis = null,
    tracker = defaultMlflowTracker,
    timeoutMs = null,
    onBeforeClose = null,
    env = process.env,
    graceMs = Number(env?.SHUTDOWN_GRACE_MS) || 10000,
    processObj = process,
    exit = process.exit,
    logger = console
} = {}) => {
    const mlflowShutdown = createMlflowShutdownHook({
        tracker,
        timeoutMs,
        env,
        logger
    });

    const lifecycleHandle = registerGracefulShutdown({
        name,
        server,
        mongoose,
        redis,
        onBeforeClose,
        onAfterClose: mlflowShutdown,
        graceMs,
        processObj,
        exit,
        logger
    });

    return {
        ...lifecycleHandle,
        mlflowShutdown
    };
};

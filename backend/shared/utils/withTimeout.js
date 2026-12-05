import { OUTER_TIMEOUT_SYMBOL } from "./aiObservability.js";

/**
 * Wraps a promise with a hard timeout and cleans up the timer on settlement.
 * Notifies instrumented AI promises via OUTER_TIMEOUT_SYMBOL so outer timeouts
 * are captured in observability metrics without double-counting.
 */
export const withTimeout = (promise, ms, label = "Operation") => {
    let timer;
    return Promise.race([
        promise,
        new Promise((_, reject) => {
            timer = setTimeout(() => {
                const err = new Error(`${label} timed out after ${ms}ms`);
                if (typeof promise?.[OUTER_TIMEOUT_SYMBOL] === "function") {
                    try {
                        promise[OUTER_TIMEOUT_SYMBOL](err);
                    } catch {
                        // Never allow observability hook to mask timeout
                    }
                }
                reject(err);
            }, ms);
        })
    ]).finally(() => clearTimeout(timer));
};

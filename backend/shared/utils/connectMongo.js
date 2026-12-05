const sanitizeMongoError = (error) => {
    const raw = error?.message || String(error || "Unknown MongoDB error");
    return raw.replace(/mongodb(?:\+srv)?:\/\/[^\s'"]+/gi, "[REDACTED_MONGO_URI]");
};

/**
 * Connects Mongoose with bounded retry and exponential backoff on initial startup failures.
 * Never logs connection URIs or credentials, and never retries infinitely.
 */
export const connectMongoWithRetry = async ({
    serviceName = "Service",
    mongooseInstance,
    uri = process.env.MONGODB_URI,
    options = {},
    maxRetries = Number(process.env.MONGO_CONNECT_MAX_RETRIES ?? 5),
    baseDelayMs = Number(process.env.MONGO_CONNECT_RETRY_DELAY_MS ?? 2000),
} = {}) => {
    if (!mongooseInstance || typeof mongooseInstance.connect !== "function") {
        throw new Error(`${serviceName}: Invalid mongoose instance provided.`);
    }

    if (!uri || typeof uri !== "string" || uri.trim().length === 0) {
        console.error(`${serviceName} DB connection aborted: MONGODB_URI is not configured.`);
        return false;
    }

    const boundedRetries = Number.isFinite(maxRetries) && maxRetries >= 1 ? Math.floor(maxRetries) : 1;
    const initialDelay = Number.isFinite(baseDelayMs) && baseDelayMs >= 0 ? baseDelayMs : 2000;

    for (let attempt = 1; attempt <= boundedRetries; attempt++) {
        try {
            await mongooseInstance.connect(uri, options);
            console.log(`${serviceName} Service MongoDB connected`);
            return true;
        } catch (error) {
            const safeMsg = sanitizeMongoError(error);
            if (attempt < boundedRetries) {
                const waitMs = Math.min(initialDelay * 2 ** (attempt - 1), 15000);
                console.warn(
                    `${serviceName} Service DB connection attempt ${attempt}/${boundedRetries} failed (${safeMsg}). Retrying in ${waitMs}ms...`
                );
                if (waitMs > 0) {
                    await new Promise((resolve) => setTimeout(resolve, waitMs));
                }
            } else {
                console.error(
                    `${serviceName} Service DB connection failed after ${boundedRetries} attempts: ${safeMsg}`
                );
            }
        }
    }

    return false;
};

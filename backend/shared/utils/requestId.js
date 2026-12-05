import crypto from "crypto";

const SAFE_REQUEST_ID_REGEX = /^[a-zA-Z0-9._-]{1,64}$/;

export const sanitizeRequestId = (raw) => {
    if (typeof raw !== "string") return null;
    const trimmed = raw.trim();
    return SAFE_REQUEST_ID_REGEX.test(trimmed) ? trimmed : null;
};

export const requestIdMiddleware = (serviceName = "service") => {
    return (req, res, next) => {
        const incoming = sanitizeRequestId(req.headers["x-request-id"]);
        const requestId = incoming || crypto.randomUUID();
        req.requestId = requestId;
        res.setHeader("x-request-id", requestId);

        const start = Date.now();
        res.on("finish", () => {
            if (process.env.NODE_ENV !== "test") {
                const durationMs = Date.now() - start;
                console.log(`[${serviceName}] ${req.method} ${req.originalUrl || req.url} ${res.statusCode} ${durationMs}ms reqId=${requestId}`);
            }
        });

        next();
    };
};

import crypto from "crypto";

/**
 * Shared internal service-to-service authentication middleware (`internalAuth`).
 * Restricts internal endpoints to callers presenting a valid `x-internal-secret`
 * matching `process.env.INTERNAL_SERVICE_SECRET` using constant-time comparison.
 */
export const internalAuth = (req, res, next) => {
    try {
        const expectedSecret = process.env.INTERNAL_SERVICE_SECRET;

        if (!expectedSecret || typeof expectedSecret !== "string" || expectedSecret.trim() === "") {
            return res.status(403).json({ message: "Forbidden: Internal service authentication is not configured" });
        }

        const providedSecret = req.headers["x-internal-secret"];
        if (!providedSecret || typeof providedSecret !== "string") {
            return res.status(403).json({ message: "Forbidden: Missing internal service secret" });
        }

        const expectedBuf = Buffer.from(expectedSecret);
        const providedBuf = Buffer.from(providedSecret);

        if (expectedBuf.length !== providedBuf.length || !crypto.timingSafeEqual(expectedBuf, providedBuf)) {
            return res.status(403).json({ message: "Forbidden: Invalid internal service secret" });
        }

        next();
    } catch {
        return res.status(403).json({ message: "Forbidden: Internal authentication error" });
    }
};

export default internalAuth;

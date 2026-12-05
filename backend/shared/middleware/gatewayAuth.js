import crypto from "crypto";

/**
 * ============================================================================
 * GATEWAY-TO-DOWNSTREAM AUTHENTICATION MIDDLEWARE (`gatewayAuth`)
 * ============================================================================
 * Restricts downstream microservice routes (Chat, Agent, Billing /create & /verify)
 * to requests originating from the API Gateway (or authorized internal services
 * such as Agent -> Chat) presenting a valid `x-gateway-secret` header matching
 * `process.env.GATEWAY_SERVICE_SECRET`.
 * Uses constant-time buffer comparison to resist timing analysis attacks.
 * Fails closed (403) when unconfigured, missing, or mismatched.
 * ============================================================================
 */
export const validateGatewaySecretConfig = (serviceName = "service") => {
    const secret = process.env.GATEWAY_SERVICE_SECRET;
    if (!secret || typeof secret !== "string" || secret.trim() === "") {
        console.error(`[Security Config Error] ${serviceName}: GATEWAY_SERVICE_SECRET is not configured. Protected routes will fail closed with 403.`);
        return false;
    }
    return true;
};

export const gatewayAuth = (req, res, next) => {
    try {
        const expectedSecret = process.env.GATEWAY_SERVICE_SECRET;

        if (!expectedSecret || typeof expectedSecret !== "string" || expectedSecret.trim() === "") {
            return res.status(403).json({ message: "Forbidden: Gateway authentication is not configured" });
        }

        const providedSecret = req.headers["x-gateway-secret"];
        if (!providedSecret || typeof providedSecret !== "string") {
            return res.status(403).json({ message: "Forbidden: Missing gateway authentication secret" });
        }

        const expectedBuf = Buffer.from(expectedSecret);
        const providedBuf = Buffer.from(providedSecret);

        if (expectedBuf.length !== providedBuf.length || !crypto.timingSafeEqual(expectedBuf, providedBuf)) {
            return res.status(403).json({ message: "Forbidden: Invalid gateway authentication secret" });
        }

        next();
    } catch (error) {
        return res.status(403).json({ message: "Forbidden: Gateway authentication error" });
    }
};

export default gatewayAuth;

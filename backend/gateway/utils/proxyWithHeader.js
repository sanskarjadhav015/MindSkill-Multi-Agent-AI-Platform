import proxy from "express-http-proxy";

/**
 * ============================================================================
 * PROXY WITH HEADER UTILITY (`proxyWithHeader`)
 * ============================================================================
 * Purpose:
 * - Wraps express-http-proxy to proxy requests to internal microservices.
 * - Injects the authenticated user's ID (`x-user-id`) into the outbound HTTP
 *   request headers so internal services know the caller identity without
 *   needing to re-verify cookies or query Redis sessions.
 * ============================================================================
 * @param {string} serviceUrl - Downstream service target URL (e.g. process.env.CHAT_SERVICE)
 */
export const proxyWithHeader = (serviceUrl, options = {}) => {
    const { proxyReqOptDecorator: customDecorator, proxyErrorHandler: customErrorHandler, timeout, limit, ...restOptions } = options;

    return proxy(serviceUrl, {
        limit: limit || "50mb",
        timeout: timeout || 30000,
        proxyReqOptDecorator: (proxyReqOpts, srcReq) => {
            // 1. Strip sensitive internal & client auth headers from external callers
            delete proxyReqOpts.headers["x-internal-secret"];
            delete proxyReqOpts.headers["x-gateway-secret"];
            delete proxyReqOpts.headers["x-user-role"];
            delete proxyReqOpts.headers["authorization"];
            delete proxyReqOpts.headers["cookie"];

            // 2. Never trust client-supplied identity header
            delete proxyReqOpts.headers["x-user-id"];

            // 3. Exclusively inject x-user-id from validated Gateway session
            if (srcReq.user && srcReq.user.userId) {
                proxyReqOpts.headers["x-user-id"] = String(srcReq.user.userId);
            }

            // 4. Inject Gateway-to-Downstream authentication secret & request correlation ID
            if (process.env.GATEWAY_SERVICE_SECRET) {
                proxyReqOpts.headers["x-gateway-secret"] = process.env.GATEWAY_SERVICE_SECRET;
            }
            if (srcReq.requestId) {
                proxyReqOpts.headers["x-request-id"] = srcReq.requestId;
            }

            if (customDecorator) {
                return customDecorator(proxyReqOpts, srcReq);
            }
            return proxyReqOpts;
        },
        proxyErrorHandler: (err, res, next) => {
            if (err && (err.code === "ETIMEDOUT" || err.code === "ECONNRESET")) {
                return res.status(504).json({ message: "Gateway timeout: downstream service took too long to respond" });
            }
            if (customErrorHandler) {
                return customErrorHandler(err, res, next);
            }
            next(err);
        },
        ...restOptions
    });
};

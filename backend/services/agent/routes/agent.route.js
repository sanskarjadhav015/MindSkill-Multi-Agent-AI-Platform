import express from "express";
import { agent } from "../controllers/agent.controller.js";
import multer from "../config/multer.js";
import { gatewayAuth } from "../../../shared/middleware/gatewayAuth.js";
import { internalAuth } from "../../../shared/middleware/internalAuth.js";
import { getAiMetricsSnapshot } from "../../../shared/utils/aiObservability.js";

const router = express.Router();

/**
 * Authorizes /metrics/ai for either:
 * 1. Direct internal service callers presenting a valid x-internal-secret, OR
 * 2. Gateway-proxied administrative requests (valid x-gateway-secret AND x-user-role: "admin").
 */
export const metricsAuth = (req, res, next) => {
    if (req.headers["x-internal-secret"] !== undefined) {
        return internalAuth(req, res, next);
    }
    return gatewayAuth(req, res, () => {
        if (req.headers["x-user-role"] !== "admin") {
            return res.status(403).json({
                message: "Forbidden: Administrative or operational privileges required"
            });
        }
        return next();
    });
};

/**
 * ============================================================================
 * AGENT SERVICE ROUTES
 * ============================================================================
 * POST /chat - Ingests prompt, optional file attachment, and triggers LangGraph.
 * GET /metrics/ai - Internal / admin AI observability metrics snapshot.
 * ============================================================================
 */
router.post("/chat", gatewayAuth, multer.single("file"), agent);
router.get("/metrics/ai", metricsAuth, (_req, res) => {
    res.status(200).json(getAiMetricsSnapshot());
});

export default router;

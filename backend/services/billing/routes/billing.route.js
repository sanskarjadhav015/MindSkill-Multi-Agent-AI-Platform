import express from "express";
import { createOrder, verifyPayment, handleWebhook } from "../controllers/billing.controller.js";
import { gatewayAuth } from "../../../shared/middleware/gatewayAuth.js";

const router = express.Router();

/**
 * ============================================================================
 * BILLING SERVICE ROUTES
 * ============================================================================
 */
router.post("/create", gatewayAuth, createOrder);
router.post("/verify", gatewayAuth, verifyPayment);
router.post("/webhook", handleWebhook);

export default router;
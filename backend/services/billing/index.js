import "../../shared/utils/loadEnv.js";
import express from "express";
import mongoose from "mongoose";
import connectDb from "./config/db.js";
import router from "./routes/billing.route.js";
import { startWebhookRecoveryWorker } from "./controllers/billing.controller.js";
import { validateGatewaySecretConfig } from "../../shared/middleware/gatewayAuth.js";
import { registerHealthEndpoints, registerGracefulShutdown } from "../../shared/utils/lifecycle.js";
import { requestIdMiddleware } from "../../shared/utils/requestId.js";

const port = process.env.PORT || 8004;
const app = express();

/**
 * ============================================================================
 * BILLING & PAYMENT MICROSERVICE (Port 5003 / 8004)
 * ============================================================================
 * Responsibilities:
 * - Razorpay order creation and payment link generation.
 * - Server-side HMAC SHA-256 cryptographic signature verification.
 * - Payment persistence and inter-service plan upgrade triggers.
 * - Webhook event deduplication and background recovery.
 * ============================================================================
 */

app.use(requestIdMiddleware("billing"));
// Parse JSON and preserve raw request body buffer for webhook signature validation
app.use(express.json({
    verify: (req, res, buf) => {
        req.rawBody = buf;
    }
}));
// Health & readiness endpoints
registerHealthEndpoints(app, { service: "billing", checkMongo: true, mongoose });

app.use("/", router);

// Health check endpoint
app.get("/", (req, res) => {
    res.json({ message: "hello from billing" });
});

// Start Billing Server & Connect to MongoDB
let webhookWorker = null;
const server = app.listen(port, () => {
    console.log(`billing service started at ${port}`);
    validateGatewaySecretConfig("billing");
    connectDb();
    webhookWorker = startWebhookRecoveryWorker();
});

registerGracefulShutdown({
    name: "billing",
    server,
    mongoose,
    onBeforeClose: () => webhookWorker?.stop?.()
});

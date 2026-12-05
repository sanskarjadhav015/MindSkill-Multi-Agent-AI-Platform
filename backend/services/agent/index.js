import "../../shared/utils/loadEnv.js";
import express from "express";
import mongoose from "mongoose";
import connectDb from "./config/db.js";
import router from "./routes/agent.route.js";
import redis from "../../shared/redis/redis.js";
import { validateGatewaySecretConfig } from "../../shared/middleware/gatewayAuth.js";
import { registerHealthEndpoints } from "../../shared/utils/lifecycle.js";
import { registerAgentGracefulShutdown } from "./utils/agentShutdown.js";
import { requestIdMiddleware } from "../../shared/utils/requestId.js";

const port = process.env.PORT || 5004;
const app = express();

/**
 * ============================================================================
 * AGENT INTELLIGENCE & ORCHESTRATION MICROSERVICE (Port 5004)
 * ============================================================================
 * Responsibilities:
 * - Hosts the LangGraph StateGraph state machine orchestrator.
 * - Houses all 8 specialized autonomous agents.
 * - Handles multipart file uploads (PDF RAG, Image OCR / Vision).
 * - Centralized error handling and rate limit status forwarding.
 * ============================================================================
 */

app.use(requestIdMiddleware("agent"));
// Body parsers with 50MB payload limits for file & base64 transfers
app.use(express.json({ limit: "50mb" }));
app.use(express.urlencoded({ extended: true, limit: "50mb" }));

// Health & readiness endpoints
registerHealthEndpoints(app, { service: "agent", checkMongo: true, checkRedis: true, mongoose, redis });

// Agent routes
app.use("/", router);

// Centralized error handling middleware
app.use((err, req, res, next) => {
    console.error("Agent Service Error:", err);

    if (err.status) {
        return res.status(err.status).json(err.data || { message: err.message });
    }
    return res.status(500).json({ message: `agent error: ${err.message || err}` });
});

// Health check endpoint
app.get("/", (req, res) => {
    res.json({ message: "hello from agent" });
});

// Start Agent Server & Connect to DB
const server = app.listen(port, () => {
    console.log(`agent service started at ${port}`);
    validateGatewaySecretConfig("agent");
    connectDb();
});

registerAgentGracefulShutdown({ server, mongoose, redis });
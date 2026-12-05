import "../../shared/utils/loadEnv.js";
import express from "express";
import mongoose from "mongoose";
import connectDb from "./config/db.js";
import router from "./routes/chat.routes.js";
import { validateGatewaySecretConfig } from "../../shared/middleware/gatewayAuth.js";
import { registerHealthEndpoints, registerGracefulShutdown } from "../../shared/utils/lifecycle.js";
import { requestIdMiddleware } from "../../shared/utils/requestId.js";

const port = process.env.PORT || 5002;
const app = express();

/**
 * ============================================================================
 * CHAT & HISTORY MICROSERVICE (Port 5002)
 * ============================================================================
 * Responsibilities:
 * - Conversation lifecycle (create, retrieve user threads, rename title).
 * - Message & Polymorphic Artifact persistence.
 * - History API for retrieving messages per conversation.
 * ============================================================================
 */

app.use(requestIdMiddleware("chat"));
app.use(express.json());

// Health check endpoints (unauthenticated, no secrets or internal metadata exposed)
registerHealthEndpoints(app, { service: "chat", checkMongo: true, mongoose });

app.get("/", (req, res) => {
    res.json({ message: "hello from chat" });
});

// Protected Chat business routes (enforces gatewayAuth)
app.use("/", router);

// Start Chat Server & Connect to MongoDB
const server = app.listen(port, () => {
    console.log(`chat service started at ${port}`);
    validateGatewaySecretConfig("chat");
    connectDb();
});

registerGracefulShutdown({ name: "chat", server, mongoose });
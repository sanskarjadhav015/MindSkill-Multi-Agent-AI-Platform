import "../../shared/utils/loadEnv.js";
import express from "express";
import cookieParser from "cookie-parser";
import mongoose from "mongoose";
import connectDb from "./config/db.js";
import router from "./routes/auth.route.js";
import redis from "../../shared/redis/redis.js";
import { registerHealthEndpoints, registerGracefulShutdown } from "../../shared/utils/lifecycle.js";
import { requestIdMiddleware } from "../../shared/utils/requestId.js";

const port = process.env.PORT || 5001;
const app = express();

/**
 * ============================================================================
 * AUTHENTICATION & USER MANAGEMENT MICROSERVICE (Port 5001)
 * ============================================================================
 * Responsibilities:
 * - Firebase Google OAuth ID Token verification.
 * - MongoDB User CRUD (Users, Plans, Credits).
 * - Redis session creation & cookie issuance (7-day TTL).
 * - Centralized credit ledger and deduction endpoint.
 * ============================================================================
 */

app.use(requestIdMiddleware("auth"));
app.use(express.json());
app.use(cookieParser());
registerHealthEndpoints(app, { service: "auth", checkMongo: true, checkRedis: true, mongoose, redis });
app.use("/", router);

// Health check endpoint
app.get("/", (req, res) => {
    res.json({ message: "hello from auth" });
});

// Start Auth Server & Connect to MongoDB
const server = app.listen(port, () => {
    console.log(`auth service started at ${port}`);
    connectDb();
});

registerGracefulShutdown({ name: "auth", server, mongoose, redis });

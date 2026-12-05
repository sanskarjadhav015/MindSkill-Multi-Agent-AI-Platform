import mongoose from "mongoose";
import { connectMongoWithRetry } from "../../../shared/utils/connectMongo.js";

/**
 * ============================================================================
 * MONGODB CONNECTION HANDLER (Agent Service)
 * ============================================================================
 */
const connectDb = async (overrides = {}) => {
    return connectMongoWithRetry({
        serviceName: "Agent",
        mongooseInstance: mongoose,
        uri: process.env.MONGODB_URI,
        options: {
            serverSelectionTimeoutMS: 5000,
            socketTimeoutMS: 45000,
            maxPoolSize: 10
        },
        ...overrides
    });
};

export default connectDb;

import { GoogleGenerativeAIEmbeddings } from "@langchain/google-genai";
import dotenv from "dotenv";
import { instrumentEmbeddings } from "../../../shared/utils/aiObservability.js";

dotenv.config();

/**
 * ============================================================================
 * GOOGLE GENERATIVE AI VECTOR EMBEDDINGS
 * ============================================================================
 * Model: "gemini-embedding-001"
 * Used for transforming chunked PDF documents into dense vector embeddings.
 * ============================================================================
 */
export const embeddings = instrumentEmbeddings(
    new GoogleGenerativeAIEmbeddings({
        model: "gemini-embedding-001",   // ✅ confirmed working — 3072 dimensions
        apiKey: process.env.GOOGLE_API_KEY
    }),
    {
        defaultAgentName: "pdfRag",
        operation: "embedding",
        provider: "gemini",
        model: "gemini-embedding-001"
    }
);
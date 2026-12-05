import { extractDocumentPages, buildRagDocuments } from "../utils/documentExtractor.js";
import { vectorStore } from "../config/vectorDb.js";
import { getmodel } from "../config/llmModels.js";
import { checkAgentLimit } from "../config/agentLimit.js";
import { createPdfRagRunner } from "../utils/documentArtifactContext.js";

/**
 * ============================================================================
 * 6. PDF VECTOR RAG AGENT (LangChain + Qdrant + Gemini Embeddings)
 * ============================================================================
 * Responsibilities:
 * - Parses text from uploaded PDF attachments using pdf-parse/OCR extraction.
 * - Indexes chunks into ephemeral per-request Qdrant collections and performs
 *   context-aware similarity search grounded by Task 1 shared state.
 * - Enforces user/conversation document isolation and safe failure handling.
 * - Rate limit: 1 req/min | Credit Cost: 10 credits
 * ============================================================================
 */
const basePdfRagRunner = createPdfRagRunner({
    extractPagesFn: extractDocumentPages,
    buildDocsFn: buildRagDocuments,
    vectorStoreFn: vectorStore,
    getModelFn: getmodel,
    checkLimitFn: checkAgentLimit
});

export const pdfRag = async (state, deps = {}) => basePdfRagRunner(state, deps);

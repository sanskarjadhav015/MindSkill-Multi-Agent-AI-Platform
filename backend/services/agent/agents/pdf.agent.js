import { getmodel } from "../config/llmModels.js";
import { generatePdf } from "../utils/generatePdf.js";
import { uploadToS3 } from "../utils/uploadToS3.js";
import { getFromS3 } from "../utils/getFromS3.js";
import { getMemory } from "../config/memory.js";
import { getMessages } from "../utils/getMessages.js";
import { checkAgentLimit } from "../config/agentLimit.js";
import { createPdfAgentRunner } from "../utils/documentArtifactContext.js";

/**
 * ============================================================================
 * 5. PDF GENERATION AGENT (LLM + PDFKit + AWS S3)
 * ============================================================================
 * Responsibilities:
 * - Consumes Task 1 shared context and preserves prior PDF document outlines
 *   across conversational follow-ups & targeted edits.
 * - Compiles styled A4 PDF documents via PDFKit and uploads to AWS S3.
 * - Rate limit: 1 req/min | Credit Cost: 10 credits
 * ============================================================================
 */
export const createPdfAgent = (deps = {}) =>
    createPdfAgentRunner({
        getmodelFn: getmodel,
        getMemoryFn: getMemory,
        getMessagesFn: getMessages,
        checkAgentLimitFn: checkAgentLimit,
        generatePdfFn: generatePdf,
        uploadToS3Fn: uploadToS3,
        getFromS3Fn: getFromS3,
        ...deps
    });

export const pdfAgent = createPdfAgent();

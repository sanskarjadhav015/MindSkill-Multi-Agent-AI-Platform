import { getmodel } from "../config/llmModels.js";
import { checkAgentLimit } from "../config/agentLimit.js";
import { createImageAnalyzerRunner } from "../utils/mediaContext.js";

/**
 * ============================================================================
 * 4. IMAGE ANALYZER & OCR AGENT (Multimodal Vision + Context Awareness)
 * ============================================================================
 * Responsibilities:
 * - Ingests uploaded image files (.png, .jpg, .webp, .gif) safely.
 * - Uses Task 1 shared context + ordered image metadata to distinguish newly
 *   uploaded images from previously analyzed images and support follow-ups.
 * - Refuses to fabricate OCR/chart values when source image bytes are missing.
 * - Always cleans up temp files in `finally` to prevent disk exhaustion.
 * - Rate limit: 5 req/min | Credit Cost: 10 credits
 * ============================================================================
 */
export const createImageAnalyzer = (deps = {}) =>
    createImageAnalyzerRunner({
        getmodelFn: getmodel,
        checkAgentLimitFn: checkAgentLimit,
        ...deps
    });

export const imageAnalyzer = createImageAnalyzer();

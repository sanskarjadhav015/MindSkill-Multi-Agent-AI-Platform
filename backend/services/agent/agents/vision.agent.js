import { getmodel } from "../config/llmModels.js";
import { uploadToS3 } from "../utils/uploadToS3.js";
import { getFromS3 } from "../utils/getFromS3.js";
import { getMemory } from "../config/memory.js";
import { checkAgentLimit } from "../config/agentLimit.js";
import { createVisionAgentRunner } from "../utils/mediaContext.js";

/**
 * ============================================================================
 * 8. VISION / AI IMAGE GENERATION AGENT (LLM + Pollinations + AWS S3)
 * ============================================================================
 * Responsibilities:
 * - Uses Task 1 shared context + ordered image metadata to refine visual
 *   generation/style follow-ups without duplicating memory reads.
 * - Guards against inspecting/extracting unavailable historical images.
 * - Synthesizes images via Pollinations AI, uploads to S3, returns 24h URL.
 * - Rate limit: 5 req/min | Credit Cost: 10 credits
 * ============================================================================
 */
export const createVisionAgent = (deps = {}) =>
    createVisionAgentRunner({
        getmodelFn: getmodel,
        getMemoryFn: getMemory,
        checkAgentLimitFn: checkAgentLimit,
        uploadToS3Fn: uploadToS3,
        getFromS3Fn: getFromS3,
        ...deps
    });

export const visionAgent = createVisionAgent();

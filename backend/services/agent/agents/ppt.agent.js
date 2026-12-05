import { getmodel } from "../config/llmModels.js";
import { generatePpt } from "../utils/generatePpt.js";
import { getFromS3 } from "../utils/getFromS3.js";
import { uploadToS3 } from "../utils/uploadToS3.js";
import { getMemory } from "../config/memory.js";
import { getMessages } from "../utils/getMessages.js";
import { checkAgentLimit } from "../config/agentLimit.js";
import { createPptAgentRunner } from "../utils/documentArtifactContext.js";

/**
 * ============================================================================
 * 7. PRESENTATION (PPTX) GENERATION AGENT (LLM + PptxGenJS + AWS S3)
 * ============================================================================
 * Responsibilities:
 * - Consumes Task 1 shared context and preserves slide titles, order, and
 *   design metadata across incremental presentation follow-ups.
 * - Generates widescreen slides via PptxGenJS and uploads .pptx to AWS S3.
 * - Rate limit: 1 req/min | Credit Cost: 10 credits
 * ============================================================================
 */
export const createPptAgent = (deps = {}) =>
    createPptAgentRunner({
        getmodelFn: getmodel,
        getMemoryFn: getMemory,
        getMessagesFn: getMessages,
        checkAgentLimitFn: checkAgentLimit,
        generatePptFn: generatePpt,
        uploadToS3Fn: uploadToS3,
        getFromS3Fn: getFromS3,
        ...deps
    });

export const pptAgent = createPptAgent();

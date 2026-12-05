import { getmodel } from "../config/llmModels.js";
import { createRouterRunner } from "../utils/routerContext.js";

/**
 * ============================================================================
 * DYNAMIC HYBRID CONTEXT-AWARE ROUTING ENGINE (`router.js`)
 * ============================================================================
 * Routing Hierarchy:
 * 1. Attachment Interceptor (PDF -> pdfRag, Image -> imageAnalyzer)
 * 2. Explicit Client Selection Override
 * 3. Context-Safe Heuristic Fast-Path (defers pronouns & follow-ups to LLM)
 * 4. Context-Aware LLM Classification using Task 1 shared state
 * ============================================================================
 */
export const createRouter = (deps = {}) =>
    createRouterRunner({
        getmodelFn: getmodel,
        ...deps
    });

export const router = createRouter();

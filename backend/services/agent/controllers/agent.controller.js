import { graph } from "../graph/graph.js";
import { router } from "../graph/router.js";
import { addMessage, addMessages, loadConversationContext } from "../config/memory.js";
import { deductCredits } from "../utils/deductCredits.js";
import { createAgentController as createBaseAgentController } from "./agentControllerFactory.js";

/**
 * ============================================================================
 * AGENT EXECUTION CONTROLLER
 * ============================================================================
 * Endpoint: POST /chat (Protected via Gateway + gatewayAuth)
 * Delegates orchestration to `createAgentController` bound to the production
 * LangGraph executor, router, Redis/Mongo shared context loader, and billing.
 * ============================================================================
 */
export const createAgentController = (deps = {}) =>
    createBaseAgentController({
        routerFn: router,
        graphExecutor: graph,
        deductCreditsFn: deductCredits,
        loadContextFn: loadConversationContext,
        addMessageFn: addMessage,
        addMessagesFn: addMessages,
        ...deps
    });

export const agent = createAgentController();

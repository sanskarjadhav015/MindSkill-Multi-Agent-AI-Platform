import { StateGraph } from "@langchain/langgraph";
import { agentState } from "./state.js";
import { router } from "./router.js";
import { chatAgent } from "../agents/chat.agent.js";
import { searchAgent } from "../agents/search.agent.js";
import { codingAgent } from "../agents/coding.agent.js";
import { pdfAgent } from "../agents/pdf.agent.js";
import { pptAgent } from "../agents/ppt.agent.js";
import { visionAgent } from "../agents/vision.agent.js";
import { pdfRag } from "../agents/pdfRag.agent.js";
import { imageAnalyzer } from "../agents/imageAnalyzer.agent.js";
import { shouldShortCircuitSearchResult } from "../utils/chatContext.js";

/**
 * ============================================================================
 * LANGGRAPH WORKFLOW DEFINITION (`graph.js`)
 * ============================================================================
 * Graph Topology:
 * - __start__ -> router
 * - router -> (conditional edge based on state.agent):
 *   - chat -> __end__
 *   - search -> (clarification/error ? __end__ : chat -> __end__)
 *   - coding -> __end__
 *   - pdf -> __end__
 *   - ppt -> __end__
 *   - vision -> __end__
 *   - pdfRag -> __end__
 *   - imageAnalyzer -> __end__
 * ============================================================================
 */

export const createAgentGraph = (nodes = {}) => {
    const workflow = new StateGraph(agentState);

    // Register agent nodes
    workflow.addNode("router", nodes.router || router);
    workflow.addNode("chat", nodes.chat || chatAgent);
    workflow.addNode("search", nodes.search || searchAgent);
    workflow.addNode("coding", nodes.coding || codingAgent);
    workflow.addNode("pdf", nodes.pdf || pdfAgent);
    workflow.addNode("ppt", nodes.ppt || pptAgent);
    workflow.addNode("vision", nodes.vision || visionAgent);
    workflow.addNode("pdfRag", nodes.pdfRag || pdfRag);
    workflow.addNode("imageAnalyzer", nodes.imageAnalyzer || imageAnalyzer);

    // Start edge: Ingress to Router
    workflow.addEdge("__start__", "router");

    // Dynamic conditional branching from Router to target agent
    workflow.addConditionalEdges("router", (state) => {
        switch (state.agent) {
            case "chat":
                return "chat";
            case "search":
                return "search";
            case "coding":
                return "coding";
            case "pdf":
                return "pdf";
            case "ppt":
                return "ppt";
            case "vision":
                return "vision";
            case "pdfRag":
                return "pdfRag";
            case "imageAnalyzer":
                return "imageAnalyzer";
            default:
                return "chat";
        }
    }, {
        chat: "chat",
        search: "search",
        coding: "coding",
        pdf: "pdf",
        ppt: "ppt",
        vision: "vision",
        pdfRag: "pdfRag",
        imageAnalyzer: "imageAnalyzer"
    });

    // Pipelined edge: Short-circuit clarification or provider failure from Search;
    // otherwise forward verified search results directly to Chat Agent for synthesis.
    workflow.addConditionalEdges(
        "search",
        (state) => (shouldShortCircuitSearchResult(state) ? "__end__" : "chat"),
        {
            chat: "chat",
            __end__: "__end__"
        }
    );

    // Terminal execution edges
    workflow.addEdge("chat", "__end__");
    workflow.addEdge("coding", "__end__");
    workflow.addEdge("pdf", "__end__");
    workflow.addEdge("ppt", "__end__");
    workflow.addEdge("vision", "__end__");
    workflow.addEdge("pdfRag", "__end__");
    workflow.addEdge("imageAnalyzer", "__end__");

    return workflow.compile();
};

// Compile state machine executable
export const graph = createAgentGraph();
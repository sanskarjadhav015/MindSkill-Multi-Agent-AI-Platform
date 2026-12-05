import { TavilySearch } from "@langchain/tavily";
import { instrumentExternalTool } from "../../../shared/utils/aiObservability.js";

/**
 * ============================================================================
 * TAVILY AI WEB SEARCH TOOL
 * ============================================================================
 * Configured for real-time web research queries, fetching top 5 search snippets
 * and curated web images.
 * ============================================================================
 */
export const searchTool = instrumentExternalTool(
    new TavilySearch({
        maxResults: 5,
        topic: "general",
        includeImages: true
    }),
    {
        defaultAgentName: "search",
        operation: "external_api.search",
        defaultStage: "search.tavily",
        provider: "tavily",
        model: "tavily-search"
    }
);
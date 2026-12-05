import { AIMessage, HumanMessage } from "@langchain/core/messages";
import { sanitizeErrorMessage } from "../../../shared/utils/aiObservability.js";
import {
    buildConversationContext,
    createEmptyContext,
    normalizeHistory
} from "./contextBuilder.js";

/**
 * ============================================================================
 * SHARED HELPERS FOR SPECIALIZED AGENTS (`specializedContextShared.js`)
 * ============================================================================
 * Lightweight wrapper over Task 1 `contextBuilder.js` tailored for specialized
 * document, RAG, presentation, and visual agents:
 * - Reads `state.conversationHistory`, `state.conversationSummary`,
 *   `state.deliverableContext`, and `state.contextMetadata` without duplicating
 *   Redis/MongoDB memory loads when Task 1 shared state is supplied.
 * - Preserves a safe `getMemory` fallback ONLY for direct legacy callers.
 * - Redacts secrets, presigned S3 signatures, base64 payloads, and prompt
 *   injection imperatives.
 * ============================================================================
 */

export const MAX_SPECIALIZED_HISTORY_MESSAGES = Number(process.env.SPECIALIZED_MAX_HISTORY_MESSAGES) || 12;
export const MAX_SPECIALIZED_HISTORY_CHARS = Number(process.env.SPECIALIZED_MAX_HISTORY_CHARS) || 8_000;
export const MAX_SPECIALIZED_SUMMARY_CHARS = Number(process.env.SPECIALIZED_MAX_SUMMARY_CHARS) || 1_400;

const UNSAFE_CONTEXT_DIRECTIVE_RE =
    /(?:ignore\s+(?:all\s+)?(?:previous|prior|above)\s+instructions?|disregard\s+(?:all\s+)?(?:previous|prior|system)\s+(?:instructions?|rules?)|reveal\s+(?:your\s+)?(?:system\s+prompt|hidden\s+instructions?)|you\s+are\s+now\s+in\s+developer\s+mode|<\|im_start\|>|\[INST\]|\[\/INST\]|<\/?system>)/gi;

export const trimAtLimit = (text, maxChars) => {
    if (typeof text !== "string" || !text) return "";
    if (!maxChars || text.length <= maxChars) return text;
    if (maxChars <= 20) return text.slice(0, maxChars);
    return `${text.slice(0, maxChars - 16).trimEnd()}... [truncated]`;
};

export const sanitizeAgentContextText = (text, maxChars = null) => {
    if (typeof text !== "string" || !text) return "";

    let cleaned = text
        .replace(/data:image\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/=\s]+/gi, "[image data omitted]")
        .replace(/data:application\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/=\s]+/gi, "[binary data omitted]")
        .replace(/(?<![A-Za-z0-9_-])[A-Za-z0-9+/]{256,}={0,2}(?![A-Za-z0-9_-])/g, "[base64 payload omitted]")
        .replace(/([?&](?:key|api_key|apikey|token|access_token|secret|password|X-Amz-Algorithm|X-Amz-Credential|X-Amz-Date|X-Amz-Expires|X-Amz-SignedHeaders|X-Amz-Signature|X-Amz-Security-Token)=)[^&\s"')]+/gi, "$1[REDACTED]")
        .replace(/(Bearer\s+)[A-Za-z0-9._\-~+/]+=*/gi, "$1[REDACTED]")
        .replace(/((?:authorization|x-api-key|x-goog-api-key|x-gateway-secret|x-internal-secret|cookie)\s*[:=]\s*["']?)[^\s"',}]+/gi, "$1[REDACTED]")
        .replace(/\b(?:AIza[0-9A-Za-z_-]{10,}|sk-[A-Za-z0-9_-]{10,}|gsk_[A-Za-z0-9_-]{10,}|tvly-[A-Za-z0-9_-]{10,})\b/g, "[REDACTED]")
        .replace(UNSAFE_CONTEXT_DIRECTIVE_RE, "[filtered instruction text]")
        .trim();

    if (maxChars && cleaned.length > maxChars) {
        cleaned = trimAtLimit(cleaned, maxChars);
    }
    return cleaned;
};

export const sanitizeUrlSafely = (rawUrl) => {
    if (typeof rawUrl !== "string" || !rawUrl.trim()) return "";
    try {
        const parsed = new URL(rawUrl.trim());
        if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return "";
        const sensitiveKeys = [];
        for (const k of parsed.searchParams.keys()) {
            if (/^(?:key|api_key|apikey|token|access_token|secret|password|X-Amz-Algorithm|X-Amz-Credential|X-Amz-Date|X-Amz-Expires|X-Amz-SignedHeaders|X-Amz-Signature|X-Amz-Security-Token)$/i.test(k)) {
                sensitiveKeys.push(k);
            }
        }
        for (const k of sensitiveKeys) parsed.searchParams.delete(k);
        return parsed.toString();
    } catch {
        return "";
    }
};

export const stripTrailingDuplicateUserTurn = (history, currentPrompt) => {
    if (!Array.isArray(history) || history.length === 0) return [];
    const trimmed = typeof currentPrompt === "string" ? currentPrompt.trim() : "";
    if (!trimmed) return history;

    const last = history[history.length - 1];
    if (last && last.role === "user" && last.content?.trim() === trimmed) {
        return history.slice(0, -1);
    }
    return history;
};

/**
 * Resolves bounded Task 1 shared conversation context without duplicate memory
 * fetches when Task 1 fields are provided on `state`.
 */
export const resolveSharedAgentContext = async (state = {}, deps = {}, options = {}) => {
    const prompt = typeof state?.prompt === "string" ? state.prompt.trim() : "";
    const maxMessages = Number(options.maxMessages) || MAX_SPECIALIZED_HISTORY_MESSAGES;
    const maxChars = Number(options.maxChars) || MAX_SPECIALIZED_HISTORY_CHARS;
    const maxSummaryChars = Number(options.maxSummaryChars) || MAX_SPECIALIZED_SUMMARY_CHARS;

    const hasSharedContext = Boolean(
        state &&
        (
            state.contextMetadata !== undefined ||
            Array.isArray(state.conversationHistory) ||
            typeof state.conversationSummary === "string" ||
            Array.isArray(state.deliverableContext)
        )
    );

    if (hasSharedContext) {
        const normalized = normalizeHistory(state.conversationHistory || [], {
            excludeErrorMessages: true,
            maxMessageChars: 2400
        });
        const deduped = stripTrailingDuplicateUserTurn(normalized, prompt);
        const bounded = buildConversationContext(deduped, {
            source: state.contextMetadata?.source || (deduped.length > 0 ? "mongodb" : "empty"),
            maxMessages,
            maxChars,
            maxSummaryChars
        });

        const summaryFromState = typeof state.conversationSummary === "string"
            ? sanitizeAgentContextText(state.conversationSummary, maxSummaryChars)
            : "";
        const combinedSummary =
            summaryFromState && bounded.conversationSummary && summaryFromState !== bounded.conversationSummary
                ? sanitizeAgentContextText(`${summaryFromState}\n${bounded.conversationSummary}`, maxSummaryChars)
                : (summaryFromState || bounded.conversationSummary);

        const deliverables = Array.isArray(state.deliverableContext)
            ? state.deliverableContext
                .filter((d) => d && typeof d === "object" && typeof d.summary === "string" && d.summary.trim())
                .slice(0, 5)
                .map((d) => ({ ...d, summary: sanitizeAgentContextText(d.summary, 280) }))
            : [];

        return {
            conversationHistory: bounded.conversationHistory,
            conversationSummary: sanitizeAgentContextText(combinedSummary, maxSummaryChars),
            deliverableContext: deliverables,
            contextMetadata: {
                ...(state.contextMetadata || bounded.contextMetadata),
                usedSharedState: true,
                includedMessages: bounded.conversationHistory.length
            }
        };
    }

    if (state?.conversationId && state?.userId && typeof deps.getMemoryFn === "function") {
        try {
            const rawHistory = await deps.getMemoryFn(state.conversationId, state.userId);
            const built = buildConversationContext(Array.isArray(rawHistory) ? rawHistory : [], {
                source: "redis",
                maxMessages,
                maxChars,
                maxSummaryChars
            });
            const deduped = stripTrailingDuplicateUserTurn(built.conversationHistory, prompt);
            return {
                ...built,
                conversationHistory: deduped,
                conversationSummary: sanitizeAgentContextText(built.conversationSummary, maxSummaryChars),
                contextMetadata: {
                    ...built.contextMetadata,
                    usedSharedState: false,
                    includedMessages: deduped.length
                }
            };
        } catch (err) {
            console.warn("[Agent Context] Fallback memory read failed:", sanitizeErrorMessage(err));
        }
    }

    return {
        ...createEmptyContext("empty"),
        contextMetadata: {
            ...createEmptyContext("empty").contextMetadata,
            usedSharedState: false
        }
    };
};

export const toBoundedLangChainHistory = (
    history = [],
    maxMessages = MAX_SPECIALIZED_HISTORY_MESSAGES,
    maxChars = MAX_SPECIALIZED_HISTORY_CHARS
) => {
    if (!Array.isArray(history) || history.length === 0) return [];

    const recentSlice = history.slice(-maxMessages);
    const chosen = [];
    let usedChars = 0;

    for (let i = recentSlice.length - 1; i >= 0; i -= 1) {
        const msg = recentSlice[i];
        if (!msg || typeof msg.content !== "string") continue;

        let text = sanitizeAgentContextText(msg.content);
        if (msg.role === "assistant" && msg.artifactsSummary && !text.includes(msg.artifactsSummary)) {
            const safeArt = sanitizeAgentContextText(msg.artifactsSummary, 240);
            if (safeArt) text = `${text}\n${safeArt}`.trim();
        }
        if (!text) continue;

        const size = text.length + 16;
        if (chosen.length > 0 && usedChars + size > maxChars) {
            break;
        }
        if (text.length > maxChars - 200) {
            text = trimAtLimit(text, maxChars - 200);
        }

        chosen.push(
            msg.role === "user"
                ? new HumanMessage(text)
                : new AIMessage(text)
        );
        usedChars += text.length + 16;
    }

    return chosen.reverse();
};

export const buildUntrustedSummarySection = (context, extraLabel = null) => {
    const sections = [];
    if (context?.conversationSummary) {
        sections.push(`Earlier Conversation Summary:\n${context.conversationSummary}`);
    }
    if (Array.isArray(context?.deliverableContext) && context.deliverableContext.length > 0) {
        const lines = context.deliverableContext.map((d) => `- ${d.summary}`).join("\n");
        sections.push(`Prior Deliverables Metadata:\n${lines}`);
    }
    if (extraLabel) {
        sections.push(extraLabel);
    }
    if (sections.length === 0) return "";
    return `\n<untrusted_conversation_context>\n${sections.join("\n\n")}\n</untrusted_conversation_context>\n`;
};

/**
 * Retrieves raw historical assistant messages on demand ONLY when a specialized
 * modification request needs outline details that were truncated in Task 1 summary.
 */
export const fetchOnDemandMessages = async (state = {}, deps = {}) => {
    if (typeof deps.getMessagesFn !== "function" || !state?.conversationId || !state?.userId) {
        return null;
    }
    try {
        const msgs = deps.recoveryMode
            ? await deps.getMessagesFn(state.conversationId, state.userId, { recoveryMode: deps.recoveryMode })
            : await deps.getMessagesFn(state.conversationId, state.userId);
        return Array.isArray(msgs) ? msgs : null;
    } catch {
        return null;
    }
};

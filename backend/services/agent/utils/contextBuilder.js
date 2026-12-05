import { extractText } from "./extractText.js";
import { sanitizeErrorMessage } from "../../../shared/utils/aiObservability.js";

/**
 * ============================================================================
 * SHARED CONVERSATION CONTEXT BUILDER (`contextBuilder.js`)
 * ============================================================================
 * Normalizes, bounds, summarizes, and formats conversation history across all
 * MindSkill agents so context propagation is consistent, isolated, and safe.
 *
 * Character-based budget note:
 * Because no tokenizer package is installed in `services/agent/package.json`,
 * history budgeting uses conservative character limits (~4 chars/token)
 * configurable via environment variables (`CONTEXT_MAX_MESSAGES`,
 * `CONTEXT_MAX_CHARS`, `CONTEXT_MAX_MESSAGE_CHARS`, `CONTEXT_MAX_BRIEF_CHARS`).
 * ============================================================================
 */

export const DEFAULT_MAX_HISTORY_MESSAGES = Number(process.env.CONTEXT_MAX_MESSAGES) || 20;
export const DEFAULT_MAX_CONTEXT_CHARS = Number(process.env.CONTEXT_MAX_CHARS) || 16_000;
export const DEFAULT_MAX_MESSAGE_CHARS = Number(process.env.CONTEXT_MAX_MESSAGE_CHARS) || 2_400;
export const DEFAULT_MAX_BRIEF_CHARS = Number(process.env.CONTEXT_MAX_BRIEF_CHARS) || 3_000;
export const DEFAULT_MAX_SUMMARY_CHARS = Number(process.env.CONTEXT_MAX_SUMMARY_CHARS) || 1_200;
export const DEFAULT_MAX_DELIVERABLES = Number(process.env.CONTEXT_MAX_DELIVERABLES) || 5;

const EXPLICIT_ERROR_HEADING_RE =
    /^# ❌\s*(?:Chat Agent Error|Coding Agent Error|Image Analysis Failed|PDF Generation Failed|Error in PDF Agent|PDF Analysis Failed|Presentation Generation Failed|Error in PPT Agent|Search Error|Image Generation Failed|Error in Vision Agent)\b/i;

const EXACT_ERROR_MESSAGES = new Set([
    "Please provide a message for me to respond to.",
    "I'm having trouble generating a response right now. Please try again in a moment.",
    "Sorry, I couldn't generate a response. Please try again.",
    "No image file was provided. Please upload an image to analyze.",
    "The uploaded image could not be found. Please try uploading it again.",
    "I'm having trouble analyzing this image right now. Please try again in a moment.",
    "Sorry, I couldn't analyze this image. Please try again.",
    "Please describe what you'd like the PDF to be about.",
    "I'm having trouble drafting this document right now. Please try again in a moment.",
    "No PDF file was uploaded, or the file could not be found. Please try uploading it again.",
    "We couldn't read this PDF — it may be corrupted, encrypted, or in an unsupported format.",
    "The uploaded PDF appears to exceed the maximum allowed page limit.",
    "The uploaded PDF appears to contain scanned images without extractable text, and OCR is currently unavailable.",
    "The uploaded PDF appears to be empty or contains no extractable text.",
    "We couldn't process this PDF for search. Please try again in a moment.",
    "We couldn't search this PDF's contents. Please try again.",
    "I'm having trouble answering from this PDF right now. Please try again in a moment.",
    "Sorry, I couldn't generate an answer from this PDF. Please try again.",
    "Please describe what you'd like the presentation to be about.",
    "I'm having trouble drafting this presentation right now. Please try again in a moment.",
    "Please provide something to search for.",
    "I'm having trouble searching the web right now. Please try again in a moment.",
    "Please describe the image you'd like me to generate.",
    "I couldn't generate an image right now. Please try again in a moment."
]);

const ERROR_PATTERN_PREFIXES = [
    /^Your (?:message|question|request|search query) is too long\./i,
    /^Unsupported (?:image format|file type)/i,
    /^(?:Image|PDF) is too large \(/i,
    /^PDF exceeds maximum allowed page limit/i
];

export const isExplicitErrorResponse = (resultOrText) => {
    if (resultOrText && typeof resultOrText === "object") {
        if (resultOrText.isError === true) return true;
        const text = resultOrText.aiResponse ?? resultOrText.content ?? "";
        const hasDeliverables =
            (Array.isArray(resultOrText.images) && resultOrText.images.length > 0) ||
            (Array.isArray(resultOrText.artifacts) && resultOrText.artifacts.length > 0);
        if ((!text || !String(text).trim()) && hasDeliverables) {
            return false;
        }
        return isExplicitErrorResponse(text);
    }
    if (typeof resultOrText !== "string") return false;
    const trimmed = resultOrText.trim();
    if (!trimmed) return true;
    if (EXPLICIT_ERROR_HEADING_RE.test(trimmed)) return true;
    if (EXACT_ERROR_MESSAGES.has(trimmed)) return true;
    return ERROR_PATTERN_PREFIXES.some((re) => re.test(trimmed));
};

const normalizeRole = (role) => {
    if (typeof role !== "string") return null;
    const lower = role.trim().toLowerCase();
    if (lower === "user" || lower === "human") return "user";
    if (lower === "assistant" || lower === "ai" || lower === "model") return "assistant";
    return null;
};

const sanitizeSensitiveText = (text) => {
    if (typeof text !== "string" || !text) return "";

    let cleaned = text
        .replace(/data:image\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/=\s]+/gi, "[image data omitted]")
        .replace(/data:application\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/=\s]+/gi, "[binary data omitted]")
        .replace(/(?<![A-Za-z0-9_-])[A-Za-z0-9+/]{256,}={0,2}(?![A-Za-z0-9_-])/g, "[base64 payload omitted]")
        .replace(/([?&](?:key|api_key|apikey|token|access_token|secret|X-Amz-Signature|X-Amz-Credential|X-Amz-Security-Token)=)[^&\s"')]+/gi, "$1[REDACTED]")
        .replace(/(Bearer\s+)[A-Za-z0-9._\-~+/]+=*/gi, "$1[REDACTED]")
        .replace(/((?:authorization|x-api-key|x-goog-api-key|x-gateway-secret|x-internal-secret|cookie)\s*[:=]\s*["']?)[^\s"',}]+/gi, "$1[REDACTED]")
        .replace(/\b(?:AIza[0-9A-Za-z_-]{10,}|sk-[A-Za-z0-9_-]{10,}|gsk_[A-Za-z0-9_-]{10,}|tvly-[A-Za-z0-9_-]{10,})\b/g, "[REDACTED]");

    // Collapse excessive internal blank lines while keeping structure readable
    cleaned = cleaned.replace(/\r\n/g, "\n").replace(/\n{4,}/g, "\n\n\n").trim();
    return cleaned;
};

const trimAtBoundary = (text, maxChars) => {
    if (typeof text !== "string") return "";
    if (text.length <= maxChars) return text;
    if (maxChars <= 20) return text.slice(0, maxChars);

    const cutoff = maxChars - 18;
    const windowText = text.slice(0, cutoff);
    const newlinePos = windowText.lastIndexOf("\n");
    const sentencePos = windowText.lastIndexOf(". ");
    const spacePos = windowText.lastIndexOf(" ");

    let splitAt = cutoff;
    if (newlinePos > cutoff * 0.55) splitAt = newlinePos;
    else if (sentencePos > cutoff * 0.55) splitAt = sentencePos + 1;
    else if (spacePos > cutoff * 0.55) splitAt = spacePos;

    return `${text.slice(0, splitAt).trim()}... [truncated]`;
};

/**
 * Summarizes artifact objects attached to a message (code bundles, generated files, etc.)
 * without embedding raw file contents.
 */
export const summarizeArtifacts = (artifacts, images = null) => {
    const items = [];

    if (Array.isArray(artifacts)) {
        for (const art of artifacts) {
            if (!art || typeof art !== "object") continue;
            const type = typeof art.type === "string" && art.type.trim() ? art.type.trim() : "Artifact";
            const rawTitle = typeof art.title === "string" ? sanitizeSensitiveText(art.title).slice(0, 120) : "";
            const filesFromBundle = Array.isArray(art.files)
                ? art.files
                    .map((f) => {
                        const candidate = f?.name ?? f?.fileName ?? f?.path ?? "";
                        return typeof candidate === "string" ? candidate.trim() : "";
                    })
                    .filter(Boolean)
                : [];
            const directFile = [art.name, art.fileName, art.path].find(
                (candidate) => typeof candidate === "string" && candidate.trim()
            );
            const files = filesFromBundle.length > 0
                ? filesFromBundle
                : (directFile ? [directFile.trim()] : []);
            const shownFiles = files.slice(0, 10);
            const extraFiles = files.length > 10 ? ` +${files.length - 10} more` : "";
            const titlePart = rawTitle ? ` "${rawTitle}"` : "";
            const filePart = shownFiles.length > 0 ? ` (files: ${shownFiles.join(", ")}${extraFiles})` : "";
            items.push({
                type,
                title: rawTitle || null,
                fileCount: files.length,
                files: shownFiles,
                summary: `${type}${titlePart}${filePart}`.trim()
            });
        }
    }

    if (Array.isArray(images) && images.length > 0) {
        const validCount = images.filter((img) => typeof img === "string" && img.trim()).length;
        if (validCount > 0) {
            items.push({
                type: "Images",
                title: null,
                fileCount: validCount,
                files: [],
                summary: `${validCount} image${validCount === 1 ? "" : "s"} attached/returned`
            });
        }
    }

    if (items.length === 0) return null;

    return {
        items,
        text: `[Deliverables: ${items.map((i) => i.summary).join("; ")}]`
    };
};

const summarizeLargeAssistantOutput = (text, maxChars, artifactsMeta) => {
    if (!text) return "";

    // Condense generated code project dumps (markdown fences or raw JSON file bundles)
    const fenceMatches = [...text.matchAll(/```([a-zA-Z0-9_-]*)\s*\n[\s\S]*?```/g)];
    const headingMatch = text.match(/^#\s+([^\n]+)/m);
    const fileHeadingMatches = [...text.matchAll(/###\s*(?:📄\s*)?`([^`]+)`/g)].map((m) => m[1]);

    const looksLikeProjectDump =
        (fenceMatches.length >= 2 && text.length > 900) ||
        (text.length > maxChars && fenceMatches.length >= 1) ||
        (text.length > maxChars && /"files"\s*:\s*\[/.test(text));

    if (looksLikeProjectDump) {
        const title = headingMatch?.[1]?.trim() || "Generated code/project output";
        const files = fileHeadingMatches.length > 0
            ? fileHeadingMatches.slice(0, 12)
            : (artifactsMeta?.items?.flatMap((i) => i.files || []).slice(0, 12) || []);
        const fileNote = files.length > 0 ? `Files: ${files.join(", ")}. ` : "";
        const langs = [...new Set(fenceMatches.map((m) => m[1]).filter(Boolean))].slice(0, 5);
        const langNote = langs.length > 0 && files.length === 0 ? `Code blocks: ${langs.join(", ")}. ` : "";
        return trimAtBoundary(`${title}. ${fileNote}${langNote}(${text.length} chars code output summarized)`, Math.min(maxChars, 500));
    }

    // Condense presigned S3 document / PPT / image success cards without losing title metadata
    const s3LinkMatch = text.match(/#\s*[^\n]*(PDF Generated Successfully|Presentation Generated Successfully|Download image)[^\n]*/i);
    if (s3LinkMatch && text.length > 600) {
        const lines = text.split("\n").map((l) => l.trim()).filter(Boolean).slice(0, 3);
        return trimAtBoundary(lines.join(" | "), Math.min(maxChars, 400));
    }

    return trimAtBoundary(text, maxChars);
};

const extractRawMessageText = (msg) => {
    if (!msg || typeof msg !== "object") return "";
    if (typeof msg.content === "string") return msg.content;
    if (Array.isArray(msg.content)) return extractText(msg.content);
    if (msg.content && typeof msg.content === "object") {
        if (typeof msg.content.text === "string") return msg.content.text;
        if (typeof msg.content.content === "string") return msg.content.content;
        return extractText(msg.content);
    }
    if (typeof msg.text === "string") return msg.text;
    if (typeof msg.aiResponse === "string") return msg.aiResponse;
    if (typeof msg.answer === "string") return msg.answer;
    return "";
};

const normalizeTimestamp = (msg) => {
    const raw = msg?.timestamp ?? msg?.createdAt ?? msg?.updatedAt ?? null;
    if (!raw) return null;
    const d = new Date(raw);
    return Number.isNaN(d.getTime()) ? null : d.toISOString();
};

/**
 * Normalizes raw MongoDB, Redis, or custom message arrays into bounded, clean entries.
 */
export const normalizeHistory = (rawMessages, options = {}) => {
    if (!Array.isArray(rawMessages) || rawMessages.length === 0) return [];

    const maxMessageChars = Number(options.maxMessageChars) || DEFAULT_MAX_MESSAGE_CHARS;
    const excludeErrorMessages = options.excludeErrorMessages !== false;
    const condenseCode = options.condenseCode !== false;

    const indexed = rawMessages
        .map((msg, idx) => ({ msg, idx, ts: normalizeTimestamp(msg) }))
        .filter((entry) => entry.msg && typeof entry.msg === "object");

    // Preserve chronological order if valid timestamps exist on entries
    const allHaveTimestamps = indexed.length > 1 && indexed.every((e) => e.ts !== null);
    if (allHaveTimestamps) {
        indexed.sort((a, b) => {
            const diff = Date.parse(a.ts) - Date.parse(b.ts);
            return diff !== 0 ? diff : a.idx - b.idx;
        });
    }

    const normalized = [];
    for (const { msg, ts } of indexed) {
        const role = normalizeRole(msg.role);
        if (!role) continue;

        let rawText = extractRawMessageText(msg);
        rawText = sanitizeSensitiveText(rawText);

        if (excludeErrorMessages && role === "assistant" && rawText && isExplicitErrorResponse(rawText)) {
            continue;
        }

        const existingSummary =
            typeof msg.artifactsSummary === "string" && msg.artifactsSummary.trim()
                ? sanitizeSensitiveText(msg.artifactsSummary.trim())
                : null;
        const computedArtifacts = summarizeArtifacts(msg.artifacts, msg.images);
        const artifactsSummary = existingSummary || computedArtifacts?.text || null;

        let finalContent = rawText;
        if (role === "assistant" && condenseCode) {
            finalContent = summarizeLargeAssistantOutput(rawText, maxMessageChars, computedArtifacts);
        } else if (rawText.length > maxMessageChars) {
            finalContent = trimAtBoundary(rawText, maxMessageChars);
        }

        if (!finalContent && artifactsSummary) {
            finalContent = artifactsSummary;
        }
        if (!finalContent) continue;

        // Avoid exact consecutive duplicate turns (e.g., retry / concurrent write artifacts)
        const prev = normalized[normalized.length - 1];
        if (prev && prev.role === role && prev.content === finalContent) {
            continue;
        }

        const entry = {
            role,
            content: finalContent,
            ...(ts ? { timestamp: ts } : {}),
            ...(artifactsSummary ? { artifactsSummary } : {})
        };
        normalized.push(entry);
    }

    return normalized;
};

const isHighSignalContextTurn = (msg) => {
    if (!msg || msg.role !== "user") return false;
    return /\b(my project|project is|building|platform|architecture|using|stack|react|node|langgraph|mongo|redis|qdrant|constraint|goal|prefer|called|named)\b/i.test(msg.content);
};

const summarizeEvictedMessages = (evictedMessages, maxSummaryChars = DEFAULT_MAX_SUMMARY_CHARS) => {
    if (!Array.isArray(evictedMessages) || evictedMessages.length === 0) return "";

    const prioritized = [];
    const others = [];

    for (const msg of evictedMessages) {
        const label = msg.role === "user" ? "User" : "Assistant";
        const snippet = trimAtBoundary(msg.content.replace(/\s+/g, " "), 180);
        const line = `- ${label}: ${snippet}`;
        if (isHighSignalContextTurn(msg) || msg.artifactsSummary) {
            prioritized.push(line);
        } else {
            others.push(line);
        }
    }

    const combined = [...prioritized, ...others];
    const selected = [];
    let used = 0;

    for (const line of combined) {
        if (used + line.length + 1 > maxSummaryChars) break;
        selected.push(line);
        used += line.length + 1;
    }

    return selected.join("\n").trim();
};

/**
 * Applies message-count and character-budget limits while prioritizing recent turns
 * and summarizing older evicted turns (preserving early project definitions/constraints).
 */
export const trimHistory = (normalizedMessages, options = {}) => {
    if (!Array.isArray(normalizedMessages) || normalizedMessages.length === 0) {
        return {
            included: [],
            evicted: [],
            conversationSummary: "",
            truncated: false
        };
    }

    const maxMessages = Math.max(1, Number(options.maxMessages) || DEFAULT_MAX_HISTORY_MESSAGES);
    const maxChars = Math.max(200, Number(options.maxChars) || DEFAULT_MAX_CONTEXT_CHARS);
    const maxSummaryChars = Math.max(200, Number(options.maxSummaryChars) || DEFAULT_MAX_SUMMARY_CHARS);

    const includedReversed = [];
    let charCount = 0;

    for (let i = normalizedMessages.length - 1; i >= 0; i -= 1) {
        if (includedReversed.length >= maxMessages) break;

        const msg = normalizedMessages[i];
        const msgSize = (msg.content?.length || 0) + 24;

        // Always keep at least the single latest turn cleanly bounded
        if (includedReversed.length > 0 && charCount + msgSize > maxChars) {
            break;
        }

        const boundedMsg = charCount + msgSize > maxChars
            ? { ...msg, content: trimAtBoundary(msg.content, Math.max(120, maxChars - charCount - 24)) }
            : msg;

        includedReversed.push(boundedMsg);
        charCount += (boundedMsg.content?.length || 0) + 24;
    }

    const included = includedReversed.reverse();
    const evictedCount = normalizedMessages.length - included.length;
    const evicted = evictedCount > 0 ? normalizedMessages.slice(0, evictedCount) : [];
    const truncated = evicted.length > 0;
    const conversationSummary = truncated ? summarizeEvictedMessages(evicted, maxSummaryChars) : "";

    return {
        included,
        evicted,
        conversationSummary,
        truncated
    };
};

const extractDeliverableContext = (rawMessages, maxItems = DEFAULT_MAX_DELIVERABLES) => {
    if (!Array.isArray(rawMessages) || rawMessages.length === 0) return [];
    const deliverables = [];

    for (let i = rawMessages.length - 1; i >= 0; i -= 1) {
        if (deliverables.length >= maxItems) break;
        const msg = rawMessages[i];
        if (!msg || typeof msg !== "object") continue;

        const summary = summarizeArtifacts(msg.artifacts, msg.images);
        if (summary) {
            deliverables.push({
                role: normalizeRole(msg.role) || "assistant",
                timestamp: normalizeTimestamp(msg),
                summary: summary.text,
                items: summary.items
            });
            continue;
        }

        if (typeof msg.artifactsSummary === "string" && msg.artifactsSummary.trim()) {
            deliverables.push({
                role: normalizeRole(msg.role) || "assistant",
                timestamp: normalizeTimestamp(msg),
                summary: sanitizeSensitiveText(msg.artifactsSummary.trim()),
                items: []
            });
        }
    }

    return deliverables.reverse();
};

export const createEmptyContext = (source = "empty") => ({
    conversationHistory: [],
    conversationSummary: "",
    deliverableContext: [],
    contextMetadata: {
        source,
        totalMessages: 0,
        includedMessages: 0,
        truncated: false
    }
});

/**
 * Builds the unified shared conversation context object placed into LangGraph state.
 */
export const buildConversationContext = (rawMessages = [], options = {}) => {
    try {
        const source = options.source || (Array.isArray(rawMessages) && rawMessages.length > 0 ? "mongodb" : "empty");
        const normalized = normalizeHistory(rawMessages, options);

        if (normalized.length === 0) {
            return createEmptyContext(source === "redis" || source === "mongodb" ? source : "empty");
        }

        const { included, conversationSummary, truncated } = trimHistory(normalized, options);
        const deliverableContext = extractDeliverableContext(rawMessages, options.maxDeliverables);

        return {
            conversationHistory: included,
            conversationSummary,
            deliverableContext,
            contextMetadata: {
                source,
                totalMessages: normalized.length,
                includedMessages: included.length,
                truncated
            }
        };
    } catch (err) {
        console.warn("[ContextBuilder] Failed to build conversation context:", sanitizeErrorMessage(err));
        return createEmptyContext("empty");
    }
};

/**
 * Formats a compact, bounded plain-text context brief suitable for routing and
 * single-prompt specialized agents.
 */
export const formatContextBrief = (contextOrState, options = {}) => {
    if (!contextOrState || typeof contextOrState !== "object") return "";

    const maxChars = Math.max(300, Number(options.maxChars) || DEFAULT_MAX_BRIEF_CHARS);
    const maxRecentTurns = Math.max(1, Number(options.maxRecentTurns) || 8);

    const history = Array.isArray(contextOrState.conversationHistory) ? contextOrState.conversationHistory : [];
    const summary = typeof contextOrState.conversationSummary === "string" ? contextOrState.conversationSummary.trim() : "";
    const deliverables = Array.isArray(contextOrState.deliverableContext) ? contextOrState.deliverableContext : [];

    if (history.length === 0 && !summary && deliverables.length === 0) {
        return "";
    }

    const parts = [];

    // Highlight early foundational user project/constraint turn if not in the recent slice
    const recentSlice = history.slice(-maxRecentTurns);
    if (!summary && history.length > recentSlice.length) {
        const omitted = history.slice(0, history.length - recentSlice.length);
        const omittedBrief = summarizeEvictedMessages(omitted, 500);
        if (omittedBrief) {
            parts.push(`Conversation Context:\n${omittedBrief}`);
        }
    } else if (summary) {
        parts.push(`Conversation Context:\n${trimAtBoundary(summary, Math.floor(maxChars * 0.35))}`);
    }

    if (deliverables.length > 0) {
        const deliverableLines = deliverables.map((d) => `- ${d.summary}`).join("\n");
        parts.push(`Previous Deliverables:\n${trimAtBoundary(deliverableLines, Math.floor(maxChars * 0.25))}`);
    }

    if (recentSlice.length > 0) {
        const formattedTurns = recentSlice.map((m) => {
            const label = m.role === "user" ? "User" : "Assistant";
            return `${label}: ${m.content}`;
        });
        const turnsText = formattedTurns.join("\n");
        const header = parts.length > 0 ? "\nRecent Conversation:\n" : "Recent Conversation:\n";
        const currentLen = parts.join("\n\n").length + header.length;
        const remaining = Math.max(200, maxChars - currentLen);
        parts.push(`${header.trimStart()}${trimAtBoundary(turnsText, remaining)}`);
    }

    return trimAtBoundary(parts.join("\n\n").trim(), maxChars);
};

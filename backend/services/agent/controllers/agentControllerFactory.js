import fs from "fs/promises";
import { existsSync } from "fs";
import crypto from "crypto";
import axios from "axios";
import {
    createEmptyContext,
    isExplicitErrorResponse,
    summarizeArtifacts
} from "../utils/contextBuilder.js";
import { runWithAiContext, sanitizeErrorMessage } from "../../../shared/utils/aiObservability.js";

const defaultCleanupUploadedFile = async (file) => {
    if (file?.path && existsSync(file.path)) {
        await fs.unlink(file.path).catch(() => {});
    }
};

const VALID_ERROR_CODE_RE = /^[A-Z][A-Z0-9_]{2,40}$/;

const isValidCreditsBalance = (value) =>
    typeof value === "number" && Number.isFinite(value) && value >= 0;

const buildSafeErrorMetadata = (result, resolvedAgent, isErrorResult, artifacts) => {
    if (!isErrorResult) return null;

    let code = "";
    if (typeof result?.error?.code === "string" && VALID_ERROR_CODE_RE.test(result.error.code)) {
        code = result.error.code;
    } else if (typeof result?.aiResponse === "string") {
        const inlineCodeMatch = result.aiResponse.match(/\*\*([A-Z][A-Z0-9_]{3,40})\*\*/);
        if (inlineCodeMatch && VALID_ERROR_CODE_RE.test(inlineCodeMatch[1])) {
            code = inlineCodeMatch[1];
        }
    }
    if (!code) {
        code = resolvedAgent === "coding" ? "CODING_ERROR" : "AGENT_ERROR";
    }

    const rawSafeSource = typeof result?.error?.message === "string" && result.error.message.trim()
        ? result.error.message
        : (typeof result?.aiResponse === "string"
            ? result.aiResponse
                .replace(/^# ❌[^\n]*\n+/i, "")
                .replace(/\*\*/g, "")
            : "");

    const sanitizedSummary = sanitizeErrorMessage(
        String(rawSafeSource)
            .replace(/\bat\s+[^\n()]*\([^\n)]*:\d+:\d+\)/g, "[stack omitted]")
            .replace(/(?:file:\/\/\/|[A-Za-z]:\\|\/(?:Users|home|app|usr|var|src|backend)\/)[^\s:)\n]+(?::\d+(?::\d+)?)?/g, "[path omitted]")
    );

    return {
        code,
        message: sanitizedSummary && sanitizedSummary !== "Unknown provider error"
            ? sanitizedSummary
            : "Request could not be completed.",
        preservedArtifacts: Boolean(result?.error?.preservedArtifacts) || (Array.isArray(artifacts) && artifacts.length > 0)
    };
};

/**
 * Dependency-injectable factory for the MindSkill Agent execution controller.
 * Separated from static LangGraph/LLM module imports so shared context orchestration
 * and error memory safety can be unit-tested cleanly without live provider keys.
 */
export const createAgentController = (deps = {}) => async (req, res, next) => {
    const httpClient = deps.httpClient || axios;
    const routerFn = deps.routerFn;
    const graphExecutor = deps.graphExecutor;
    const deductCreditsFn = deps.deductCreditsFn;
    const loadContextFn = deps.loadContextFn;
    const addMessageFn = deps.addMessageFn;
    const addMessagesFn = deps.addMessagesFn;
    const isExplicitErrorFn = deps.isExplicitErrorFn || isExplicitErrorResponse;
    const summarizeArtifactsFn = deps.summarizeArtifactsFn || summarizeArtifacts;
    const runWithAiContextFn = deps.runWithAiContextFn || runWithAiContext;
    const cleanupFileFn = deps.cleanupFileFn || defaultCleanupUploadedFile;

    if (
        typeof routerFn !== "function" ||
        !graphExecutor ||
        typeof graphExecutor.invoke !== "function" ||
        typeof deductCreditsFn !== "function" ||
        typeof loadContextFn !== "function" ||
        (typeof addMessageFn !== "function" && typeof addMessagesFn !== "function")
    ) {
        return next(new Error("Agent controller dependencies are not properly configured"));
    }

    const file = req.file;
    try {
        const { prompt, conversationId, agent: requestedAgent } = req.body;
        const userId = req.headers["x-user-id"];

        if (!userId) {
            await cleanupFileFn(file);
            return res.status(401).json({ message: "Unauthorized: Missing user identity" });
        }

        if (!conversationId || typeof conversationId !== "string" || !conversationId.trim()) {
            await cleanupFileFn(file);
            return res.status(400).json({ message: "conversationId is required" });
        }

        if (!/^[a-fA-F0-9]{24}$/.test(conversationId.trim())) {
            await cleanupFileFn(file);
            return res.status(404).json({ message: "Conversation not found" });
        }

        const cleanConversationId = conversationId.trim();
        const gatewaySecret = process.env.GATEWAY_SERVICE_SECRET;
        if (!gatewaySecret) {
            await cleanupFileFn(file);
            return res.status(503).json({ message: "Service authentication is not configured" });
        }

        const internalTimeout = Number(process.env.INTERNAL_HTTP_TIMEOUT_MS) || 10000;
        const internalHeaders = {
            "x-user-id": String(userId),
            "x-gateway-secret": gatewaySecret,
            ...(req.requestId ? { "x-request-id": req.requestId } : {})
        };

        // 1. Verify conversation ownership via Chat Service BEFORE any graph/memory/LLM work
        //    and reuse the fetched lightweight history (artifact file bodies excluded)
        //    so we avoid hydrating/transferring large code payloads on ordinary turns.
        let ownershipMessages = null;
        try {
            const ownershipRes = await httpClient.get(
                `${process.env.CHAT_SERVICE}/get-messages/${cleanConversationId}`,
                {
                    headers: internalHeaders,
                    params: {
                        excludeArtifactContent: true
                    },
                    timeout: internalTimeout
                }
            );
            if (Array.isArray(ownershipRes?.data)) {
                ownershipMessages = ownershipRes.data;
            }
        } catch (ownershipErr) {
            await cleanupFileFn(file);
            const status = ownershipErr.response?.status;
            if (status === 404) {
                return res.status(404).json({ message: "Conversation not found" });
            }
            if (status === 401 || status === 403) {
                return res.status(status).json({ message: ownershipErr.response?.data?.message || "Unauthorized" });
            }
            return res.status(503).json({ message: "Unable to verify conversation ownership" });
        }

        // 2. Build normalized shared conversation context once (never fails agent execution)
        let sharedContext;
        try {
            sharedContext = await loadContextFn({
                conversationId: cleanConversationId,
                userId: String(userId),
                mongoMessages: ownershipMessages,
                currentPrompt: prompt,
                requestId: req.requestId || null
            });
        } catch (contextErr) {
            console.warn("[Agent] Context loading failed, continuing with empty context:", {
                requestId: req.requestId || null,
                error: sanitizeErrorMessage(contextErr)
            });
            sharedContext = createEmptyContext("empty");
        }

        const sharedContextPayload = {
            conversationHistory: Array.isArray(sharedContext?.conversationHistory)
                ? sharedContext.conversationHistory
                : [],
            conversationSummary: typeof sharedContext?.conversationSummary === "string"
                ? sharedContext.conversationSummary
                : "",
            deliverableContext: Array.isArray(sharedContext?.deliverableContext)
                ? sharedContext.deliverableContext
                : [],
            contextMetadata: sharedContext?.contextMetadata || createEmptyContext("empty").contextMetadata
        };

        // 3. Resolve target agent server-side and enforce atomic pre-execution credit deduction
        const routed = await runWithAiContextFn(
            { requestId: req.requestId || null, agentName: "router" },
            () => routerFn({
                prompt,
                agent: requestedAgent,
                file,
                conversationId: cleanConversationId,
                userId: String(userId),
                ...sharedContextPayload
            })
        );
        const resolvedAgent = routed?.agent || "chat";

        const creditResult = await deductCreditsFn(String(userId), resolvedAgent, req.requestId);
        if (!creditResult?.success) {
            await cleanupFileFn(file);
            if (creditResult?.status === 400 && /not enough credits/i.test(creditResult?.message || "")) {
                return res.status(402).json({ message: "Insufficient credits. Please upgrade your plan to continue." });
            }
            if (creditResult?.status === 400) {
                return res.status(400).json({ message: creditResult.message });
            }
            return res.status(503).json({ message: "Credit verification unavailable. Please try again." });
        }

        // 4. Run LangGraph execution workflow with AI observability context & shared conversation context
        const result = await runWithAiContextFn(
            { requestId: req.requestId || null, agentName: resolvedAgent },
            () => graphExecutor.invoke({
                prompt,
                conversationId: cleanConversationId,
                agent: resolvedAgent,
                userId: String(userId),
                file,
                ...sharedContextPayload
            })
        );

        const userMessageContent = prompt?.trim() || (file ? `[Uploaded file: ${file.originalname}]` : "");
        const isErrorResult = isExplicitErrorFn(result);

        if (isErrorResult) {
            console.warn("[Agent] Explicit error response detected; skipping assistant/Redis error history persistence:", {
                requestId: req.requestId || null,
                agent: resolvedAgent
            });
        }

        const assistantArtifactSummary = !isErrorResult
            ? summarizeArtifactsFn(result?.artifacts, result?.images)?.text || null
            : null;

        // 5. Persist messages cleanly (batch user + assistant turn in 1 Mongo write + 1 Redis write
        //    on normal turns; skip assistant/Redis history on explicit error turns).
        const persistenceTasks = [];
        const persistenceLabels = [];
        const turnId =
            (typeof req.body?.turnId === "string" && req.body.turnId.trim()) ||
            (typeof req.headers?.["x-idempotency-key"] === "string" && req.headers["x-idempotency-key"].trim()) ||
            (req.requestId ? String(req.requestId) : crypto.randomUUID());
        const userTimestamp = new Date();
        const assistantTimestamp = new Date(userTimestamp.getTime() + 1);

        if (!isErrorResult && userMessageContent) {
            const batchMessages = [
                {
                    role: "user",
                    content: userMessageContent,
                    clientMessageId: `${turnId}:user`,
                    createdAt: userTimestamp.toISOString()
                },
                {
                    role: "assistant",
                    content: result?.aiResponse || "",
                    images: result?.images ?? [],
                    artifacts: result?.artifacts ?? [],
                    clientMessageId: `${turnId}:assistant`,
                    createdAt: assistantTimestamp.toISOString()
                }
            ];

            persistenceLabels.push("batch save-messages");
            persistenceTasks.push(
                httpClient.post(`${process.env.CHAT_SERVICE}/save-messages`, {
                    conversationId: cleanConversationId,
                    messages: batchMessages
                }, {
                    headers: internalHeaders,
                    timeout: internalTimeout
                })
            );
        } else if (userMessageContent) {
            persistenceLabels.push("user save-message");
            persistenceTasks.push(
                httpClient.post(`${process.env.CHAT_SERVICE}/save-message`, {
                    conversationId: cleanConversationId,
                    role: "user",
                    content: userMessageContent,
                    clientMessageId: `${turnId}:user`,
                    createdAt: userTimestamp.toISOString()
                }, {
                    headers: internalHeaders,
                    timeout: internalTimeout
                })
            );
        } else if (!isErrorResult) {
            persistenceLabels.push("assistant save-message");
            persistenceTasks.push(
                httpClient.post(`${process.env.CHAT_SERVICE}/save-message`, {
                    conversationId: cleanConversationId,
                    role: "assistant",
                    content: result?.aiResponse || "",
                    images: result?.images ?? [],
                    artifacts: result?.artifacts ?? [],
                    clientMessageId: `${turnId}:assistant`,
                    createdAt: assistantTimestamp.toISOString()
                }, {
                    headers: internalHeaders,
                    timeout: internalTimeout
                })
            );
        }

        if (!isErrorResult) {
            persistenceLabels.push("redis memory write");
            const redisEntries = [
                ...(userMessageContent
                    ? [{ role: "user", content: userMessageContent, timestamp: userTimestamp.toISOString() }]
                    : []),
                {
                    role: "assistant",
                    content: result?.aiResponse || "",
                    extra: {
                        artifacts: result?.artifacts,
                        images: result?.images,
                        timestamp: assistantTimestamp.toISOString(),
                        ...(assistantArtifactSummary ? { artifactsSummary: assistantArtifactSummary } : {})
                    }
                }
            ];

            persistenceTasks.push(
                (async () => {
                    if (typeof addMessagesFn === "function") {
                        await addMessagesFn(cleanConversationId, redisEntries, String(userId), {
                            requestId: req.requestId || null,
                            ...(Array.isArray(ownershipMessages) ? { seedMessages: ownershipMessages } : {})
                        });
                        return;
                    }
                    if (userMessageContent) {
                        await addMessageFn(cleanConversationId, "user", userMessageContent, String(userId), {
                            timestamp: userTimestamp.toISOString()
                        });
                    }
                    await addMessageFn(
                        cleanConversationId,
                        "assistant",
                        result?.aiResponse || "",
                        String(userId),
                        {
                            artifacts: result?.artifacts,
                            images: result?.images,
                            timestamp: assistantTimestamp.toISOString(),
                            ...(assistantArtifactSummary ? { artifactsSummary: assistantArtifactSummary } : {})
                        }
                    );
                })()
            );
        }

        const persistenceResults = await Promise.allSettled(persistenceTasks);
        persistenceResults.forEach((outcome, idx) => {
            if (outcome.status === "rejected") {
                console.warn(`[Agent] Persistence step "${persistenceLabels[idx]}" failed:`, {
                    requestId: req.requestId || null,
                    error: sanitizeErrorMessage(outcome.reason)
                });
            }
        });

        // 6. Return structured deliverable payload and safe non-secret error metadata to client
        const responseArtifacts = Array.isArray(result?.artifacts) ? result.artifacts : [];
        const safeErrorMeta = buildSafeErrorMetadata(result, resolvedAgent, isErrorResult, responseArtifacts);
        const updatedCredits = isValidCreditsBalance(creditResult?.credits)
            ? creditResult.credits
            : undefined;

        return res.status(200).json({
            answer: result?.aiResponse,
            images: result?.images ?? [],
            artifacts: responseArtifacts,
            agent: result?.agent || resolvedAgent,
            isError: Boolean(isErrorResult),
            ...(updatedCredits !== undefined ? { credits: updatedCredits } : {}),
            ...(safeErrorMeta ? { error: safeErrorMeta } : {})
        });
    } catch (error) {
        await cleanupFileFn(file);
        next(error);
    }
};

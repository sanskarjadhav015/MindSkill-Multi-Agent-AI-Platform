import axios from "axios";

/**
 * ============================================================================
 * GET MESSAGES UTILITY
 * ============================================================================
 * Internal inter-service call to Chat Service to fetch message history for a thread.
 * Forwards authenticated `x-user-id` and `x-gateway-secret` so Chat Service
 * enforces conversation ownership.
 * Supports optional query bounds/projections (`excludeArtifactContent`, `tailLimit`,
 * `headLimit`, `recoveryMode`) while keeping the full-history default intact.
 * ============================================================================
 * @param {string} conversationId
 * @param {string} userId
 * @param {string|object|null} [requestIdOrOptions]
 * @param {object} [maybeOptions]
 */
export const getMessages = async (conversationId, userId, requestIdOrOptions = null, maybeOptions = {}) => {
    try {
        if (!conversationId || !userId) {
            return null;
        }
        const gatewaySecret = process.env.GATEWAY_SERVICE_SECRET;
        if (!gatewaySecret) {
            console.error("Failed to fetch messages from chat service: GATEWAY_SERVICE_SECRET is not configured");
            return null;
        }

        const isOptionsObj =
            requestIdOrOptions &&
            typeof requestIdOrOptions === "object" &&
            !Array.isArray(requestIdOrOptions);
        const requestId = isOptionsObj ? (requestIdOrOptions.requestId || null) : requestIdOrOptions;
        const options = isOptionsObj ? requestIdOrOptions : (maybeOptions || {});

        const params = {};
        if (options.excludeArtifactContent) params.excludeArtifactContent = true;
        if (options.tailLimit) params.tailLimit = options.tailLimit;
        if (options.headLimit !== undefined && options.headLimit !== null) params.headLimit = options.headLimit;
        if (options.recoveryMode) params.recoveryMode = options.recoveryMode;

        const requestConfig = {
            headers: {
                "x-user-id": String(userId),
                "x-gateway-secret": gatewaySecret,
                ...(requestId ? { "x-request-id": requestId } : {})
            },
            timeout: Number(process.env.INTERNAL_HTTP_TIMEOUT_MS) || 10000,
            ...(Object.keys(params).length > 0 ? { params } : {})
        };

        const { data } = await axios.get(`${process.env.CHAT_SERVICE}/get-messages/${conversationId}`, requestConfig);
        return data;
    } catch (error) {
        console.error("Failed to fetch messages from chat service:", error.response?.status || error.message || error);
        return null;
    }
};
import axios from "axios";

/**
 * ============================================================================
 * DEDUCT CREDITS UTILITY
 * ============================================================================
 * Internal inter-service call to Auth Service `/deduct-credits`.
 * Deducts credits according to the agent's configured cost tier.
 * ============================================================================
 * @param {string} userId - User identifier
 * @param {string} agent - Agent name (e.g. "coding", "pdf", "chat")
 */
export const deductCredits = async (userId, agent, requestId = null) => {
    try {
        const internalSecret = process.env.INTERNAL_SERVICE_SECRET;
        if (!internalSecret) {
            console.error("Credit deduction failed: INTERNAL_SERVICE_SECRET is not configured");
            return { success: false, status: 500, message: "INTERNAL_SERVICE_SECRET is not configured" };
        }

        const { data } = await axios.post(
            `${process.env.AUTH_SERVICE}/deduct-credits`,
            {
                userId,
                agent
            },
            {
                headers: {
                    "x-internal-secret": internalSecret,
                    ...(requestId ? { "x-request-id": requestId } : {})
                },
                timeout: Number(process.env.INTERNAL_HTTP_TIMEOUT_MS) || 10000
            }
        );
        return data;
    } catch (error) {
        const status = error.response?.status || 503;
        const message = error.response?.data?.message || error.message;
        console.error("Credit deduction failed:", message || error);
        return { success: false, status, message };
    }
};
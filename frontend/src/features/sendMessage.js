import api from '../../utils/axios';

/**
 * Sends prompt, selected agent, and optional file to the Agent Service.
 * @param {FormData} payload - FormData containing prompt, conversationId, agent, and file
 * @returns {Promise<Object>} Agent result containing answer, images, artifacts, and optional credits
 */
async function sendMessage(payload, { signal } = {}) {
    try {
        const { data } = await api.post("/api/agent/chat", payload, {
            signal,
            timeout: 120_000,
        });
        return data;
    } catch (error) {
        if (error?.name === "CanceledError" || error?.code === "ERR_CANCELED") {
            return { canceled: true };
        }
        console.error("sendMessage error:", error);
        return { error: error?.userMessage || "Failed to send message. Please try again." };
    }
}

export default sendMessage;

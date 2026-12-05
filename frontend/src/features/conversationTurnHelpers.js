/**
 * Shared helpers for conversation creation, title derivation, and credit sync
 * during a chat turn. Kept free of browser/Vite-only globals so unit tests can
 * execute the exact frontend workflow logic directly under Node.js.
 */

import { isValidCreditBalance } from "../redux/userSlice.js";

/**
 * Derives a short default thread title from the user's prompt or attachment name.
 * @param {string} [promptText]
 * @param {string} [fileName]
 * @returns {string}
 */
export const deriveConversationTitle = (promptText = "", fileName = "") =>
    (String(promptText || "").trim() || String(fileName || "").trim() || "Chat").slice(0, 40);

/**
 * Normalizes optional title input accepted as either a string or `{ title }`.
 * @param {string|{title?: string}} [titleOrOptions]
 * @returns {string}
 */
export const normalizeConversationTitleInput = (titleOrOptions) => {
    const rawTitle = typeof titleOrOptions === "string"
        ? titleOrOptions
        : titleOrOptions?.title;
    return typeof rawTitle === "string" ? rawTitle.trim() : "";
};

/**
 * Executes conversation creation against the supplied Axios-compatible client,
 * forwarding `{ title }` only when a non-empty title is provided.
 * @param {{ post: Function }} apiClient
 * @param {string|{title?: string}} [titleOrOptions]
 * @returns {Promise<Object|Array>}
 */
export const executeCreateConversation = async (apiClient, titleOrOptions) => {
    try {
        const title = normalizeConversationTitleInput(titleOrOptions);
        const { data } = title
            ? await apiClient.post("/api/chat/create-conversation", { title })
            : await apiClient.post("/api/chat/create-conversation");
        return data;
    } catch (error) {
        console.error("createConversation error:", error);
        return [];
    }
};

/**
 * Ensures an active conversation exists with a non-default title before sending
 * a prompt, passing the derived title at creation time to skip a separate rename.
 * Preserves rename fallback for existing or legacy "New Chat" threads.
 */
export const prepareConversationForMessage = async ({
    selectedConversation,
    promptText,
    fileName,
    createConversationFn,
    updateConversationFn,
}) => {
    const initialTitle = deriveConversationTitle(promptText, fileName);
    let conv = selectedConversation;
    let isNew = false;

    if (!conv) {
        const created = await createConversationFn({ title: initialTitle });
        if (!created?._id) {
            return { conversation: null, isNew: false, renamedTitle: null, failedToCreate: true };
        }
        conv = created;
        isNew = true;
    }

    let renamedTitle = null;
    if (conv?.title === "New Chat" && conv.title !== initialTitle) {
        await updateConversationFn({ id: conv._id, title: initialTitle });
        conv = { ...conv, title: initialTitle };
        renamedTitle = initialTitle;
    }

    return { conversation: conv, isNew, renamedTitle, failedToCreate: false };
};

/**
 * Updates Redux user credits directly from an agent turn response when valid,
 * falling back to `getCurrentUserFn()` (/api/me) when missing/invalid or when
 * user profile state is not yet loaded.
 */
export const syncCreditsAfterAgentTurn = async ({
    response,
    hasUserData,
    getCurrentUserFn,
    onUpdateCredits,
    onSetUserData,
}) => {
    if (hasUserData && isValidCreditBalance(response?.credits)) {
        onUpdateCredits(response.credits);
        return { source: "agentResponse", credits: response.credits };
    }

    const user = await getCurrentUserFn();
    if (user) {
        onSetUserData(user);
        return { source: "getCurrentUser", credits: user.credits ?? null };
    }

    return { source: "none", credits: null };
};

import api from "../../utils/axios";
import { executeCreateConversation } from "./conversationTurnHelpers";

/**
 * Creates a new conversation record on the Chat Service.
 * @param {string|{title?: string}} [titleOrOptions] - Optional initial conversation title
 * @returns {Promise<Object>} Created conversation object
 */
export const createConversation = (titleOrOptions) =>
    executeCreateConversation(api, titleOrOptions);
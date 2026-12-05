import express from "express";
import {
    createConversation,
    deleteConversation,
    getConversations,
    getMessages,
    saveMessage,
    saveMessages,
    updateConversation
} from "../controllers/chat.controller.js";
import { gatewayAuth } from "../../../shared/middleware/gatewayAuth.js";

const router = express.Router();

/**
 * ============================================================================
 * CHAT SERVICE ROUTES
 * ============================================================================
 */
router.use(gatewayAuth);

router.post("/create-conversation", createConversation);
router.get("/get-conversations", getConversations);
router.post("/update-conversation", updateConversation);
router.delete("/delete-conversation/:id", deleteConversation);
router.delete("/:id", deleteConversation);
router.post("/delete-conversation", deleteConversation);
router.post("/save-message", saveMessage);
router.post("/save-messages", saveMessages);
router.get("/get-messages/:conversationId", getMessages);

export default router;

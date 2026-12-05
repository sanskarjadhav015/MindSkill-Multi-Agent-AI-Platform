import mongoose from "mongoose";
import Conversation from "../models/conversation.model.js";
import Message from "../models/message.model.js";

/**
 * ============================================================================
 * CHAT CONTROLLER
 * ============================================================================
 */

const normalizeOptionalTitle = (rawTitle) => {
    if (typeof rawTitle !== "string") return "";
    return rawTitle.trim();
};

const parseBoundedPositiveInt = (raw, max = 500) => {
    if (raw === undefined || raw === null || raw === "") return null;
    const parsed = Number(raw);
    if (!Number.isInteger(parsed) || parsed <= 0) return null;
    return Math.min(parsed, max);
};

const parseBoundedNonNegativeInt = (raw, max = 100) => {
    if (raw === undefined || raw === null || raw === "") return null;
    const parsed = Number(raw);
    if (!Number.isInteger(parsed) || parsed < 0) return null;
    return Math.min(parsed, max);
};

const LIGHTWEIGHT_MESSAGE_PROJECTION = {
    "artifacts.files.content": 0,
    "artifacts.code": 0,
    "__v": 0
};

const RECOVERY_MODES = {
    LATEST_ARTIFACT: "latest_artifact",
    LATEST_PDF_OUTLINE: "latest_pdf_outline",
    LATEST_PPT_OUTLINE: "latest_ppt_outline"
};

const ARTIFACT_RECOVERY_PROJECTION = {
    role: 1,
    content: 1,
    artifacts: 1,
    createdAt: 1,
    updatedAt: 1
};

const OUTLINE_RECOVERY_PROJECTION = {
    role: 1,
    content: 1,
    createdAt: 1,
    updatedAt: 1
};

const buildRecoveryQuery = (MessageModel, conversationId, recoveryMode) => {
    if (recoveryMode === RECOVERY_MODES.LATEST_ARTIFACT) {
        const q = MessageModel.find({
            conversationId,
            role: "assistant",
            "artifacts.0": { $exists: true }
        });
        if (q && typeof q.select === "function") q.select(ARTIFACT_RECOVERY_PROJECTION);
        if (q && typeof q.sort === "function") q.sort({ createdAt: -1 });
        if (q && typeof q.limit === "function") q.limit(1);
        return q;
    }

    if (recoveryMode === RECOVERY_MODES.LATEST_PDF_OUTLINE) {
        const q = MessageModel.find({
            conversationId,
            role: "assistant",
            content: { $regex: "PDF Generated|Document Outline", $options: "i" }
        });
        if (q && typeof q.select === "function") q.select(OUTLINE_RECOVERY_PROJECTION);
        if (q && typeof q.sort === "function") q.sort({ createdAt: -1 });
        if (q && typeof q.limit === "function") q.limit(1);
        return q;
    }

    if (recoveryMode === RECOVERY_MODES.LATEST_PPT_OUTLINE) {
        const q = MessageModel.find({
            conversationId,
            role: "assistant",
            content: { $regex: "Presentation Generated|Slide Outline", $options: "i" }
        });
        if (q && typeof q.select === "function") q.select(OUTLINE_RECOVERY_PROJECTION);
        if (q && typeof q.sort === "function") q.sort({ createdAt: -1 });
        if (q && typeof q.limit === "function") q.limit(1);
        return q;
    }

    return null;
};

const applyMessageProjection = (query, excludeArtifactContent) => {
    if (excludeArtifactContent && query && typeof query.select === "function") {
        return query.select(LIGHTWEIGHT_MESSAGE_PROJECTION);
    }
    return query;
};

const executeLeanQuery = async (query) => {
    if (query && typeof query.lean === "function") {
        return query.lean();
    }
    return query;
};

/**
 * Verifies conversation existence and ownership without hydrating the full document.
 */
const verifyConversationOwnership = async (ConversationModel, conversationId, userId) => {
    if (typeof ConversationModel.exists === "function") {
        return ConversationModel.exists({ _id: conversationId, userId });
    }
    const query = ConversationModel.findOne({ _id: conversationId, userId });
    if (query && typeof query.select === "function") {
        query.select({ _id: 1 });
    }
    return executeLeanQuery(query);
};

/**
 * Dependency-injectable handler factory for creating conversations.
 * Preserves Mongoose schema default ("New Chat") when no valid title is supplied.
 */
export const createConversationHandler = ({ ConversationModel = Conversation } = {}) => async (req, res) => {
    try {
        const userId = req.headers["x-user-id"];
        if (!userId) {
            return res.status(401).json({ message: "Unauthorized: Missing user identity" });
        }
        const normalizedTitle = normalizeOptionalTitle(req.body?.title);
        const conversationData = normalizedTitle
            ? { userId: userId, title: normalizedTitle }
            : { userId: userId };

        const conversation = await ConversationModel.create(conversationData);
        return res.status(200).json(conversation);
    } catch (error) {
        return res.status(500).json({ message: `create conversation error ${error.message || error}` });
    }
};

/**
 * Endpoint: POST /create-conversation
 * Creates a new conversation record in MongoDB scoped to `x-user-id`.
 */
export const createConversation = createConversationHandler();

export const getConversationsHandler = ({ ConversationModel = Conversation } = {}) => async (req, res) => {
    try {
        const userId = req.headers["x-user-id"];
        if (!userId) {
            return res.status(401).json({ message: "Unauthorized: Missing user identity" });
        }
        const query = ConversationModel.find({ userId });
        if (query && typeof query.sort === "function") {
            query.sort({ updatedAt: -1 });
        }
        const conversations = await executeLeanQuery(query);

        return res.status(200).json(conversations);
    } catch (error) {
        return res.status(500).json({ message: `get conversation error ${error.message || error}` });
    }
};

/**
 * Endpoint: GET /get-conversations
 * Retrieves all conversations for the authenticated user, sorted by most recent.
 */
export const getConversations = getConversationsHandler();

export const updateConversationHandler = ({ ConversationModel = Conversation } = {}) => async (req, res) => {
    try {
        const userId = req.headers["x-user-id"];
        if (!userId) {
            return res.status(401).json({ message: "Unauthorized: Missing user identity" });
        }
        const { id, title } = req.body;
        if (!id || !mongoose.Types.ObjectId.isValid(id)) {
            return res.status(404).json({ message: "Conversation not found" });
        }
        const query = ConversationModel.findOneAndUpdate(
            { _id: id, userId },
            { title },
            { new: true }
        );
        const conversation = await executeLeanQuery(query);

        if (!conversation) {
            return res.status(404).json({ message: "Conversation not found" });
        }

        return res.status(200).json(conversation);
    } catch (error) {
        return res.status(500).json({ message: `update conversation error ${error.message || error}` });
    }
};

/**
 * Endpoint: POST /update-conversation
 * Updates the title of a conversation thread scoped to authenticated user.
 */
export const updateConversation = updateConversationHandler();

export const deleteConversationHandler = ({
    ConversationModel = Conversation,
    MessageModel = Message
} = {}) => async (req, res) => {
    try {
        const userId = req.headers["x-user-id"];
        if (!userId) {
            return res.status(401).json({ message: "Unauthorized: Missing user identity" });
        }
        const id = req.params?.id || req.body?.id || req.params?.conversationId;
        if (!id || !mongoose.Types.ObjectId.isValid(id)) {
            return res.status(404).json({ message: "Conversation not found" });
        }
        const query = ConversationModel.findOneAndDelete({
            _id: id,
            userId
        });
        if (query && typeof query.select === "function") {
            query.select({ _id: 1 });
        }
        const conversation = await executeLeanQuery(query);

        if (!conversation) {
            return res.status(404).json({ message: "Conversation not found" });
        }

        await MessageModel.deleteMany({ conversationId: id });

        return res.status(200).json({ message: "Conversation deleted successfully" });
    } catch (error) {
        return res.status(500).json({ message: `delete conversation error ${error.message || error}` });
    }
};

/**
 * Endpoint: DELETE /delete-conversation/:id (and POST /delete-conversation)
 * Deletes a conversation thread and all its messages, scoped to authenticated user.
 */
export const deleteConversation = deleteConversationHandler();

const VALID_ROLES = new Set(["user", "assistant"]);
const MAX_BATCH_MESSAGES = 50;

const normalizeClientMessageId = (raw) => {
    if (typeof raw !== "string") return null;
    const trimmed = raw.trim();
    if (!trimmed || trimmed.length > 160) return null;
    return trimmed;
};

const parseTimestampOrNull = (raw) => {
    if (raw === undefined || raw === null || raw === "") return null;
    const date = raw instanceof Date ? raw : new Date(raw);
    const ms = date.getTime();
    return Number.isNaN(ms) ? null : ms;
};

const buildBatchMessageDocs = (conversationId, rawMessages) => {
    const baseNow = Date.now();
    let prevTs = baseNow - 1;
    const seenClientIds = new Set();
    const docs = [];

    for (let idx = 0; idx < rawMessages.length; idx += 1) {
        const item = rawMessages[idx];
        if (!item || typeof item !== "object" || Array.isArray(item)) {
            return { error: `Invalid message item at index ${idx}` };
        }
        if (typeof item.role !== "string" || !VALID_ROLES.has(item.role)) {
            return { error: `Invalid message role at index ${idx}` };
        }

        const clientMessageId = normalizeClientMessageId(item.clientMessageId);
        if (clientMessageId) {
            if (seenClientIds.has(clientMessageId)) continue;
            seenClientIds.add(clientMessageId);
        }

        const requestedCreatedMs = parseTimestampOrNull(item.createdAt ?? item.timestamp);
        const createdMs = requestedCreatedMs !== null
            ? Math.max(requestedCreatedMs, prevTs + 1)
            : Math.max(baseNow + idx, prevTs + 1);
        prevTs = createdMs;

        const createdDate = new Date(createdMs);
        const requestedUpdatedMs = parseTimestampOrNull(item.updatedAt);
        const updatedDate = requestedUpdatedMs !== null
            ? new Date(Math.max(requestedUpdatedMs, createdMs))
            : createdDate;

        docs.push({
            conversationId,
            role: item.role,
            content: item.content ?? "",
            ...(Array.isArray(item.images) ? { images: item.images } : {}),
            ...(Array.isArray(item.artifacts) ? { artifacts: item.artifacts } : {}),
            ...(clientMessageId ? { clientMessageId } : {}),
            createdAt: createdDate,
            updatedAt: updatedDate
        });
    }

    if (docs.length === 0) {
        return { error: "messages array must contain at least one valid message" };
    }

    return { docs };
};

export const saveMessageHandler = ({
    ConversationModel = Conversation,
    MessageModel = Message
} = {}) => async (req, res) => {
    try {
        const userId = req.headers["x-user-id"];
        if (!userId) {
            return res.status(401).json({ message: "Unauthorized: Missing user identity" });
        }

        const { conversationId, role, content, images, artifacts, clientMessageId: rawClientId, createdAt } = req.body;
        if (!conversationId || !mongoose.Types.ObjectId.isValid(conversationId)) {
            return res.status(404).json({ message: "Conversation not found" });
        }

        const conversation = await verifyConversationOwnership(ConversationModel, conversationId, userId);
        if (!conversation) {
            return res.status(404).json({ message: "Conversation not found" });
        }

        const clientMessageId = normalizeClientMessageId(rawClientId);
        const createdMs = parseTimestampOrNull(createdAt);
        const payload = {
            conversationId,
            content,
            role,
            images,
            artifacts,
            ...(clientMessageId ? { clientMessageId } : {}),
            ...(createdMs !== null ? { createdAt: new Date(createdMs), updatedAt: new Date(createdMs) } : {})
        };

        try {
            const message = await MessageModel.create(payload);
            return res.status(200).json(message);
        } catch (dbErr) {
            if (dbErr?.code === 11000 && clientMessageId && typeof MessageModel.findOne === "function") {
                const existing = await executeLeanQuery(
                    MessageModel.findOne({ conversationId, clientMessageId })
                );
                if (existing) {
                    return res.status(200).json(existing);
                }
            }
            throw dbErr;
        }
    } catch (error) {
        return res.status(500).json({ message: `save message error ${error.message || error}` });
    }
};

/**
 * Endpoint: POST /save-message
 * Persists a message (role: user/assistant) along with any attached images or artifacts.
 * Strictly requires authenticated user identity (x-user-id) and verifies conversation ownership.
 */
export const saveMessage = saveMessageHandler();

export const saveMessagesHandler = ({
    ConversationModel = Conversation,
    MessageModel = Message
} = {}) => async (req, res) => {
    try {
        const userId = req.headers["x-user-id"];
        if (!userId) {
            return res.status(401).json({ message: "Unauthorized: Missing user identity" });
        }

        const { conversationId, messages } = req.body || {};
        if (!conversationId || !mongoose.Types.ObjectId.isValid(conversationId)) {
            return res.status(404).json({ message: "Conversation not found" });
        }

        if (!Array.isArray(messages) || messages.length === 0) {
            return res.status(400).json({ message: "messages must be a non-empty array" });
        }

        if (messages.length > MAX_BATCH_MESSAGES) {
            return res.status(400).json({ message: `Cannot persist more than ${MAX_BATCH_MESSAGES} messages per batch` });
        }

        const built = buildBatchMessageDocs(conversationId, messages);
        if (built.error) {
            return res.status(400).json({ message: built.error });
        }

        const conversation = await verifyConversationOwnership(ConversationModel, conversationId, userId);
        if (!conversation) {
            return res.status(404).json({ message: "Conversation not found" });
        }

        const { docs } = built;
        const clientIds = docs.map((d) => d.clientMessageId).filter(Boolean);

        const persistSequentialFallback = async (items) => {
            const out = [];
            for (const item of items) {
                out.push(await MessageModel.create(item));
            }
            return out;
        };

const isDuplicateKeyError = (err) =>
    err?.code === 11000 ||
    (Array.isArray(err?.writeErrors) && err.writeErrors.some((w) => w?.code === 11000));

        let savedMessages;
        try {
            if (typeof MessageModel.insertMany === "function") {
                savedMessages = await MessageModel.insertMany(docs, { ordered: true });
            } else {
                savedMessages = await persistSequentialFallback(docs);
            }
        } catch (dbErr) {
            // Idempotent retry / partial-failure recovery when clientMessageId triggers duplicate key
            if (isDuplicateKeyError(dbErr) && clientIds.length > 0 && typeof MessageModel.find === "function") {
                const existingQuery = MessageModel.find({
                    conversationId,
                    clientMessageId: { $in: clientIds }
                });
                if (existingQuery && typeof existingQuery.sort === "function") {
                    existingQuery.sort({ createdAt: 1 });
                }
                const existingDocs = await executeLeanQuery(existingQuery);
                const existingById = new Map(
                    (Array.isArray(existingDocs) ? existingDocs : [])
                        .filter((d) => d?.clientMessageId)
                        .map((d) => [d.clientMessageId, d])
                );
                const missingDocs = docs.filter(
                    (d) => !d.clientMessageId || !existingById.has(d.clientMessageId)
                );

                let insertedMissing = [];
                if (missingDocs.length > 0) {
                    if (typeof MessageModel.insertMany === "function") {
                        insertedMissing = await MessageModel.insertMany(missingDocs, { ordered: true });
                    } else {
                        insertedMissing = await persistSequentialFallback(missingDocs);
                    }
                }

                const insertedById = new Map(
                    (Array.isArray(insertedMissing) ? insertedMissing : [])
                        .filter((d) => d?.clientMessageId)
                        .map((d) => [d.clientMessageId, d])
                );

                savedMessages = docs.map((d) => {
                    if (d.clientMessageId) {
                        return existingById.get(d.clientMessageId) || insertedById.get(d.clientMessageId);
                    }
                    return insertedMissing.shift();
                }).filter(Boolean);
            } else {
                throw dbErr;
            }
        }

        return res.status(200).json({
            success: true,
            insertedCount: Array.isArray(savedMessages) ? savedMessages.length : 0,
            messages: savedMessages
        });
    } catch (error) {
        return res.status(500).json({ message: `save messages error ${error.message || error}` });
    }
};

/**
 * Endpoint: POST /save-messages
 * Persists an ordered batch of messages (e.g., user + assistant turn) atomically
 * with single ownership verification, monotonic timestamps, and idempotency support.
 */
export const saveMessages = saveMessagesHandler();

export const getMessagesHandler = ({
    ConversationModel = Conversation,
    MessageModel = Message
} = {}) => async (req, res) => {
    try {
        const userId = req.headers["x-user-id"];
        if (!userId) {
            return res.status(401).json({ message: "Unauthorized: Missing user identity" });
        }
        const { conversationId } = req.params;
        if (!conversationId || !mongoose.Types.ObjectId.isValid(conversationId)) {
            return res.status(404).json({ message: "Conversation not found" });
        }

        const conversation = await verifyConversationOwnership(ConversationModel, conversationId, userId);
        if (!conversation) {
            return res.status(404).json({ message: "Conversation not found" });
        }

        const recoveryMode = typeof req.query?.recoveryMode === "string" ? req.query.recoveryMode.trim() : "";
        const recoveryQuery = recoveryMode
            ? buildRecoveryQuery(MessageModel, conversationId, recoveryMode)
            : null;
        if (recoveryQuery) {
            const recovered = await executeLeanQuery(recoveryQuery);
            return res.status(200).json(Array.isArray(recovered) ? [...recovered].reverse() : []);
        }

        const excludeArtifactContent =
            req.query?.excludeArtifactContent === "true" || req.query?.excludeArtifactContent === true;
        const tailLimit = parseBoundedPositiveInt(req.query?.tailLimit, 500);
        const headLimit = parseBoundedNonNegativeInt(req.query?.headLimit, 100) ?? 0;

        if (!tailLimit) {
            const query = applyMessageProjection(
                MessageModel.find({ conversationId }),
                excludeArtifactContent
            );
            if (query && typeof query.sort === "function") {
                query.sort({ createdAt: 1 });
            }
            const messages = await executeLeanQuery(query);
            return res.status(200).json(messages);
        }

        const tailQuery = applyMessageProjection(
            MessageModel.find({ conversationId }),
            excludeArtifactContent
        );
        if (tailQuery && typeof tailQuery.sort === "function") {
            tailQuery.sort({ createdAt: -1 });
        }
        if (tailQuery && typeof tailQuery.limit === "function") {
            tailQuery.limit(tailLimit);
        }
        const tailDesc = await executeLeanQuery(tailQuery);
        const tail = Array.isArray(tailDesc) ? [...tailDesc].reverse() : [];

        if (tail.length < tailLimit || headLimit <= 0 || !tail[0]?.createdAt) {
            return res.status(200).json(tail);
        }

        const headQuery = applyMessageProjection(
            MessageModel.find({
                conversationId,
                createdAt: { $lte: tail[0].createdAt }
            }),
            excludeArtifactContent
        );
        if (headQuery && typeof headQuery.sort === "function") {
            headQuery.sort({ createdAt: 1 });
        }
        if (headQuery && typeof headQuery.limit === "function") {
            headQuery.limit(headLimit);
        }
        const head = await executeLeanQuery(headQuery);
        if (!Array.isArray(head) || head.length === 0) {
            return res.status(200).json(tail);
        }

        const seenIds = new Set(
            tail.map((m) => (m?._id !== undefined && m?._id !== null ? String(m._id) : null)).filter(Boolean)
        );
        const uniqueHead = head.filter((m) => {
            if (m?._id === undefined || m?._id === null) return true;
            return !seenIds.has(String(m._id));
        });

        return res.status(200).json([...uniqueHead, ...tail]);
    } catch (error) {
        return res.status(500).json({ message: `get message error ${error.message || error}` });
    }
};

/**
 * Endpoint: GET /get-messages/:conversationId
 * Returns message history for a specific conversation, strictly scoped to owner.
 * Supports optional `excludeArtifactContent=true` and `tailLimit`/`headLimit`
 * bounds for internal agent context callers while keeping full payload default.
 */
export const getMessages = getMessagesHandler();

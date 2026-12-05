import redis from "../../shared/redis/redis.js";

/**
 * ============================================================================
 * GATEWAY AUTHENTICATION MIDDLEWARE (`protect`)
 * ============================================================================
 * Purpose:
 * - Intercepts incoming requests on protected routes (/api/chat, /api/agent, etc.).
 * - Reads the "session" cookie containing a cryptographically random UUID.
 * - Performs a sub-millisecond session lookup against Redis (`session-${sessionId}`).
 * - Attaches parsed user metadata to `req.user` for downstream consumers.
 * ============================================================================
 */
const protect = async (req, res, next) => {
    try {
        // 1. Extract session UUID from incoming HTTP-only cookies
        const sessionId = req.cookies?.session;
        if (!sessionId || typeof sessionId !== "string" || sessionId.trim().length === 0 || sessionId.length > 128) {
            return res.status(401).json({ message: "Unauthorized: No session cookie provided" });
        }
        
        // 2. Query Redis for active session payload
        const session = await redis.get(`session-${sessionId.trim()}`);
        if (!session) {
            return res.status(401).json({ message: "Unauthorized: Session expired or invalid" });
        }

        // 3. Parse and validate session payload
        let parsedUser;
        try {
            parsedUser = JSON.parse(session);
        } catch {
            return res.status(401).json({ message: "Unauthorized: Invalid session data" });
        }

        if (!parsedUser || typeof parsedUser !== "object" || !parsedUser.userId) {
            return res.status(401).json({ message: "Unauthorized: Invalid session data" });
        }

        req.user = parsedUser;
        next();
    } catch (error) {
        console.error("[Gateway Auth Error]:", error.message || error);
        return res.status(500).json({ message: "Authentication service unavailable" });
    }
};

export default protect;

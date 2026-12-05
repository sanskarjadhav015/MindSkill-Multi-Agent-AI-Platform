import mongoose from "mongoose";
import { getAuth } from "firebase-admin/auth";
import { app } from "../config/firebase.js";
import User from "../models/user.model.js";
import ProcessedPayment from "../models/processedPayment.model.js";
import redis from "../../../shared/redis/redis.js";
import crypto from "crypto";

/**
 * ============================================================================
 * AUTH CONTROLLER
 * ============================================================================
 */

const syncUserSessionCache = async (user) => {
    try {
        const sessionId = await redis.get(`user-session-${user?._id}`);
        if (sessionId) {
            await redis.set(`session-${sessionId}`, JSON.stringify({
                userId: user._id,
                name: user.name,
                email: user.email,
                avatar: user.avatar,
                plan: user.plan,
                credits: user.credits,
                totalCredits: user.totalCredits,
                planExpiresAt: user.planExpiresAt
            }), "EX", 7 * 24 * 60 * 60);
        }
    } catch (redisErr) {
        console.warn("[Auth] Failed to synchronize Redis session cache:", redisErr?.message || redisErr);
    }
};

/**
 * Endpoint: POST /login
 * - Verifies Firebase Google ID token from frontend.
 * - Finds or creates User in MongoDB.
 * - Generates cryptographically secure session UUID.
 * - Caches session data in Redis with 7-day TTL.
 * - Sets secure HTTP-only cookie on response.
 */
export const login = async (req, res) => {
    try {
        const { token } = req.body;
        if (!token || typeof token !== "string" || token.trim().length === 0) {
            return res.status(400).json({ message: "Firebase ID token is required in request body" });
        }

        // Verify Firebase ID token and check revocation status
        const decoded = await getAuth(app).verifyIdToken(token.trim(), true);

        if (decoded.email && decoded.email_verified === false) {
            return res.status(401).json({ message: "Authentication failed: Email is not verified" });
        }
        
        let user = await User.findOne({
            firebaseUid: decoded.uid
        });

        const fallbackName = decoded.name || (decoded.email ? decoded.email.split("@")[0] : "User");
        const fallbackAvatar = decoded.picture || `https://api.dicebear.com/7.x/initials/svg?seed=${encodeURIComponent(fallbackName)}`;

        if (!user) {
            user = await User.create({
                firebaseUid: decoded.uid,
                name: fallbackName,
                email: decoded.email,
                avatar: fallbackAvatar
            });
        } else {
            // Update profile info if changed on Firebase/Google
            let updated = false;
            if (decoded.name && user.name !== decoded.name) {
                user.name = decoded.name;
                updated = true;
            }
            if (decoded.picture && user.avatar !== decoded.picture) {
                user.avatar = decoded.picture;
                updated = true;
            }
            if (updated) {
                await user.save();
            }
        }

        // Generate session UUID and store in Redis with 7 days TTL (604800s)
        const sessionId = crypto.randomUUID();
        const SESSION_TTL = 7 * 24 * 60 * 60; // 7 days in seconds

        // Invalidate previous active session for this user (prevents orphaned/stale sessions)
        const previousSessionId = await redis.get(`user-session-${user?._id}`);
        if (previousSessionId && previousSessionId !== sessionId) {
            await redis.del(`session-${previousSessionId}`);
        }

        // Associate user ID to session with TTL to avoid orphan memory leak
        await redis.set(`user-session-${user?._id}`, sessionId, "EX", SESSION_TTL);
        await redis.set(`session-${sessionId}`, JSON.stringify({
            userId: user._id,
            name: user.name,
            email: user.email,
            avatar: user.avatar,
            plan: user.plan,
            credits: user.credits,
            totalCredits: user.totalCredits,
            planExpiresAt: user.planExpiresAt
        }), "EX", SESSION_TTL);

        // Set HTTP-only cookie
        res.cookie("session", sessionId, {
            httpOnly: true,
            secure: process.env.NODE_ENV === "production",
            sameSite: "lax",
            path: "/",
            maxAge: SESSION_TTL * 1000
        });

        return res.status(200).json(user);
    } catch (error) {
        console.error("Login verification error:", error?.code || error?.message || "Unknown error");
        return res.status(401).json({ message: "Authentication failed" });
    }
};

/**
 * Endpoint: POST /logout and GET /logout
 * - Deletes the session key from Redis.
 * - Clears the session cookie on client.
 */
export const Logout = async (req, res) => {
    try {
        const sessionId = req.cookies?.session;
        if (sessionId) {
            const sessionData = await redis.get(`session-${sessionId}`);
            if (sessionData) {
                try {
                    const parsed = JSON.parse(sessionData);
                    if (parsed?.userId) {
                        await redis.del(`user-session-${parsed.userId}`);
                    }
                } catch (_) {}
            }
            await redis.del(`session-${sessionId}`);
        }

        res.clearCookie("session", {
            httpOnly: true,
            secure: process.env.NODE_ENV === "production",
            sameSite: "lax",
            path: "/"
        });

        return res.status(200).json({ message: "Logout successful" });
    } catch (error) {
        return res.status(500).json({ message: `logout error: ${error.message}` });
    }
};

/**
 * Endpoint: POST /update-plan (Internal Inter-Service Call)
 * - Invoked by Billing Service upon successful Razorpay payment verification.
 * - Updates user plan tier, increments credits, and refreshes the Redis session cache.
 * - Enforces mandatory paymentId and global uniqueness across all users via ProcessedPayment model.
 * - Strictly validates user ID, supported plan values, and positive integer credit amounts.
 */
export const createUpdateUserPaymentHandler = ({
    UserModel = User,
    ProcessedPaymentModel = ProcessedPayment,
    syncSessionFn = syncUserSessionCache
} = {}) => async (req, res) => {
    try {
        const { plan, credits, userId, paymentId } = req.body;

        if (!userId || !mongoose.Types.ObjectId.isValid(userId)) {
            return res.status(400).json({ message: "Invalid user ID" });
        }

        const ALLOWED_PLANS = ["free", "starter", "pro"];
        if (!plan || typeof plan !== "string" || !ALLOWED_PLANS.includes(plan)) {
            return res.status(400).json({ message: "Invalid plan specified" });
        }

        if (typeof credits !== "number" || !Number.isInteger(credits) || credits <= 0) {
            return res.status(400).json({ message: "Credits must be a positive integer" });
        }

        // 1. Mandatory paymentId validation (TASK 1)
        if (!paymentId || typeof paymentId !== "string" || paymentId.trim().length === 0) {
            return res.status(400).json({ message: "Valid payment ID is required" });
        }

        const cleanPaymentId = paymentId.trim();
        if (!/^[a-zA-Z0-9_\-]+$/.test(cleanPaymentId) || cleanPaymentId.length > 100) {
            return res.status(400).json({ message: "Invalid payment ID format" });
        }

        // 2. Global Idempotency Lock via ProcessedPayment (TASK 2)
        let paymentRecord;
        try {
            paymentRecord = await ProcessedPaymentModel.create({
                paymentId: cleanPaymentId,
                userId: String(userId),
                plan,
                credits,
                status: "processing"
            });
        } catch (dbErr) {
            if (dbErr.code === 11000) {
                // Payment ID already exists in MongoDB!
                paymentRecord = await ProcessedPaymentModel.findOne({ paymentId: cleanPaymentId });
                if (!paymentRecord) {
                    return res.status(500).json({ message: "Payment tracking collision error" });
                }
            } else {
                throw dbErr;
            }
        }

        // 3. Verify cross-user payment uniqueness (Must belong to the same user)
        if (String(paymentRecord.userId) !== String(userId)) {
            return res.status(409).json({
                message: "Conflict: Payment ID already associated with another user"
            });
        }

        // 4. If already completed for this user, return early without re-crediting
        if (paymentRecord.status === "completed") {
            const q = UserModel.findById(userId);
            const existingUser = typeof q?.lean === "function" ? await q.lean() : await q;
            return res.status(200).json({
                success: true,
                message: "Payment already processed",
                alreadyProcessed: true,
                user: existingUser
            });
        }

        // 5. Apply user benefits atomically
        const filter = {
            _id: userId,
            processedPayments: { $ne: cleanPaymentId }
        };
        const update = {
            $set: {
                plan,
                planExpiresAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000)
            },
            $inc: {
                credits: credits,
                totalCredits: credits
            },
            $push: { processedPayments: cleanPaymentId }
        };

        const updateQuery = UserModel.findOneAndUpdate(filter, update, { new: true });
        const user = typeof updateQuery?.lean === "function" ? await updateQuery.lean() : await updateQuery;

        if (!user) {
            const q = UserModel.findById(userId);
            const existingUser = typeof q?.lean === "function" ? await q.lean() : await q;
            if (!existingUser) {
                paymentRecord.status = "failed";
                await paymentRecord.save().catch(() => {});
                return res.status(404).json({ message: "User not found" });
            }

            if (existingUser.processedPayments?.includes(cleanPaymentId)) {
                paymentRecord.status = "completed";
                await paymentRecord.save().catch(() => {});
                return res.status(200).json({
                    success: true,
                    message: "Payment already processed",
                    alreadyProcessed: true,
                    user: existingUser
                });
            }

            return res.status(400).json({ message: "Failed to update user payment" });
        }

        // 6. Mark payment record as completed
        paymentRecord.status = "completed";
        await paymentRecord.save();

        // 7. Synchronize active Redis session so changes take effect immediately without relogin
        await syncSessionFn(user);

        return res.status(200).json({ success: true, user });
    } catch (error) {
        return res.status(500).json({ message: `update user payment error: ${error.message}` });
    }
};

export const updateUserPayment = createUpdateUserPaymentHandler();

/**
 * Endpoint: POST /deduct-credits (Internal Inter-Service Call)
 * - Invoked by Agent Service upon successful task execution.
 * - Deducts credits according to the agent cost matrix using atomic MongoDB operations.
 * - Prevents concurrency race conditions, double-spending, and negative balances.
 * - Synchronizes active Redis session cache.
 */
export const createDeductCreditsHandler = ({
    UserModel = User,
    syncSessionFn = syncUserSessionCache
} = {}) => async (req, res) => {
    try {
        const { userId, agent } = req.body;

        if (!userId || !mongoose.Types.ObjectId.isValid(userId)) {
            return res.status(400).json({ message: "Invalid user ID" });
        }

        // Agent Credit Cost Matrix (Authoritative server-side pricing for all 8 agents)
        const COST = {
            chat: 1,
            search: 5,
            coding: 10,
            pdf: 10,
            pdfRag: 10,
            ppt: 10,
            vision: 10,
            imageAnalyzer: 10
        };

        if (!agent || typeof agent !== "string" || !(agent in COST)) {
            return res.status(400).json({ message: "Invalid agent type" });
        }

        const requiredCredits = COST[agent];

        // Atomic conditional decrement with lean session-field projection
        const query = UserModel.findOneAndUpdate(
            {
                _id: userId,
                credits: { $gte: requiredCredits }
            },
            {
                $inc: { credits: -requiredCredits }
            },
            { new: true }
        );
        if (query && typeof query.select === "function") {
            query.select({
                _id: 1,
                name: 1,
                email: 1,
                avatar: 1,
                plan: 1,
                credits: 1,
                totalCredits: 1,
                planExpiresAt: 1
            });
        }
        const user = query && typeof query.lean === "function" ? await query.lean() : await query;

        if (!user) {
            const existingUser = typeof UserModel.exists === "function"
                ? await UserModel.exists({ _id: userId })
                : await UserModel.findById(userId);
            if (!existingUser) {
                return res.status(400).json({ message: "user not found" });
            }
            return res.status(400).json({ message: "Not enough credits" });
        }

        // Synchronize active Redis session
        await syncSessionFn(user);

        return res.status(200).json({ success: true, credits: user.credits });
    } catch (error) {
        return res.status(500).json({ message: `deduct credits error ${error.message}` });
    }
};

export const deductCredits = createDeductCreditsHandler();

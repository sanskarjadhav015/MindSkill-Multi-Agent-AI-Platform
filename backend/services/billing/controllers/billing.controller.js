import crypto from "crypto";
import axios from "axios";
import mongoose from "mongoose";
import { PLANS } from "../config/plans.js";
import razorpay from "../config/razorpay.js";
import Payment from "../models/payment.model.js";
import WebhookEvent from "../models/webhookEvent.model.js";

/**
 * ============================================================================
 * BILLING CONTROLLER
 * ============================================================================
 */

/**
 * Endpoint: POST /create
 * - Validates the requested plan name against available tiers.
 * - Requires authenticated user identity from Gateway (x-user-id).
 * - Creates a Razorpay Order via `razorpay.orders.create()`.
 * - Records a pending Payment document in MongoDB.
 * - Returns order ID and currency to the frontend checkout modal.
 */
export const createOrder = async (req, res) => {
    try {
        const { plan } = req.body;
        const userId = req.headers["x-user-id"];

        if (!userId || !mongoose.Types.ObjectId.isValid(userId)) {
            return res.status(401).json({ message: "Unauthorized: Missing or invalid user identity" });
        }

        if (!plan || typeof plan !== "string" || !Object.prototype.hasOwnProperty.call(PLANS, plan)) {
            return res.status(404).json({ message: "plan not found" });
        }

        const selectedPlan = PLANS[plan];
        if (!selectedPlan || selectedPlan.id === "free" || Number(selectedPlan.amount) <= 0) {
            return res.status(400).json({ message: "Free plan does not require a payment order" });
        }

        // Create Razorpay Order (amount in paise: amount * 100)
        const order = await razorpay.orders.create({
            amount: selectedPlan.amount * 100,
            currency: "INR",
            receipt: `receipt-${Date.now()}`
        });

        // Save initial payment record
        await Payment.create({
            userId,
            orderId: order.id,
            amount: selectedPlan.amount,
            credits: selectedPlan.credits,
            plan: selectedPlan.id,
            currency: order.currency,
            status: "created"
        });

        return res.status(200).json({ order, plan: selectedPlan });
    } catch (error) {
        return res.status(500).json({ message: `create order error: ${error.message || error}` });
    }
};

/**
 * Endpoint: POST /verify
 * - Cryptographically verifies Razorpay payment signature using constant-time HMAC-SHA256.
 * - Enforces order ownership (authenticated x-user-id must match payment.userId).
 * - Implements atomic idempotency check to prevent duplicate benefit allocation.
 * - Forwards paymentId to Auth Service `/update-plan` as a persistent idempotency key.
 * - Atomically marks payment status to "paid" upon success.
 */
export const verifyPayment = async (req, res) => {
    try {
        const userId = req.headers["x-user-id"];
        if (!userId || !mongoose.Types.ObjectId.isValid(userId)) {
            return res.status(401).json({ message: "Unauthorized: Missing or invalid user identity" });
        }

        const { razorpay_order_id, razorpay_payment_id, razorpay_signature } = req.body;

        // 1. Strict input validation
        if (
            !razorpay_order_id || typeof razorpay_order_id !== "string" ||
            !razorpay_payment_id || typeof razorpay_payment_id !== "string" ||
            !razorpay_signature || typeof razorpay_signature !== "string"
        ) {
            return res.status(400).json({ message: "Missing or malformed payment verification fields" });
        }

        const secret = process.env.RAZORPAY_KEY_SECRET;
        if (!secret || typeof secret !== "string") {
            return res.status(500).json({ message: "Payment configuration error: missing key secret" });
        }

        // 2. Cryptographic signature check with constant-time comparison
        const expectedSignature = crypto
            .createHmac("sha256", secret)
            .update(`${razorpay_order_id}|${razorpay_payment_id}`)
            .digest("hex");

        const expectedBuf = Buffer.from(expectedSignature, "utf8");
        const receivedBuf = Buffer.from(razorpay_signature, "utf8");

        if (expectedBuf.length !== receivedBuf.length || !crypto.timingSafeEqual(expectedBuf, receivedBuf)) {
            return res.status(400).json({ message: "Payment Verification failed" });
        }

        // 3. Find Payment record in DB
        const payment = await Payment.findOne({ orderId: razorpay_order_id });
        if (!payment) {
            return res.status(404).json({ message: "Payment Not found" });
        }

        // 4. Verify ownership: caller must own this order
        if (String(payment.userId) !== String(userId)) {
            return res.status(403).json({ message: "Forbidden: Order does not belong to authenticated user" });
        }

        // 5. Idempotency Check: if already paid, return early without repeating credit allocation
        if (payment.status === "paid") {
            return res.status(200).json({
                success: true,
                message: "Payment already verified",
                alreadyProcessed: true
            });
        }

        // 6. Notify Auth Service to apply plan upgrade and add credits with paymentId idempotency key
        const internalSecret = process.env.INTERNAL_SERVICE_SECRET;
        if (!internalSecret) {
            return res.status(500).json({ message: "Internal service authentication configuration is missing" });
        }

        const authRes = await axios.post(`${process.env.AUTH_SERVICE}/update-plan`, {
            userId: payment.userId,
            plan: payment.plan,
            credits: payment.credits,
            paymentId: razorpay_payment_id
        }, {
            headers: {
                "x-internal-secret": internalSecret,
                ...(req.requestId ? { "x-request-id": req.requestId } : {})
            },
            timeout: Number(process.env.INTERNAL_HTTP_TIMEOUT_MS) || 10000
        });

        // 7. Atomically mark payment as paid in Billing DB
        try {
            payment.status = "paid";
            payment.paymentId = razorpay_payment_id;
            await payment.save();
        } catch (dbError) {
            // Handle duplicate key error gracefully if another thread already saved it
            if (dbError.code === 11000) {
                return res.status(200).json({
                    success: true,
                    message: "Payment already verified",
                    alreadyProcessed: true,
                    user: authRes.data?.user
                });
            }
            throw dbError;
        }

        return res.status(200).json({
            success: true,
            message: "Payment Verified",
            user: authRes.data?.user
        });
    } catch (error) {
        const status = error.response?.status || 500;
        const msg = error.response?.data?.message || error.message || error;
        return res.status(status).json({ message: `Payment verification error: ${msg}` });
    }
};

/**
 * Configurable stale-lock threshold for webhook event processing (60 seconds default).
 */
const STALE_LOCK_THRESHOLD_MS = Number(process.env.WEBHOOK_STALE_LOCK_THRESHOLD_MS) || 60 * 1000;

/**
 * Endpoint: POST /webhook (Internal to Billing Service)
 * - Cryptographically verifies Razorpay webhook HMAC-SHA256 signature using req.rawBody Buffer.
 * - Extracts and validates Razorpay event identity from header/body with consistency checks.
 * - Enforces atomic event reservation in WebhookEvent ledger with unique index deduplication.
 * - Implements atomic stale-lock reclamation and optimistic fencing token (attempts) to prevent stale workers.
 * - Handles "payment.captured" event for background reconciliation.
 * - Verifies internal Payment record, amount (paise to INR), and currency.
 * - Dispatches plan upgrade & credits to Auth Service using database-persisted values.
 * - Atomically transitions payment status to "paid" upon success.
 */
export const handleWebhook = async (req, res) => {
    try {
        const signature = req.headers["x-razorpay-signature"];
        if (!signature || typeof signature !== "string") {
            return res.status(400).json({ message: "Missing or malformed x-razorpay-signature header" });
        }

        // 1. Raw body verification requirement
        if (!req.rawBody || !Buffer.isBuffer(req.rawBody)) {
            return res.status(400).json({ message: "Raw request body buffer unavailable for verification" });
        }

        // 2. Secret configuration requirement (fail closed if missing)
        const webhookSecret = process.env.RAZORPAY_WEBHOOK_SECRET;
        if (!webhookSecret || typeof webhookSecret !== "string" || webhookSecret.trim().length === 0) {
            return res.status(500).json({ message: "Webhook secret configuration is missing" });
        }

        // 3. Cryptographic HMAC-SHA256 signature check using constant-time comparison
        const expectedSignature = crypto
            .createHmac("sha256", webhookSecret)
            .update(req.rawBody)
            .digest("hex");

        const expectedBuf = Buffer.from(expectedSignature, "utf8");
        const receivedBuf = Buffer.from(signature, "utf8");

        if (expectedBuf.length !== receivedBuf.length || !crypto.timingSafeEqual(expectedBuf, receivedBuf)) {
            return res.status(400).json({ message: "Invalid webhook signature" });
        }

        // 4. Extract and validate Razorpay Event ID (Header & Body fallback + consistency check)
        const headerEventId = typeof req.headers["x-razorpay-event-id"] === "string" ? req.headers["x-razorpay-event-id"].trim() : null;
        const bodyEventId = typeof req.body?.id === "string" ? req.body.id.trim() : null;

        if (headerEventId && bodyEventId && headerEventId !== bodyEventId) {
            return res.status(400).json({ message: "Inconsistent webhook event ID between header and body" });
        }

        const rawEventId = headerEventId || bodyEventId;
        if (!rawEventId) {
            return res.status(400).json({ message: "Missing Razorpay event ID" });
        }

        if (rawEventId.length < 5 || rawEventId.length > 100 || !/^[a-zA-Z0-9_\-]+$/.test(rawEventId)) {
            return res.status(400).json({ message: "Invalid Razorpay event ID format" });
        }
        const eventId = rawEventId;

        // 5. Event filtering: only handle payment.captured in this task
        const event = req.body?.event;
        if (event !== "payment.captured") {
            return res.status(200).json({
                status: "ignored",
                message: `Event '${event || "unknown"}' is not handled`
            });
        }

        // 6. Extract and validate Razorpay payment entity
        const paymentEntity = req.body?.payload?.payment?.entity;
        if (
            !paymentEntity ||
            !paymentEntity.id || typeof paymentEntity.id !== "string" ||
            !paymentEntity.order_id || typeof paymentEntity.order_id !== "string" ||
            typeof paymentEntity.amount !== "number" ||
            !paymentEntity.currency || typeof paymentEntity.currency !== "string" ||
            !paymentEntity.status || typeof paymentEntity.status !== "string"
        ) {
            return res.status(400).json({ message: "Missing or malformed payment entity fields in webhook payload" });
        }

        // 7. Require status to be 'captured'
        if (paymentEntity.status !== "captured") {
            return res.status(400).json({ message: "Payment status is not captured" });
        }

        const razorpayPaymentId = paymentEntity.id;
        const razorpayOrderId = paymentEntity.order_id;
        const razorpayAmount = paymentEntity.amount; // in paise
        const razorpayCurrency = paymentEntity.currency;

        // 8. Atomic Event Reservation & Deduplication with Fencing Token
        let eventRecord;
        let currentAttempt = 1;

        try {
            eventRecord = await WebhookEvent.create({
                eventId,
                eventType: event,
                orderId: razorpayOrderId,
                paymentId: razorpayPaymentId,
                status: "processing",
                attempts: 1,
                lastAttemptAt: new Date()
            });
            currentAttempt = 1;
        } catch (dbErr) {
            if (dbErr.code === 11000) {
                // Event already exists in WebhookEvent ledger!
                eventRecord = await WebhookEvent.findOne({ eventId });
                if (!eventRecord) {
                    return res.status(500).json({ message: "Event deduplication lookup error" });
                }

                // Case A: Event is already completed (Terminal immutable state)
                if (eventRecord.status === "completed") {
                    return res.status(200).json({
                        success: true,
                        message: "Event already processed",
                        alreadyProcessed: true
                    });
                }

                // Case B: Event was previously ignored (Terminal state)
                if (eventRecord.status === "ignored") {
                    return res.status(200).json({
                        status: "ignored",
                        message: "Event was previously marked as ignored"
                    });
                }

                // Case C: Event is currently processing
                if (eventRecord.status === "processing") {
                    const now = Date.now();
                    const lastAttemptTime = new Date(eventRecord.lastAttemptAt).getTime();
                    const isStale = (now - lastAttemptTime) > STALE_LOCK_THRESHOLD_MS;

                    if (!isStale) {
                        // In-flight active processing by another worker.
                        // Return 503 Service Unavailable so Razorpay retries if the active worker crashes.
                        if (typeof res.setHeader === "function") {
                            res.setHeader("Retry-After", "5");
                        }
                        return res.status(503).json({
                            success: false,
                            status: "processing",
                            message: "Event is currently being processed by another worker. Please retry."
                        });
                    }

                    // Stale lock recovery: atomic conditional reclaim with incremented fencing attempt
                    const reclaimed = await WebhookEvent.findOneAndUpdate(
                        {
                            eventId,
                            status: "processing",
                            attempts: eventRecord.attempts,
                            lastAttemptAt: { $lt: new Date(now - STALE_LOCK_THRESHOLD_MS) }
                        },
                        {
                            $set: { lastAttemptAt: new Date(), errorMessage: null },
                            $inc: { attempts: 1 }
                        },
                        { new: true }
                    );

                    if (!reclaimed) {
                        if (typeof res.setHeader === "function") {
                            res.setHeader("Retry-After", "5");
                        }
                        return res.status(503).json({
                            success: false,
                            status: "processing",
                            message: "Event was reclaimed or completed by another worker. Please retry."
                        });
                    }

                    eventRecord = reclaimed;
                    currentAttempt = reclaimed.attempts;
                } else if (eventRecord.status === "failed") {
                    // Case D: Retry of a previously failed event
                    const retryReclaimed = await WebhookEvent.findOneAndUpdate(
                        {
                            eventId,
                            status: "failed",
                            attempts: eventRecord.attempts
                        },
                        {
                            $set: { status: "processing", lastAttemptAt: new Date(), errorMessage: null },
                            $inc: { attempts: 1 }
                        },
                        { new: true }
                    );

                    if (!retryReclaimed) {
                        return res.status(200).json({
                            success: true,
                            message: "Retry attempt claimed by another worker"
                        });
                    }

                    eventRecord = retryReclaimed;
                    currentAttempt = retryReclaimed.attempts;
                }
            } else {
                throw dbErr;
            }
        }

        // 9. Find internal Payment record by order ID
        const payment = await Payment.findOne({ orderId: razorpayOrderId });
        if (!payment) {
            console.warn(`[Webhook] Order ${razorpayOrderId} not found in internal billing records`);
            await WebhookEvent.findOneAndUpdate(
                { eventId, attempts: currentAttempt },
                { $set: { status: "ignored", errorMessage: "Order not found in internal billing records" } }
            );
            return res.status(200).json({
                status: "ignored",
                message: "Order not found in internal billing records"
            });
        }

        // 10. Amount and currency verification (paise to INR)
        if (razorpayAmount !== payment.amount * 100) {
            await WebhookEvent.findOneAndUpdate(
                { eventId, attempts: currentAttempt },
                { $set: { status: "failed", errorMessage: "Payment amount mismatch" } }
            );
            return res.status(400).json({ message: "Payment amount mismatch" });
        }

        if (razorpayCurrency !== (payment.currency || "INR")) {
            await WebhookEvent.findOneAndUpdate(
                { eventId, attempts: currentAttempt },
                { $set: { status: "failed", errorMessage: "Payment currency mismatch" } }
            );
            return res.status(400).json({ message: "Payment currency mismatch" });
        }

        // 11. Reconcile Payment and WebhookEvent with Auth Service (Fenced by currentAttempt)
        const reconciliation = await processPaymentReconciliation({
            eventId,
            orderId: razorpayOrderId,
            paymentId: razorpayPaymentId,
            currentAttempt,
            existingPayment: payment,
            requestId: req.requestId
        });

        return res.status(200).json(reconciliation);
    } catch (error) {
        const status = error.response?.status || error.statusCode || 500;
        const msg = (error.response?.data?.message || error.message || error).toString().slice(0, 500);
        console.error(`[Webhook Top Error] status: ${status}, message: ${msg}`);
        return res.status(status).json({ message: `Webhook processing error: ${msg}` });
    }
};

/**
 * Shared internal helper to reconcile a payment event with Auth Service and internal Payment record.
 * Fenced strictly by currentAttempt to prevent stale workers from overwriting newer state.
 */
export const processPaymentReconciliation = async ({ eventId, orderId, paymentId, currentAttempt, existingPayment = null, requestId = null }) => {
    // 1. Find internal Payment record by order ID
    const payment = existingPayment || (await Payment.findOne({ orderId }));
    if (!payment) {
        console.warn(`[Webhook Reconciliation] Order ${orderId} not found in internal billing records`);
        await WebhookEvent.findOneAndUpdate(
            { eventId, attempts: currentAttempt },
            { $set: { status: "ignored", errorMessage: "Order not found in internal billing records" } }
        );
        return {
            status: "ignored",
            message: "Order not found in internal billing records"
        };
    }

    // 2. Idempotency Check on Billing record: if already paid, return early
    if (payment.status === "paid") {
        await WebhookEvent.findOneAndUpdate(
            { eventId, attempts: currentAttempt },
            { $set: { status: "completed", completedAt: new Date(), errorMessage: null } }
        );
        return {
            success: true,
            status: "completed",
            message: "Payment already processed",
            alreadyProcessed: true
        };
    }

    // 3. Auth Service integration: derive benefits strictly from trusted internal Payment record
    const internalSecret = process.env.INTERNAL_SERVICE_SECRET;
    if (!internalSecret) {
        await WebhookEvent.findOneAndUpdate(
            { eventId, attempts: currentAttempt },
            { $set: { status: "failed", errorMessage: "Internal service authentication configuration missing" } }
        );
        const err = new Error("Internal service authentication configuration is missing");
        err.statusCode = 500;
        throw err;
    }

    let authRes;
    try {
        authRes = await axios.post(`${process.env.AUTH_SERVICE}/update-plan`, {
            userId: payment.userId,
            plan: payment.plan,
            credits: payment.credits,
            paymentId
        }, {
            headers: {
                "x-internal-secret": internalSecret,
                ...(requestId ? { "x-request-id": requestId } : {})
            },
            timeout: Number(process.env.INTERNAL_HTTP_TIMEOUT_MS) || 10000
        });
    } catch (authErr) {
        const authStatus = authErr.response?.status || 500;
        const authMsg = (authErr.response?.data?.message || authErr.message || "Auth Service call failed").toString().slice(0, 500);

        await WebhookEvent.findOneAndUpdate(
            { eventId, attempts: currentAttempt },
            { $set: { status: "failed", errorMessage: authMsg } }
        );

        console.error(`[Webhook Auth Error] status: ${authStatus}, message: ${authMsg}`);
        const err = new Error(authMsg);
        err.statusCode = authStatus;
        err.response = { status: authStatus, data: { message: authMsg } };
        throw err;
    }

    // 4. Atomically update Payment record status to "paid"
    try {
        payment.status = "paid";
        payment.paymentId = paymentId;
        await payment.save();
    } catch (dbError) {
        if (dbError.code !== 11000) {
            await WebhookEvent.findOneAndUpdate(
                { eventId, attempts: currentAttempt },
                { $set: { status: "failed", errorMessage: "Database error saving payment status" } }
            );
            throw dbError;
        }
    }

    // 5. Mark WebhookEvent as completed (fenced by currentAttempt)
    await WebhookEvent.findOneAndUpdate(
        { eventId, attempts: currentAttempt },
        { $set: { status: "completed", completedAt: new Date(), errorMessage: null } }
    );

    return {
        success: true,
        status: "completed",
        message: "Webhook payment reconciled successfully",
        user: authRes.data?.user
    };
};

/**
 * Scans and recovers stale "processing" WebhookEvents without requiring a new Razorpay webhook delivery.
 * Uses atomic conditional findOneAndUpdate with attempt counter fencing to safely reclaim events.
 */
export const reconcileStaleWebhookEvents = async ({
    staleThresholdMs = STALE_LOCK_THRESHOLD_MS,
    WebhookEventModel = WebhookEvent
} = {}) => {
    const now = Date.now();
    const staleDate = new Date(now - staleThresholdMs);

    const staleQuery = WebhookEventModel.find({
        status: "processing",
        lastAttemptAt: { $lt: staleDate }
    });
    if (typeof staleQuery.select === "function") {
        staleQuery.select({ eventId: 1, orderId: 1, paymentId: 1, attempts: 1 });
    }
    if (typeof staleQuery.limit === "function") {
        staleQuery.limit(50);
    }
    const staleEvents = typeof staleQuery.lean === "function"
        ? await staleQuery.lean()
        : await staleQuery;

    const results = [];
    for (const event of staleEvents) {
        // Atomic conditional reclaim with fencing increment
        const reclaimed = await WebhookEventModel.findOneAndUpdate(
            {
                eventId: event.eventId,
                status: "processing",
                attempts: event.attempts,
                lastAttemptAt: { $lt: staleDate }
            },
            {
                $set: { lastAttemptAt: new Date(), errorMessage: null },
                $inc: { attempts: 1 }
            },
            { new: true }
        );

        if (!reclaimed) continue; // Claimed or updated by another worker concurrently

        try {
            const outcome = await processPaymentReconciliation({
                eventId: reclaimed.eventId,
                orderId: reclaimed.orderId,
                paymentId: reclaimed.paymentId,
                currentAttempt: reclaimed.attempts
            });
            results.push({ eventId: reclaimed.eventId, status: "reconciled", outcome });
        } catch (err) {
            results.push({ eventId: reclaimed.eventId, status: "failed", error: err.message });
        }
    }
    return results;
};

/**
 * Starts the background recovery worker for stale webhook events.
 * Runs immediately on startup to recover any events stranded across container/service restarts,
 * and schedules periodic sweeps.
 */
export const startWebhookRecoveryWorker = ({ intervalMs = 60000, runImmediately = true, staleThresholdMs = STALE_LOCK_THRESHOLD_MS } = {}) => {
    let currentSweepPromise = null;

    const sweep = async () => {
        if (currentSweepPromise) return currentSweepPromise;
        currentSweepPromise = (async () => {
            try {
                return await reconcileStaleWebhookEvents({ staleThresholdMs });
            } catch (err) {
                console.error("[Webhook Recovery Worker] Error running recovery sweep:", err.message);
                return [];
            } finally {
                currentSweepPromise = null;
            }
        })();
        return currentSweepPromise;
    };

    if (runImmediately) {
        sweep().catch(err => console.error("[Webhook Recovery Worker] Initial sweep error:", err));
    }

    const timer = setInterval(sweep, intervalMs);
    if (timer && timer.unref) {
        timer.unref();
    }

    return {
        stop: () => clearInterval(timer),
        sweep
    };
};
import mongoose from "mongoose";

/**
 * ============================================================================
 * WEBHOOK EVENT MONGOOSE SCHEMA & MODEL
 * ============================================================================
 * Tracks incoming Razorpay webhook delivery events for deduplication,
 * atomic processing reservation, optimistic fencing, and crash-safe recovery.
 *
 * Status Lifecycle:
 * - "processing": Event atomically reserved and actively being reconciled.
 * - "completed": Payment verified, benefits confirmed, terminal immutable state.
 * - "failed": Transient failure occurred; eligible for retry.
 * - "ignored": Untracked order or unsupported event; terminal state.
 * ============================================================================
 */
const webhookEventSchema = new mongoose.Schema({
    eventId: {
        type: String,
        required: true,
        unique: true,
        index: true,
        trim: true
    },
    eventType: {
        type: String,
        required: true,
        index: true
    },
    orderId: {
        type: String,
        index: true
    },
    paymentId: {
        type: String,
        index: true
    },
    status: {
        type: String,
        enum: ["processing", "completed", "failed", "ignored"],
        default: "processing"
    },
    attempts: {
        type: Number,
        default: 1
    },
    lastAttemptAt: {
        type: Date,
        default: Date.now
    },
    completedAt: {
        type: Date
    },
    errorMessage: {
        type: String,
        maxlength: 500
    }
}, {
    timestamps: true
});

webhookEventSchema.index({ status: 1, lastAttemptAt: 1 });

const WebhookEvent = mongoose.model("WebhookEvent", webhookEventSchema);
export default WebhookEvent;

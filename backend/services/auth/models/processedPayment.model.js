import mongoose from "mongoose";

/**
 * ============================================================================
 * PROCESSED PAYMENT MODEL (Global Payment Idempotency)
 * ============================================================================
 * Purpose:
 * - Enforces database-level global uniqueness of Razorpay payment IDs.
 * - Prevents the same payment ID from ever granting credits to multiple users.
 * - Manages payment lifecycle states ("processing", "completed", "failed").
 * ============================================================================
 */
const processedPaymentSchema = new mongoose.Schema({
    paymentId: {
        type: String,
        required: true,
        unique: true,
        index: true
    },
    userId: {
        type: String,
        required: true,
        index: true
    },
    plan: {
        type: String,
        required: true
    },
    credits: {
        type: Number,
        required: true
    },
    status: {
        type: String,
        enum: ["processing", "completed", "failed"],
        default: "processing"
    }
}, {
    timestamps: true
});

const ProcessedPayment = mongoose.model("ProcessedPayment", processedPaymentSchema);
export default ProcessedPayment;

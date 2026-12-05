import test, { after } from "node:test";
import assert from "node:assert/strict";

const prevKeyId = process.env.RAZORPAY_KEY_ID;
const prevKeySecret = process.env.RAZORPAY_KEY_SECRET;
process.env.RAZORPAY_KEY_ID ||= "rzp_test_dummy";
process.env.RAZORPAY_KEY_SECRET ||= "rzp_secret_dummy";

const { default: WebhookEvent } = await import("../models/webhookEvent.model.js");
const { default: Payment } = await import("../models/payment.model.js");
const { reconcileStaleWebhookEvents } = await import("../controllers/billing.controller.js");

after(() => {
    if (prevKeyId === undefined) delete process.env.RAZORPAY_KEY_ID;
    else process.env.RAZORPAY_KEY_ID = prevKeyId;

    if (prevKeySecret === undefined) delete process.env.RAZORPAY_KEY_SECRET;
    else process.env.RAZORPAY_KEY_SECRET = prevKeySecret;
});

test("4B2: WebhookEvent and Payment schemas declare expected query indexes", () => {
    const webhookIndexes = WebhookEvent.schema.indexes();
    assert.ok(
        webhookIndexes.some(([spec]) => spec.status === 1 && spec.lastAttemptAt === 1),
        "Expected compound index { status: 1, lastAttemptAt: 1 } on WebhookEvent"
    );

    const paymentIndexes = Payment.schema.indexes();
    assert.ok(
        paymentIndexes.some(([spec]) => spec.paymentId === 1),
        "Expected paymentId index on Payment"
    );
});

test("4B2: reconcileStaleWebhookEvents projects minimal fields and uses lean()", async () => {
    const ops = { filter: null, select: null, limit: null, lean: false };
    const FakeWebhookEventModel = {
        find(filter) {
            ops.filter = filter;
            const query = {
                select(fields) {
                    ops.select = fields;
                    return query;
                },
                limit(n) {
                    ops.limit = n;
                    return query;
                },
                lean() {
                    ops.lean = true;
                    return Promise.resolve([]);
                }
            };
            return query;
        }
    };

    const results = await reconcileStaleWebhookEvents({
        staleThresholdMs: 60_000,
        WebhookEventModel: FakeWebhookEventModel
    });

    assert.deepEqual(results, []);
    assert.equal(ops.filter.status, "processing");
    assert.ok(ops.filter.lastAttemptAt.$lt instanceof Date);
    assert.deepEqual(ops.select, { eventId: 1, orderId: 1, paymentId: 1, attempts: 1 });
    assert.equal(ops.limit, 50);
    assert.equal(ops.lean, true);
});

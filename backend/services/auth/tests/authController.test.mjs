import test, { after } from "node:test";
import assert from "node:assert/strict";

const sharedRedisModule = await import("../../../shared/redis/redis.js");
const {
    createDeductCreditsHandler,
    createUpdateUserPaymentHandler
} = await import("../controllers/auth.controller.js");

after(() => {
    try {
        sharedRedisModule.default?.disconnect?.();
    } catch {
        // Ignore cleanup errors during test teardown
    }
});

const createMockRes = () => ({
    statusCode: 200,
    body: null,
    status(code) {
        this.statusCode = code;
        return this;
    },
    json(payload) {
        this.body = payload;
        return this;
    }
});

test("4B2: deductCredits uses projected fields, lean(), and exists() without full user hydration", async () => {
    const userId = "507f1f77bcf86cd799439011";
    const ops = { select: null, lean: false, existsCalls: 0, findByIdCalls: 0 };
    const syncedUsers = [];

    const UserModel = {
        findOneAndUpdate() {
            const q = {
                select(fields) {
                    ops.select = fields;
                    return q;
                },
                lean() {
                    ops.lean = true;
                    return Promise.resolve({
                        _id: userId,
                        name: "Test",
                        email: "t@example.com",
                        avatar: "a.png",
                        plan: "free",
                        credits: 90,
                        totalCredits: 100,
                        planExpiresAt: null
                    });
                }
            };
            return q;
        },
        async exists() {
            ops.existsCalls += 1;
            return null;
        },
        async findById() {
            ops.findByIdCalls += 1;
            return null;
        }
    };

    const handler = createDeductCreditsHandler({
        UserModel,
        syncSessionFn: async (u) => {
            syncedUsers.push(u);
        }
    });

    const res = createMockRes();
    await handler({ body: { userId, agent: "coding" } }, res);

    assert.equal(res.statusCode, 200);
    assert.equal(res.body.credits, 90);
    assert.equal(ops.lean, true);
    assert.deepEqual(ops.select, {
        _id: 1,
        name: 1,
        email: 1,
        avatar: 1,
        plan: 1,
        credits: 1,
        totalCredits: 1,
        planExpiresAt: 1
    });
    assert.equal(syncedUsers.length, 1);

    // Insufficient-credit fallback checks User.exists() rather than User.findById()
    const insufficientHandler = createDeductCreditsHandler({
        UserModel: {
            findOneAndUpdate() {
                const q = {
                    select() { return q; },
                    lean() { return Promise.resolve(null); }
                };
                return q;
            },
            async exists() {
                ops.existsCalls += 1;
                return { _id: userId };
            },
            async findById() {
                ops.findByIdCalls += 1;
                throw new Error("Should not call findById when exists() is available");
            }
        },
        syncSessionFn: async () => {}
    });

    const failRes = createMockRes();
    await insufficientHandler({ body: { userId, agent: "coding" } }, failRes);
    assert.equal(failRes.statusCode, 400);
    assert.equal(failRes.body.message, "Not enough credits");
    assert.equal(ops.existsCalls, 1);
    assert.equal(ops.findByIdCalls, 0);
});

test("4B2: updateUserPayment uses lean() for atomic user updates and completed lookups", async () => {
    const userId = "507f1f77bcf86cd799439012";
    const leanFlags = [];
    const savedDocs = [];

    const UserModel = {
        findOneAndUpdate() {
            return {
                lean() {
                    leanFlags.push("findOneAndUpdate");
                    return Promise.resolve({
                        _id: userId,
                        name: "Pro User",
                        email: "pro@example.com",
                        avatar: "a.png",
                        plan: "pro",
                        credits: 1100,
                        totalCredits: 1100,
                        planExpiresAt: new Date()
                    });
                }
            };
        },
        findById() {
            return {
                lean() {
                    leanFlags.push("findById");
                    return Promise.resolve({ _id: userId, plan: "pro", credits: 1100 });
                }
            };
        }
    };

    const ProcessedPaymentModel = {
        async create(doc) {
            return {
                ...doc,
                async save() {
                    savedDocs.push({ ...this });
                }
            };
        }
    };

    const handler = createUpdateUserPaymentHandler({
        UserModel,
        ProcessedPaymentModel,
        syncSessionFn: async () => {}
    });

    const res = createMockRes();
    await handler(
        {
            body: {
                userId,
                plan: "pro",
                credits: 1000,
                paymentId: "pay_test_123"
            }
        },
        res
    );

    assert.equal(res.statusCode, 200);
    assert.equal(res.body.success, true);
    assert.equal(res.body.user.plan, "pro");
    assert.deepEqual(leanFlags, ["findOneAndUpdate"]);
    assert.equal(savedDocs[0].status, "completed");
});

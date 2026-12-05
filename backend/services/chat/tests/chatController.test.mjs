import test from "node:test";
import assert from "node:assert/strict";
import Conversation from "../models/conversation.model.js";
import Message from "../models/message.model.js";
import {
    createConversationHandler,
    deleteConversationHandler,
    getConversationsHandler,
    getMessagesHandler,
    saveMessageHandler,
    saveMessagesHandler,
    updateConversationHandler
} from "../controllers/chat.controller.js";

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

/**
 * Wraps the real Mongoose Conversation schema without requiring a live MongoDB
 * daemon so schema defaults ("New Chat") and created field assignment execute faithfully.
 */
const createSchemaBackedConversationModel = (recordedInputs) => ({
    async create(docData) {
        recordedInputs.push(docData);
        const doc = new Conversation(docData);
        await doc.validate();
        return doc.toObject();
    }
});

test("createConversation saves explicit trimmed title during initial creation", async () => {
    const createInputs = [];
    const handler = createConversationHandler({
        ConversationModel: createSchemaBackedConversationModel(createInputs)
    });

    const res = createMockRes();
    await handler(
        {
            headers: { "x-user-id": "user-1" },
            body: { title: "  Write a Java program to print Hello World  " }
        },
        res
    );

    assert.equal(res.statusCode, 200);
    assert.equal(res.body.userId, "user-1");
    assert.equal(res.body.title, "Write a Java program to print Hello World");
    assert.deepEqual(createInputs, [
        { userId: "user-1", title: "Write a Java program to print Hello World" }
    ]);
});

test("createConversation preserves 'New Chat' default when title is omitted, empty, whitespace, or non-string", async () => {
    const variants = [
        undefined,
        {},
        { title: "" },
        { title: "   \t\n " },
        { title: null },
        { title: 12345 },
        { title: { $ne: "" } }
    ];

    for (const body of variants) {
        const createInputs = [];
        const handler = createConversationHandler({
            ConversationModel: createSchemaBackedConversationModel(createInputs)
        });

        const res = createMockRes();
        await handler({ headers: { "x-user-id": "user-2" }, body }, res);

        assert.equal(res.statusCode, 200);
        assert.equal(res.body.userId, "user-2");
        assert.equal(res.body.title, "New Chat");
        assert.deepEqual(createInputs, [{ userId: "user-2" }]);
    }
});

test("createConversation rejects missing user identity with 401", async () => {
    const createInputs = [];
    const handler = createConversationHandler({
        ConversationModel: createSchemaBackedConversationModel(createInputs)
    });

    const res = createMockRes();
    await handler({ headers: {}, body: { title: "Hello" } }, res);

    assert.equal(res.statusCode, 401);
    assert.equal(createInputs.length, 0);
});

const createChainableQueryMock = (records, log = []) => {
    const ops = { filter: null, select: null, sort: null, limit: null, lean: false };
    const query = {
        select(fields) {
            ops.select = fields;
            return query;
        },
        sort(sortSpec) {
            ops.sort = sortSpec;
            return query;
        },
        limit(n) {
            ops.limit = n;
            return query;
        },
        lean() {
            ops.lean = true;
            return query;
        },
        then(resolve, reject) {
            log.push({ ...ops });
            return Promise.resolve().then(() => {
                let rows = typeof records === "function" ? records(ops) : [...records];
                if (ops.sort && typeof ops.sort === "object") {
                    const [[field, dir]] = Object.entries(ops.sort);
                    rows.sort((a, b) => {
                        const av = a[field] instanceof Date ? a[field].getTime() : new Date(a[field] || 0).getTime();
                        const bv = b[field] instanceof Date ? b[field].getTime() : new Date(b[field] || 0).getTime();
                        return dir >= 0 ? av - bv : bv - av;
                    });
                }
                if (typeof ops.limit === "number") {
                    rows = rows.slice(0, ops.limit);
                }
                if (ops.select && typeof ops.select === "object") {
                    const excludeKeys = Object.entries(ops.select)
                        .filter(([, v]) => v === 0)
                        .map(([k]) => k);
                    if (excludeKeys.length > 0) {
                        rows = rows.map((row) => {
                            const cloned = structuredClone(row);
                            if (excludeKeys.includes("artifacts.files.content") && Array.isArray(cloned.artifacts)) {
                                cloned.artifacts = cloned.artifacts.map((a) => ({
                                    ...a,
                                    files: Array.isArray(a.files)
                                        ? a.files.map(({ content: _c, ...rest }) => rest)
                                        : a.files
                                }));
                            }
                            if (excludeKeys.includes("artifacts.code") && Array.isArray(cloned.artifacts)) {
                                cloned.artifacts = cloned.artifacts.map(({ code: _code, ...rest }) => rest);
                            }
                            if (excludeKeys.includes("__v")) {
                                delete cloned.__v;
                            }
                            return cloned;
                        });
                    }
                }
                return rows;
            }).then(resolve, reject);
        }
    };
    return query;
};

test("4B2: getConversations, updateConversation, and deleteConversation use lean/minimal projections and enforce ownership", async () => {
    const convLog = [];
    const deleteMsgFilters = [];
    const convId = "507f1f77bcf86cd799439011";

    const fakeConvModel = {
        find(filter) {
            convLog.push({ op: "find", filter });
            return createChainableQueryMock([
                { _id: convId, userId: "u1", title: "Older", updatedAt: "2026-01-01T00:00:00Z" },
                { _id: "507f1f77bcf86cd799439012", userId: "u1", title: "Newer", updatedAt: "2026-01-02T00:00:00Z" }
            ], convLog);
        },
        findOneAndUpdate(filter, update, opts) {
            convLog.push({ op: "findOneAndUpdate", filter, update, opts });
            const q = {
                leanCalled: false,
                lean() {
                    this.leanCalled = true;
                    return Promise.resolve({ _id: filter._id, userId: filter.userId, title: update.title });
                }
            };
            return q;
        },
        findOneAndDelete(filter) {
            convLog.push({ op: "findOneAndDelete", filter });
            const state = { select: null, lean: false };
            const q = {
                select(fields) { state.select = fields; return q; },
                lean() {
                    state.lean = true;
                    convLog.push({ op: "findOneAndDelete:exec", ...state });
                    return Promise.resolve({ _id: filter._id });
                }
            };
            return q;
        }
    };

    const listRes = createMockRes();
    await getConversationsHandler({ ConversationModel: fakeConvModel })(
        { headers: { "x-user-id": "u1" } },
        listRes
    );
    assert.equal(listRes.statusCode, 200);
    assert.equal(listRes.body[0].title, "Newer");
    assert.equal(convLog[1].lean, true);
    assert.deepEqual(convLog[1].sort, { updatedAt: -1 });

    const updRes = createMockRes();
    await updateConversationHandler({ ConversationModel: fakeConvModel })(
        { headers: { "x-user-id": "u1" }, body: { id: convId, title: "Renamed" } },
        updRes
    );
    assert.equal(updRes.statusCode, 200);
    assert.equal(updRes.body.title, "Renamed");

    const delRes = createMockRes();
    await deleteConversationHandler({
        ConversationModel: fakeConvModel,
        MessageModel: {
            async deleteMany(f) {
                deleteMsgFilters.push(f);
                return { deletedCount: 2 };
            }
        }
    })({ headers: { "x-user-id": "u1" }, params: { id: convId }, body: {} }, delRes);
    assert.equal(delRes.statusCode, 200);
    const delExec = convLog.find((c) => c.op === "findOneAndDelete:exec");
    assert.equal(delExec.lean, true);
    assert.deepEqual(delExec.select, { _id: 1 });
    assert.deepEqual(deleteMsgFilters, [{ conversationId: convId }]);
});

test("4B2: getMessages and saveMessage use Conversation.exists, preserve full frontend artifacts by default, and support lean projection + bounded head/tail queries", async () => {
    const convId = "507f1f77bcf86cd799439021";
    const existsCalls = [];
    const queryOpsLog = [];

    const fullMessages = Array.from({ length: 12 }, (_, idx) => ({
        _id: `msg-${idx + 1}`,
        conversationId: convId,
        role: idx % 2 === 0 ? "user" : "assistant",
        content: idx === 0 ? "My project is MindSkill." : `Message ${idx + 1}`,
        createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, idx)).toISOString(),
        ...(idx === 5
            ? {
                artifacts: [
                    {
                        id: 1,
                        type: "Projects",
                        title: "App",
                        files: [{ name: "index.html", content: "<h1>Big HTML body</h1>" }]
                    }
                ]
            }
            : {})
    }));

    const ConversationModel = {
        async exists(filter) {
            existsCalls.push(filter);
            return filter.userId === "u-owner" ? { _id: filter._id } : null;
        },
        async findOne() {
            throw new Error("Should prefer lightweight exists() when available");
        }
    };

    const MessageModel = {
        find(filter) {
            const matching = fullMessages.filter((m) => {
                if (m.conversationId !== filter.conversationId) return false;
                if (filter.createdAt?.$lte) {
                    return new Date(m.createdAt).getTime() <= new Date(filter.createdAt.$lte).getTime();
                }
                return true;
            });
            return createChainableQueryMock(matching, queryOpsLog);
        },
        async create(doc) {
            return { _id: "new-msg", ...doc };
        }
    };

    // 1. Default frontend path: returns ALL messages and FULL artifact file content with .lean()
    const defaultRes = createMockRes();
    await getMessagesHandler({ ConversationModel, MessageModel })(
        { headers: { "x-user-id": "u-owner" }, params: { conversationId: convId }, query: {} },
        defaultRes
    );
    assert.equal(defaultRes.statusCode, 200);
    assert.equal(defaultRes.body.length, 12);
    assert.equal(defaultRes.body[5].artifacts[0].files[0].content, "<h1>Big HTML body</h1>");
    assert.equal(queryOpsLog[0].lean, true);
    assert.equal(queryOpsLog[0].select, null);

    // 2. Bounded agent context path: excludes artifact content and returns head + tail in chronological order without duplicates
    queryOpsLog.length = 0;
    const boundedRes = createMockRes();
    await getMessagesHandler({ ConversationModel, MessageModel })(
        {
            headers: { "x-user-id": "u-owner" },
            params: { conversationId: convId },
            query: { excludeArtifactContent: "true", tailLimit: "4", headLimit: "3" }
        },
        boundedRes
    );
    assert.equal(boundedRes.statusCode, 200);
    assert.deepEqual(
        boundedRes.body.map((m) => m._id),
        ["msg-1", "msg-2", "msg-3", "msg-9", "msg-10", "msg-11", "msg-12"]
    );
    assert.equal(queryOpsLog.length, 2);
    assert.equal(queryOpsLog[0].lean, true);
    assert.equal(queryOpsLog[1].lean, true);
    assert.equal(queryOpsLog[0].select["artifacts.files.content"], 0);

    // 3. Projection strips artifacts.files.content while keeping filename metadata
    queryOpsLog.length = 0;
    const lightFullRes = createMockRes();
    await getMessagesHandler({ ConversationModel, MessageModel })(
        {
            headers: { "x-user-id": "u-owner" },
            params: { conversationId: convId },
            query: { excludeArtifactContent: "true" }
        },
        lightFullRes
    );
    assert.equal(lightFullRes.statusCode, 200);
    assert.equal(lightFullRes.body[5].artifacts[0].files[0].name, "index.html");
    assert.equal(lightFullRes.body[5].artifacts[0].files[0].content, undefined);

    // 4. IDOR / non-owner still gets 404 via exists()
    const idorRes = createMockRes();
    await getMessagesHandler({ ConversationModel, MessageModel })(
        { headers: { "x-user-id": "attacker" }, params: { conversationId: convId }, query: {} },
        idorRes
    );
    assert.equal(idorRes.statusCode, 404);
    assert.equal(existsCalls.length, 4);

    // 5. saveMessage uses exists() ownership check cleanly
    const saveRes = createMockRes();
    await saveMessageHandler({ ConversationModel, MessageModel })(
        { headers: { "x-user-id": "u-owner" }, body: { conversationId: convId, role: "user", content: "Hi" } },
        saveRes
    );
    assert.equal(saveRes.statusCode, 200);
    assert.equal(saveRes.body.content, "Hi");

    // 6. Verify Mongoose indexes exist on Conversation & Message schemas
    const convIndexes = Conversation.schema.indexes();
    assert.ok(convIndexes.some(([spec]) => spec.userId === 1 && spec.updatedAt === -1));
    const msgIndexes = Message.schema.indexes();
    assert.ok(msgIndexes.some(([spec]) => spec.conversationId === 1 && spec.createdAt === 1));
});

test("4B2: getMessages recoveryMode retrieves only the latest relevant artifact/outline assistant message with lean + select", async () => {
    const convId = "507f1f77bcf86cd799439031";
    const queryOpsLog = [];
    const seenFilters = [];

    const messages = [
        {
            _id: "m1",
            conversationId: convId,
            role: "user",
            content: "Build v1 app",
            createdAt: "2026-01-01T00:00:01Z"
        },
        {
            _id: "m2",
            conversationId: convId,
            role: "assistant",
            content: "Generated v1",
            artifacts: [{ id: 1, type: "Projects", title: "v1", files: [{ name: "index.html", content: "<h1>v1</h1>" }] }],
            createdAt: "2026-01-01T00:00:02Z"
        },
        {
            _id: "m3",
            conversationId: convId,
            role: "assistant",
            content: "# ✅ PDF Generated Successfully\n\n## Document Outline\n1. **Intro**: v1",
            createdAt: "2026-01-01T00:00:03Z"
        },
        {
            _id: "m4",
            conversationId: convId,
            role: "assistant",
            content: "Generated v2",
            artifacts: [
                { id: 2, type: "Projects", title: "v2-a", files: [{ name: "style.css", content: "body{}" }] },
                { id: 3, type: "Projects", title: "v2-b", files: [{ name: "index.html", content: "<h1>v2</h1>" }] }
            ],
            createdAt: "2026-01-01T00:00:04Z"
        },
        {
            _id: "m5",
            conversationId: convId,
            role: "assistant",
            content: "# 📊 Presentation Generated Successfully\n\n## Slide Outline (1 slides)\n- Slide 1: **Title** — Body",
            createdAt: "2026-01-01T00:00:05Z"
        }
    ];

    const ConversationModel = {
        async exists(filter) {
            return filter.userId === "u-owner" ? { _id: filter._id } : null;
        }
    };

    const MessageModel = {
        find(filter) {
            seenFilters.push(filter);
            const matching = messages.filter((m) => {
                if (m.conversationId !== filter.conversationId) return false;
                if (filter.role && m.role !== filter.role) return false;
                if (filter["artifacts.0"]?.$exists) {
                    return Array.isArray(m.artifacts) && m.artifacts.length > 0;
                }
                if (filter.content?.$regex) {
                    const re = new RegExp(filter.content.$regex, filter.content.$options || "");
                    return re.test(m.content || "");
                }
                return true;
            });
            return createChainableQueryMock(matching, queryOpsLog);
        }
    };

    const handler = getMessagesHandler({ ConversationModel, MessageModel });

    // 1. Coding artifact recovery loads only 1 latest artifact-bearing assistant message and preserves artifact ordering
    const codeRes = createMockRes();
    await handler(
        { headers: { "x-user-id": "u-owner" }, params: { conversationId: convId }, query: { recoveryMode: "latest_artifact" } },
        codeRes
    );
    assert.equal(codeRes.statusCode, 200);
    assert.equal(codeRes.body.length, 1);
    assert.equal(codeRes.body[0]._id, "m4");
    assert.deepEqual(codeRes.body[0].artifacts.map((a) => a.title), ["v2-a", "v2-b"]);
    assert.equal(queryOpsLog[0].lean, true);
    assert.equal(queryOpsLog[0].limit, 1);
    assert.deepEqual(queryOpsLog[0].sort, { createdAt: -1 });
    assert.deepEqual(queryOpsLog[0].select, { role: 1, content: 1, artifacts: 1, createdAt: 1, updatedAt: 1 });
    assert.deepEqual(seenFilters[0]["artifacts.0"], { $exists: true });

    // 2. PDF outline recovery loads only the latest PDF outline message
    queryOpsLog.length = 0;
    const pdfRes = createMockRes();
    await handler(
        { headers: { "x-user-id": "u-owner" }, params: { conversationId: convId }, query: { recoveryMode: "latest_pdf_outline" } },
        pdfRes
    );
    assert.equal(pdfRes.statusCode, 200);
    assert.equal(pdfRes.body.length, 1);
    assert.equal(pdfRes.body[0]._id, "m3");
    assert.equal(queryOpsLog[0].limit, 1);
    assert.equal(queryOpsLog[0].lean, true);

    // 3. PPT outline recovery loads only the latest PPT outline message
    queryOpsLog.length = 0;
    const pptRes = createMockRes();
    await handler(
        { headers: { "x-user-id": "u-owner" }, params: { conversationId: convId }, query: { recoveryMode: "latest_ppt_outline" } },
        pptRes
    );
    assert.equal(pptRes.statusCode, 200);
    assert.equal(pptRes.body.length, 1);
    assert.equal(pptRes.body[0]._id, "m5");
    assert.equal(queryOpsLog[0].limit, 1);
    assert.equal(queryOpsLog[0].lean, true);

    // 4. IDOR protection still blocks non-owners on recoveryMode
    const idorRes = createMockRes();
    await handler(
        { headers: { "x-user-id": "attacker" }, params: { conversationId: convId }, query: { recoveryMode: "latest_artifact" } },
        idorRes
    );
    assert.equal(idorRes.statusCode, 404);
});

test("4B3: saveMessages persists ordered batch with single ownership check, monotonic timestamps, idempotency, and failure safety", async () => {
    const convId = "507f1f77bcf86cd799439099";
    let existsCalls = 0;
    const stored = [];

    const ConversationModel = {
        async exists(filter) {
            existsCalls += 1;
            return filter.userId === "u-owner" && filter._id === convId ? { _id: convId } : null;
        }
    };

    const MessageModel = {
        async insertMany(docs) {
            const inserted = [];
            for (const d of docs) {
                if (
                    d.clientMessageId &&
                    stored.some(
                        (s) =>
                            String(s.conversationId) === String(d.conversationId) &&
                            s.clientMessageId === d.clientMessageId
                    )
                ) {
                    const err = new Error("E11000 duplicate key");
                    err.code = 11000;
                    throw err;
                }
                const doc = new Message(d);
                await doc.validate();
                const obj = doc.toObject();
                stored.push(obj);
                inserted.push(obj);
            }
            return inserted;
        },
        find(filter) {
            const matching = stored.filter((m) => {
                if (String(m.conversationId) !== String(filter.conversationId)) return false;
                if (filter.clientMessageId?.$in) {
                    return filter.clientMessageId.$in.includes(m.clientMessageId);
                }
                return true;
            });
            return createChainableQueryMock(matching);
        }
    };

    const handler = saveMessagesHandler({ ConversationModel, MessageModel });

    // 1. Validating 401, 404, 400 guards without touching DB
    const unauthRes = createMockRes();
    await handler({ headers: {}, body: { conversationId: convId, messages: [{ role: "user", content: "Hi" }] } }, unauthRes);
    assert.equal(unauthRes.statusCode, 401);

    const badRoleRes = createMockRes();
    await handler(
        { headers: { "x-user-id": "u-owner" }, body: { conversationId: convId, messages: [{ role: "system", content: "Hi" }] } },
        badRoleRes
    );
    assert.equal(badRoleRes.statusCode, 400);

    const idorRes = createMockRes();
    await handler(
        { headers: { "x-user-id": "attacker" }, body: { conversationId: convId, messages: [{ role: "user", content: "Hi" }] } },
        idorRes
    );
    assert.equal(idorRes.statusCode, 404);

    // 2. Normal turn batch save: single ownership check + strictly monotonic timestamps + artifacts preserved
    existsCalls = 0;
    const sameTs = "2026-02-01T12:00:00.000Z";
    const batchPayload = {
        conversationId: convId,
        messages: [
            { role: "user", content: "Build button", clientMessageId: "turn-1:user", createdAt: sameTs },
            {
                role: "assistant",
                content: "Here is your button",
                images: ["https://cdn.example.com/btn.png"],
                artifacts: [{ id: 1, type: "Code", title: "Btn", files: [{ name: "index.html", content: "<button/>" }] }],
                clientMessageId: "turn-1:assistant",
                createdAt: sameTs
            }
        ]
    };

    const okRes = createMockRes();
    await handler({ headers: { "x-user-id": "u-owner" }, body: batchPayload }, okRes);
    assert.equal(okRes.statusCode, 200);
    assert.equal(okRes.body.success, true);
    assert.equal(okRes.body.insertedCount, 2);
    assert.equal(existsCalls, 1);
    assert.equal(okRes.body.messages[0].role, "user");
    assert.equal(okRes.body.messages[1].role, "assistant");
    assert.ok(
        new Date(okRes.body.messages[1].createdAt).getTime() > new Date(okRes.body.messages[0].createdAt).getTime(),
        "Assistant message createdAt must be strictly greater than user message createdAt"
    );
    assert.equal(okRes.body.messages[1].artifacts[0].files[0].content, "<button/>");

    // 3. Full retry with same clientMessageIds produces zero duplicates
    const retryRes = createMockRes();
    await handler({ headers: { "x-user-id": "u-owner" }, body: batchPayload }, retryRes);
    assert.equal(retryRes.statusCode, 200);
    assert.equal(stored.length, 2);
    assert.equal(retryRes.body.messages.length, 2);

    // 4. Partial-failure retry (user saved earlier, assistant missing) inserts only assistant and keeps order
    stored.push({
        _id: "partial-user",
        conversationId: convId,
        role: "user",
        content: "Half turn",
        clientMessageId: "turn-2:user",
        createdAt: new Date("2026-02-01T12:01:00.000Z")
    });
    const partialRetryRes = createMockRes();
    await handler(
        {
            headers: { "x-user-id": "u-owner" },
            body: {
                conversationId: convId,
                messages: [
                    { role: "user", content: "Half turn", clientMessageId: "turn-2:user" },
                    { role: "assistant", content: "Completed turn", clientMessageId: "turn-2:assistant" }
                ]
            }
        },
        partialRetryRes
    );
    assert.equal(partialRetryRes.statusCode, 200);
    assert.equal(stored.length, 4);
    assert.deepEqual(partialRetryRes.body.messages.map((m) => m.role), ["user", "assistant"]);

    // 5. DB failure returns HTTP 500 and never acknowledges success
    const failingHandler = saveMessagesHandler({
        ConversationModel,
        MessageModel: {
            async insertMany() {
                throw new Error("Mongo write failed");
            }
        }
    });
    const errRes = createMockRes();
    await failingHandler({ headers: { "x-user-id": "u-owner" }, body: batchPayload }, errRes);
    assert.equal(errRes.statusCode, 500);

    // 6. Verify partial unique index for clientMessageId exists on Message schema
    const msgIndexes = Message.schema.indexes();
    assert.ok(
        msgIndexes.some(
            ([spec, opts]) =>
                spec.conversationId === 1 &&
                spec.clientMessageId === 1 &&
                opts?.unique === true &&
                opts?.partialFilterExpression?.clientMessageId?.$type === "string"
        )
    );
});

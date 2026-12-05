import test from "node:test";
import assert from "node:assert/strict";
import { configureStore } from "@reduxjs/toolkit";
import userReducer, {
  setUserdata,
  updateUserCredits,
} from "../../redux/userSlice.js";
import {
  deriveConversationTitle,
  executeCreateConversation,
  prepareConversationForMessage,
  syncCreditsAfterAgentTurn,
} from "../conversationTurnHelpers.js";

const createUserTestStore = (initialUser = null) => {
  const store = configureStore({
    reducer: {
      user: userReducer,
    },
  });
  if (initialUser) {
    store.dispatch(setUserdata(initialUser));
  }
  return store;
};

test("1. executeCreateConversation forwards explicit title and omits empty/missing titles", async () => {
  const calls = [];
  const mockApi = {
    async post(url, body) {
      calls.push({ url, body });
      return {
        data: {
          _id: "conv-1",
          title: body?.title || "New Chat",
        },
      };
    },
  };

  const withTitle = await executeCreateConversation(mockApi, { title: "  Hello Java  " });
  assert.equal(withTitle.title, "Hello Java");
  assert.deepEqual(calls[0], {
    url: "/api/chat/create-conversation",
    body: { title: "Hello Java" },
  });

  const withStringTitle = await executeCreateConversation(mockApi, "Direct String Title");
  assert.equal(withStringTitle.title, "Direct String Title");
  assert.deepEqual(calls[1], {
    url: "/api/chat/create-conversation",
    body: { title: "Direct String Title" },
  });

  const withoutTitle = await executeCreateConversation(mockApi);
  assert.equal(withoutTitle.title, "New Chat");
  assert.deepEqual(calls[2], {
    url: "/api/chat/create-conversation",
    body: undefined,
  });

  const withBlankTitle = await executeCreateConversation(mockApi, { title: "   " });
  assert.equal(withBlankTitle.title, "New Chat");
  assert.deepEqual(calls[3], {
    url: "/api/chat/create-conversation",
    body: undefined,
  });
});

test("2. prepareConversationForMessage creates new conversation with initial title and skips updateConversation", async () => {
  let createCalls = [];
  let updateCalls = [];

  const result = await prepareConversationForMessage({
    selectedConversation: null,
    promptText: "Write a Java program to print Hello World",
    fileName: "",
    createConversationFn: async (opts) => {
      createCalls.push(opts);
      return { _id: "conv-new", title: opts.title };
    },
    updateConversationFn: async (payload) => {
      updateCalls.push(payload);
      return {};
    },
  });

  assert.equal(result.failedToCreate, false);
  assert.equal(result.isNew, true);
  assert.equal(result.renamedTitle, null);
  assert.equal(result.conversation.title, "Write a Java program to print Hello Worl");
  assert.equal(createCalls.length, 1);
  assert.equal(createCalls[0].title.length, 40);
  // Separate updateConversation HTTP call eliminated
  assert.equal(updateCalls.length, 0);

  // Attachment-only prompt uses filename as initial title
  createCalls = [];
  const fileResult = await prepareConversationForMessage({
    selectedConversation: null,
    promptText: "",
    fileName: "architecture-spec.pdf",
    createConversationFn: async (opts) => {
      createCalls.push(opts);
      return { _id: "conv-pdf", title: opts.title };
    },
    updateConversationFn: async (payload) => {
      updateCalls.push(payload);
      return {};
    },
  });

  assert.equal(fileResult.conversation.title, "architecture-spec.pdf");
  assert.equal(updateCalls.length, 0);

  // Pre-existing "New Chat" conversation still preserves updateConversation rename behavior
  const legacyResult = await prepareConversationForMessage({
    selectedConversation: { _id: "conv-legacy", title: "New Chat" },
    promptText: "Summarize notes",
    fileName: "",
    createConversationFn: async () => {
      throw new Error("Should not create when selectedConversation exists");
    },
    updateConversationFn: async (payload) => {
      updateCalls.push(payload);
      return { _id: payload.id, title: payload.title };
    },
  });

  assert.equal(legacyResult.isNew, false);
  assert.equal(legacyResult.renamedTitle, "Summarize notes");
  assert.equal(legacyResult.conversation.title, "Summarize notes");
  assert.deepEqual(updateCalls, [{ id: "conv-legacy", title: "Summarize notes" }]);

  assert.equal(deriveConversationTitle("", ""), "Chat");
});

test("3. userSlice updateUserCredits updates valid balances (including 0) and ignores invalid inputs", () => {
  const store = createUserTestStore({
    _id: "user-1",
    name: "Test User",
    plan: "pro",
    credits: 100,
    totalCredits: 500,
  });

  store.dispatch(updateUserCredits(90));
  assert.equal(store.getState().user.userData.credits, 90);
  assert.equal(store.getState().user.userData.plan, "pro");
  assert.equal(store.getState().user.userData.totalCredits, 500);

  store.dispatch(updateUserCredits(0));
  assert.equal(store.getState().user.userData.credits, 0);

  for (const invalid of [undefined, null, NaN, -1, Infinity, "80", {}]) {
    store.dispatch(updateUserCredits(invalid));
    assert.equal(store.getState().user.userData.credits, 0);
  }

  // Does not fabricate userData when userData is null
  const emptyStore = createUserTestStore(null);
  emptyStore.dispatch(updateUserCredits(50));
  assert.equal(emptyStore.getState().user.userData, null);
});

test("4. syncCreditsAfterAgentTurn updates Redux directly and skips /api/me when agent returns valid credits", async () => {
  const store = createUserTestStore({ _id: "u1", name: "Alice", credits: 100 });
  let getCurrentUserCalls = 0;

  const outcome = await syncCreditsAfterAgentTurn({
    response: { answer: "Hello", agent: "coding", isError: false, credits: 90 },
    hasUserData: Boolean(store.getState().user.userData),
    getCurrentUserFn: async () => {
      getCurrentUserCalls += 1;
      return { _id: "u1", name: "Alice", credits: 999 };
    },
    onUpdateCredits: (credits) => store.dispatch(updateUserCredits(credits)),
    onSetUserData: (user) => store.dispatch(setUserdata(user)),
  });

  assert.equal(outcome.source, "agentResponse");
  assert.equal(outcome.credits, 90);
  assert.equal(getCurrentUserCalls, 0);
  assert.equal(store.getState().user.userData.credits, 90);

  // Valid zero credit balance AND post-deduction soft-error turn both skip /api/me
  const zeroOutcome = await syncCreditsAfterAgentTurn({
    response: { answer: "⚠️ Failed", agent: "coding", isError: true, credits: 0 },
    hasUserData: Boolean(store.getState().user.userData),
    getCurrentUserFn: async () => {
      getCurrentUserCalls += 1;
      return { _id: "u1", credits: 90 };
    },
    onUpdateCredits: (credits) => store.dispatch(updateUserCredits(credits)),
    onSetUserData: (user) => store.dispatch(setUserdata(user)),
  });

  assert.equal(zeroOutcome.source, "agentResponse");
  assert.equal(zeroOutcome.credits, 0);
  assert.equal(getCurrentUserCalls, 0);
  assert.equal(store.getState().user.userData.credits, 0);
});

test("5. syncCreditsAfterAgentTurn falls back to getCurrentUser (/api/me) when credits are missing, invalid, or request fails (e.g. 402)", async () => {
  for (const response of [
    { answer: "Ok without credits field", isError: false },
    { answer: "Invalid credits", credits: null },
    { answer: "NaN credits", credits: NaN },
    { answer: "Negative credits", credits: -1 },
    { error: "Insufficient credits. Please upgrade your plan to continue." },
    { canceled: true },
  ]) {
    const store = createUserTestStore({ _id: "u1", name: "Alice", credits: 15 });
    let getCurrentUserCalls = 0;

    const outcome = await syncCreditsAfterAgentTurn({
      response,
      hasUserData: Boolean(store.getState().user.userData),
      getCurrentUserFn: async () => {
        getCurrentUserCalls += 1;
        return { _id: "u1", name: "Alice", credits: 5 };
      },
      onUpdateCredits: (credits) => store.dispatch(updateUserCredits(credits)),
      onSetUserData: (user) => store.dispatch(setUserdata(user)),
    });

    assert.equal(outcome.source, "getCurrentUser");
    assert.equal(getCurrentUserCalls, 1);
    assert.equal(store.getState().user.userData.credits, 5);
  }
});

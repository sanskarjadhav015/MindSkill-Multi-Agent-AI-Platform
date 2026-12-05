import test from "node:test";
import assert from "node:assert/strict";
import { configureStore } from "@reduxjs/toolkit";
import messageReducer, {
  addMessage,
  applyAgentTurnOutcome,
  classifyAgentOutcome,
  clearArtifacts,
  extractLatestConversationArtifacts,
  hasValidArtifacts,
  hydrateConversationMessages,
  setActiveConversationId,
  setArtifacts,
} from "../messageSlice.js";

const createTestStore = () =>
  configureStore({
    reducer: {
      message: messageReducer,
    },
  });

const PROJECT_A = [
  {
    id: 101,
    type: "Projects",
    title: "Project A",
    files: [
      { name: "index.html", content: "<!DOCTYPE html><html><body><h1>Project A</h1></body></html>" },
      { name: "style.css", content: "h1 { color: purple; }" },
    ],
  },
];

const PROJECT_B = [
  {
    id: 202,
    type: "Projects",
    title: "Project B",
    files: [
      { name: "index.html", content: "<!DOCTYPE html><html><body><h1>Project B</h1></body></html>" },
    ],
  },
];

test("1. Successful project generation attaches artifacts to assistant message and updates active artifacts", () => {
  const store = createTestStore();
  store.dispatch(setActiveConversationId("conv-1"));

  const response = {
    answer: "# 🚀 Project Generated",
    images: [],
    artifacts: PROJECT_A,
    agent: "coding",
    isError: false,
  };

  const outcome = classifyAgentOutcome({
    response,
    selectedAgent: "auto",
    prompt: "Build a landing page website",
    hasExistingArtifacts: false,
  });

  store.dispatch(
    applyAgentTurnOutcome({
      conversationId: "conv-1",
      message: {
        conversationId: "conv-1",
        role: "assistant",
        content: response.answer,
        images: response.images,
      },
      outcome,
    })
  );

  const state = store.getState().message;
  assert.deepEqual(state.artifacts, PROJECT_A);
  assert.equal(state.messages.length, 1);
  assert.deepEqual(state.messages[0].artifacts, PROJECT_A);
  assert.equal(state.messages[0].isError, false);
  assert.equal(state.artifactError, null);
});

test("2. Normal chat, search, or non-artifact response preserves open artifact without attaching it to chat message", () => {
  const store = createTestStore();
  store.dispatch(setActiveConversationId("conv-1"));
  store.dispatch(setArtifacts(PROJECT_A));

  for (const agentName of ["chat", "search", "pdf", "ppt", "vision"]) {
    const response = {
      answer: `Normal response from ${agentName}`,
      images: agentName === "vision" ? ["https://example.com/img.png"] : [],
      artifacts: [],
      agent: agentName,
      isError: false,
    };

    const outcome = classifyAgentOutcome({
      response,
      selectedAgent: agentName,
      prompt: "Explain this concept",
      hasExistingArtifacts: hasValidArtifacts(store.getState().message.artifacts),
    });

    store.dispatch(
      applyAgentTurnOutcome({
        conversationId: "conv-1",
        message: {
          conversationId: "conv-1",
          role: "assistant",
          content: response.answer,
          images: response.images,
        },
        outcome,
      })
    );
  }

  const state = store.getState().message;
  assert.deepEqual(state.artifacts, PROJECT_A, "Existing project stays open during normal chat/other-agent turns");
  assert.equal(state.messages.length, 5);
  for (const msg of state.messages) {
    assert.deepEqual(msg.artifacts, [], "Chat/other messages must not claim Project A's artifacts");
    assert.equal(msg.isError, false);
  }
});

test("3. Failed new-project generation clears stale artifacts and never stores fake artifacts on error message", () => {
  const store = createTestStore();
  store.dispatch(setActiveConversationId("conv-1"));
  store.dispatch(setArtifacts(PROJECT_A));

  const failedNewProject = {
    answer: "# ❌ Coding Agent Error\n\nModel output was empty (**MODEL_EMPTY_RESPONSE**).",
    images: [],
    artifacts: [],
    agent: "coding",
    isError: true,
    error: {
      code: "MODEL_EMPTY_RESPONSE",
      message: "Model output was empty.",
      preservedArtifacts: false,
    },
  };

  const outcome = classifyAgentOutcome({
    response: failedNewProject,
    selectedAgent: "coding",
    prompt: "Create a brand new weather dashboard website",
    hasExistingArtifacts: true,
  });

  store.dispatch(
    applyAgentTurnOutcome({
      conversationId: "conv-1",
      message: {
        conversationId: "conv-1",
        role: "assistant",
        content: failedNewProject.answer,
        images: [],
      },
      outcome,
    })
  );

  const state = store.getState().message;
  assert.deepEqual(state.artifacts, [], "Stale Project A must be cleared after failed new project generation");
  assert.equal(state.artifactError?.code, "MODEL_EMPTY_RESPONSE");
  assert.equal(state.artifactError?.preservedArtifacts, false);
  assert.equal(state.messages[0].isError, true);
  assert.deepEqual(state.messages[0].artifacts, []);
});

test("4. Failed modification preserves existing project artifacts without attaching them to the error message", () => {
  const store = createTestStore();
  store.dispatch(setActiveConversationId("conv-1"));
  store.dispatch(setArtifacts(PROJECT_A));

  const failedModification = {
    answer: "# ❌ Coding Agent Error\n\nTruncated JSON (**INCOMPLETE_GENERATION**). Your existing project files were preserved.",
    images: [],
    artifacts: PROJECT_A,
    agent: "coding",
    isError: true,
    error: {
      code: "INCOMPLETE_GENERATION",
      message: "Truncated JSON. Your existing project files were preserved.",
      preservedArtifacts: true,
    },
  };

  const outcome = classifyAgentOutcome({
    response: failedModification,
    selectedAgent: "coding",
    prompt: "Update the existing project with dark mode",
    hasExistingArtifacts: true,
  });

  store.dispatch(
    applyAgentTurnOutcome({
      conversationId: "conv-1",
      message: {
        conversationId: "conv-1",
        role: "assistant",
        content: failedModification.answer,
        images: [],
      },
      outcome,
    })
  );

  const state = store.getState().message;
  assert.deepEqual(state.artifacts, PROJECT_A, "Existing project files must be preserved on failed modification");
  assert.equal(state.artifactError?.code, "INCOMPLETE_GENERATION");
  assert.equal(state.artifactError?.preservedArtifacts, true);
  assert.equal(state.messages.length, 1);
  assert.deepEqual(state.messages[0].artifacts, [], "Error message must not receive preserved artifacts");
  assert.equal(state.messages[0].isError, true);
});

test("5. Switching conversations isolates active artifacts and ignores stale out-of-order async responses", () => {
  const store = createTestStore();

  // Start on Conversation 1 with Project A
  store.dispatch(setActiveConversationId("conv-1"));
  store.dispatch(
    addMessage({
      conversationId: "conv-1",
      role: "assistant",
      content: "Project A ready",
      artifacts: PROJECT_A,
    })
  );
  store.dispatch(setArtifacts(PROJECT_A));

  // Switch to Conversation 2 (no artifacts yet): stale conv-1 artifacts cleared cleanly
  store.dispatch(setActiveConversationId("conv-2"));
  store.dispatch(clearArtifacts());
  assert.deepEqual(store.getState().message.artifacts, []);

  // Late response belonging to conv-1 must be ignored while conv-2 is active
  const lateConv1Outcome = classifyAgentOutcome({
    response: { answer: "Late reply", images: [], artifacts: PROJECT_A, agent: "coding", isError: false },
    selectedAgent: "coding",
    prompt: "Build something",
    hasExistingArtifacts: false,
  });
  store.dispatch(
    applyAgentTurnOutcome({
      conversationId: "conv-1",
      message: { conversationId: "conv-1", role: "assistant", content: "Late reply" },
      outcome: lateConv1Outcome,
    })
  );
  assert.deepEqual(store.getState().message.artifacts, [], "Late conv-1 outcome must not bleed into conv-2");

  // Stale hydration from conv-1 must also be ignored
  store.dispatch(
    hydrateConversationMessages({
      conversationId: "conv-1",
      messages: [{ role: "assistant", content: "Project A", artifacts: PROJECT_A }],
    })
  );
  assert.deepEqual(store.getState().message.artifacts, []);

  // Hydrate conv-2 properly with Project B
  store.dispatch(
    hydrateConversationMessages({
      conversationId: "conv-2",
      messages: [{ role: "assistant", content: "Project B", artifacts: PROJECT_B }],
    })
  );
  assert.deepEqual(store.getState().message.artifacts, PROJECT_B);
});

test("6. Restoring artifacts from MongoDB history ignores error entries and empty artifacts", () => {
  const mongoMessages = [
    { role: "user", content: "Build Project A" },
    { role: "assistant", content: "Generated Project A", artifacts: PROJECT_A },
    { role: "user", content: "What does it do?" },
    { role: "assistant", content: "It renders a heading.", artifacts: [] },
    { role: "assistant", content: "# ❌ Coding Agent Error\n\nFailed.", artifacts: [{ id: 999, files: [] }] },
  ];

  const extracted = extractLatestConversationArtifacts(mongoMessages);
  assert.deepEqual(extracted, PROJECT_A);

  const store = createTestStore();
  store.dispatch(setActiveConversationId("conv-history"));
  store.dispatch(hydrateConversationMessages({ conversationId: "conv-history", messages: mongoMessages }));

  assert.deepEqual(store.getState().message.artifacts, PROJECT_A);
  assert.equal(store.getState().message.messages.length, 5);
});

test("7. HTTP and network failures handle new project vs modification vs chat safely", () => {
  const store = createTestStore();
  store.dispatch(setActiveConversationId("conv-net"));
  store.dispatch(setArtifacts(PROJECT_A));

  // a) HTTP failure while trying to MODIFY existing project preserves Project A
  const modFailOutcome = classifyAgentOutcome({
    response: { error: "Server error. Please try again in a moment." },
    selectedAgent: "coding",
    prompt: "Update my existing project styles",
    hasExistingArtifacts: true,
  });
  assert.equal(modFailOutcome.artifactAction, "preserve");
  store.dispatch(
    applyAgentTurnOutcome({
      conversationId: "conv-net",
      message: { conversationId: "conv-net", role: "assistant", content: "⚠️ Server error" },
      outcome: modFailOutcome,
    })
  );
  assert.deepEqual(store.getState().message.artifacts, PROJECT_A);
  assert.deepEqual(store.getState().message.messages[0].artifacts, []);

  // b) HTTP failure on unrelated Chat query preserves Project A
  const chatFailOutcome = classifyAgentOutcome({
    response: { error: "Network error" },
    selectedAgent: "chat",
    prompt: "Explain React",
    hasExistingArtifacts: true,
  });
  assert.equal(chatFailOutcome.artifactAction, "preserve");

  // c) HTTP/network failure when creating a NEW project clears stale Project A
  const newProjFailOutcome = classifyAgentOutcome({
    response: { error: "Request timed out. Please try again." },
    selectedAgent: "coding",
    prompt: "Build a brand new e-commerce website",
    hasExistingArtifacts: true,
  });
  assert.equal(newProjFailOutcome.artifactAction, "clear");

  store.dispatch(
    applyAgentTurnOutcome({
      conversationId: "conv-net",
      message: { conversationId: "conv-net", role: "assistant", content: "⚠️ Timed out" },
      outcome: newProjFailOutcome,
    })
  );
  assert.deepEqual(store.getState().message.artifacts, []);
  assert.equal(store.getState().message.artifactError?.code, "REQUEST_FAILED");
});

import { createSlice } from "@reduxjs/toolkit";

/**
 * ============================================================================
 * MESSAGE & ARTIFACTS REDUX SLICE (`messageSlice.js`)
 * ============================================================================
 * Manages message stream, active code artifacts, active conversation,
 * artifact error state, and scoped AI loading state per conversation ID.
 * ============================================================================
 */

const EXPLICIT_AGENT_ERROR_RE =
  /^# ❌\s*(?:Chat\s+Agent\s+Error|Coding\s+Agent\s+Error|Search\s+Agent\s+Error|Vision\s+Agent\s+Error|PDF\s+Agent\s+Error|PPT\s+Agent\s+Error|Image\s+Analyzer\s+Error|Agent\s+Error)\b/i;

const MODIFICATION_PROMPT_RE =
  /\b(modify|update|change|edit|extend|continue|refactor|improve|fix|add\s+[^.!?\n]{1,40}\s+to)\b|\b(?:the|my|our|this|that)\s+(?:(?:previous|existing|prior|generated|last|current|same|old)\s+)?(?:[a-zA-Z0-9.+_-]+\s+){0,2}(?:project|app|application|website|web\s*app|dashboard|codebase|files?|component)\b/i;

const NEW_PROJECT_PROMPT_RE =
  /^\s*(?:build|create|make|generate|design|develop)\b[\s\S]*\b(?:new\b|website|web\s*page|webpage|landing\s+page|portfolio|web\s*app|todo\s*app|calculator\s*app|kanban\s*board|e-commerce|dashboard|game|project|app|html)\b/i;

export const normalizeArtifacts = (artifacts = []) => {
  if (!Array.isArray(artifacts) || artifacts.length === 0) return [];
  return artifacts.filter((art) => {
    if (!art || typeof art !== "object") return false;
    if (Array.isArray(art.files)) {
      return art.files.some(
        (f) => f && typeof f.name === "string" && f.name.trim() && typeof f.content === "string"
      );
    }
    return Boolean(typeof art.fileName === "string" && art.fileName.trim() && typeof art.code === "string");
  });
};

export const hasValidArtifacts = (artifacts = []) => normalizeArtifacts(artifacts).length > 0;

export const extractLatestConversationArtifacts = (messages = []) => {
  if (!Array.isArray(messages) || messages.length === 0) return [];
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i];
    if (!msg || typeof msg !== "object") continue;
    if (msg.isError || EXPLICIT_AGENT_ERROR_RE.test(msg.content || "")) continue;
    const valid = normalizeArtifacts(msg.artifacts);
    if (valid.length > 0) {
      return valid;
    }
  }
  return [];
};

export const isLikelyModificationRequest = (prompt = "") =>
  typeof prompt === "string" && MODIFICATION_PROMPT_RE.test(prompt);

export const isLikelyNewProjectRequest = (prompt = "") =>
  typeof prompt === "string" && NEW_PROJECT_PROMPT_RE.test(prompt) && !isLikelyModificationRequest(prompt);

/**
 * Classifies how an agent HTTP response or network failure updates live
 * `state.artifacts`, the newly appended assistant message's `artifacts`, and
 * `state.artifactError`.
 */
export const classifyAgentOutcome = ({
  response = null,
  selectedAgent = "auto",
  prompt = "",
  hasExistingArtifacts = false,
} = {}) => {
  if (response?.canceled) {
    return {
      artifactAction: "preserve",
      nextArtifacts: [],
      messageArtifacts: [],
      isError: false,
      artifactError: null,
    };
  }

  // HTTP / network failure (e.g. 500, 402, 429, timeout, offline)
  if (!response || (!response.answer && response.error)) {
    const likelyNewProject =
      (selectedAgent === "coding" || selectedAgent === "auto") &&
      isLikelyNewProjectRequest(prompt);
    const preserveExisting = hasExistingArtifacts && !likelyNewProject;

    return {
      artifactAction: likelyNewProject ? "clear" : "preserve",
      nextArtifacts: [],
      messageArtifacts: [],
      isError: true,
      artifactError: {
        code: "REQUEST_FAILED",
        message: response?.error || "Request failed.",
        preservedArtifacts: preserveExisting,
      },
    };
  }

  const validReturned = normalizeArtifacts(response.artifacts);
  const explicitError = Boolean(
    response.isError === true || EXPLICIT_AGENT_ERROR_RE.test(response.answer || "")
  );

  if (explicitError) {
    // Failed modification: preserve returned existing project in preview panel,
    // without associating old artifacts onto the new error message itself.
    if (validReturned.length > 0 || response.error?.preservedArtifacts) {
      return {
        artifactAction: validReturned.length > 0 ? "replace" : "preserve",
        nextArtifacts: validReturned,
        messageArtifacts: [],
        isError: true,
        artifactError: {
          code: response.error?.code || "MODIFICATION_FAILED",
          message: response.error?.message || "Modification failed; existing project preserved.",
          preservedArtifacts: true,
        },
      };
    }

    const isCodingError =
      response.agent === "coding" ||
      selectedAgent === "coding" ||
      /Coding Agent Error/i.test(response.answer || "");

    // Failed new project / missing context -> clear any stale preview artifact
    if (isCodingError) {
      return {
        artifactAction: "clear",
        nextArtifacts: [],
        messageArtifacts: [],
        isError: true,
        artifactError: {
          code: response.error?.code || "CODING_ERROR",
          message: response.error?.message || "Code generation failed.",
          preservedArtifacts: false,
        },
      };
    }

    // Unrelated agent error (chat/search/pdf) leaves existing project open
    return {
      artifactAction: "preserve",
      nextArtifacts: [],
      messageArtifacts: [],
      isError: true,
      artifactError: null,
    };
  }

  // Successful project generation or update
  if (validReturned.length > 0) {
    return {
      artifactAction: "replace",
      nextArtifacts: validReturned,
      messageArtifacts: validReturned,
      isError: false,
      artifactError: null,
    };
  }

  // Normal chat / search / explanation response: keep open project visible,
  // but do NOT attach old project artifacts to this message.
  return {
    artifactAction: "preserve",
    nextArtifacts: [],
    messageArtifacts: [],
    isError: false,
    artifactError: null,
  };
};

const messageSlice = createSlice({
  name: "message",
  initialState: {
    messages: [],
    artifacts: [],
    artifactError: null,
    isLoading: false,
    loadingConversationId: null, // Scoped to specific active generating thread
    activeConversationId: null,
  },
  reducers: {
    setMessages: (state, action) => {
      state.messages = Array.isArray(action.payload) ? action.payload : [];
    },
    addMessage: (state, action) => {
      state.messages.push(action.payload);
    },
    setArtifacts: (state, action) => {
      state.artifacts = normalizeArtifacts(action.payload);
      state.artifactError = null;
    },
    clearArtifacts: (state) => {
      state.artifacts = [];
      state.artifactError = null;
    },
    setArtifactError: (state, action) => {
      state.artifactError = action.payload || null;
    },
    applyAgentTurnOutcome: (state, action) => {
      const { conversationId, message, outcome } = action.payload || {};
      if (
        conversationId &&
        state.activeConversationId &&
        state.activeConversationId !== conversationId
      ) {
        return;
      }

      if (message) {
        state.messages.push({
          ...message,
          artifacts: Array.isArray(outcome?.messageArtifacts)
            ? outcome.messageArtifacts
            : normalizeArtifacts(message.artifacts),
          isError: Boolean(outcome?.isError || message.isError),
        });
      }

      if (outcome?.artifactAction === "replace") {
        state.artifacts = normalizeArtifacts(outcome.nextArtifacts);
      } else if (outcome?.artifactAction === "clear") {
        state.artifacts = [];
      }

      state.artifactError = outcome?.artifactError || null;
    },
    hydrateConversationMessages: (state, action) => {
      const { conversationId, messages } = action.payload || {};
      if (
        conversationId &&
        state.activeConversationId &&
        state.activeConversationId !== conversationId
      ) {
        return;
      }

      const list = Array.isArray(messages) ? messages : [];
      state.messages = list;
      state.artifacts = extractLatestConversationArtifacts(list);
      state.artifactError = null;
    },
    setIsLoading: (state, action) => {
      if (typeof action.payload === "object" && action.payload !== null) {
        state.isLoading = Boolean(action.payload.isLoading);
        state.loadingConversationId = action.payload.conversationId || null;
      } else {
        state.isLoading = Boolean(action.payload);
        if (!action.payload) {
          state.loadingConversationId = null;
        }
      }
    },
    setActiveConversationId: (state, action) => {
      const nextId = action.payload || null;
      if (state.activeConversationId !== nextId) {
        state.artifactError = null;
      }
      state.activeConversationId = nextId;
    },
  },
});

export const {
  setMessages,
  addMessage,
  setArtifacts,
  clearArtifacts,
  setArtifactError,
  applyAgentTurnOutcome,
  hydrateConversationMessages,
  setIsLoading,
  setActiveConversationId,
} = messageSlice.actions;
export default messageSlice.reducer;
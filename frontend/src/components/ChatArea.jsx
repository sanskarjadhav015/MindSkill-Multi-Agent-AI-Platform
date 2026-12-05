import { useEffect } from "react";
import Nav from "./Nav";
import MessageList from "./MessageList";
import Chatinput from "./Chatinput";
import { useDispatch, useSelector, useStore } from "react-redux";
import getMessages from "../features/getMessages";
import {
  clearArtifacts,
  hydrateConversationMessages,
  setActiveConversationId,
  setMessages,
} from "../redux/messageSlice";

/**
 * ============================================================================
 * CHAT AREA COMPONENT (`ChatArea.jsx`)
 * ============================================================================
 * Main conversational pane:
 * - Hosts top Navigation bar, scrollable MessageList, and bottom ChatInput bar.
 * - Synchronizes message history and active artifacts cleanly on thread switch,
 *   preventing stale cross-conversation artifact leaks and out-of-order races.
 * ============================================================================
 */
function ChatArea() {
  const { selectedConversation } = useSelector((state) => state.conversation);
  const dispatch = useDispatch();
  const store = useStore();
  const selectedConvId = selectedConversation?._id || null;

  useEffect(() => {
    const convId = selectedConvId;
    const stateSnapshot = store.getState().message;
    const hasInFlightTurnForConv = Boolean(
      convId &&
        (
          (stateSnapshot.isLoading && stateSnapshot.loadingConversationId === convId) ||
          stateSnapshot.messages.some((m) => m?.conversationId === convId)
        )
    );

    dispatch(setActiveConversationId(convId));

    if (!convId) {
      dispatch(setMessages([]));
      dispatch(clearArtifacts());
      return undefined;
    }

    // Preserve just-created optimistic New Chat turn in memory without overwriting it
    if (hasInFlightTurnForConv) {
      return undefined;
    }

    // Clear previous conversation's messages & artifacts immediately before async fetch
    dispatch(setMessages([]));
    dispatch(clearArtifacts());

    let cancelled = false;

    const getMesg = async () => {
      const data = await getMessages(convId);
      if (cancelled || store.getState().message.activeConversationId !== convId) {
        return;
      }
      if (!Array.isArray(data)) return;

      const latestSnapshot = store.getState().message;
      if (
        data.length === 0 &&
        latestSnapshot.messages.some((m) => m?.conversationId === convId)
      ) {
        return;
      }

      dispatch(hydrateConversationMessages({ conversationId: convId, messages: data }));
    };

    getMesg();

    return () => {
      cancelled = true;
    };
  }, [selectedConvId, dispatch, store]);

  return (
    <div className="flex-1 flex flex-col min-w-0 bg-[#fafafa]">
      <Nav />
      <MessageList />
      <Chatinput />
    </div>
  );
}

export default ChatArea;

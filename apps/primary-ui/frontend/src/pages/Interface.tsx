import { useEffect, useRef } from "react";

import { CallStage } from "../components/call/CallStage";
import { ChatBody } from "../components/chat/ChatBody";
import { ChatComposerDock } from "../components/chat/ChatComposerDock";
import { ChatHeader } from "../components/chat/ChatHeader";
import { NoStarredAgentsGuide } from "../components/chat/NoStarredAgentsGuide";
import type { AgentTurn } from "../lib/app-chat";
import { useChatComposer } from "../lib/app-chat-composer";
import { useChatList } from "../lib/app-chat-list";
import { useChatSelection } from "../lib/app-chat-selection";
import { sameConversation } from "../lib/app-chat-sources";
import { conversationHref } from "../lib/app-chat-transcript";
import { useChatThread } from "../lib/app-chat-thread";
import { callRoomKeyForConversation } from "../lib/call-protocol";
import { useChatPreferences } from "../lib/chat-preferences";

export function Interface() {
  const {
    agents,
    newChatAgents,
    agentsLoading,
    active,
    agent,
    group,
    filter,
    selectionKey,
    activeSource,
    openConversation,
  } = useChatSelection();
  const {
    snapshot,
    isLoadingConversation,
    conversationError,
    actionError,
    isStopping,
    refresh,
    stopResponse,
    submitAnswer,
    loadEarlier,
    isLoadingEarlier,
    cancelQueued,
    isCancellingQueued,
    cancelWaiting,
    cancellingWaits,
    isRewinding,
  } = useChatThread();
  const { conversations, isLoading, renameChat, starChat } = useChatList();
  const [preferences] = useChatPreferences();
  const {
    draft,
    setDraft,
    appendDraft,
    images,
    addImages,
    removeImage,
    imageError,
    pendingSend,
    sendError,
    sendMessage,
    editMessage,
    openingRecent,
  } = useChatComposer();
  const composerArea = useRef<HTMLDivElement>(null);

  const selected = agents.find((item) => item.name === agent);
  const activeAgent = active
    ? (agents.find((item) => item.name === active.agent && item.source === active.source) ??
      agents.find((item) => item.name === active.agent))
    : selected;
  const conversation = active && conversations.find((item) => sameConversation(item, active));
  const title = (() => {
    if (active) return conversation?.title || "Thread";
    if (pendingSend?.isNewThread) return pendingSend.text.trim().slice(0, 64) || "New thread";
    if (selected) return selected.displayName ?? selected.name;
    return "New thread";
  })();
  const running =
    (active !== null && (snapshot?.running ?? conversation?.running ?? false)) ||
    Boolean(pendingSend?.isNewThread);
  const ask = snapshot?.pending_question;
  const loading = active ? isLoadingConversation && !snapshot : isLoading && !agents.length;
  const disabledReason = (() => {
    if (!agent) return "Choose an agent to start a chat.";
    if (loading) return "The chat is loading.";
    if (active && !snapshot) return "Load this conversation before sending a message.";
    if (active && snapshot?.answerable === false) {
      return "This conversation does not accept replies.";
    }
    if (!active && selected?.caps?.answerable === false) {
      return "Choose an agent that accepts chat messages.";
    }
    if (!active && (!selected || selected.runnable === false)) {
      return "This agent cannot start a new chat.";
    }
    if (ask) return "Answer the agent’s question to continue.";
    return "";
  })();

  useEffect(() => {
    if (!openingRecent) document.title = `${title} — ADI`;
  }, [title, openingRecent]);

  function retry() {
    void refresh().catch(() => {});
  }

  async function edit(turn: AgentTurn) {
    if (!(await editMessage(turn))) return;
    const input = composerArea.current?.querySelector<HTMLElement>(
      "[data-slot=chat-composer-input]",
    );
    if (!input) return;
    input.focus();
    if (input instanceof HTMLTextAreaElement) {
      input.setSelectionRange(input.value.length, input.value.length);
    } else if (input.isContentEditable) {
      const selection = window.getSelection();
      if (selection) {
        const range = document.createRange();
        range.selectNodeContents(input);
        range.collapse(false);
        selection.removeAllRanges();
        selection.addRange(range);
      }
    }
  }

  const showNoStarredAgents =
    group === "agent" &&
    filter === "starred" &&
    !agentsLoading &&
    !newChatAgents.some((item) => item.starred);

  if (showNoStarredAgents) return <NoStarredAgentsGuide />;

  // The newest conversation is on its way in: an empty pane, not a new-chat screen that would flash.
  if (openingRecent)
    return (
      <main
        data-slot="app-chat"
        data-opening="true"
        aria-label="ADI chat"
        aria-busy="true"
        className="flex h-full min-h-0 min-w-0 flex-1 flex-col"
      />
    );

  return (
    <main
      data-slot="app-chat"
      aria-label="ADI chat"
      className="flex h-full min-h-0 min-w-0 flex-1 flex-col"
    >
      <ChatHeader
        selectionKey={selectionKey}
        title={title}
        active={active}
        selected={selected}
        activeAgent={activeAgent}
        starred={conversation?.starred === true}
        running={running}
        isStopping={isStopping}
        isLoading={isLoading}
        onRename={renameChat}
        onStar={starChat}
        onStop={() => {
          void stopResponse();
        }}
        onRefresh={retry}
      />

      {active && (
        <CallStage
          roomKey={callRoomKeyForConversation(active)}
          title={title}
          href={conversationHref(active)}
        />
      )}

      {/* A refresh that fails over a loaded transcript goes to the event log; only a user's own action reports here. */}
      {(actionError || sendError) && (
        <p role="alert" className="text-destructive shrink-0 px-4 py-2 text-xs sm:px-5">
          {sendError || actionError}
        </p>
      )}

      <ChatBody
        selectionKey={selectionKey}
        active={active}
        snapshot={snapshot}
        conversations={conversations}
        pendingSend={pendingSend}
        ask={ask}
        loading={loading}
        conversationError={conversationError}
        isLoadingEarlier={isLoadingEarlier}
        isRewinding={isRewinding}
        preferences={preferences}
        onLoadEarlier={loadEarlier}
        onOpenConversation={openConversation}
        onEditMessage={(turn) => {
          void edit(turn);
        }}
        onSubmitAnswer={submitAnswer}
        onRetry={retry}
      />

      <ChatComposerDock
        composerRef={composerArea}
        selectionKey={selectionKey}
        active={active}
        activeSource={activeSource}
        selected={selected}
        snapshot={snapshot}
        running={running}
        disabledReason={disabledReason}
        draft={draft}
        onDraftChange={setDraft}
        onAppendDraft={appendDraft}
        images={images}
        onAddImages={addImages}
        onRemoveImage={removeImage}
        imageError={imageError}
        onSend={sendMessage}
        onOpenConversation={openConversation}
        onCancelWaiting={(id) => {
          void cancelWaiting(id);
        }}
        cancellingWaits={cancellingWaits}
        onCancelQueued={cancelQueued}
        isCancellingQueued={isCancellingQueued}
      />
    </main>
  );
}

import { useCallback, useEffect, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { AppWindow, X } from "lucide-react";

import { CallStage } from "../components/call/CallStage";
import { ChatBody } from "../components/chat/ChatBody";
import { ChatComposerDock } from "../components/chat/ChatComposerDock";
import { ChatHeader } from "../components/chat/ChatHeader";
import { ConversationToolsDrawer } from "../components/chat/ConversationToolsDrawer";
import { NoStarredAgentsGuide } from "../components/chat/NoStarredAgentsGuide";
import { aclMeKey, loadMyAcl } from "../lib/acl";
import { loadTools, toolsKey } from "../lib/agents";
import type { AgentTurn } from "../lib/app-chat";
import { useChatComposer } from "../lib/app-chat-composer";
import { useChatList } from "../lib/app-chat-list";
import { previewText } from "../lib/app-chat-model";
import { useChatSelection } from "../lib/app-chat-selection";
import { sameConversation } from "../lib/app-chat-sources";
import { conversationHref } from "../lib/app-chat-transcript";
import { useChatThread } from "../lib/app-chat-thread";
import { callRoomKeyForConversation } from "../lib/call-protocol";
import { useChatUnread } from "../lib/chat-unread";
import { useExpertMode } from "../lib/expert-mode";
import { focusComposerInput, scheduleFocusFrame, shouldAutoFocusComposer } from "../lib/focus";
import { isConversationStartedByMe } from "../lib/notifications-api";
import { chatQueryKeys } from "../lib/app-chat-queries";
import { getUserProfile, savedUserProfile } from "../lib/user-profiles";
import { useChatPreferences } from "../lib/chat-preferences";
import {
  loadMcpAppAgentCatalog,
  mcpAppAgentCatalogKey,
  type McpAppModelContext,
} from "../lib/mcp-apps";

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
    reactToMessage,
  } = useChatThread();
  const { conversations, isLoading, renameChat, starChat } = useChatList();
  const { conversationUnread, markConversationRead } = useChatUnread();
  const [preferences] = useChatPreferences();
  const expertMode = useExpertMode();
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
    sendProgrammaticMessage,
    editMessage,
    openingRecent,
  } = useChatComposer();
  const composerArea = useRef<HTMLDivElement>(null);
  const [appContexts, setAppContexts] = useState<Record<string, McpAppModelContext>>({});

  const selected = agents.find((item) => item.name === agent);
  const activeAgent = active
    ? (agents.find((item) => item.name === active.agent && item.source === active.source) ??
      agents.find((item) => item.name === active.agent))
    : selected;

  const mcpCatalogQuery = useQuery({
    queryKey: mcpAppAgentCatalogKey(active?.agent ?? "", active?.source),
    queryFn: ({ signal }) => loadMcpAppAgentCatalog(active!.agent, active!.source, signal),
    enabled: Boolean(active?.agent),
    staleTime: 60_000,
    retry: 0,
  });

  const toolsQuery = useQuery({
    queryKey: toolsKey(active?.source),
    queryFn: loadTools(active?.source),
    enabled: Boolean(active?.agent),
    staleTime: 60_000,
    retry: 0,
  });

  useEffect(() => {
    setAppContexts({});
  }, [selectionKey]);

  const sendProgrammaticRef = useRef(sendProgrammaticMessage);
  sendProgrammaticRef.current = sendProgrammaticMessage;
  const handleAppSendMessage = useCallback((text: string) => sendProgrammaticRef.current(text), []);

  const handleUpdateModelContext = useCallback(
    (context: McpAppModelContext | null, key?: string) => {
      const slotKey =
        key ??
        context?.frameKey ??
        (context ? `${context.serverId}:${context.toolName}` : undefined);
      setAppContexts((prev) => {
        if (!context) {
          if (!slotKey) return {};
          if (!(slotKey in prev)) return prev;
          const next = { ...prev };
          delete next[slotKey];
          return next;
        }
        const entryKey = slotKey ?? `${context.serverId}:${context.toolName}`;
        return { ...prev, [entryKey]: context };
      });
    },
    [],
  );

  const activeAppContexts = Object.entries(appContexts);

  function withAppContexts(text: string): string {
    const blocks = activeAppContexts.map(([, ctx]) => {
      const parts: string[] = [];
      if (ctx.text.trim()) parts.push(ctx.text.trim());
      if (ctx.structuredContent) {
        parts.push(`\`\`\`json\n${JSON.stringify(ctx.structuredContent, null, 2)}\n\`\`\``);
      }
      return `[Context from MCP App ${ctx.toolName} (${ctx.serverId})]\n${parts.join("\n")}`;
    });
    return [...blocks, text].join("\n\n");
  }

  async function handleComposerSend(text: string, mode?: Parameters<typeof sendMessage>[1]) {
    setAppContexts({});
    await sendMessage(text.trim() ? withAppContexts(text) : text, mode);
  }

  async function handleVoiceCommit(text: string) {
    await sendProgrammaticMessage(withAppContexts(text));
    // Only now, as a refused reply returns to the composer without them. An app may have attached
    // a newer one since, which has not been sent.
    setAppContexts((current) =>
      Object.fromEntries(Object.entries(current).filter(([key, ctx]) => appContexts[key] !== ctx)),
    );
  }
  const conversation = active && conversations.find((item) => sameConversation(item, active));
  const title = (() => {
    if (active) return conversation?.title || "Thread";
    if (pendingSend?.isNewThread)
      return previewText(pendingSend.text)?.slice(0, 64) || "New thread";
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

  // Move focus into the composer when opening or switching to a conversation on desktop, without
  // interrupting open dialogs or other active text inputs (e.g. sidebar search, inline rename).
  const composerReady = !disabledReason && !openingRecent;
  const lastAutofocusedKeyRef = useRef<string>("");
  useEffect(() => {
    if (!composerReady) return;
    if (lastAutofocusedKeyRef.current === selectionKey) return;
    if (!shouldAutoFocusComposer(composerArea.current)) return;
    return scheduleFocusFrame(() => {
      if (focusComposerInput(composerArea.current)) {
        lastAutofocusedKeyRef.current = selectionKey;
      }
    });
  }, [selectionKey, composerReady]);

  const latestCommittedTurn = (() => {
    const turns = snapshot?.turns;
    if (!turns || turns.length === 0) return undefined;
    for (let i = turns.length - 1; i >= 0; i -= 1) {
      const turn = turns[i];
      if (turn && !turn.pending && !turn.queued) return turn;
    }
    return undefined;
  })();
  const activeUnread = active ? conversationUnread(active.agent, active.runId, active.source) : 0;
  const lastMarkedConvRef = useRef<string>("");

  useEffect(() => {
    if (!active || !snapshot) return;
    const seq = latestCommittedTurn?.seq;
    const readAt = latestCommittedTurn?.at;
    const marker = `${active.source ?? ""}:${active.agent}:${active.runId}:${seq ?? ""}`;

    const tryMarkRead = () => {
      if (typeof document !== "undefined" && document.visibilityState !== "visible") return;
      if (activeUnread === 0 && lastMarkedConvRef.current === marker) return;
      if (activeUnread === 0 && seq === undefined) return;
      lastMarkedConvRef.current = marker;
      void markConversationRead(active.agent, active.runId, active.source, {
        ...(typeof seq === "number" ? { seq } : {}),
        ...(typeof readAt === "number" && readAt > 0 ? { readAt } : {}),
      }).then((marked) => {
        if (!marked && lastMarkedConvRef.current === marker) {
          lastMarkedConvRef.current = "";
        }
      });
    };

    tryMarkRead();
    document.addEventListener("visibilitychange", tryMarkRead);
    window.addEventListener("focus", tryMarkRead);
    return () => {
      document.removeEventListener("visibilitychange", tryMarkRead);
      window.removeEventListener("focus", tryMarkRead);
    };
  }, [
    active?.agent,
    active?.runId,
    active?.source,
    snapshot,
    latestCommittedTurn?.seq,
    latestCommittedTurn?.at,
    activeUnread,
    markConversationRead,
  ]);

  const [toolsOpen, setToolsOpen] = useState(false);
  useEffect(() => {
    if (!expertMode.enabled) setToolsOpen(false);
  }, [expertMode.enabled]);

  function retry() {
    void refresh().catch(() => {});
  }

  async function edit(turn: AgentTurn) {
    if (!(await editMessage(turn))) return;
    focusComposerInput(composerArea.current, { toEnd: true, force: true });
  }

  const activeViewerProfileQuery = useQuery({
    queryKey: chatQueryKeys.userProfile(conversation?.source),
    queryFn: ({ signal }) => getUserProfile(signal, conversation?.source),
    enabled: Boolean(conversation?.source),
    staleTime: 60_000,
    retry: false,
    initialData: () => savedUserProfile(conversation?.source)?.data,
    initialDataUpdatedAt: () => savedUserProfile(conversation?.source)?.savedAt,
  });

  const activeAclQuery = useQuery({
    queryKey: aclMeKey(conversation?.source),
    queryFn: loadMyAcl(conversation?.source),
    enabled: Boolean(conversation),
    staleTime: 60_000,
    retry: false,
  });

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
        startedByMe={isConversationStartedByMe(
          conversation,
          activeViewerProfileQuery.data?.id,
          activeAclQuery.data?.siblings,
        )}
        running={running}
        isStopping={isStopping}
        onRename={renameChat}
        onStar={starChat}
        onStop={() => {
          void stopResponse();
        }}
        onOpenTools={expertMode.enabled && active ? () => setToolsOpen(true) : undefined}
      />

      {expertMode.enabled && active && (
        <ConversationToolsDrawer
          open={toolsOpen}
          onClose={() => setToolsOpen(false)}
          conversation={active}
          agent={activeAgent}
          onOpenConversation={(ref) => {
            setToolsOpen(false);
            openConversation(ref);
          }}
        />
      )}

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
        onReactMessage={(turn, emoji) => {
          void reactToMessage(turn, emoji);
        }}
        onSubmitAnswer={submitAnswer}
        onRetry={retry}
        mcpAppServers={mcpCatalogQuery.data?.servers}
        adiTools={toolsQuery.data?.tools}
        onSendMessage={disabledReason ? undefined : handleAppSendMessage}
        onUpdateModelContext={handleUpdateModelContext}
      />

      {activeAppContexts.length > 0 && (
        <div className="mx-auto flex w-full max-w-4xl flex-wrap items-center gap-1.5 px-4 pt-2 sm:px-5">
          {activeAppContexts.map(([ctxKey, ctx]) => {
            const preview =
              ctx.text.trim() ||
              (ctx.structuredContent ? JSON.stringify(ctx.structuredContent) : "");
            return (
              <div
                key={ctxKey}
                className="bg-muted/60 border-border inline-flex max-w-full items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs"
              >
                <AppWindow className="text-muted-foreground size-3 shrink-0" aria-hidden="true" />
                <span className="shrink-0 font-medium">{ctx.toolName}</span>
                {preview && <span className="text-muted-foreground truncate">{preview}</span>}
                <button
                  type="button"
                  aria-label={`Clear ${ctx.toolName} context`}
                  onClick={() => handleUpdateModelContext(null, ctxKey)}
                  className="text-muted-foreground hover:text-foreground ml-1 rounded-full p-0.5"
                >
                  <X className="size-3" aria-hidden="true" />
                </button>
              </div>
            );
          })}
        </div>
      )}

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
        onSend={handleComposerSend}
        onVoiceCommit={handleVoiceCommit}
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

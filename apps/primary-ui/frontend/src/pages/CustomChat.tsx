import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { useLocation, useNavigate, useParams, useSearchParams } from "react-router-dom";
import { Paperclip, Square, Users } from "lucide-react";

import { Button, ChatThread, ChatTypingIndicator } from "@design-system/ui";

import { PageLoader } from "../components/PageLoader";
import { UserAvatar } from "../components/UserAvatar";
import { CallStage } from "../components/call/CallStage";
import { CustomChatBanners } from "../components/custom-chat/CustomChatBanners";
import { CustomChatComposerDock } from "../components/custom-chat/CustomChatComposerDock";
import { CustomChatHeader } from "../components/custom-chat/CustomChatHeader";
import { CustomChatMessageRow } from "../components/custom-chat/CustomChatMessageRow";
import { useCustomChatMentions } from "../components/custom-chat/useCustomChatMentions";
import { useCustomChatParticipants } from "../components/custom-chat/useCustomChatParticipants";
import { useCustomChatRoomActions } from "../components/custom-chat/useCustomChatRoomActions";
import { appApiBase } from "../lib/app-api";
import { AppChatError } from "../lib/app-chat";
import { errorText } from "../lib/app-chat-errors";
import { useChatList } from "../lib/app-chat-list";
import { customChatFailure } from "../lib/app-chat-model";
import { chatQueryKeys } from "../lib/app-chat-queries";
import { useChatSelection } from "../lib/app-chat-selection";
import { callRoomKeyForCustomChat } from "../lib/call-protocol";
import { gifMarkdown, type GifItem } from "../lib/chat-gifs";
import { useChatUnread } from "../lib/chat-unread";
import { useCustomChatComposer } from "../lib/custom-chat-composer";
import {
  agentRunningKey,
  customChatHref,
  getCustomChat,
  participantKey,
  participantMentionHandle,
  removeSavedCustomChat,
  resolveDirectUserChat,
  roomReplyRuleHint,
  roomViewFromWire,
  savedCustomChat,
  type CustomChatMessage,
} from "../lib/custom-chats";
import { focusComposerInput, scheduleFocusFrame, shouldAutoFocusComposer } from "../lib/focus";
import { areGifsEnabledFor, useGifPreferences, type GifSendBehavior } from "../lib/gif-preferences";
import { useLinkedMessageScroll } from "../lib/linked-message-scroll";
import { useLiveEndpoint } from "../lib/live-ws";
import { stickerToken, type MessengerSticker } from "../lib/messenger-stickers";

export function CustomChat() {
  const { roomId = "" } = useParams();
  const [searchParams] = useSearchParams();
  const source = searchParams.get("node")?.trim() || undefined;
  const { hash } = useLocation();
  const navigate = useNavigate();
  const { newChatAgents, fleetNodes, sources } = useChatSelection();
  const { conversations } = useChatList();
  const { roomUnread, markRoomRead } = useChatUnread();

  const composer = useCustomChatComposer(roomId, source);
  const {
    draft,
    setDraft,
    addFiles,
    setReplyingTo,
    editingMessage,
    startEditing,
    setAppContext,
    setError: setSendError,
    sending,
    send,
    sendSticker,
    discard: discardComposer,
  } = composer;

  const [gifPrefs] = useGifPreferences();
  const gifsEnabled = areGifsEnabledFor(gifPrefs, "messenger");
  const [draggingFiles, setDraggingFiles] = useState(false);
  const dragDepthRef = useRef(0);
  const [voiceBusy, setVoiceBusy] = useState(false);
  const [knownViewerId, setKnownViewerId] = useState<string | null>(null);

  const openRoomRef = useRef(roomId);
  openRoomRef.current = roomId;
  const composerRef = useRef<HTMLDivElement>(null);
  const highlightedMessageId = hash.startsWith("#") ? hash.slice(1) : "";

  const askingUser = useMemo(() => {
    const match = conversations.find((c) => (c.source ?? undefined) === source && c.askingUser);
    return match?.askingUser ?? null;
  }, [conversations, source]);

  // Reset all transient local state whenever switching rooms or hubs.
  useEffect(() => {
    dragDepthRef.current = 0;
    setDraggingFiles(false);
    setKnownViewerId(null);
  }, [roomId, source]);

  const liveRoomPath = useMemo(() => {
    if (!roomId) return "";
    try {
      return `${appApiBase(source)}/custom-chats/get?id=${encodeURIComponent(roomId)}`;
    } catch {
      return "";
    }
  }, [roomId, source]);

  const liveRoom = useLiveEndpoint({
    enabled: Boolean(liveRoomPath),
    path: liveRoomPath,
    queryKey: chatQueryKeys.customChat(roomId, source),
    transform: (data) =>
      roomViewFromWire(
        data && typeof data === "object" && !Array.isArray(data)
          ? (data as Record<string, unknown>)
          : {},
      ),
  });

  const roomQuery = useQuery({
    queryKey: chatQueryKeys.customChat(roomId, source),
    queryFn: ({ signal }) => getCustomChat(roomId, signal, source),
    enabled: Boolean(roomId),
    retry: false,
    refetchInterval: (query) => {
      if (liveRoom) return false;
      // No 404 ends by itself: the chat is gone, or its machine needs an update or pairing.
      if (query.state.error instanceof AppChatError && query.state.error.status === 404) {
        return false;
      }
      const running = query.state.data?.running_agents.length ?? 0;
      return running > 0 ? 1_500 : 2_500;
    },
    initialData: () => (roomId ? savedCustomChat(roomId, source)?.data : undefined),
    initialDataUpdatedAt: () => (roomId ? savedCustomChat(roomId, source)?.savedAt : undefined),
  });

  const roomFailure = customChatFailure(roomQuery.error);
  const isNotFound = roomFailure === "gone";
  const roomErrorText =
    roomFailure === "unsupported"
      ? `Update ADI on ${source ?? "this machine"}. It runs an older build without custom chats.`
      : errorText(roomQuery.error);

  // Evict the saved copy once the machine says that the room was deleted.
  useEffect(() => {
    if (!isNotFound || !roomId) return;
    removeSavedCustomChat(roomId, source);
  }, [isNotFound, roomId, source]);

  const view = roomQuery.data;
  const room = isNotFound ? undefined : view?.room;
  const runningAgents = view?.running_agents ?? [];
  const pendingQuestions = view?.pending_questions ?? [];
  const syncErrors = view?.sync_errors ?? [];
  const effectiveViewerId = view?.viewer_id ?? knownViewerId;

  const actions = useCustomChatRoomActions({
    roomId,
    source,
    room,
    runningAgents,
    effectiveViewerId,
    refetchRoom: () => roomQuery.refetch(),
    discardComposer,
    setSendError,
  });

  const participants = useCustomChatParticipants({
    roomId,
    source,
    room,
    roomDataParticipants: roomQuery.data?.room.participants,
    newChatAgents,
    fleetNodes,
    sourceNodes: sources.nodes,
    savingMeta: actions.savingMeta,
    setSavingMeta: actions.setSavingMeta,
    setSendError,
  });

  const directUserInfo = useMemo(
    () => resolveDirectUserChat(room, participants.profilesById, effectiveViewerId),
    [room, participants.profilesById, effectiveViewerId],
  );
  const roomDisplayTitle = directUserInfo?.displayName || room?.title || "";

  useEffect(() => {
    if (view?.viewer_id) setKnownViewerId(view.viewer_id);
  }, [view?.viewer_id]);

  useEffect(() => {
    if (roomDisplayTitle) document.title = `${roomDisplayTitle} — ADI`;
  }, [roomDisplayTitle]);

  // Focus the composer automatically when opening or switching rooms on desktop (unless jumping
  // to a linked message hash or while another dialog/input holds focus).
  const lastAutofocusedRoomRef = useRef<string>("");
  useEffect(() => {
    if (!room || highlightedMessageId) return;
    const roomFocusKey = `${source ?? ""}:${room.id}`;
    if (lastAutofocusedRoomRef.current === roomFocusKey) return;
    if (!shouldAutoFocusComposer(composerRef.current)) return;
    return scheduleFocusFrame(() => {
      if (focusComposerInput(composerRef.current)) {
        lastAutofocusedRoomRef.current = roomFocusKey;
      }
    });
  }, [room?.id, source, highlightedMessageId]);

  const latestRoomMessage = room?.messages[room.messages.length - 1];
  const currentRoomUnread = room ? roomUnread(room.id, source) : 0;
  const lastMarkedRoomRef = useRef<string>("");

  useEffect(() => {
    if (!room) return;
    const latestId = latestRoomMessage?.id ?? "";
    const latestAt = latestRoomMessage?.at ?? room.updated_at;
    const marker = `${source ?? ""}:${room.id}:${latestId}`;

    const tryMarkRead = () => {
      if (typeof document !== "undefined" && document.visibilityState !== "visible") return;
      if (currentRoomUnread === 0 && lastMarkedRoomRef.current === marker) return;
      lastMarkedRoomRef.current = marker;
      void markRoomRead(room.id, source, {
        ...(latestId ? { messageId: latestId } : {}),
        ...(latestAt ? { readAt: latestAt } : {}),
      }).then((marked) => {
        if (!marked && lastMarkedRoomRef.current === marker) {
          lastMarkedRoomRef.current = "";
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
    room?.id,
    room?.updated_at,
    latestRoomMessage?.id,
    latestRoomMessage?.at,
    source,
    currentRoomUnread,
    markRoomRead,
  ]);

  const followsLatest = useLinkedMessageScroll({
    link: room?.messages.some((msg) => msg.id === highlightedMessageId)
      ? `${source ?? ""}:${room.id}#${highlightedMessageId}`
      : "",
    settled: roomQuery.isFetchedAfterMount,
    scroll: () =>
      document
        .getElementById(highlightedMessageId)
        ?.scrollIntoView({ behavior: "smooth", block: "center" }),
  });

  const focusComposer = useCallback(() => {
    focusComposerInput(composerRef.current, { force: true });
  }, []);

  const focusComposerEnd = useCallback(() => {
    window.requestAnimationFrame(() => {
      focusComposerInput(composerRef.current, { toEnd: true, force: true });
    });
  }, []);

  const mentions = useCustomChatMentions({
    roomId,
    source,
    room,
    draft,
    setDraft,
    composerRef,
    focusComposer,
    profilesById: participants.profilesById,
    effectiveViewerId,
    askingUser,
  });

  const agentsByKey = useMemo(
    () => new Map(newChatAgents.map((a) => [agentRunningKey(a.name, a.source), a])),
    [newChatAgents],
  );

  function startReplyTo(msg: CustomChatMessage) {
    setReplyingTo(msg);
    focusComposer();
  }

  function startEditMessage(msg: CustomChatMessage) {
    startEditing(msg);
    mentions.setCaretOffset(msg.text.length);
    focusComposerEnd();
  }

  function appendDraftText(text: string) {
    setDraft((current) => {
      const next = [current.trimEnd(), text.trim()].filter(Boolean).join(" ");
      // The draft stays that of this room, but the caret is that of the room on the page: a spoken
      // reply can be refused after another one was opened.
      if (openRoomRef.current === roomId) mentions.setCaretOffset(next.length);
      return next;
    });
  }

  function handleInsertEmoji(emoji: string) {
    setDraft((current) => {
      const pos = Math.max(0, Math.min(mentions.caretOffset, current.length));
      const next = `${current.slice(0, pos)}${emoji}${current.slice(pos)}`;
      if (openRoomRef.current === roomId) mentions.setCaretOffset(pos + emoji.length);
      return next;
    });
  }

  function handleSelectSticker(sticker: MessengerSticker) {
    void sendSticker(stickerToken(sticker.id)).catch(() => {});
  }

  function handleSelectGif(gif: GifItem, mode: GifSendBehavior) {
    const markdown = gifMarkdown(gif);
    if (mode === "send" && !editingMessage) {
      void sendSticker(markdown).catch(() => {});
      return;
    }
    setDraft((current) => {
      const pos = Math.max(0, Math.min(mentions.caretOffset, current.length));
      const needsLeadSpace = pos > 0 && !/\s$/.test(current.slice(0, pos));
      const snippet = `${needsLeadSpace ? " " : ""}${markdown}`;
      const next = `${current.slice(0, pos)}${snippet}${current.slice(pos)}`;
      if (openRoomRef.current === roomId) mentions.setCaretOffset(pos + snippet.length);
      return next;
    });
  }

  const handleComposerSend = useCallback(
    (message: string) => send(message, { fromComposer: true }),
    [send],
  );

  const handleSnippetSend = useCallback(
    (message: string) => send(message, { fromComposer: false }),
    [send],
  );

  if (!roomId) {
    return (
      <main className="flex h-full flex-1 flex-col items-center justify-center p-6 text-center">
        <Users aria-hidden="true" className="text-muted-foreground mb-3 size-8 opacity-60" />
        <p className="text-sm font-medium">Select a custom chat or create a new one.</p>
        <p className="text-muted-foreground mt-1 text-xs">
          Use “Find agent or user” in the sidebar to combine agents and users into a shared room.
        </p>
      </main>
    );
  }

  if (roomQuery.isPending && !room) {
    return (
      <main className="flex h-full flex-1 items-center justify-center p-6">
        <PageLoader label="Loading custom chat…" />
      </main>
    );
  }

  if (!room) {
    return (
      <main className="flex h-full flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
        <p className="text-sm font-medium">
          {isNotFound
            ? "This custom chat was deleted or not found."
            : roomQuery.error
              ? roomErrorText
              : "Custom chat not found."}
        </p>
        <Button type="button" variant="outline" size="sm" onClick={() => navigate("/chats")}>
          Back to chats
        </Button>
      </main>
    );
  }

  const currentParticipantKeys = new Set(room.participants.map((p) => participantKey(p)));
  const pendingQuestionByAgentKey = new Map(
    pendingQuestions.map((pq) => [agentRunningKey(pq.agent, pq.source).toLowerCase(), pq]),
  );
  const roomAgents = room.participants.filter((p) => p.kind === "agent");
  const isDirectUserChat = Boolean(directUserInfo);
  const directUser = directUserInfo?.participant;
  const directUserNode = directUser
    ? (participants.fleetUsersQuery.data?.nodes ?? []).find(
        (node) => node.petname.toLowerCase() === directUser.id.toLowerCase(),
      )
    : undefined;
  const roomPath = customChatHref(room.id, source);
  const roomUrl = `${window.location.origin}${roomPath}`;
  const callRoomKey = callRoomKeyForCustomChat(room.id);
  const canStopAny =
    runningAgents.length > 0 &&
    (room.agent_links ?? []).some((link) =>
      runningAgents.some(
        (key) => key.toLowerCase() === agentRunningKey(link.agent, link.source).toLowerCase(),
      ),
    );

  return (
    <main
      data-slot="custom-chat"
      aria-label={roomDisplayTitle}
      className="relative flex h-full min-h-0 min-w-0 flex-1 flex-col"
      onDragEnter={(event) => {
        if (
          editingMessage ||
          sending ||
          voiceBusy ||
          !Array.from(event.dataTransfer.types).includes("Files")
        ) {
          return;
        }
        dragDepthRef.current += 1;
        setDraggingFiles(true);
      }}
      onDragOver={(event) => {
        if (
          editingMessage ||
          sending ||
          voiceBusy ||
          !Array.from(event.dataTransfer.types).includes("Files")
        ) {
          return;
        }
        event.preventDefault();
      }}
      onDragLeave={() => {
        if (dragDepthRef.current <= 0) return;
        dragDepthRef.current -= 1;
        if (dragDepthRef.current === 0) setDraggingFiles(false);
      }}
      onDrop={(event) => {
        dragDepthRef.current = 0;
        setDraggingFiles(false);
        if (event.defaultPrevented || editingMessage || sending || voiceBusy) return;
        if (event.dataTransfer.files.length > 0) {
          event.preventDefault();
          addFiles(Array.from(event.dataTransfer.files));
        }
      }}
    >
      {draggingFiles && (
        <div
          data-slot="messenger-drop-overlay"
          className="bg-background/85 border-primary/60 pointer-events-none absolute inset-2 z-50 flex flex-col items-center justify-center gap-2 rounded-2xl border-2 border-dashed backdrop-blur-xs"
        >
          <span className="bg-primary/12 text-primary flex size-11 items-center justify-center rounded-full">
            <Paperclip aria-hidden="true" className="size-5" />
          </span>
          <p className="text-sm font-semibold">Drop files to attach</p>
          <p className="text-muted-foreground text-xs">
            Images up to 5 MB · other files up to 25 MB
          </p>
        </div>
      )}

      <CustomChatHeader
        room={room}
        source={source}
        roomDisplayTitle={roomDisplayTitle}
        roomPath={roomPath}
        roomUrl={roomUrl}
        callRoomKey={callRoomKey}
        directUserInfo={directUserInfo}
        directUserOnline={Boolean(directUserNode?.active)}
        agentsByKey={agentsByKey}
        runningAgents={runningAgents}
        pendingQuestionByAgentKey={pendingQuestionByAgentKey}
        canStopAny={canStopAny}
        stopping={actions.stopping}
        savingMeta={actions.savingMeta}
        isFetchingRoom={roomQuery.isFetching}
        copiedKey={actions.copiedKey}
        managingParticipants={participants.managingParticipants}
        participantSearch={participants.participantSearch}
        candidateParticipants={participants.candidateParticipants}
        currentParticipantKeys={currentParticipantKeys}
        fleetUsersStatus={participants.fleetUsersStatus}
        onSetManagingParticipants={participants.setManagingParticipants}
        onParticipantSearchChange={participants.setParticipantSearch}
        onToggleParticipant={(p) => void participants.handleToggleParticipant(p)}
        onInsertMentionHandle={mentions.insertMentionHandle}
        onStopRunningAgents={() => void actions.handleStopRunningAgents()}
        onSaveTitle={(next) => void actions.handleSaveTitle(next)}
        onCopyLink={actions.flashCopied}
        onRefreshRoom={() => void roomQuery.refetch()}
        onToggleHidden={() => void actions.handleToggleHidden()}
        onDeleteRoom={() => void actions.handleDeleteRoom()}
      />

      <CustomChatBanners
        source={source}
        escalationId={room.escalation_id}
        showRefreshError={roomQuery.isError && !isNotFound}
        roomErrorText={roomErrorText}
        onRetryRefresh={() => void roomQuery.refetch()}
        syncErrors={syncErrors}
        pendingQuestions={pendingQuestions}
      />

      <CallStage roomKey={callRoomKey} source={source} title={roomDisplayTitle} href={roomPath} />

      {/* Telegram-inspired messenger thread */}
      <ChatThread
        key={`${source ?? ""}:${room.id}`}
        autoScroll={followsLatest}
        label="Custom chat messages"
        aria-live="off"
        contentClassName="mx-auto w-full max-w-4xl gap-0 px-1 py-4 sm:px-3"
      >
        {room.messages.length === 0 ? (
          <div className="border-border/70 bg-muted/20 mx-3 my-8 rounded-xl border border-dashed p-6 text-center">
            {directUser && directUserInfo ? (
              <UserAvatar
                id={directUser.id}
                label={directUserInfo.displayName}
                avatar={directUserInfo.avatar}
                source={source}
                senderSource={directUserInfo.senderSource}
                size="lg"
                online={Boolean(directUserNode?.active)}
                className="mx-auto mb-2"
              />
            ) : (
              <Users
                aria-hidden="true"
                className="text-muted-foreground mx-auto mb-2 size-6 opacity-70"
              />
            )}
            <p className="text-sm font-medium">{roomDisplayTitle}</p>
            <p className="text-muted-foreground mt-1 text-xs">
              {roomAgents.length > 0
                ? roomReplyRuleHint(room.participants)
                : "No messages yet. Say hello!"}
            </p>
            {roomAgents.length > 1 && (
              <div className="mt-3 flex flex-wrap justify-center gap-1.5">
                <button
                  type="button"
                  className="border-border bg-background hover:bg-accent rounded-full border px-2.5 py-1 text-xs font-medium"
                  onClick={() => mentions.insertMentionHandle("all")}
                >
                  Ask @all
                </button>
                {roomAgents.map((a) => {
                  const handle = participantMentionHandle(a, room.participants);
                  return (
                    <button
                      key={participantKey(a)}
                      type="button"
                      className="border-border bg-background hover:bg-accent rounded-full border px-2.5 py-1 text-xs font-medium"
                      onClick={() => mentions.insertMentionHandle(handle)}
                    >
                      Ask @{handle}
                    </button>
                  );
                })}
              </div>
            )}
          </div>
        ) : (
          room.messages.map((msg, index) => (
            <CustomChatMessageRow
              key={msg.id}
              msg={msg}
              prevMsg={index > 0 ? room.messages[index - 1] : undefined}
              index={index}
              room={room}
              source={source}
              roomUrl={roomUrl}
              roomDisplayTitle={roomDisplayTitle}
              isDirectUserChat={isDirectUserChat}
              effectiveViewerId={effectiveViewerId}
              viewerSiblings={view?.viewer_siblings}
              askingUser={askingUser}
              agentsByKey={agentsByKey}
              profilesById={participants.profilesById}
              localAvatarFallback={participants.localAvatarFallback}
              markdownMentions={mentions.markdownMentions}
              highlightedMentionHandles={mentions.highlightedMentionHandles}
              editingMessageId={editingMessage?.id}
              highlightedMessageId={highlightedMessageId}
              flashedMessageId={actions.flashedMessageId}
              reactingMessageId={actions.reactingMessageId}
              copiedKey={actions.copiedKey}
              autoEmbedGifUrls={gifPrefs.autoEmbedUrls}
              onSetReactingMessageId={actions.setReactingMessageId}
              onToggleReaction={(id, emoji) => void actions.handleToggleReaction(id, emoji)}
              onStartReplyTo={startReplyTo}
              onStartEditMessage={startEditMessage}
              onScrollToMessage={actions.scrollToMessage}
              onInsertMentionHandle={mentions.insertMentionHandle}
              onFlashCopied={actions.flashCopied}
              onSnippetSend={handleSnippetSend}
              onUpdateModelContext={setAppContext}
            />
          ))
        )}

        {runningAgents.length > 0 && (
          <div
            key="typing-indicator"
            data-pending="true"
            className="mt-2 flex items-center gap-3 px-2.5 py-1 sm:px-3.5"
          >
            <div className="w-9 shrink-0" aria-hidden="true" />
            <div className="flex items-center gap-2">
              <ChatTypingIndicator
                label={`${runningAgents.map((a) => `@${a}`).join(", ")} ${
                  runningAgents.length === 1 ? "is" : "are"
                } responding`}
              />
              {canStopAny && (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="h-6 gap-1 px-2 text-[11px]"
                  disabled={actions.stopping}
                  disabledReason="Stopping running agents…"
                  onClick={() => void actions.handleStopRunningAgents()}
                >
                  <Square aria-hidden="true" className="size-2.5 fill-current" />
                  Stop
                </Button>
              )}
            </div>
          </div>
        )}
      </ChatThread>

      <CustomChatComposerDock
        room={room}
        source={source}
        roomDisplayTitle={roomDisplayTitle}
        composerRef={composerRef}
        composer={composer}
        voiceBusy={voiceBusy}
        onVoiceBusyChange={setVoiceBusy}
        gifsEnabled={gifsEnabled}
        filteredMentions={mentions.filteredMentions}
        mentionIndex={mentions.mentionIndex}
        onSetMentionIndex={mentions.setMentionIndex}
        onApplyMention={mentions.applyMention}
        onDismissMention={mentions.dismissActiveMention}
        onSyncCaretFromDom={mentions.syncCaretFromDom}
        onFocusComposer={focusComposer}
        onStartEditMessage={startEditMessage}
        onAppendDraftText={appendDraftText}
        onInsertEmoji={handleInsertEmoji}
        onSelectSticker={handleSelectSticker}
        onSelectGif={handleSelectGif}
        onComposerSend={handleComposerSend}
        onSnippetSend={handleSnippetSend}
        effectiveViewerId={effectiveViewerId}
        viewerSiblings={view?.viewer_siblings}
        askingUser={askingUser}
      />
    </main>
  );
}

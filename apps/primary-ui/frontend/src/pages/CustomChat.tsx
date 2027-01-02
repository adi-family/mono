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
import { useCustomChatRoomMentions } from "../components/custom-chat/useCustomChatMentions";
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
import { useChatUnread } from "../lib/chat-unread";
import {
  useCustomChatComposerActions,
  useCustomChatComposerSelector,
  visiblePendingMessages,
  type PendingCustomChatMessage,
} from "../lib/custom-chat-composer";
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
  type CustomChatParticipant,
} from "../lib/custom-chats";
import { focusComposerInput, scheduleFocusFrame, shouldAutoFocusComposer } from "../lib/focus";
import { areGifsEnabledFor, useGifPreferences } from "../lib/gif-preferences";
import { useLinkedMessageScroll } from "../lib/linked-message-scroll";
import { useLiveEndpoint } from "../lib/live-ws";
import { useStableList } from "../lib/local-model-store";

const EMPTY_MESSAGES: readonly CustomChatMessage[] = [];
const EMPTY_PARTICIPANTS: readonly CustomChatParticipant[] = [];
const EMPTY_STRINGS: readonly string[] = [];

function copiedActionForMessage(
  copiedKey: string | null,
  messageId: string,
): "copy" | "link" | "ref" | null {
  if (!copiedKey) return null;
  if (copiedKey === `copy:${messageId}`) return "copy";
  if (copiedKey === `link:${messageId}`) return "link";
  if (copiedKey === `ref:${messageId}`) return "ref";
  return null;
}

function pendingToDisplayMessage(
  pending: PendingCustomChatMessage,
  viewerId: string | null,
  source?: string,
): CustomChatMessage {
  const senderId = viewerId?.trim() || (source ? "you" : "local");
  return {
    id: pending.clientId,
    sender_kind: "user",
    sender_id: senderId,
    sender_label: "You",
    text: pending.text,
    at: pending.at,
    ...(pending.replyTo ? { reply_to: pending.replyTo } : {}),
    ...(pending.attachments && pending.attachments.length > 0
      ? { attachments: pending.attachments }
      : {}),
  };
}

export function CustomChat() {
  const { roomId = "" } = useParams();
  const [searchParams] = useSearchParams();
  const source = searchParams.get("node")?.trim() || undefined;
  const { hash } = useLocation();
  const navigate = useNavigate();
  const { newChatAgents, fleetNodes, sources } = useChatSelection();
  const { conversations } = useChatList();
  const { roomUnread, markRoomRead } = useChatUnread();

  // Stable composer actions (never subscribe to draft) + narrow state slices that do not change on
  // keystrokes, so typing in the composer never re-renders the page or message list.
  const composerActions = useCustomChatComposerActions(roomId, source);
  const {
    setDraft,
    addFiles,
    setReplyingTo,
    startEditing,
    setAppContext,
    setError: setSendError,
    send,
    retryPendingMessage,
    dismissPendingMessage,
    discard: discardComposer,
  } = composerActions;

  const editingMessageId = useCustomChatComposerSelector(
    roomId,
    source,
    (state) => state.editingMessage?.id,
  );
  const savingEdit = useCustomChatComposerSelector(roomId, source, (state) => state.savingEdit);
  const pendingMessages = useCustomChatComposerSelector(
    roomId,
    source,
    (state) => state.pendingMessages,
  );

  const [gifPrefs] = useGifPreferences();
  const gifsEnabled = areGifsEnabledFor(gifPrefs, "messenger");
  const [draggingFiles, setDraggingFiles] = useState(false);
  const dragDepthRef = useRef(0);
  const [voiceBusy, setVoiceBusy] = useState(false);
  const [knownViewerId, setKnownViewerId] = useState<string | null>(null);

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
  const runningAgents = view?.running_agents ?? EMPTY_STRINGS;
  const pendingQuestions = view?.pending_questions ?? [];
  const syncErrors = view?.sync_errors ?? EMPTY_STRINGS;
  const effectiveViewerId = view?.viewer_id ?? knownViewerId;

  // Stabilize collections across polls and WS pushes so unchanged CustomChatMessageRow items keep
  // their exact object references and skip re-rendering.
  const stableMessages = useStableList(room?.messages ?? EMPTY_MESSAGES, (msg) => msg.id);
  const stableParticipants = useStableList(
    room?.participants ?? EMPTY_PARTICIPANTS,
    participantKey,
  );
  const stableViewerSiblings = useStableList(view?.viewer_siblings ?? EMPTY_STRINGS, (id) => id);

  const roomMessagesRef = useRef<readonly CustomChatMessage[]>(stableMessages);
  roomMessagesRef.current = stableMessages;

  const refetchRoom = useCallback(() => roomQuery.refetch(), [roomQuery.refetch]);

  const actions = useCustomChatRoomActions({
    roomId,
    source,
    room,
    runningAgents,
    effectiveViewerId,
    refetchRoom,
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

  const latestRoomMessage = stableMessages[stableMessages.length - 1];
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
    link: stableMessages.some((msg) => msg.id === highlightedMessageId)
      ? `${source ?? ""}:${room?.id ?? ""}#${highlightedMessageId}`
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

  const roomMentions = useCustomChatRoomMentions({
    participants: stableParticipants,
    profilesById: participants.profilesById,
    effectiveViewerId,
    askingUser,
    setDraft,
    focusComposer,
  });

  const agentsByKey = useMemo(
    () => new Map(newChatAgents.map((a) => [agentRunningKey(a.name, a.source), a])),
    [newChatAgents],
  );

  const startReplyTo = useCallback(
    (msg: CustomChatMessage) => {
      setReplyingTo(msg);
      focusComposer();
    },
    [setReplyingTo, focusComposer],
  );

  const startEditMessage = useCallback(
    (msg: CustomChatMessage) => {
      startEditing(msg);
      focusComposerEnd();
    },
    [startEditing, focusComposerEnd],
  );

  const handleSnippetSend = useCallback(
    (message: string) => send(message, { fromComposer: false }),
    [send],
  );

  const handleToggleReaction = useCallback(
    (id: string, emoji: string) => {
      void actions.handleToggleReaction(id, emoji);
    },
    [actions.handleToggleReaction],
  );

  const handleStopRunningAgents = useCallback(() => {
    void actions.handleStopRunningAgents();
  }, [actions.handleStopRunningAgents]);

  const handleSaveTitle = useCallback(
    (next: string) => {
      void actions.handleSaveTitle(next);
    },
    [actions.handleSaveTitle],
  );

  const handleRefreshRoom = useCallback(() => {
    void refetchRoom();
  }, [refetchRoom]);

  const handleToggleHidden = useCallback(() => {
    void actions.handleToggleHidden();
  }, [actions.handleToggleHidden]);

  const handleDeleteRoom = useCallback(() => {
    void actions.handleDeleteRoom();
  }, [actions.handleDeleteRoom]);

  const handleToggleParticipantRef = useRef(participants.handleToggleParticipant);
  handleToggleParticipantRef.current = participants.handleToggleParticipant;
  const handleToggleParticipant = useCallback((p: CustomChatParticipant) => {
    void handleToggleParticipantRef.current(p);
  }, []);

  const visiblePending = useMemo(
    () =>
      visiblePendingMessages(stableMessages, pendingMessages, {
        viewerId: effectiveViewerId,
        viewerSiblings: stableViewerSiblings,
        source,
        askingUser,
      }),
    [stableMessages, pendingMessages, effectiveViewerId, stableViewerSiblings, source, askingUser],
  );

  const pendingDisplayRows = useMemo(
    () =>
      visiblePending.map((pending) => ({
        pending,
        msg: pendingToDisplayMessage(pending, effectiveViewerId, source),
      })),
    [visiblePending, effectiveViewerId, source],
  );

  const currentParticipantKeys = useMemo(
    () => new Set(stableParticipants.map((p) => participantKey(p))),
    [stableParticipants],
  );

  const pendingQuestionByAgentKey = useMemo(
    () =>
      new Map(
        pendingQuestions.map((pq) => [agentRunningKey(pq.agent, pq.source).toLowerCase(), pq]),
      ),
    [pendingQuestions],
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

  const roomAgents = stableParticipants.filter((p) => p.kind === "agent");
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
  const hasAnyMessages = stableMessages.length > 0 || pendingDisplayRows.length > 0;
  const dragBlocked = Boolean(editingMessageId) || savingEdit || voiceBusy;

  return (
    <main
      data-slot="custom-chat"
      aria-label={roomDisplayTitle}
      className="relative flex h-full min-h-0 min-w-0 flex-1 flex-col"
      onDragEnter={(event) => {
        if (dragBlocked || !Array.from(event.dataTransfer.types).includes("Files")) {
          return;
        }
        dragDepthRef.current += 1;
        setDraggingFiles(true);
      }}
      onDragOver={(event) => {
        if (dragBlocked || !Array.from(event.dataTransfer.types).includes("Files")) {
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
        if (event.defaultPrevented || dragBlocked) return;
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
        onToggleParticipant={handleToggleParticipant}
        onInsertMentionHandle={roomMentions.insertMentionHandle}
        onStopRunningAgents={handleStopRunningAgents}
        onSaveTitle={handleSaveTitle}
        onCopyLink={actions.flashCopied}
        onRefreshRoom={handleRefreshRoom}
        onToggleHidden={handleToggleHidden}
        onDeleteRoom={handleDeleteRoom}
      />

      <CustomChatBanners
        source={source}
        escalationId={room.escalation_id}
        showRefreshError={roomQuery.isError && !isNotFound}
        roomErrorText={roomErrorText}
        onRetryRefresh={handleRefreshRoom}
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
        {!hasAnyMessages ? (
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
                ? roomReplyRuleHint(stableParticipants)
                : "No messages yet. Say hello!"}
            </p>
            {roomAgents.length > 1 && (
              <div className="mt-3 flex flex-wrap justify-center gap-1.5">
                <button
                  type="button"
                  className="border-border bg-background hover:bg-accent rounded-full border px-2.5 py-1 text-xs font-medium"
                  onClick={() => roomMentions.insertMentionHandle("all")}
                >
                  Ask @all
                </button>
                {roomAgents.map((a) => {
                  const handle = participantMentionHandle(a, stableParticipants);
                  return (
                    <button
                      key={participantKey(a)}
                      type="button"
                      className="border-border bg-background hover:bg-accent rounded-full border px-2.5 py-1 text-xs font-medium"
                      onClick={() => roomMentions.insertMentionHandle(handle)}
                    >
                      Ask @{handle}
                    </button>
                  );
                })}
              </div>
            )}
          </div>
        ) : (
          <>
            {stableMessages.map((msg, index) => (
              <CustomChatMessageRow
                key={msg.id}
                msg={msg}
                prevMsg={index > 0 ? stableMessages[index - 1] : undefined}
                index={index}
                participants={stableParticipants}
                source={source}
                roomUrl={roomUrl}
                roomDisplayTitle={roomDisplayTitle}
                isDirectUserChat={isDirectUserChat}
                effectiveViewerId={effectiveViewerId}
                viewerSiblings={stableViewerSiblings}
                askingUser={askingUser}
                agentsByKey={agentsByKey}
                profilesById={participants.profilesById}
                localAvatarFallback={participants.localAvatarFallback}
                markdownMentions={roomMentions.markdownMentions}
                highlightedMentionHandles={roomMentions.highlightedMentionHandles}
                isEditing={editingMessageId === msg.id}
                isHighlighted={
                  highlightedMessageId === msg.id || actions.flashedMessageId === msg.id
                }
                isReacting={actions.reactingMessageId === msg.id}
                copiedAction={copiedActionForMessage(actions.copiedKey, msg.id)}
                autoEmbedGifUrls={gifPrefs.autoEmbedUrls}
                onSetReactingMessageId={actions.setReactingMessageId}
                onToggleReaction={handleToggleReaction}
                onStartReplyTo={startReplyTo}
                onStartEditMessage={startEditMessage}
                onScrollToMessage={actions.scrollToMessage}
                onInsertMentionHandle={roomMentions.insertMentionHandle}
                onFlashCopied={actions.flashCopied}
                onSnippetSend={handleSnippetSend}
                onUpdateModelContext={setAppContext}
              />
            ))}
            {pendingDisplayRows.map(({ pending, msg }, pendingIndex) => {
              const prevMsg =
                pendingIndex > 0
                  ? pendingDisplayRows[pendingIndex - 1]!.msg
                  : stableMessages[stableMessages.length - 1];
              return (
                <CustomChatMessageRow
                  key={pending.clientId}
                  msg={msg}
                  prevMsg={prevMsg}
                  index={stableMessages.length + pendingIndex}
                  participants={stableParticipants}
                  source={source}
                  roomUrl={roomUrl}
                  roomDisplayTitle={roomDisplayTitle}
                  isDirectUserChat={isDirectUserChat}
                  effectiveViewerId={effectiveViewerId}
                  viewerSiblings={stableViewerSiblings}
                  askingUser={askingUser}
                  agentsByKey={agentsByKey}
                  profilesById={participants.profilesById}
                  localAvatarFallback={participants.localAvatarFallback}
                  markdownMentions={roomMentions.markdownMentions}
                  highlightedMentionHandles={roomMentions.highlightedMentionHandles}
                  isEditing={false}
                  isHighlighted={false}
                  isReacting={false}
                  copiedAction={null}
                  autoEmbedGifUrls={gifPrefs.autoEmbedUrls}
                  deliveryStatus={pending.status}
                  deliveryError={pending.error}
                  onRetryPending={retryPendingMessage}
                  onDismissPending={dismissPendingMessage}
                  onSetReactingMessageId={actions.setReactingMessageId}
                  onToggleReaction={handleToggleReaction}
                  onStartReplyTo={startReplyTo}
                  onStartEditMessage={startEditMessage}
                  onScrollToMessage={actions.scrollToMessage}
                  onInsertMentionHandle={roomMentions.insertMentionHandle}
                  onFlashCopied={actions.flashCopied}
                  onSnippetSend={handleSnippetSend}
                  onUpdateModelContext={setAppContext}
                />
              );
            })}
          </>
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
                  onClick={handleStopRunningAgents}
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
        roomId={roomId}
        source={source}
        participants={stableParticipants}
        profilesById={participants.profilesById}
        roomDisplayTitle={roomDisplayTitle}
        roomMessagesRef={roomMessagesRef}
        composerRef={composerRef}
        voiceBusy={voiceBusy}
        onVoiceBusyChange={setVoiceBusy}
        gifsEnabled={gifsEnabled}
        onFocusComposer={focusComposer}
        onStartEditMessage={startEditMessage}
        onSnippetSend={handleSnippetSend}
        effectiveViewerId={effectiveViewerId}
        viewerSiblings={stableViewerSiblings}
        askingUser={askingUser}
      />
    </main>
  );
}

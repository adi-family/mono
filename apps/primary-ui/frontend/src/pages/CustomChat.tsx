import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useLocation, useNavigate, useParams, useSearchParams } from "react-router-dom";
import {
  AlertCircle,
  AppWindow,
  ArrowLeft,
  ArrowUpRight,
  AtSign,
  Bot,
  Check,
  Copy,
  Eye,
  EyeOff,
  HelpCircle,
  ImagePlay,
  Link2,
  Loader2,
  MoreHorizontal,
  Paperclip,
  Pencil,
  RefreshCw,
  Reply,
  Smile,
  SmilePlus,
  Square,
  Trash2,
  User,
  UserCircle,
  UserPlus,
  Users,
  X,
} from "lucide-react";

import { Button, ChatComposer, ChatThread, ChatTypingIndicator, cn } from "@design-system/ui";

import { AgentAvatar } from "../components/AgentAvatar";
import { PageLoader } from "../components/PageLoader";
import { UserAvatar } from "../components/UserAvatar";
import { CallButton } from "../components/call/CallButton";
import { CallStage } from "../components/call/CallStage";
import { ChatGifPlayer } from "../components/ChatGifPlayer";
import {
  ChatMarkdown,
  resolveMarkdownImageSrc,
  type ChatMentionTarget,
} from "../components/ChatMarkdown";
import { ChatMicrophone } from "../components/ChatMicrophone";
import { MessengerAttachments } from "../components/MessengerAttachments";
import { MessageReactionPicker } from "../components/MessageReactionPicker";
import {
  MessengerMediaPicker,
  MessengerStickerView,
  type MessengerMediaPickerTab,
} from "../components/MessengerMediaPicker";
import { gifMarkdown, parseStandaloneGifMessage, type GifItem } from "../lib/chat-gifs";
import { areGifsEnabledFor, useGifPreferences, type GifSendBehavior } from "../lib/gif-preferences";
import {
  formatAgentReactorLabel,
  hasAgentReactor,
  isAgentReactorId,
  parseAgentReactorId,
} from "../lib/message-reactions";
import { renderRoomMessagesContext } from "../lib/voice-realtime";
import { RichComposerInput, serializeRichComposer } from "../components/RichComposerInput";
import { copyAdiRef } from "../lib/adi-refs";
import { appApiBase } from "../lib/app-api";
import { AppChatError, stopConversation } from "../lib/app-chat";
import { errorText } from "../lib/app-chat-errors";
import { useChatList } from "../lib/app-chat-list";
import { customChatFailure, isLaunchable } from "../lib/app-chat-model";
import { chatQueryKeys } from "../lib/app-chat-queries";
import { useChatSelection } from "../lib/app-chat-selection";
import { sourceKey, sourceName } from "../lib/app-chat-sources";
import { conversationHref } from "../lib/app-chat-transcript";
import { callRoomKeyForCustomChat } from "../lib/call-protocol";
import { copyText } from "../lib/copy-text";
import { useChatUnread } from "../lib/chat-unread";
import { useCustomChatComposer, useMessageMentions } from "../lib/custom-chat-composer";
import {
  focusComposerInput,
  getFocusableElements,
  handleRovingFocusKeyDown,
  scheduleFocusFrame,
  shouldAutoFocusComposer,
} from "../lib/focus";
import {
  agentRunningKey,
  createCustomChat,
  customChatHref,
  deleteCustomChat,
  detectCustomChatAtMention,
  formatAttachmentsPreview,
  getCustomChat,
  isOwnCustomChatMessage,
  normalizeParticipantsForHub,
  participantKey,
  participantMentionHandle,
  reactToCustomChatMessage,
  removeSavedCustomChat,
  resolveDirectUserChat,
  roomReplyRuleHint,
  roomViewFromWire,
  savedCustomChat,
  toggleMessageReactionOptimistically,
  updateCustomChat,
  type CustomChatMessage,
  type CustomChatParticipant,
} from "../lib/custom-chats";
import { useLiveEndpoint } from "../lib/live-ws";
import { useLinkedMessageScroll } from "../lib/linked-message-scroll";
import {
  formatDayDivider,
  formatFullTimestamp,
  formatMessageClock,
  replyPreviewText,
  sameCalendarDay,
  senderAccent,
  senderAccentKey,
  shouldGroupWithPrevious,
  shouldHighlightMessageRow,
} from "../lib/messenger-format";
import {
  formatMessengerPreview,
  isEmojiOnlyMessage,
  parseStickerMessage,
  stickerToken,
  type MessengerSticker,
} from "../lib/messenger-stickers";
import { setSettingsSource } from "../lib/settings-source";
import {
  getUserProfile,
  indexUserProfiles,
  listUserProfiles,
  resolveUserDisplay,
  savedUserProfile,
  savedUserProfiles,
  type UserProfile,
} from "../lib/user-profiles";
import { loadUsers, usersKey } from "../lib/users";

interface MentionOption {
  handle: string;
  label: string;
  kind: "all" | "agent" | "user";
  subtitle?: string;
  userId?: string;
  avatar?: string;
}

/**
 * Compute the caret's character offset in the serialized plain text of `RichComposerInput`.
 * Falls back to `fallbackLength` when the selection is outside the editor.
 */
function richComposerCaretOffset(root: HTMLElement | null, fallbackLength: number): number {
  if (!root) return fallbackLength;
  const selection = window.getSelection();
  if (!selection || selection.rangeCount === 0) return fallbackLength;
  const range = selection.getRangeAt(0);
  if (!root.contains(range.endContainer)) return fallbackLength;
  try {
    const prefixRange = root.ownerDocument.createRange();
    prefixRange.setStart(root, 0);
    prefixRange.setEnd(range.endContainer, range.endOffset);
    const temp = root.ownerDocument.createElement("div");
    temp.appendChild(prefixRange.cloneContents());
    return serializeRichComposer(temp).length;
  } catch {
    return fallbackLength;
  }
}

export function CustomChat() {
  const { roomId = "" } = useParams();
  const [searchParams] = useSearchParams();
  const source = searchParams.get("node")?.trim() || undefined;
  const { hash } = useLocation();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const { newChatAgents, fleetNodes, sources } = useChatSelection();
  const { conversations } = useChatList();
  const { roomUnread, markRoomRead } = useChatUnread();

  const {
    draft,
    setDraft,
    attachments,
    attachmentError,
    addFiles,
    removeAttachment,
    replyingTo,
    setReplyingTo,
    editingMessage,
    startEditing,
    cancelEditing,
    appContext,
    setAppContext,
    error: sendError,
    setError: setSendError,
    sending,
    send,
    sendSticker,
    discard: discardComposer,
  } = useCustomChatComposer(roomId, source);
  const [caretOffset, setCaretOffset] = useState(0);
  const [dismissedMentionKey, setDismissedMentionKey] = useState<string | null>(null);
  const [mediaPickerOpen, setMediaPickerOpen] = useState(false);
  const [mediaPickerTab, setMediaPickerTab] = useState<MessengerMediaPickerTab>("emoji");
  const [gifPrefs] = useGifPreferences();
  const gifsEnabled = areGifsEnabledFor(gifPrefs, "messenger");
  const [draggingFiles, setDraggingFiles] = useState(false);
  const dragDepthRef = useRef(0);
  const [stopping, setStopping] = useState(false);
  const [voiceBusy, setVoiceBusy] = useState(false);
  const [mentionIndex, setMentionIndex] = useState(0);
  const [editingTitle, setEditingTitle] = useState(false);
  const [titleDraft, setTitleDraft] = useState("");
  const [managingParticipants, setManagingParticipants] = useState(false);
  const [participantSearch, setParticipantSearch] = useState("");
  const [savingMeta, setSavingMeta] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [actionsMenuOpen, setActionsMenuOpen] = useState(false);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [knownViewerId, setKnownViewerId] = useState<string | null>(null);
  const [flashedMessageId, setFlashedMessageId] = useState<string | null>(null);
  const [reactingMessageId, setReactingMessageId] = useState<string | null>(null);

  const openRoomRef = useRef(roomId);
  openRoomRef.current = roomId;
  const composerRef = useRef<HTMLDivElement>(null);
  const mediaPickerTriggerRef = useRef<HTMLButtonElement>(null);
  const gifPickerTriggerRef = useRef<HTMLButtonElement>(null);
  const actionsMenuRef = useRef<HTMLDivElement>(null);
  const actionsButtonRef = useRef<HTMLButtonElement>(null);
  const actionsMenuPanelRef = useRef<HTMLDivElement>(null);
  const membersButtonRef = useRef<HTMLButtonElement>(null);
  const memberSearchInputRef = useRef<HTMLInputElement>(null);
  const copyTimerRef = useRef<number | null>(null);
  const flashTimerRef = useRef<number | null>(null);
  const highlightedMessageId = hash.startsWith("#") ? hash.slice(1) : "";

  const askingUser = useMemo(() => {
    const match = conversations.find((c) => (c.source ?? undefined) === source && c.askingUser);
    return match?.askingUser ?? null;
  }, [conversations, source]);

  // Reset all transient local state whenever switching rooms or hubs.
  useEffect(() => {
    setCaretOffset(0);
    setDismissedMentionKey(null);
    setMediaPickerOpen(false);
    dragDepthRef.current = 0;
    setDraggingFiles(false);
    setMentionIndex(0);
    setEditingTitle(false);
    setTitleDraft("");
    setManagingParticipants(false);
    setParticipantSearch("");
    setConfirmDelete(false);
    setActionsMenuOpen(false);
    setStopping(false);
    setKnownViewerId(null);
    setFlashedMessageId(null);
    setReactingMessageId(null);
  }, [roomId, source]);

  useEffect(() => {
    if (!actionsMenuOpen) return;
    const cancelFrame = scheduleFocusFrame(() => {
      const panel = actionsMenuPanelRef.current;
      if (!panel) return;
      const first =
        panel.querySelector<HTMLElement>('[role="menuitem"]:not(:disabled)') ??
        getFocusableElements(panel)[0];
      first?.focus({ preventScroll: true });
    });
    const onPointerDown = (event: PointerEvent) => {
      if (event.target instanceof Node && !actionsMenuRef.current?.contains(event.target)) {
        setActionsMenuOpen(false);
        setConfirmDelete(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        setActionsMenuOpen(false);
        setConfirmDelete(false);
        actionsButtonRef.current?.focus({ preventScroll: true });
      }
    };
    document.addEventListener("pointerdown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      cancelFrame();
      document.removeEventListener("pointerdown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [actionsMenuOpen, confirmDelete]);

  useEffect(() => {
    if (!managingParticipants) return;
    const cancelFrame = scheduleFocusFrame(() => {
      memberSearchInputRef.current?.focus({ preventScroll: true });
    });
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !event.defaultPrevented) {
        event.preventDefault();
        event.stopPropagation();
        setManagingParticipants(false);
        membersButtonRef.current?.focus({ preventScroll: true });
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => {
      cancelFrame();
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [managingParticipants]);

  function flashCopied(key: string) {
    setCopiedKey(key);
    if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
    copyTimerRef.current = window.setTimeout(() => {
      setCopiedKey((current) => (current === key ? null : current));
      copyTimerRef.current = null;
    }, 1500);
  }

  function scrollToMessage(id: string) {
    const target = document.getElementById(id);
    if (!target) return;
    target.scrollIntoView({ behavior: "smooth", block: "center" });
    setFlashedMessageId(id);
    if (flashTimerRef.current !== null) window.clearTimeout(flashTimerRef.current);
    flashTimerRef.current = window.setTimeout(() => {
      setFlashedMessageId((current) => (current === id ? null : current));
      flashTimerRef.current = null;
    }, 1800);
  }

  useEffect(
    () => () => {
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
      if (flashTimerRef.current !== null) window.clearTimeout(flashTimerRef.current);
    },
    [],
  );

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

  const isSingleUserRoom =
    (roomQuery.data?.room.participants.length === 1 &&
      roomQuery.data.room.participants[0]?.kind === "user") ||
    (roomQuery.data?.room.participants.length === 2 &&
      roomQuery.data.room.participants.every((p) => p.kind === "user"));

  const memberUserSources = useMemo<Array<string | undefined>>(() => {
    if (source) return [source];
    const list: Array<string | undefined> = [undefined];
    const seen = new Set<string>();
    for (const entry of fleetNodes) {
      if (!entry.locked && entry.node && !seen.has(entry.node)) {
        seen.add(entry.node);
        list.push(entry.node);
      }
    }
    const locked = new Set(fleetNodes.filter((n) => n.locked).map((n) => n.node));
    for (const node of sources.nodes) {
      if (node && !locked.has(node) && !seen.has(node)) {
        seen.add(node);
        list.push(node);
      }
    }
    return list;
  }, [source, fleetNodes, sources.nodes]);

  const pairedMachinePetnames = useMemo(
    () => new Set(fleetNodes.map((entry) => entry.node.toLowerCase())),
    [fleetNodes],
  );

  const memberFleetUsersResults = useQueries({
    queries: memberUserSources.map((userSource) => ({
      queryKey: usersKey(userSource),
      queryFn: loadUsers(userSource),
      enabled: managingParticipants || (isSingleUserRoom && userSource === source),
      staleTime: 15_000,
      retry: false,
    })),
  });
  const fleetUsersQuery = memberFleetUsersResults[0];

  const memberProfilesResults = useQueries({
    queries: memberUserSources.map((userSource) => ({
      queryKey: chatQueryKeys.userProfiles(userSource),
      queryFn: ({ signal }: { signal: AbortSignal }) => listUserProfiles(signal, userSource),
      enabled: userSource === source || managingParticipants,
      staleTime: 30_000,
      refetchInterval: userSource === source ? 30_000 : false,
      retry: false,
      initialData: () => savedUserProfiles(userSource)?.data,
      initialDataUpdatedAt: () => savedUserProfiles(userSource)?.savedAt,
    })),
  });
  const userProfilesQuery = memberProfilesResults[0];

  const memberProfilesBySource = useMemo(() => {
    const map = new Map<string, ReadonlyMap<string, UserProfile>>();
    memberUserSources.forEach((userSource, idx) => {
      map.set(sourceKey(userSource), indexUserProfiles(memberProfilesResults[idx]?.data));
    });
    return map;
  }, [memberUserSources, memberProfilesResults]);

  // Fallback for own avatar in remote rooms when the user uploaded an avatar locally before syncing.
  const localProfileQuery = useQuery({
    queryKey: chatQueryKeys.userProfile(undefined),
    queryFn: ({ signal }) => getUserProfile(signal, undefined),
    enabled: source !== undefined,
    staleTime: 30_000,
    retry: false,
    initialData: () => savedUserProfile(undefined)?.data,
    initialDataUpdatedAt: () => savedUserProfile(undefined)?.savedAt,
  });
  const localAvatarFallback = source !== undefined ? localProfileQuery.data?.avatar : undefined;

  const profilesById = useMemo(
    () => indexUserProfiles(userProfilesQuery.data),
    [userProfilesQuery.data],
  );

  const view = roomQuery.data;
  const room = isNotFound ? undefined : view?.room;
  const runningAgents = view?.running_agents ?? [];
  const pendingQuestions = view?.pending_questions ?? [];
  const syncErrors = view?.sync_errors ?? [];
  const effectiveViewerId = view?.viewer_id ?? knownViewerId;

  const directUserInfo = useMemo(
    () => resolveDirectUserChat(room, profilesById, effectiveViewerId),
    [room, profilesById, effectiveViewerId],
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

  const syncCaretFromDom = useCallback(() => {
    const editable = composerRef.current?.querySelector<HTMLElement>(
      "[data-slot=chat-composer-input]",
    );
    setCaretOffset(richComposerCaretOffset(editable ?? null, draft.length));
  }, [draft.length]);

  useEffect(() => {
    const onSelectionChange = () => {
      const editable = composerRef.current?.querySelector<HTMLElement>(
        "[data-slot=chat-composer-input]",
      );
      if (!editable || document.activeElement !== editable) return;
      setCaretOffset(richComposerCaretOffset(editable, draft.length));
    };
    document.addEventListener("selectionchange", onSelectionChange);
    return () => document.removeEventListener("selectionchange", onSelectionChange);
  }, [draft.length]);

  const agentsByKey = useMemo(
    () => new Map(newChatAgents.map((a) => [agentRunningKey(a.name, a.source), a])),
    [newChatAgents],
  );

  const mentionOptions = useMemo<MentionOption[]>(() => {
    if (!room) return [];
    const options: MentionOption[] = [];
    const roomAgents = room.participants.filter((p) => p.kind === "agent");
    if (roomAgents.length > 1) {
      options.push({
        handle: "all",
        label: "All agents",
        kind: "all",
        subtitle: `Ask all ${roomAgents.length} agents to reply`,
      });
    }
    for (const p of room.participants) {
      if (p.kind === "user") {
        const profile = profilesById.get(p.id.toLowerCase());
        const resolved = resolveUserDisplay(p.id, p.label, profile);
        const handle = resolved.username || p.id;
        options.push({
          handle,
          label: resolved.displayName,
          kind: "user",
          userId: p.id,
          ...(resolved.avatar ? { avatar: resolved.avatar } : {}),
          subtitle: `${resolved.displayName} · User`,
        });
        continue;
      }
      const handle = participantMentionHandle(p, room.participants);
      const label = p.label || p.id;
      options.push({
        handle,
        label,
        kind: p.kind,
        ...(label.toLowerCase() !== handle.toLowerCase() ? { subtitle: label } : {}),
      });
    }
    return options;
  }, [room, profilesById]);

  const mentionTargets = useMemo<ChatMentionTarget[]>(() => {
    if (!room) return [];
    const targets: ChatMentionTarget[] = [];
    const seenIds = new Set<string>();
    const viewerProfile = effectiveViewerId
      ? profilesById.get(effectiveViewerId.trim().toLowerCase())
      : undefined;
    const selfKeys = new Set(
      [effectiveViewerId, askingUser, viewerProfile?.username, viewerProfile?.display_name]
        .map((v) => v?.trim().toLowerCase() ?? "")
        .filter((v) => v && v !== "local"),
    );

    const roomAgentsList = room.participants.filter((p) => p.kind === "agent");
    if (roomAgentsList.length > 1 || room.participants.length > 1) {
      targets.push({
        handle: "all",
        id: "all",
        label: roomAgentsList.length > 1 ? "All agents" : "Everyone",
        kind: "all",
        highlight: true,
      });
    }
    for (const p of room.participants) {
      const idLower = p.id.toLowerCase();
      if (p.kind === "user") {
        const profile = profilesById.get(idLower);
        const resolved = resolveUserDisplay(p.id, p.label, profile);
        const preferredHandle = resolved.username || p.id;
        const isSelf =
          selfKeys.has(idLower) ||
          (resolved.username ? selfKeys.has(resolved.username.toLowerCase()) : false) ||
          selfKeys.has(resolved.displayName.toLowerCase());
        seenIds.add(`user:${idLower}`);
        if (resolved.username) seenIds.add(`user:${resolved.username.toLowerCase()}`);
        targets.push({
          handle: preferredHandle,
          id: p.id,
          label: resolved.displayName,
          kind: "user",
          ...(isSelf ? { highlight: true } : {}),
        });
        continue;
      }
      seenIds.add(`${p.kind}:${idLower}`);
      targets.push({
        handle: participantMentionHandle(p, room.participants),
        id: p.id,
        label: p.label || p.id,
        kind: p.kind,
        ...(p.source ? { source: p.source } : {}),
      });
    }
    // Also recognize pings aimed at the current viewer (by custom username, petname, or askingUser)
    // even when they are viewing as an admin outside the room's explicit participant list.
    if (viewerProfile?.username) {
      const lower = viewerProfile.username.toLowerCase();
      if (!seenIds.has(`user:${lower}`)) {
        seenIds.add(`user:${lower}`);
        targets.push({
          handle: viewerProfile.username,
          id: viewerProfile.id,
          label: viewerProfile.display_name || viewerProfile.username,
          kind: "user",
          highlight: true,
        });
      }
    }
    for (const selfRaw of [effectiveViewerId, askingUser]) {
      const trimmed = selfRaw?.trim();
      if (!trimmed) continue;
      const lower = trimmed.toLowerCase();
      if (lower === "local" || seenIds.has(`user:${lower}`)) continue;
      seenIds.add(`user:${lower}`);
      targets.push({
        handle: viewerProfile?.username || trimmed,
        id: trimmed,
        label: viewerProfile?.display_name || trimmed,
        kind: "user",
        highlight: true,
      });
    }
    return targets;
  }, [room, effectiveViewerId, askingUser, profilesById]);

  const { mentions: markdownMentions, insertMentionHandle } = useMessageMentions({
    targets: mentionTargets,
    setDraft,
    onInsert: (next) => {
      setCaretOffset(next.length);
      focusComposer();
    },
  });

  const highlightedMentionHandles = useMemo(() => {
    const handles: string[] = [];
    for (const target of markdownMentions) {
      if (!target.highlight) continue;
      handles.push(target.handle, target.id);
      if (target.label && target.label !== target.id && !target.label.includes(" ")) {
        handles.push(target.label);
      }
    }
    return handles;
  }, [markdownMentions]);

  const rawActiveMention = useMemo(
    () => detectCustomChatAtMention(draft, caretOffset),
    [draft, caretOffset],
  );
  const activeMentionKey = rawActiveMention
    ? `${rawActiveMention.start}:${rawActiveMention.query}`
    : null;
  const activeMention =
    rawActiveMention && activeMentionKey !== dismissedMentionKey ? rawActiveMention : null;

  useEffect(() => {
    if (dismissedMentionKey && dismissedMentionKey !== activeMentionKey) {
      setDismissedMentionKey(null);
    }
  }, [activeMentionKey, dismissedMentionKey]);

  const filteredMentions = useMemo(() => {
    if (!activeMention) return [];
    const q = activeMention.query.toLowerCase();
    return mentionOptions.filter(
      (opt) => !q || opt.handle.toLowerCase().includes(q) || opt.label.toLowerCase().includes(q),
    );
  }, [activeMention, mentionOptions]);

  useEffect(() => {
    setMentionIndex(0);
  }, [activeMention?.query]);

  function focusComposer() {
    focusComposerInput(composerRef.current, { force: true });
  }

  function focusComposerEnd() {
    window.requestAnimationFrame(() => {
      focusComposerInput(composerRef.current, { toEnd: true, force: true });
    });
  }

  function applyMention(option: MentionOption) {
    if (!activeMention) return;
    const prefix = draft.slice(0, activeMention.start);
    const suffix = draft.slice(activeMention.end);
    const insertion = `@${option.handle} `;
    const nextDraft = `${prefix}${insertion}${suffix.startsWith(" ") ? suffix.slice(1) : suffix}`;
    setDraft(nextDraft);
    setCaretOffset(prefix.length + insertion.length);
    setDismissedMentionKey(null);
    focusComposer();
  }

  function startReplyTo(msg: CustomChatMessage) {
    setReplyingTo(msg);
    focusComposer();
  }

  function startEditMessage(msg: CustomChatMessage) {
    startEditing(msg);
    setCaretOffset(msg.text.length);
    focusComposerEnd();
  }

  function appendDraftText(text: string) {
    setDraft((current) => {
      const next = [current.trimEnd(), text.trim()].filter(Boolean).join(" ");
      // The draft stays that of this room, but the caret is that of the room on the page: a spoken
      // reply can be refused after another one was opened.
      if (openRoomRef.current === roomId) setCaretOffset(next.length);
      return next;
    });
  }

  function handleInsertEmoji(emoji: string) {
    setDraft((current) => {
      const pos = Math.max(0, Math.min(caretOffset, current.length));
      const next = `${current.slice(0, pos)}${emoji}${current.slice(pos)}`;
      if (openRoomRef.current === roomId) setCaretOffset(pos + emoji.length);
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
      const pos = Math.max(0, Math.min(caretOffset, current.length));
      const needsLeadSpace = pos > 0 && !/\s$/.test(current.slice(0, pos));
      const snippet = `${needsLeadSpace ? " " : ""}${markdown}`;
      const next = `${current.slice(0, pos)}${snippet}${current.slice(pos)}`;
      if (openRoomRef.current === roomId) setCaretOffset(pos + snippet.length);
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

  async function handleStopRunningAgents() {
    if (!room || stopping || runningAgents.length === 0) return;
    const runningSet = new Set(runningAgents.map((key) => key.toLowerCase()));
    const linksToStop = (room.agent_links ?? []).filter((link) =>
      runningSet.has(agentRunningKey(link.agent, link.source).toLowerCase()),
    );
    if (linksToStop.length === 0) return;
    setStopping(true);
    setSendError(null);
    try {
      const results = await Promise.allSettled(
        linksToStop.map((link) =>
          stopConversation({
            agent: link.agent,
            runId: link.run_id,
            source: link.source ?? source,
          }),
        ),
      );
      const failures = results
        .filter((res): res is PromiseRejectedResult => res.status === "rejected")
        .map((res) => errorText(res.reason));
      if (failures.length > 0) {
        setSendError(`Could not stop all running agents: ${failures.join("; ")}`);
      }
      await roomQuery.refetch();
      void queryClient.invalidateQueries({ queryKey: chatQueryKeys.customChats(source) });
    } finally {
      setStopping(false);
    }
  }

  async function handleToggleReaction(messageId: string, emoji: string) {
    if (!room) return;
    const trimmedEmoji = emoji.trim();
    if (!trimmedEmoji) return;
    const targetRoomId = room.id;
    const targetSource = source;
    const queryKey = chatQueryKeys.customChat(targetRoomId, targetSource);
    const previous = queryClient.getQueryData<typeof view>(queryKey);
    const viewer = effectiveViewerId || (targetSource ? "" : "local");
    if (previous && viewer) {
      queryClient.setQueryData(
        queryKey,
        toggleMessageReactionOptimistically(previous, messageId, trimmedEmoji, viewer),
      );
    }
    setSendError(null);
    try {
      const updated = await reactToCustomChatMessage(
        { id: targetRoomId, message_id: messageId, emoji: trimmedEmoji },
        targetSource,
      );
      queryClient.setQueryData(queryKey, updated);
    } catch (error) {
      if (previous) queryClient.setQueryData(queryKey, previous);
      setSendError(errorText(error));
    }
  }

  async function handleSaveTitle() {
    if (!room || savingMeta) return;
    const next = titleDraft.trim();
    setEditingTitle(false);
    if (next && next === room.title) return;
    setSavingMeta(true);
    setSendError(null);
    try {
      const updated = await updateCustomChat({ id: room.id, title: next }, source);
      queryClient.setQueryData(chatQueryKeys.customChat(room.id, source), updated);
      void queryClient.invalidateQueries({ queryKey: chatQueryKeys.customChats(source) });
    } catch (error) {
      setSendError(errorText(error));
    } finally {
      setSavingMeta(false);
    }
  }

  async function handleToggleParticipant(participant: CustomChatParticipant) {
    if (!room || savingMeta) return;
    const key = participantKey(participant);
    const exists = room.participants.some((p) => participantKey(p) === key);
    const nextParticipants = exists
      ? room.participants.filter((p) => participantKey(p) !== key)
      : [...room.participants, participant];
    if (nextParticipants.length === 0) return;
    setSavingMeta(true);
    setSendError(null);
    try {
      // If adding a user from a remote hub `H` into an empty local room whose participants all
      // belong to `H`, move the room onto `H` so the invited teammate can access and reply in it.
      if (
        !source &&
        !exists &&
        participant.kind === "user" &&
        participant.source &&
        room.messages.length === 0 &&
        nextParticipants.every((p) => p.source === participant.source)
      ) {
        const targetHub = participant.source;
        const migrated = await createCustomChat(
          {
            title: room.title,
            participants: normalizeParticipantsForHub(nextParticipants, targetHub),
          },
          targetHub,
        );
        await deleteCustomChat(room.id, undefined).catch(() => {});
        removeSavedCustomChat(room.id, undefined);
        queryClient.setQueryData(chatQueryKeys.customChat(migrated.room.id, targetHub), migrated);
        await Promise.all([
          queryClient.invalidateQueries({ queryKey: chatQueryKeys.customChats(undefined) }),
          queryClient.invalidateQueries({ queryKey: chatQueryKeys.customChats(targetHub) }),
        ]);
        navigate(customChatHref(migrated.room.id, targetHub), { replace: true });
        return;
      }

      const updated = await updateCustomChat(
        { id: room.id, participants: nextParticipants },
        source,
      );
      queryClient.setQueryData(chatQueryKeys.customChat(room.id, source), updated);
      void queryClient.invalidateQueries({ queryKey: chatQueryKeys.customChats(source) });
    } catch (error) {
      setSendError(errorText(error));
    } finally {
      setSavingMeta(false);
    }
  }

  async function handleToggleHidden() {
    if (!room || savingMeta) return;
    const nextHidden = !room.hidden;
    setSavingMeta(true);
    setSendError(null);
    try {
      const updated = await updateCustomChat({ id: room.id, hidden: nextHidden }, source);
      queryClient.setQueryData(chatQueryKeys.customChat(room.id, source), updated);
      await queryClient.invalidateQueries({ queryKey: chatQueryKeys.customChats(source) });
      if (nextHidden) navigate("/chats", { replace: true });
    } catch (error) {
      setSendError(errorText(error));
    } finally {
      setSavingMeta(false);
    }
  }

  async function handleDeleteRoom() {
    if (!room || savingMeta) return;
    setSavingMeta(true);
    setSendError(null);
    try {
      await deleteCustomChat(room.id, source);
      removeSavedCustomChat(room.id, source);
      discardComposer();
      await queryClient.invalidateQueries({ queryKey: chatQueryKeys.customChats(source) });
      navigate("/chats", { replace: true });
      // Dropped any earlier, the chat would be asked for again by this page, which still shows it.
      queryClient.removeQueries({ queryKey: chatQueryKeys.customChat(room.id, source) });
    } catch (error) {
      setSendError(errorText(error));
      setSavingMeta(false);
    }
  }

  const candidateParticipants = useMemo<
    Array<{
      participant: CustomChatParticipant;
      unavailable?: boolean;
      avatar?: string;
      avatarSource?: string;
      online?: boolean;
    }>
  >(() => {
    const q = participantSearch.trim().toLowerCase();
    const seen = new Set<string>();
    const list: Array<{
      participant: CustomChatParticipant;
      unavailable?: boolean;
      avatar?: string;
      avatarSource?: string;
      online?: boolean;
    }> = [];

    const liveAgentKeys = new Set<string>();
    for (const agent of newChatAgents) {
      if (!isLaunchable(agent)) continue;
      // Remote room hubs store their own local agents with `source: undefined` and cannot
      // directly address agents on our local machine by local name.
      if (source && agent.source !== source) continue;
      const participantSource = source ? undefined : agent.source;
      const label = agent.displayName ?? agent.name;
      const participant: CustomChatParticipant = {
        kind: "agent",
        id: agent.name,
        label,
        ...(participantSource ? { source: participantSource } : {}),
      };
      const key = participantKey(participant);
      liveAgentKeys.add(key);
      if (
        q &&
        !`${label} ${agent.name} ${agent.source ?? ""} ${sourceName(agent.source)}`
          .toLowerCase()
          .includes(q)
      ) {
        continue;
      }
      if (seen.has(key)) continue;
      seen.add(key);
      list.push({ participant });
    }

    const liveUserKeys = new Set<string>();
    const userCandidates: Array<{
      participant: CustomChatParticipant;
      avatar?: string;
      avatarSource?: string;
      online?: boolean;
      hasProfile: boolean;
      isLocalServer: boolean;
    }> = [];
    memberUserSources.forEach((userSource, idx) => {
      const profiles = memberProfilesBySource.get(sourceKey(userSource));
      for (const node of memberFleetUsersResults[idx]?.data?.nodes ?? []) {
        const profile = profiles?.get(node.petname.toLowerCase());
        const fallbackLabel = node.nickname.trim() || node.petname;
        const resolved = resolveUserDisplay(node.petname, fallbackLabel, profile);
        const participantSource = source ? undefined : userSource;
        const participant: CustomChatParticipant = {
          kind: "user",
          id: node.petname,
          label: resolved.displayName,
          ...(participantSource ? { source: participantSource } : {}),
        };
        const key = participantKey(participant);
        liveUserKeys.add(key);
        if (
          q &&
          !`${resolved.displayName} ${resolved.username ?? ""} ${node.nickname} ${node.petname} ${userSource ?? ""} ${sourceName(userSource)}`
            .toLowerCase()
            .includes(q)
        ) {
          continue;
        }
        if (seen.has(key)) continue;
        seen.add(key);
        userCandidates.push({
          participant,
          avatar: resolved.avatar,
          avatarSource: userSource,
          online: Boolean(node.active),
          hasProfile: Boolean(profile?.display_name || profile?.username || profile?.avatar),
          isLocalServer: !userSource && pairedMachinePetnames.has(node.petname.toLowerCase()),
        });
      }
    });
    userCandidates.sort((left, right) => {
      const onlineDiff = Number(Boolean(right.online)) - Number(Boolean(left.online));
      if (onlineDiff !== 0) return onlineDiff;
      const profileDiff = Number(right.hasProfile) - Number(left.hasProfile);
      if (profileDiff !== 0) return profileDiff;
      const serverDiff = Number(left.isLocalServer) - Number(right.isLocalServer);
      if (serverDiff !== 0) return serverDiff;
      return left.participant.label.localeCompare(right.participant.label);
    });
    for (const item of userCandidates) {
      list.push({
        participant: item.participant,
        avatar: item.avatar,
        avatarSource: item.avatarSource,
        online: item.online,
      });
    }

    // Always include existing room participants so offline, deleted, or non-launchable members
    // can still be viewed and removed.
    for (const existing of room?.participants ?? []) {
      const key = participantKey(existing);
      if (seen.has(key)) continue;
      if (
        q &&
        !`${existing.label} ${existing.id} ${existing.source ?? ""} ${sourceName(existing.source)}`
          .toLowerCase()
          .includes(q)
      ) {
        continue;
      }
      seen.add(key);
      const isLive = existing.kind === "agent" ? liveAgentKeys.has(key) : liveUserKeys.has(key);
      list.unshift({ participant: existing, unavailable: !isLive });
    }

    return list;
  }, [
    newChatAgents,
    memberUserSources,
    memberFleetUsersResults,
    memberProfilesBySource,
    pairedMachinePetnames,
    participantSearch,
    room?.participants,
    source,
  ]);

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
  const directUserDisplay = directUserInfo;
  const directUserNode = directUser
    ? (fleetUsersQuery.data?.nodes ?? []).find(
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

  const composerDisabledReason = voiceBusy
    ? "Finish dictation before sending your message."
    : sending
      ? editingMessage
        ? "Saving edit."
        : "Sending message."
      : "";

  const headerSubtitle = isDirectUserChat
    ? directUserNode?.active
      ? "Online"
      : `@${directUserDisplay?.username || directUser?.id || ""}`
    : [
        `${room.participants.length} ${room.participants.length === 1 ? "member" : "members"}`,
        runningAgents.length > 0
          ? `${runningAgents.map((a) => `@${a}`).join(", ")} thinking…`
          : null,
      ]
        .filter(Boolean)
        .join(" · ");

  const menuItemClass =
    "hover:bg-accent focus:bg-accent flex w-full items-center gap-2 rounded-sm px-2.5 py-1.5 text-left text-xs outline-none disabled:opacity-50";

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
      {/* Clean Telegram-inspired header */}
      <header className="border-border/70 shrink-0 border-b px-3 py-2.5 sm:px-4">
        <div className="flex min-w-0 items-center gap-3">
          <Button asChild variant="ghost" size="icon" className="shrink-0 md:hidden">
            <Link to="/chats" aria-label="Back to chats">
              <ArrowLeft aria-hidden="true" className="size-5" />
            </Link>
          </Button>

          {room.participants.length === 1 &&
          room.participants[0]?.kind === "agent" &&
          agentsByKey.get(
            agentRunningKey(room.participants[0].id, room.participants[0].source ?? source),
          ) ? (
            <AgentAvatar
              avatar={
                agentsByKey.get(
                  agentRunningKey(room.participants[0].id, room.participants[0].source ?? source),
                )?.avatar
              }
              source={room.participants[0].source ?? source}
              size="sm"
            />
          ) : directUser && directUserDisplay ? (
            <UserAvatar
              id={directUser.id}
              label={directUserDisplay.displayName}
              avatar={directUserDisplay.avatar}
              source={source}
              senderSource={directUserDisplay.senderSource}
              size="md"
              online={Boolean(directUserNode?.active)}
            />
          ) : (
            <span className="border-border/70 bg-foreground/8 flex size-9 shrink-0 items-center justify-center rounded-full border text-sky-500 dark:text-sky-400">
              {room.participants.length === 1 && room.participants[0]?.kind === "agent" ? (
                <Bot aria-hidden="true" className="size-4.5" />
              ) : (
                <Users aria-hidden="true" className="size-4.5" />
              )}
            </span>
          )}

          <div className="min-w-0 flex-1">
            {editingTitle ? (
              <form
                className="flex items-center gap-1.5"
                onSubmit={(event) => {
                  event.preventDefault();
                  void handleSaveTitle();
                }}
              >
                <input
                  type="text"
                  autoFocus
                  value={titleDraft}
                  placeholder="Leave empty to use participant names"
                  onChange={(event) => setTitleDraft(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === "Escape") setEditingTitle(false);
                  }}
                  className="border-input bg-background focus-visible:ring-ring h-7 min-w-0 flex-1 rounded-md border px-2 text-sm font-semibold outline-none focus-visible:ring-2"
                />
                <Button type="submit" size="icon" variant="ghost" className="size-7">
                  <Check aria-hidden="true" className="size-3.5" />
                </Button>
                <Button
                  type="button"
                  size="icon"
                  variant="ghost"
                  className="size-7"
                  onClick={() => setEditingTitle(false)}
                >
                  <X aria-hidden="true" className="size-3.5" />
                </Button>
              </form>
            ) : (
              <div className="flex items-center gap-1.5">
                <h1 className="truncate text-[14px] leading-5 font-semibold">{roomDisplayTitle}</h1>
              </div>
            )}
            <p className="text-muted-foreground mt-0.5 truncate text-xs leading-4">
              {headerSubtitle}
            </p>
          </div>

          <div className="flex shrink-0 items-center gap-1">
            {canStopAny && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="h-8 gap-1.5 px-2.5 text-xs"
                disabled={stopping}
                disabledReason="Stopping running agents."
                onClick={() => void handleStopRunningAgents()}
              >
                <Square aria-hidden="true" className="size-3 fill-current" />
                <span>{stopping ? "Stopping…" : "Stop"}</span>
              </Button>
            )}

            <CallButton
              roomKey={callRoomKey}
              source={source}
              title={roomDisplayTitle}
              href={roomPath}
            />

            <Button
              ref={membersButtonRef}
              type="button"
              variant={managingParticipants ? "secondary" : "ghost"}
              size="sm"
              className="h-8 gap-1.5 px-2.5 text-xs"
              aria-expanded={managingParticipants}
              onClick={() => {
                setManagingParticipants((v) => !v);
                setActionsMenuOpen(false);
                setConfirmDelete(false);
              }}
            >
              <UserPlus aria-hidden="true" className="size-3.5" />
              <span className="hidden sm:inline">Members</span>
            </Button>

            <div ref={actionsMenuRef} className="relative">
              <Button
                ref={actionsButtonRef}
                type="button"
                variant={actionsMenuOpen ? "secondary" : "ghost"}
                size="icon"
                className="text-muted-foreground hover:text-foreground size-8"
                aria-label="Chat options"
                title="Chat options"
                aria-haspopup="menu"
                aria-expanded={actionsMenuOpen}
                onClick={() => {
                  setActionsMenuOpen((open) => !open);
                  setConfirmDelete(false);
                }}
              >
                <MoreHorizontal aria-hidden="true" className="size-4" />
              </Button>

              {actionsMenuOpen && (
                <div
                  ref={actionsMenuPanelRef}
                  role={confirmDelete ? "dialog" : "menu"}
                  aria-label="Chat options"
                  className="bg-popover text-popover-foreground border-border absolute top-full right-0 z-40 mt-1 w-48 rounded-lg border p-1 shadow-lg"
                  onKeyDown={(event) => {
                    const panel = actionsMenuPanelRef.current;
                    if (!panel) return;
                    if (event.key === "Tab") {
                      if (confirmDelete) {
                        const items = getFocusableElements(panel);
                        if (items.length > 0) {
                          const current = items.indexOf(document.activeElement as HTMLElement);
                          const next =
                            (current + (event.shiftKey ? -1 : 1) + items.length) % items.length;
                          event.preventDefault();
                          items[next]?.focus({ preventScroll: true });
                        }
                      } else {
                        setActionsMenuOpen(false);
                        setConfirmDelete(false);
                      }
                      return;
                    }
                    if (!confirmDelete) {
                      const items = Array.from(
                        panel.querySelectorAll<HTMLElement>('[role="menuitem"]:not(:disabled)'),
                      );
                      handleRovingFocusKeyDown(event, items, { orientation: "vertical" });
                    }
                  }}
                >
                  {confirmDelete ? (
                    <div className="space-y-2 p-2">
                      <p className="text-xs font-medium">Delete this chat?</p>
                      <p className="text-muted-foreground text-[11px]">
                        Removes the room and its message history.
                      </p>
                      <div className="flex justify-end gap-1">
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          className="h-7 px-2 text-xs"
                          onClick={() => setConfirmDelete(false)}
                        >
                          Cancel
                        </Button>
                        <Button
                          type="button"
                          variant="destructive"
                          size="sm"
                          className="h-7 px-2 text-xs"
                          disabled={savingMeta}
                          disabledReason="Deleting custom chat."
                          onClick={() => void handleDeleteRoom()}
                        >
                          Delete
                        </Button>
                      </div>
                    </div>
                  ) : (
                    <>
                      <button
                        type="button"
                        role="menuitem"
                        className={menuItemClass}
                        onClick={() => {
                          setActionsMenuOpen(false);
                          setSettingsSource(source);
                          navigate("/settings/profile");
                        }}
                      >
                        <UserCircle aria-hidden="true" className="size-3.5" />
                        Edit my profile
                      </button>
                      {!isDirectUserChat && (
                        <button
                          type="button"
                          role="menuitem"
                          className={menuItemClass}
                          onClick={() => {
                            setTitleDraft(room.title);
                            setEditingTitle(true);
                            setActionsMenuOpen(false);
                          }}
                        >
                          <Pencil aria-hidden="true" className="size-3.5" />
                          Rename chat
                        </button>
                      )}
                      <button
                        type="button"
                        role="menuitem"
                        className={menuItemClass}
                        onClick={() => {
                          void copyText(roomUrl);
                          flashCopied("room-link");
                          setActionsMenuOpen(false);
                        }}
                      >
                        {copiedKey === "room-link" ? (
                          <Check aria-hidden="true" className="size-3.5 text-emerald-500" />
                        ) : (
                          <Link2 aria-hidden="true" className="size-3.5" />
                        )}
                        Copy chat link
                      </button>
                      <button
                        type="button"
                        role="menuitem"
                        disabled={roomQuery.isFetching}
                        className={menuItemClass}
                        onClick={() => {
                          void roomQuery.refetch();
                          setActionsMenuOpen(false);
                        }}
                      >
                        <RefreshCw
                          aria-hidden="true"
                          className={cn(
                            "size-3.5",
                            roomQuery.isFetching && "motion-safe:animate-spin",
                          )}
                        />
                        Refresh messages
                      </button>
                      <div className="bg-border my-1 h-px" role="separator" />
                      <button
                        type="button"
                        role="menuitem"
                        disabled={savingMeta}
                        className={menuItemClass}
                        onClick={() => {
                          setActionsMenuOpen(false);
                          void handleToggleHidden();
                        }}
                      >
                        {room.hidden ? (
                          <Eye aria-hidden="true" className="size-3.5" />
                        ) : (
                          <EyeOff aria-hidden="true" className="size-3.5" />
                        )}
                        {room.hidden ? "Unhide chat" : "Hide chat"}
                      </button>
                      <button
                        type="button"
                        role="menuitem"
                        className={cn(
                          menuItemClass,
                          "text-destructive hover:text-destructive focus:text-destructive",
                        )}
                        onClick={() => setConfirmDelete(true)}
                      >
                        <Trash2 aria-hidden="true" className="size-3.5" />
                        Delete chat
                      </button>
                    </>
                  )}
                </div>
              )}
            </div>
          </div>
        </div>

        {/* Participant pills (only shown for multi-participant rooms or rooms with agents) */}
        {(room.participants.length > 1 || roomAgents.length > 0) && (
          <div className="mt-2 flex flex-wrap items-center gap-1.5">
            {room.participants.map((p) => {
              const isAgent = p.kind === "agent";
              const runKey = agentRunningKey(p.id, p.source);
              const handle = participantMentionHandle(p, room.participants);
              const isRunning = isAgent && runningAgents.includes(runKey);
              const pendingQ = isAgent
                ? pendingQuestionByAgentKey.get(runKey.toLowerCase())
                : undefined;
              return (
                <button
                  key={participantKey(p)}
                  type="button"
                  title={`Click to mention @${handle}`}
                  className="bg-foreground/[0.05] text-muted-foreground hover:bg-foreground/[0.09] hover:text-foreground inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-[11px] font-medium transition-colors"
                  onClick={() => insertMentionHandle(handle)}
                >
                  {isAgent ? (
                    <Bot aria-hidden="true" className="size-3 shrink-0 opacity-80" />
                  ) : (
                    <User aria-hidden="true" className="size-3 shrink-0 opacity-80" />
                  )}
                  <span>{p.label || p.id}</span>
                  {p.source && (
                    <span className="text-muted-foreground text-[10px] font-normal">
                      · {p.source}
                    </span>
                  )}
                  {pendingQ ? (
                    <span
                      title={pendingQ.headline || "Waiting for your input"}
                      className="size-1.5 rounded-full bg-orange-500"
                    />
                  ) : (
                    isRunning && (
                      <span className="size-1.5 animate-pulse rounded-full bg-amber-500" />
                    )
                  )}
                </button>
              );
            })}
            {roomAgents.length > 1 && (
              <button
                type="button"
                className="bg-foreground/[0.04] text-muted-foreground hover:bg-foreground/[0.08] hover:text-foreground inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium transition-colors"
                onClick={() => insertMentionHandle("all")}
              >
                @all
              </button>
            )}
          </div>
        )}

        {/* Inline member editor drawer */}
        {managingParticipants && (
          <div className="border-border bg-muted/30 mt-2.5 rounded-lg border p-2.5">
            <div className="mb-2 flex items-center gap-2">
              <input
                ref={memberSearchInputRef}
                type="search"
                value={participantSearch}
                onChange={(event) => setParticipantSearch(event.target.value)}
                placeholder="Add or remove agents & users…"
                className="border-input bg-background placeholder:text-muted-foreground focus-visible:ring-ring h-7 min-w-0 flex-1 rounded-md border px-2 text-xs outline-none focus-visible:ring-2"
              />
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="h-7 px-2 text-xs"
                onClick={() => {
                  setManagingParticipants(false);
                  membersButtonRef.current?.focus({ preventScroll: true });
                }}
              >
                Done
              </Button>
            </div>
            {memberFleetUsersResults.some((r) => r.isPending) && (
              <p className="text-muted-foreground mb-1.5 flex items-center gap-1.5 text-[11px]">
                <Loader2 aria-hidden="true" className="size-3 animate-spin" />
                Loading paired users…
              </p>
            )}
            {memberFleetUsersResults.length > 0 &&
              memberFleetUsersResults.every((r) => r.isError) && (
                <div
                  role="alert"
                  className="border-destructive/30 bg-destructive/5 text-destructive mb-1.5 flex items-center justify-between gap-2 rounded border px-2 py-1 text-[11px]"
                >
                  <span className="min-w-0 flex-1">
                    Could not load paired users:{" "}
                    {errorText(memberFleetUsersResults.find((r) => r.isError)?.error)}
                  </span>
                  <button
                    type="button"
                    className="shrink-0 font-medium underline underline-offset-2"
                    onClick={() => {
                      for (const r of memberFleetUsersResults) void r.refetch();
                    }}
                  >
                    Retry
                  </button>
                </div>
              )}
            {(() => {
              const userCandidates = candidateParticipants.filter(
                (item) => item.participant.kind === "user",
              );
              const agentCandidates = candidateParticipants.filter(
                (item) => item.participant.kind === "agent",
              );
              const renderCandidate = ({
                participant: candidate,
                unavailable,
                avatar,
                avatarSource,
                online,
              }: (typeof candidateParticipants)[number]) => {
                const key = participantKey(candidate);
                const included = currentParticipantKeys.has(key);
                const isLastRemaining = included && room.participants.length <= 1;
                return (
                  <button
                    key={key}
                    type="button"
                    disabled={savingMeta || isLastRemaining}
                    className={cn(
                      "flex items-center gap-2 rounded-md border px-2 py-1.5 text-left text-xs transition-colors disabled:opacity-50",
                      included
                        ? "border-primary/40 bg-primary/10 text-foreground"
                        : "border-border/60 bg-background/60 text-muted-foreground hover:text-foreground",
                    )}
                    onClick={() => void handleToggleParticipant(candidate)}
                  >
                    <span
                      className={cn(
                        "flex size-4 shrink-0 items-center justify-center rounded border",
                        included
                          ? "border-primary bg-primary text-primary-foreground"
                          : "border-muted-foreground/40",
                      )}
                    >
                      {included && <Check aria-hidden="true" className="size-3" />}
                    </span>
                    {candidate.kind === "agent" ? (
                      <Bot aria-hidden="true" className="size-3.5 shrink-0 opacity-75" />
                    ) : (
                      <UserAvatar
                        id={candidate.id}
                        label={candidate.label}
                        avatar={avatar}
                        source={avatarSource ?? source}
                        size="2xs"
                        online={online}
                        className="size-4 text-[9px]"
                      />
                    )}
                    <span className="min-w-0 flex-1 truncate font-medium">
                      {candidate.label}
                      {candidate.source && (
                        <span className="text-muted-foreground ml-1 text-[10px] font-normal">
                          · {candidate.source}
                        </span>
                      )}
                      {unavailable && (
                        <span className="text-muted-foreground ml-1 text-[10px] font-normal">
                          (offline)
                        </span>
                      )}
                    </span>
                  </button>
                );
              };

              if (userCandidates.length === 0 && agentCandidates.length === 0) {
                return (
                  <p className="text-muted-foreground py-3 text-center text-xs">
                    {participantSearch.trim()
                      ? "No agents or users match your search."
                      : "No agents or users available."}
                  </p>
                );
              }

              return (
                <div className="max-h-60 space-y-2.5 overflow-y-auto pr-0.5">
                  {userCandidates.length > 0 && (
                    <div>
                      <p className="text-muted-foreground mb-1 px-0.5 text-[10px] font-semibold tracking-wider uppercase">
                        Users ({userCandidates.length})
                      </p>
                      <div className="grid grid-cols-1 gap-1 sm:grid-cols-2">
                        {userCandidates.map(renderCandidate)}
                      </div>
                    </div>
                  )}
                  {agentCandidates.length > 0 && (
                    <div>
                      <p className="text-muted-foreground mb-1 px-0.5 text-[10px] font-semibold tracking-wider uppercase">
                        Agents ({agentCandidates.length})
                      </p>
                      <div className="grid grid-cols-1 gap-1 sm:grid-cols-2">
                        {agentCandidates.map(renderCandidate)}
                      </div>
                    </div>
                  )}
                </div>
              );
            })()}
          </div>
        )}
      </header>

      {/* Refresh error banner above the last copy of a room that was not deleted */}
      {roomQuery.isError && !isNotFound && (
        <div
          role="alert"
          className="border-destructive/30 bg-destructive/8 text-destructive flex shrink-0 items-center justify-between gap-2 border-b px-4 py-1.5 text-xs"
        >
          <span className="flex min-w-0 items-center gap-1.5">
            <AlertCircle aria-hidden="true" className="size-3.5 shrink-0" />
            <span className="truncate">Could not refresh chat: {roomErrorText}</span>
          </span>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="h-6 px-2 text-xs"
            onClick={() => void roomQuery.refetch()}
          >
            Retry
          </Button>
        </div>
      )}

      {/* Remote peek / sync warning banner */}
      {syncErrors.length > 0 && (
        <div
          role="status"
          className="border-amber-500/30 bg-amber-500/10 text-amber-800 dark:text-amber-300 flex shrink-0 items-center gap-2 border-b px-4 py-1.5 text-xs"
        >
          <AlertCircle aria-hidden="true" className="size-3.5 shrink-0" />
          <span className="min-w-0 flex-1 truncate">
            Some remote agents could not be reached: {syncErrors.join("; ")}
          </span>
        </div>
      )}

      {/* Pending question attention banner linking to the agent trace */}
      {pendingQuestions.length > 0 && (
        <div className="border-orange-500/30 bg-orange-500/10 text-orange-800 dark:text-orange-200 flex shrink-0 flex-wrap items-center gap-2 border-b px-4 py-1.5 text-xs">
          <HelpCircle aria-hidden="true" className="size-3.5 shrink-0" />
          <span className="font-medium">Needs input:</span>
          {pendingQuestions.map((pq) => {
            const href = conversationHref({
              agent: pq.agent,
              runId: pq.run_id,
              ...((pq.source ?? source) ? { source: pq.source ?? source } : {}),
            });
            const handle = agentRunningKey(pq.agent, pq.source);
            return (
              <Link
                key={`${handle}:${pq.run_id}`}
                to={href}
                className="border-orange-500/40 bg-background/70 hover:bg-background inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-medium transition-colors"
              >
                <span>@{handle}</span>
                {pq.headline && (
                  <span className="max-w-48 truncate font-normal opacity-80">· {pq.headline}</span>
                )}
                <ArrowUpRight aria-hidden="true" className="size-3" />
              </Link>
            );
          })}
        </div>
      )}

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
            {directUser && directUserDisplay ? (
              <UserAvatar
                id={directUser.id}
                label={directUserDisplay.displayName}
                avatar={directUserDisplay.avatar}
                source={source}
                senderSource={directUserDisplay.senderSource}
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
                  onClick={() => insertMentionHandle("all")}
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
                      onClick={() => insertMentionHandle(handle)}
                    >
                      Ask @{handle}
                    </button>
                  );
                })}
              </div>
            )}
          </div>
        ) : (
          room.messages.map((msg, index) => {
            const prevMsg = index > 0 ? room.messages[index - 1] : undefined;
            const showDayDivider =
              msg.at > 0 && (!prevMsg || prevMsg.at <= 0 || !sameCalendarDay(prevMsg.at, msg.at));

            const dayDivider = showDayDivider ? (
              <div
                key={`day-${msg.id}`}
                role="separator"
                className="my-3 flex items-center justify-center first:mt-0 select-none"
              >
                <span className="bg-muted/80 text-muted-foreground rounded-full px-3 py-0.5 text-[11px] font-medium">
                  {formatDayDivider(msg.at)}
                </span>
              </div>
            ) : null;

            if (msg.sender_id === "system") {
              return (
                <div key={msg.id}>
                  {dayDivider}
                  <div
                    id={msg.id}
                    role="note"
                    className="text-muted-foreground my-2 flex items-center justify-center gap-1.5 px-4 text-center text-xs"
                  >
                    <AlertCircle aria-hidden="true" className="size-3.5 shrink-0 opacity-75" />
                    <span>{msg.text}</span>
                  </div>
                </div>
              );
            }

            const grouped = !showDayDivider && shouldGroupWithPrevious(prevMsg, msg);
            const isAgent = msg.sender_kind === "agent";
            const isOwnUser = isOwnCustomChatMessage(msg, {
              viewerId: effectiveViewerId,
              viewerSiblings: view?.viewer_siblings,
              source,
              askingUser,
            });
            const msgHandle = agentRunningKey(msg.sender_id, msg.sender_source);
            const effectiveAgentSource = msg.sender_source ?? source;
            const agentMeta = isAgent
              ? agentsByKey.get(agentRunningKey(msg.sender_id, effectiveAgentSource))
              : undefined;
            const participantMatch = room.participants.find(
              (p) =>
                p.kind === msg.sender_kind &&
                p.id.toLowerCase() === msg.sender_id.toLowerCase() &&
                (p.source ?? "") === (msg.sender_source ?? ""),
            );
            const senderProfile = !isAgent
              ? profilesById.get(msg.sender_id.toLowerCase())
              : undefined;
            const resolvedSender = !isAgent
              ? resolveUserDisplay(
                  msg.sender_id,
                  msg.sender_label || (isOwnUser ? "You" : msg.sender_id),
                  senderProfile,
                )
              : undefined;
            const replyHandle =
              !isAgent && resolvedSender?.username
                ? resolvedSender.username
                : participantMatch
                  ? participantMentionHandle(participantMatch, room.participants)
                  : msgHandle;
            const traceHref =
              isAgent && msg.run_id
                ? conversationHref({
                    agent: msg.sender_id,
                    runId: msg.run_id,
                    ...(effectiveAgentSource ? { source: effectiveAgentSource } : {}),
                  })
                : null;
            const msgLink = `${roomUrl}#${msg.id}`;
            const isBeingEdited = editingMessage?.id === msg.id;
            const isHighlighted =
              highlightedMessageId === msg.id || flashedMessageId === msg.id || isBeingEdited;
            const affectsMe = shouldHighlightMessageRow({
              isOwnUser,
              isDirectUserChat,
              text: msg.text,
              mentionHandles: highlightedMentionHandles,
            });
            const accent = senderAccent(senderAccentKey(msg));
            const replySenderLabel = msg.reply_to
              ? msg.reply_to.sender_kind === "user"
                ? resolveUserDisplay(
                    msg.reply_to.sender_id,
                    msg.reply_to.sender_label,
                    profilesById.get(msg.reply_to.sender_id.toLowerCase()),
                  ).displayName
                : msg.reply_to.sender_label
              : "";
            const displayLabel = resolvedSender
              ? resolvedSender.displayName
              : msg.sender_label || (isOwnUser ? "You" : msg.sender_id);
            const clock = msg.at > 0 ? formatMessageClock(msg.at) : "";
            const fullTime = msg.at > 0 ? formatFullTimestamp(msg.at) : "";
            const hasText = Boolean(msg.text.trim());
            const hasAttachments = Boolean(msg.attachments?.length);
            const sticker = !hasAttachments ? parseStickerMessage(msg.text) : null;
            const standaloneGif =
              !sticker && !hasAttachments
                ? parseStandaloneGifMessage(msg.text, { autoEmbedUrls: gifPrefs.autoEmbedUrls })
                : null;
            const emojiOnly =
              !sticker && !standaloneGif && !hasAttachments && isEmojiOnlyMessage(msg.text);

            return (
              <div key={msg.id}>
                {dayDivider}
                <article
                  id={msg.id}
                  data-slot="messenger-message"
                  data-grouped={grouped ? "true" : "false"}
                  data-own={isOwnUser ? "true" : "false"}
                  data-editing={isBeingEdited ? "true" : undefined}
                  data-affects-me={affectsMe ? "true" : undefined}
                  onDoubleClick={(event) => {
                    if (window.getSelection()?.toString()) return;
                    if (
                      (event.target as HTMLElement | null)?.closest(
                        "a, button, pre, code, input, textarea, img",
                      )
                    ) {
                      return;
                    }
                    startReplyTo(msg);
                  }}
                  className={cn(
                    "group/msg relative flex items-start gap-3 rounded-lg px-2.5 transition-colors sm:px-3.5",
                    affectsMe
                      ? "bg-amber-500/[0.04] hover:bg-amber-500/[0.07] shadow-[inset_2px_0_0_0_rgb(245_158_11/0.45)]"
                      : "hover:bg-foreground/[0.035]",
                    grouped ? "py-[3px]" : "mt-2.5 pt-1.5 pb-[3px] first:mt-0",
                    isHighlighted && "bg-primary/10 ring-1 ring-primary/40",
                  )}
                >
                  {/* 36px left avatar / hover-timestamp gutter */}
                  <div className="flex w-9 shrink-0 justify-center pt-0.5">
                    {!grouped ? (
                      isAgent ? (
                        agentMeta ? (
                          <AgentAvatar
                            avatar={agentMeta.avatar}
                            source={agentMeta.source}
                            size="sm"
                          />
                        ) : (
                          <span
                            className={cn(
                              "flex size-9 items-center justify-center rounded-full",
                              accent.avatarBg,
                              accent.text,
                            )}
                          >
                            <Bot aria-hidden="true" className="size-4.5" />
                          </span>
                        )
                      ) : (
                        <UserAvatar
                          id={msg.sender_id}
                          label={displayLabel}
                          avatar={
                            resolvedSender?.avatar ?? (isOwnUser ? localAvatarFallback : undefined)
                          }
                          source={
                            resolvedSender?.avatar
                              ? source
                              : isOwnUser && localAvatarFallback
                                ? undefined
                                : source
                          }
                          senderSource={msg.sender_source}
                          size="md"
                        />
                      )
                    ) : (
                      clock && (
                        <time
                          dateTime={new Date(msg.at).toISOString()}
                          title={fullTime}
                          className="text-muted-foreground/70 mt-0.5 font-mono text-[10px] leading-4 opacity-0 transition-opacity select-none group-hover/msg:opacity-100"
                        >
                          {clock}
                        </time>
                      )
                    )}
                  </div>

                  {/* Message content column */}
                  <div className="min-w-0 flex-1">
                    {!grouped && (
                      <div className="mb-0.5 flex items-baseline gap-2">
                        {isOwnUser ? (
                          <span className={cn("text-[13px] leading-5 font-semibold", accent.text)}>
                            {displayLabel}
                          </span>
                        ) : (
                          <button
                            type="button"
                            className={cn(
                              "text-[13px] leading-5 font-semibold hover:underline",
                              accent.text,
                            )}
                            title={`Click to tag @${replyHandle}`}
                            onClick={() => insertMentionHandle(replyHandle)}
                          >
                            {displayLabel}
                          </button>
                        )}
                        {isAgent && displayLabel.toLowerCase() !== msgHandle.toLowerCase() && (
                          <span className="text-muted-foreground/70 font-mono text-[11px] leading-4">
                            @{msgHandle}
                          </span>
                        )}
                        {isOwnUser && displayLabel.toLowerCase() !== "you" && (
                          <span className="text-muted-foreground/65 text-[10px] font-medium">
                            you
                          </span>
                        )}
                        {clock && (
                          <time
                            dateTime={new Date(msg.at).toISOString()}
                            title={fullTime}
                            className="text-muted-foreground/70 ml-auto shrink-0 font-mono text-[11px] leading-4 transition-opacity select-none group-focus-within/msg:opacity-0 group-hover/msg:opacity-0"
                          >
                            {clock}
                          </time>
                        )}
                      </div>
                    )}

                    {/* Quiet clickable reply quote */}
                    {msg.reply_to && (
                      <button
                        type="button"
                        data-slot="messenger-reply-quote"
                        onClick={() => scrollToMessage(msg.reply_to!.id)}
                        className="border-muted-foreground/30 hover:bg-foreground/[0.04] mb-1 flex w-fit max-w-full flex-col rounded-r border-l-2 py-0.5 pr-2 pl-2 text-left transition-colors"
                      >
                        <span className="text-muted-foreground truncate text-[11px] leading-3.5 font-medium">
                          {replySenderLabel}
                        </span>
                        <span className="text-muted-foreground/70 line-clamp-1 text-[11.5px] leading-4">
                          {replyPreviewText(formatMessengerPreview(msg.reply_to.text))}
                        </span>
                      </button>
                    )}

                    {/* Message body */}
                    {sticker ? (
                      <MessengerStickerView sticker={sticker} />
                    ) : standaloneGif ? (
                      <ChatGifPlayer
                        url={resolveMarkdownImageSrc(
                          standaloneGif.url,
                          isOwnUser ? source : effectiveAgentSource,
                        )}
                        rawUrl={standaloneGif.url}
                        title={standaloneGif.title}
                        surface="messenger"
                        standalone
                      />
                    ) : emojiOnly ? (
                      <p
                        data-slot="messenger-jumboji"
                        className="my-0.5 text-4xl leading-snug select-text"
                      >
                        {msg.text.trim()}
                      </p>
                    ) : hasText ? (
                      <div className="text-foreground text-[14px] leading-[1.45] [&_img]:max-h-96 [&_img]:rounded-xl [&_img]:border [&_img]:border-border/40">
                        <ChatMarkdown
                          source={isOwnUser ? source : effectiveAgentSource}
                          allowSnippets={isAgent}
                          gifSurface="messenger"
                          mentions={markdownMentions}
                          onMentionClick={insertMentionHandle}
                          onSendMessage={isAgent ? handleSnippetSend : undefined}
                          onUpdateModelContext={isAgent ? setAppContext : undefined}
                        >
                          {msg.text}
                        </ChatMarkdown>
                      </div>
                    ) : null}
                    {hasAttachments && (
                      <MessengerAttachments attachments={msg.attachments} source={source} />
                    )}
                    {msg.edited_at && (
                      <span
                        data-slot="messenger-message-edited"
                        title={`Edited ${formatFullTimestamp(msg.edited_at)}`}
                        className="text-muted-foreground/70 mt-0.5 inline-block text-[10px] italic select-none"
                      >
                        edited
                      </span>
                    )}
                    {msg.reactions && msg.reactions.length > 0 && (
                      <div
                        data-slot="messenger-reactions"
                        className="mt-1.5 flex flex-wrap items-center gap-1"
                      >
                        {msg.reactions.map((reaction) => {
                          const viewerLower = (effectiveViewerId || (source ? "" : "local"))
                            .trim()
                            .toLowerCase();
                          const reactedByMe =
                            Boolean(viewerLower) &&
                            reaction.users.some(
                              (u) => !isAgentReactorId(u) && u.trim().toLowerCase() === viewerLower,
                            );
                          const reactedByAgent = hasAgentReactor(reaction.users);
                          const reactorNames = reaction.users
                            .map((userId) => {
                              const parsedAgent = parseAgentReactorId(userId);
                              if (parsedAgent) {
                                const agentParticipant = room.participants.find(
                                  (p) =>
                                    p.kind === "agent" &&
                                    p.id.trim().toLowerCase() === parsedAgent.id.toLowerCase() &&
                                    (p.source?.trim().toLowerCase() ?? "") ===
                                      (parsedAgent.source?.toLowerCase() ?? ""),
                                );
                                const agentMetaMatch = agentsByKey.get(
                                  agentRunningKey(parsedAgent.id, parsedAgent.source ?? source),
                                );
                                const agentName =
                                  agentParticipant?.label ||
                                  agentMetaMatch?.displayName ||
                                  agentMetaMatch?.name ||
                                  parsedAgent.id;
                                return formatAgentReactorLabel(parsedAgent, agentName);
                              }
                              const lower = userId.trim().toLowerCase();
                              if (viewerLower && lower === viewerLower) return "You";
                              const profile = profilesById.get(lower);
                              const participant = room.participants.find(
                                (p) => p.kind === "user" && p.id.trim().toLowerCase() === lower,
                              );
                              return resolveUserDisplay(
                                userId,
                                participant?.label || userId,
                                profile,
                              ).displayName;
                            })
                            .join(", ");
                          return (
                            <button
                              key={reaction.emoji}
                              type="button"
                              data-slot="messenger-reaction-pill"
                              data-reacted={reactedByMe ? "true" : undefined}
                              data-agent-reacted={reactedByAgent ? "true" : undefined}
                              aria-pressed={reactedByMe}
                              aria-label={`${reaction.emoji} ${reaction.users.length} (${reactorNames})`}
                              title={reactorNames}
                              className={cn(
                                "focus-visible:ring-ring inline-flex h-6 items-center gap-1 rounded-full border px-2 text-xs leading-none transition-colors outline-none focus-visible:ring-2",
                                reactedByMe
                                  ? "border-brand/50 bg-brand/12 text-foreground hover:bg-brand/18"
                                  : "border-border/70 bg-muted/40 text-muted-foreground hover:bg-muted/80 hover:text-foreground",
                              )}
                              onClick={() => void handleToggleReaction(msg.id, reaction.emoji)}
                            >
                              <span aria-hidden="true" className="text-[13px] leading-none">
                                {reaction.emoji}
                              </span>
                              {reactedByAgent && (
                                <Bot
                                  aria-hidden="true"
                                  strokeWidth={1.5}
                                  className="text-muted-foreground size-3 shrink-0"
                                />
                              )}
                              <span className="text-[11px] font-medium tabular-nums">
                                {reaction.users.length}
                              </span>
                            </button>
                          );
                        })}
                        <button
                          type="button"
                          aria-label="Add reaction"
                          title="Add reaction"
                          className="border-border/60 text-muted-foreground hover:bg-muted/80 hover:text-foreground focus-visible:ring-ring inline-flex size-6 items-center justify-center rounded-full border opacity-0 transition-opacity outline-none group-focus-within/msg:opacity-100 group-hover/msg:opacity-100 focus-visible:opacity-100 focus-visible:ring-2 pointer-coarse:opacity-100"
                          onClick={() =>
                            setReactingMessageId((cur) => (cur === msg.id ? null : msg.id))
                          }
                        >
                          <SmilePlus aria-hidden="true" className="size-3.5" />
                        </button>
                      </div>
                    )}
                  </div>

                  {/* Floating hover action toolbar (zero layout height at rest) */}
                  <div
                    data-slot="messenger-message-actions"
                    className={cn(
                      "bg-popover/95 border-border/80 absolute top-1 right-2.5 z-10 flex items-center gap-0.5 rounded-lg border px-1 py-0.5 text-[11px] shadow-sm backdrop-blur-sm transition-opacity",
                      reactingMessageId === msg.id
                        ? "pointer-events-auto z-30 opacity-100"
                        : "pointer-events-none opacity-0 group-focus-within/msg:pointer-events-auto group-focus-within/msg:opacity-100 group-hover/msg:pointer-events-auto group-hover/msg:opacity-100 pointer-coarse:pointer-events-auto pointer-coarse:opacity-100",
                    )}
                  >
                    <div className="relative">
                      <button
                        type="button"
                        title="Add reaction"
                        aria-label="Add reaction"
                        aria-expanded={reactingMessageId === msg.id}
                        data-slot="messenger-react-trigger"
                        className="text-muted-foreground hover:bg-accent hover:text-foreground inline-flex size-6 items-center justify-center rounded transition-colors"
                        onClick={() =>
                          setReactingMessageId((cur) => (cur === msg.id ? null : msg.id))
                        }
                      >
                        <SmilePlus aria-hidden="true" className="size-3.5" />
                      </button>
                      {reactingMessageId === msg.id && (
                        <MessageReactionPicker
                          placement={index < 2 ? "bottom" : "top"}
                          activeEmojis={
                            new Set(
                              (msg.reactions ?? [])
                                .filter((r) => {
                                  const viewerLower = (effectiveViewerId || (source ? "" : "local"))
                                    .trim()
                                    .toLowerCase();
                                  return (
                                    Boolean(viewerLower) &&
                                    r.users.some(
                                      (u) =>
                                        !isAgentReactorId(u) &&
                                        u.trim().toLowerCase() === viewerLower,
                                    )
                                  );
                                })
                                .map((r) => r.emoji),
                            )
                          }
                          onSelect={(emoji) => void handleToggleReaction(msg.id, emoji)}
                          onClose={() =>
                            setReactingMessageId((cur) => (cur === msg.id ? null : cur))
                          }
                        />
                      )}
                    </div>
                    <button
                      type="button"
                      title="Reply"
                      aria-label="Reply to message"
                      className="text-muted-foreground hover:bg-accent hover:text-foreground inline-flex h-6 items-center gap-1 rounded px-1.5 transition-colors"
                      onClick={() => startReplyTo(msg)}
                    >
                      <Reply aria-hidden="true" className="size-3" />
                      <span className="hidden sm:inline">Reply</span>
                    </button>
                    {isOwnUser && !sticker && (
                      <button
                        type="button"
                        title="Edit message"
                        aria-label="Edit message"
                        className="text-muted-foreground hover:bg-accent hover:text-foreground inline-flex h-6 items-center gap-1 rounded px-1.5 transition-colors"
                        onClick={() => startEditMessage(msg)}
                      >
                        <Pencil aria-hidden="true" className="size-3" />
                        <span className="hidden sm:inline">Edit</span>
                      </button>
                    )}
                    {hasText && (
                      <button
                        type="button"
                        title="Copy message"
                        aria-label="Copy message"
                        className="text-muted-foreground hover:bg-accent hover:text-foreground inline-flex size-6 items-center justify-center rounded transition-colors"
                        onClick={() => {
                          void copyText(msg.text);
                          flashCopied(`copy:${msg.id}`);
                        }}
                      >
                        {copiedKey === `copy:${msg.id}` ? (
                          <Check aria-hidden="true" className="size-3 text-emerald-500" />
                        ) : (
                          <Copy aria-hidden="true" className="size-3" />
                        )}
                      </button>
                    )}
                    <button
                      type="button"
                      title="Copy link to message"
                      aria-label="Copy link to message"
                      className="text-muted-foreground hover:bg-accent hover:text-foreground inline-flex size-6 items-center justify-center rounded transition-colors"
                      onClick={() => {
                        void copyText(msgLink);
                        flashCopied(`link:${msg.id}`);
                      }}
                    >
                      {copiedKey === `link:${msg.id}` ? (
                        <Check aria-hidden="true" className="size-3 text-emerald-500" />
                      ) : (
                        <Link2 aria-hidden="true" className="size-3" />
                      )}
                    </button>
                    {!isOwnUser && (
                      <button
                        type="button"
                        title={`Mention @${replyHandle}`}
                        aria-label={`Mention @${replyHandle}`}
                        className="text-muted-foreground hover:bg-accent hover:text-foreground inline-flex size-6 items-center justify-center rounded transition-colors"
                        onClick={() => insertMentionHandle(replyHandle)}
                      >
                        <AtSign aria-hidden="true" className="size-3" />
                      </button>
                    )}
                    {isAgent && msg.run_id && (
                      <button
                        type="button"
                        title="Copy ADI chat reference"
                        aria-label="Copy ADI chat reference"
                        className="text-muted-foreground hover:bg-accent hover:text-foreground inline-flex h-6 items-center gap-1 rounded px-1.5 transition-colors"
                        onClick={() => {
                          void copyAdiRef({
                            kind: "chat",
                            agent: msg.sender_id,
                            runId: msg.run_id!,
                            ...(effectiveAgentSource ? { source: effectiveAgentSource } : {}),
                            label: `${msg.sender_label} · ${roomDisplayTitle}`,
                          });
                          flashCopied(`ref:${msg.id}`);
                        }}
                      >
                        {copiedKey === `ref:${msg.id}` ? (
                          <Check aria-hidden="true" className="size-3 text-emerald-500" />
                        ) : (
                          <Copy aria-hidden="true" className="size-3 opacity-75" />
                        )}
                        <span>Ref</span>
                      </button>
                    )}
                    {traceHref && (
                      <Link
                        to={traceHref}
                        title="Open agent trace"
                        className="text-muted-foreground hover:bg-accent hover:text-foreground inline-flex h-6 items-center gap-0.5 rounded px-1.5 transition-colors"
                      >
                        <span>Trace</span>
                        <ArrowUpRight aria-hidden="true" className="size-3" />
                      </Link>
                    )}
                  </div>
                </article>
              </div>
            );
          })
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
                  disabled={stopping}
                  disabledReason="Stopping running agents…"
                  onClick={() => void handleStopRunningAgents()}
                >
                  <Square aria-hidden="true" className="size-2.5 fill-current" />
                  Stop
                </Button>
              )}
            </div>
          </div>
        )}
      </ChatThread>

      {/* MCP App model context chip (matches Interface.tsx) */}
      {appContext && (
        <div className="mx-auto flex w-full max-w-4xl items-center gap-2 px-3 pt-2 sm:px-4">
          <div className="bg-muted/60 border-border inline-flex max-w-full items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs">
            <AppWindow className="text-muted-foreground size-3 shrink-0" aria-hidden="true" />
            <span className="font-medium">{appContext.toolName}</span>
            <span className="text-muted-foreground truncate">{appContext.text}</span>
            <button
              type="button"
              aria-label="Clear MCP App context"
              onClick={() => setAppContext(null)}
              className="text-muted-foreground hover:text-foreground ml-1 rounded-full p-0.5"
            >
              <X className="size-3" aria-hidden="true" />
            </button>
          </div>
        </div>
      )}

      {/* Shared ChatComposer dock (exact same input + microphone + ADI link chips as everywhere) */}
      <div
        ref={composerRef}
        className="relative mx-auto w-full max-w-4xl shrink-0 px-3 pb-3 pt-2 sm:px-4 sm:pb-4"
        onKeyUp={syncCaretFromDom}
        onClick={syncCaretFromDom}
      >
        {filteredMentions.length > 0 && (
          <div
            role="listbox"
            aria-label="Mention participant"
            className="bg-popover text-popover-foreground border-border absolute right-3 bottom-full left-3 z-30 mb-1.5 max-h-48 overflow-y-auto rounded-lg border p-1 shadow-lg sm:right-4 sm:left-4"
          >
            {filteredMentions.map((option, idx) => (
              <button
                key={`${option.kind}:${option.handle}`}
                type="button"
                role="option"
                aria-selected={idx === mentionIndex}
                className={cn(
                  "flex w-full items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-xs transition-colors",
                  idx === mentionIndex ? "bg-accent text-accent-foreground" : "hover:bg-accent/60",
                )}
                onMouseDown={(event) => {
                  event.preventDefault();
                  applyMention(option);
                }}
              >
                {option.kind === "agent" ? (
                  <Bot aria-hidden="true" className="size-3.5 shrink-0 opacity-75" />
                ) : option.kind === "user" && option.userId ? (
                  <UserAvatar
                    id={option.userId}
                    label={option.label}
                    avatar={option.avatar}
                    source={source}
                    size="2xs"
                    className="size-4 text-[9px]"
                  />
                ) : option.kind === "user" ? (
                  <User aria-hidden="true" className="size-3.5 shrink-0 opacity-75" />
                ) : (
                  <Users aria-hidden="true" className="size-3.5 shrink-0 opacity-75" />
                )}
                <span className="font-medium">@{option.handle}</span>
                {option.subtitle && (
                  <span className="text-muted-foreground truncate text-[11px]">
                    {option.subtitle}
                  </span>
                )}
              </button>
            ))}
          </div>
        )}

        {editingMessage && (
          <div
            data-slot="messenger-edit-bar"
            className="border-border/70 border-l-primary bg-muted/40 mb-2 flex items-center gap-2 rounded-lg border border-l-[3px] px-2.5 py-1.5 text-xs"
          >
            <Pencil aria-hidden="true" className="text-primary size-3.5 shrink-0" />
            <div className="min-w-0 flex-1">
              <p className="text-primary truncate text-[11px] font-semibold">Editing message</p>
              <p className="text-muted-foreground truncate text-[11px]">
                {replyPreviewText(
                  editingMessage.text || formatAttachmentsPreview(editingMessage.attachments),
                  120,
                )}
              </p>
            </div>
            <button
              type="button"
              aria-label="Cancel edit"
              title="Cancel edit"
              className="text-muted-foreground hover:text-foreground shrink-0 rounded p-0.5 transition-colors"
              onClick={() => {
                cancelEditing();
                focusComposer();
              }}
            >
              <X aria-hidden="true" className="size-3.5" />
            </button>
          </div>
        )}

        {replyingTo &&
          (() => {
            const replyBarAccent = senderAccent(senderAccentKey(replyingTo));
            return (
              <div
                data-slot="messenger-reply-bar"
                className={cn(
                  "mb-2 flex items-center gap-2 rounded-lg border border-l-[3px] px-2.5 py-1.5 text-xs",
                  "border-border/70 bg-muted/40",
                  replyBarAccent.border,
                )}
              >
                <Reply
                  aria-hidden="true"
                  className={cn("size-3.5 shrink-0", replyBarAccent.text)}
                />
                <div className="min-w-0 flex-1">
                  <p className={cn("truncate text-[11px] font-semibold", replyBarAccent.text)}>
                    Replying to {replyingTo.sender_label}
                  </p>
                  <p className="text-muted-foreground truncate text-[11px]">
                    {replyPreviewText(
                      formatMessengerPreview(replyingTo.text) ||
                        formatAttachmentsPreview(replyingTo.attachments),
                      120,
                    )}
                  </p>
                </div>
                <button
                  type="button"
                  aria-label="Cancel reply"
                  title="Cancel reply"
                  className="text-muted-foreground hover:text-foreground shrink-0 rounded p-0.5 transition-colors"
                  onClick={() => setReplyingTo(null)}
                >
                  <X aria-hidden="true" className="size-3.5" />
                </button>
              </div>
            );
          })()}

        {!editingMessage && attachmentError && (
          <p role="alert" className="text-destructive mb-2 text-xs">
            {attachmentError}
          </p>
        )}

        {sendError && (
          <p role="alert" className="text-destructive mb-2 text-xs">
            {sendError}
          </p>
        )}

        <div className="relative">
          <MessengerMediaPicker
            open={mediaPickerOpen}
            initialTab={mediaPickerTab}
            gifsEnabled={gifsEnabled}
            onClose={() => setMediaPickerOpen(false)}
            onSelectEmoji={handleInsertEmoji}
            onSelectSticker={handleSelectSticker}
            onSelectGif={handleSelectGif}
            triggerRef={
              mediaPickerTab === "gifs" && gifsEnabled ? gifPickerTriggerRef : mediaPickerTriggerRef
            }
            source={source}
          />
          <ChatComposer
            key={`${source ?? ""}:${room.id}`}
            value={draft}
            onValueChange={(next) => {
              setDraft(next);
              window.requestAnimationFrame(syncCaretFromDom);
            }}
            onSend={handleComposerSend}
            attachments={editingMessage ? [] : attachments}
            attachmentsBusy={
              !editingMessage && attachments.some((item) => item.status === "uploading")
            }
            onFilesSelect={editingMessage ? undefined : addFiles}
            onAttachmentRemove={editingMessage ? undefined : removeAttachment}
            disabled={Boolean(composerDisabledReason)}
            disabledReason={composerDisabledReason || "The chat is unavailable."}
            placeholder={
              editingMessage
                ? "Edit your message…"
                : roomAgents.length > 1
                  ? "Write a message… use @agent or @all to trigger replies"
                  : `Write a message to ${roomDisplayTitle}…`
            }
            sendLabel={editingMessage ? "Save edit" : "Send message"}
            sendingLabel={editingMessage ? "Saving edit…" : "Sending message…"}
            renderInput={(inputProps) => (
              <RichComposerInput
                {...inputProps}
                onKeyDownIntercept={(event) => {
                  if (filteredMentions.length === 0) {
                    if (event.key === "Escape" && editingMessage) {
                      event.preventDefault();
                      cancelEditing();
                      return true;
                    }
                    if (event.key === "Escape" && replyingTo) {
                      event.preventDefault();
                      setReplyingTo(null);
                      return true;
                    }
                    if (
                      event.key === "ArrowUp" &&
                      !draft.trim() &&
                      !editingMessage &&
                      !replyingTo
                    ) {
                      const lastOwn = [...room.messages].reverse().find(
                        (msg) =>
                          msg.sender_id !== "system" &&
                          !parseStickerMessage(msg.text) &&
                          isOwnCustomChatMessage(msg, {
                            viewerId: effectiveViewerId,
                            viewerSiblings: view?.viewer_siblings,
                            source,
                            askingUser,
                          }),
                      );
                      if (lastOwn) {
                        event.preventDefault();
                        startEditMessage(lastOwn);
                        return true;
                      }
                    }
                    return false;
                  }
                  if (event.key === "ArrowDown") {
                    event.preventDefault();
                    setMentionIndex((i) => (i + 1) % filteredMentions.length);
                    return true;
                  }
                  if (event.key === "ArrowUp") {
                    event.preventDefault();
                    setMentionIndex(
                      (i) => (i - 1 + filteredMentions.length) % filteredMentions.length,
                    );
                    return true;
                  }
                  if (event.key === "Enter" || event.key === "Tab") {
                    event.preventDefault();
                    const chosen = filteredMentions[mentionIndex] ?? filteredMentions[0];
                    if (chosen) applyMention(chosen);
                    return true;
                  }
                  if (event.key === "Escape") {
                    event.preventDefault();
                    if (activeMentionKey) setDismissedMentionKey(activeMentionKey);
                    return true;
                  }
                  return false;
                }}
              />
            )}
          >
            <Button
              ref={mediaPickerTriggerRef}
              type="button"
              variant={mediaPickerOpen && mediaPickerTab !== "gifs" ? "secondary" : "ghost"}
              size="icon"
              className="size-7 shrink-0"
              aria-label={gifsEnabled ? "Emoji, stickers, and GIFs" : "Emoji and stickers"}
              title={gifsEnabled ? "Emoji, stickers, and GIFs" : "Emoji and stickers"}
              aria-expanded={mediaPickerOpen && mediaPickerTab !== "gifs"}
              aria-haspopup="dialog"
              data-slot="messenger-media-trigger"
              disabled={sending}
              disabledReason="Sending message."
              onClick={() => {
                if (mediaPickerOpen && mediaPickerTab !== "gifs") {
                  setMediaPickerOpen(false);
                } else {
                  setMediaPickerTab("emoji");
                  setMediaPickerOpen(true);
                }
              }}
            >
              <Smile aria-hidden="true" className="size-4" />
            </Button>
            {gifsEnabled && (
              <Button
                ref={gifPickerTriggerRef}
                type="button"
                variant={mediaPickerOpen && mediaPickerTab === "gifs" ? "secondary" : "ghost"}
                size="icon"
                className="size-7 shrink-0"
                aria-label="GIFs"
                title="GIFs"
                aria-expanded={mediaPickerOpen && mediaPickerTab === "gifs"}
                aria-haspopup="dialog"
                data-slot="messenger-gif-trigger"
                disabled={sending}
                disabledReason="Sending message."
                onClick={() => {
                  if (mediaPickerOpen && mediaPickerTab === "gifs") {
                    setMediaPickerOpen(false);
                  } else {
                    setMediaPickerTab("gifs");
                    setMediaPickerOpen(true);
                  }
                }}
              >
                <ImagePlay aria-hidden="true" strokeWidth={1.5} className="size-4" />
              </Button>
            )}
            <ChatMicrophone
              key={`${source ?? ""}:${room.id}`}
              onText={appendDraftText}
              chat={{
                agent: roomDisplayTitle,
                context: () => renderRoomMessagesContext(room.messages),
                onCommit: handleSnippetSend,
              }}
              disabledReason={sending ? "Sending message." : ""}
              onBusyChange={setVoiceBusy}
            />
          </ChatComposer>
        </div>

        {roomAgents.length > 0 && (
          <p className="text-muted-foreground mt-1.5 px-1 text-[11px]">
            {roomReplyRuleHint(room.participants)}
          </p>
        )}
      </div>
    </main>
  );
}

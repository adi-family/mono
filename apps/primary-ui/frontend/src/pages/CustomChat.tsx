import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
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
  Link2,
  Loader2,
  Pencil,
  RefreshCw,
  Square,
  Trash2,
  User,
  UserPlus,
  Users,
  X,
} from "lucide-react";

import {
  Button,
  ChatComposer,
  ChatMessage,
  ChatMessageContent,
  ChatThread,
  ChatTypingIndicator,
  cn,
} from "@design-system/ui";

import { AgentAvatar } from "../components/AgentAvatar";
import { CallButton } from "../components/call/CallButton";
import { CallStage } from "../components/call/CallStage";
import { ChatMarkdown, type ChatMentionTarget } from "../components/ChatMarkdown";
import { ChatMicrophone } from "../components/ChatMicrophone";
import { renderRoomMessagesContext } from "../lib/voice-realtime";
import { RichComposerInput, serializeRichComposer } from "../components/RichComposerInput";
import { copyAdiRef } from "../lib/adi-refs";
import { AppChatError, stopConversation } from "../lib/app-chat";
import { errorText } from "../lib/app-chat-errors";
import { useChatList } from "../lib/app-chat-list";
import { isLaunchable } from "../lib/app-chat-model";
import { chatQueryKeys } from "../lib/app-chat-queries";
import { useChatSelection } from "../lib/app-chat-selection";
import { sourceName } from "../lib/app-chat-sources";
import { conversationHref } from "../lib/app-chat-transcript";
import { callRoomKeyForCustomChat } from "../lib/call-protocol";
import { copyText } from "../lib/copy-text";
import {
  agentRunningKey,
  customChatHref,
  deleteCustomChat,
  detectCustomChatAtMention,
  getCustomChat,
  isOwnCustomChatMessage,
  participantKey,
  participantMentionHandle,
  removeSavedCustomChat,
  roomReplyRuleHint,
  savedCustomChat,
  sendCustomChatMessage,
  updateCustomChat,
  type CustomChatParticipant,
} from "../lib/custom-chats";
import type { McpAppModelContext } from "../lib/mcp-apps";
import { formatRelativeAge } from "../lib/tasks/format";
import { loadUsers, usersKey } from "../lib/users";

interface MentionOption {
  handle: string;
  label: string;
  kind: "all" | "agent" | "user";
  subtitle?: string;
}

function initialsOf(label: string): string {
  const words = label
    .trim()
    .split(/[\s._-]+/)
    .filter(Boolean);
  if (words.length >= 2) return `${words[0][0]}${words[1][0]}`.toUpperCase();
  return label.trim().slice(0, 2).toUpperCase() || "U";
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
  const { newChatAgents } = useChatSelection();
  const { conversations } = useChatList();

  const [draft, setDraft] = useState("");
  const [caretOffset, setCaretOffset] = useState(0);
  const [dismissedMentionKey, setDismissedMentionKey] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [voiceBusy, setVoiceBusy] = useState(false);
  const [sendError, setSendError] = useState<string | null>(null);
  const [mentionIndex, setMentionIndex] = useState(0);
  const [editingTitle, setEditingTitle] = useState(false);
  const [titleDraft, setTitleDraft] = useState("");
  const [managingParticipants, setManagingParticipants] = useState(false);
  const [participantSearch, setParticipantSearch] = useState("");
  const [savingMeta, setSavingMeta] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [appContext, setAppContext] = useState<McpAppModelContext | null>(null);
  const [knownViewerId, setKnownViewerId] = useState<string | null>(null);

  const composerRef = useRef<HTMLDivElement>(null);
  const copyTimerRef = useRef<number | null>(null);
  const highlightedMessageId = hash.startsWith("#") ? hash.slice(1) : "";

  const askingUser = useMemo(() => {
    const match = conversations.find((c) => (c.source ?? undefined) === source && c.askingUser);
    return match?.askingUser ?? null;
  }, [conversations, source]);

  // Reset all transient local state whenever switching rooms or hubs.
  useEffect(() => {
    setDraft("");
    setCaretOffset(0);
    setDismissedMentionKey(null);
    setSendError(null);
    setMentionIndex(0);
    setEditingTitle(false);
    setTitleDraft("");
    setManagingParticipants(false);
    setParticipantSearch("");
    setConfirmDelete(false);
    setAppContext(null);
    setStopping(false);
    setKnownViewerId(null);
  }, [roomId, source]);

  function flashCopied(key: string) {
    setCopiedKey(key);
    if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
    copyTimerRef.current = window.setTimeout(() => {
      setCopiedKey((current) => (current === key ? null : current));
      copyTimerRef.current = null;
    }, 1500);
  }

  useEffect(
    () => () => {
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
    },
    [],
  );

  const roomQuery = useQuery({
    queryKey: chatQueryKeys.customChat(roomId, source),
    queryFn: ({ signal }) => getCustomChat(roomId, signal, source),
    enabled: Boolean(roomId),
    retry: false,
    refetchInterval: (query) => {
      if (query.state.error instanceof AppChatError && query.state.error.status === 404) {
        return false;
      }
      const running = query.state.data?.running_agents.length ?? 0;
      return running > 0 ? 1_500 : 5_000;
    },
    initialData: () => (roomId ? savedCustomChat(roomId, source)?.data : undefined),
    initialDataUpdatedAt: () => (roomId ? savedCustomChat(roomId, source)?.savedAt : undefined),
  });

  const isNotFound =
    roomQuery.isError && roomQuery.error instanceof AppChatError && roomQuery.error.status === 404;

  // Evict stale cached copy when the server confirms the room was deleted (404).
  useEffect(() => {
    if (!isNotFound || !roomId) return;
    removeSavedCustomChat(roomId, source);
  }, [isNotFound, roomId, source]);

  const fleetUsersQuery = useQuery({
    queryKey: usersKey(source),
    queryFn: loadUsers(source),
    enabled: managingParticipants,
    staleTime: 15_000,
    retry: false,
  });

  const view = roomQuery.data;
  const room = isNotFound ? undefined : view?.room;
  const runningAgents = view?.running_agents ?? [];
  const pendingQuestions = view?.pending_questions ?? [];
  const syncErrors = view?.sync_errors ?? [];
  const effectiveViewerId = view?.viewer_id ?? knownViewerId;

  useEffect(() => {
    if (view?.viewer_id) setKnownViewerId(view.viewer_id);
  }, [view?.viewer_id]);

  useEffect(() => {
    if (room?.title) document.title = `${room.title} — ADI`;
  }, [room?.title]);

  useEffect(() => {
    if (!highlightedMessageId || !room) return;
    const target = document.getElementById(highlightedMessageId);
    target?.scrollIntoView({ behavior: "smooth", block: "center" });
  }, [highlightedMessageId, room?.id, room?.messages.length]);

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
      const handle = participantMentionHandle(p, room.participants);
      options.push({
        handle,
        label: p.label || p.id,
        kind: p.kind,
        subtitle:
          p.kind === "agent"
            ? `${p.label || p.id}${p.source ? ` · ${p.source}` : " · This machine"}`
            : `${p.label || p.id} · User`,
      });
    }
    return options;
  }, [room]);

  const markdownMentions = useMemo<ChatMentionTarget[]>(() => {
    if (!room) return [];
    const targets: ChatMentionTarget[] = [];
    const roomAgentsList = room.participants.filter((p) => p.kind === "agent");
    if (roomAgentsList.length > 1) {
      targets.push({
        handle: "all",
        id: "all",
        label: "All agents",
        kind: "all",
      });
    }
    for (const p of room.participants) {
      targets.push({
        handle: participantMentionHandle(p, room.participants),
        id: p.id,
        label: p.label || p.id,
        kind: p.kind,
        ...(p.source ? { source: p.source } : {}),
      });
    }
    return targets;
  }, [room]);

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
    const editable = composerRef.current?.querySelector<HTMLElement>(
      "[data-slot=chat-composer-input]",
    );
    editable?.focus();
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

  function insertMentionHandle(handle: string) {
    setDraft((current) => {
      const trimmed = current.trimEnd();
      const next = trimmed ? `${trimmed} @${handle} ` : `@${handle} `;
      setCaretOffset(next.length);
      return next;
    });
    focusComposer();
  }

  function appendDraftText(text: string) {
    setDraft((current) => {
      const next = [current.trimEnd(), text.trim()].filter(Boolean).join(" ");
      setCaretOffset(next.length);
      return next;
    });
  }

  const sendRoomMessage = useCallback(
    async (message: string, { fromComposer }: { fromComposer: boolean }) => {
      if (!room) {
        throw new Error("Custom chat is not loaded.");
      }
      if (sending) {
        throw new Error("A message is already being sent.");
      }
      const trimmed = message.trim();
      if (!trimmed) {
        if (!fromComposer) throw new Error("Message text is empty.");
        return;
      }

      const previousContext = appContext;
      const textToSend =
        fromComposer && previousContext
          ? `[Context from MCP App ${previousContext.toolName} (${previousContext.serverId})]\n${previousContext.text}\n\n${trimmed}`
          : trimmed;

      setSending(true);
      setSendError(null);
      const previousDraft = draft;
      if (fromComposer) {
        setDraft("");
        setCaretOffset(0);
        setAppContext(null);
      }

      try {
        const updated = await sendCustomChatMessage({ id: room.id, text: textToSend }, source);
        if (updated.viewer_id) setKnownViewerId(updated.viewer_id);
        queryClient.setQueryData(chatQueryKeys.customChat(room.id, source), updated);
        void queryClient.invalidateQueries({ queryKey: chatQueryKeys.customChats(source) });
        if (updated.dispatch_errors?.length) {
          setSendError(
            `Message saved, but some agents failed: ${updated.dispatch_errors.join("; ")}`,
          );
        }
      } catch (error) {
        if (fromComposer) {
          setDraft(previousDraft);
          setCaretOffset(previousDraft.length);
          setAppContext(previousContext);
        }
        setSendError(errorText(error));
        throw error;
      } finally {
        setSending(false);
      }
    },
    [room, sending, appContext, draft, source, queryClient],
  );

  const handleComposerSend = useCallback(
    (message: string) => sendRoomMessage(message, { fromComposer: true }),
    [sendRoomMessage],
  );

  const handleSnippetSend = useCallback(
    (message: string) => sendRoomMessage(message, { fromComposer: false }),
    [sendRoomMessage],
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
      queryClient.removeQueries({ queryKey: chatQueryKeys.customChat(room.id, source) });
      await queryClient.invalidateQueries({ queryKey: chatQueryKeys.customChats(source) });
      navigate("/chats", { replace: true });
    } catch (error) {
      setSendError(errorText(error));
      setSavingMeta(false);
    }
  }

  const candidateParticipants = useMemo<
    Array<{ participant: CustomChatParticipant; unavailable?: boolean }>
  >(() => {
    const q = participantSearch.trim().toLowerCase();
    const seen = new Set<string>();
    const list: Array<{ participant: CustomChatParticipant; unavailable?: boolean }> = [];

    const liveAgentKeys = new Set<string>();
    for (const agent of newChatAgents) {
      if (!isLaunchable(agent)) continue;
      const label = agent.displayName ?? agent.name;
      const participant: CustomChatParticipant = {
        kind: "agent",
        id: agent.name,
        label,
        ...(agent.source ? { source: agent.source } : {}),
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
    for (const node of fleetUsersQuery.data?.nodes ?? []) {
      const label = node.nickname.trim() || node.petname;
      const participant: CustomChatParticipant = {
        kind: "user",
        id: node.petname,
        label,
      };
      const key = participantKey(participant);
      liveUserKeys.add(key);
      if (q && !`${label} ${node.petname}`.toLowerCase().includes(q)) continue;
      if (seen.has(key)) continue;
      seen.add(key);
      list.push({ participant });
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
  }, [newChatAgents, fleetUsersQuery.data, participantSearch, room?.participants]);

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
        <p role="status" className="text-muted-foreground flex items-center gap-2 text-sm">
          <Loader2 aria-hidden="true" className="size-4 animate-spin" />
          Loading custom chat…
        </p>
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
              ? errorText(roomQuery.error)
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
      ? "Sending message."
      : "";

  return (
    <main
      data-slot="custom-chat"
      aria-label={room.title}
      className="flex h-full min-h-0 min-w-0 flex-1 flex-col"
    >
      {/* Header matching ChatHeader */}
      <header className="border-b px-3 py-2 sm:px-4 shrink-0">
        <div className="flex min-w-0 items-center gap-2.5">
          <Button asChild variant="ghost" size="icon" className="shrink-0 md:hidden">
            <Link to="/chats" aria-label="Back to chats">
              <ArrowLeft aria-hidden="true" className="size-5" />
            </Link>
          </Button>

          {room.participants.length === 1 &&
          room.participants[0]?.kind === "agent" &&
          agentsByKey.get(agentRunningKey(room.participants[0].id, room.participants[0].source)) ? (
            <AgentAvatar
              avatar={
                agentsByKey.get(
                  agentRunningKey(room.participants[0].id, room.participants[0].source),
                )?.avatar
              }
              source={room.participants[0].source}
              size="md"
            />
          ) : (
            <span className="border-border/70 bg-foreground/8 flex size-10 shrink-0 items-center justify-center rounded-full border text-sky-500 dark:text-sky-400">
              {room.participants.length === 1 && room.participants[0]?.kind === "user" ? (
                <User aria-hidden="true" className="size-5" />
              ) : room.participants.length === 1 && room.participants[0]?.kind === "agent" ? (
                <Bot aria-hidden="true" className="size-5" />
              ) : (
                <Users aria-hidden="true" className="size-5" />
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
                <h1 className="truncate text-sm font-semibold">{room.title}</h1>
                {source && (
                  <span className="bg-muted text-muted-foreground rounded px-1.5 py-0.5 text-[10px] font-medium">
                    {source}
                  </span>
                )}
                <button
                  type="button"
                  aria-label="Rename custom chat"
                  className="text-muted-foreground hover:text-foreground rounded p-0.5 transition-colors"
                  onClick={() => {
                    setTitleDraft(room.title);
                    setEditingTitle(true);
                  }}
                >
                  <Pencil aria-hidden="true" className="size-3" />
                </button>
              </div>
            )}
            <p className="text-muted-foreground mt-0.5 truncate text-xs">
              {room.participants.length} participant{room.participants.length === 1 ? "" : "s"}
              {runningAgents.length > 0 &&
                ` · ${runningAgents.map((a) => `@${a}`).join(", ")} thinking…`}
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

            <CallButton roomKey={callRoomKey} title={room.title} href={roomPath} />

            <Button
              type="button"
              variant="ghost"
              size="icon"
              className="text-muted-foreground hover:text-foreground size-8"
              aria-label="Copy room link"
              title="Copy room link"
              onClick={() => {
                void copyText(roomUrl);
                flashCopied("room-link");
              }}
            >
              {copiedKey === "room-link" ? (
                <Check aria-hidden="true" className="size-3.5 text-emerald-500" />
              ) : (
                <Link2 aria-hidden="true" className="size-3.5" />
              )}
            </Button>

            <Button
              type="button"
              variant="ghost"
              size="icon"
              className="text-muted-foreground hover:text-foreground size-8"
              aria-label="Refresh chat"
              title="Refresh chat"
              disabled={roomQuery.isFetching}
              disabledReason="The chat is refreshing."
              onClick={() => void roomQuery.refetch()}
            >
              <RefreshCw
                aria-hidden="true"
                className={cn("size-3.5", roomQuery.isFetching && "motion-safe:animate-spin")}
              />
            </Button>

            <Button
              type="button"
              variant={managingParticipants ? "secondary" : "ghost"}
              size="sm"
              className="h-8 gap-1.5 px-2.5 text-xs"
              onClick={() => {
                setManagingParticipants((v) => !v);
                setConfirmDelete(false);
              }}
            >
              <UserPlus aria-hidden="true" className="size-3.5" />
              <span className="hidden sm:inline">Members</span>
            </Button>

            <Button
              type="button"
              variant="ghost"
              size="icon"
              className="text-muted-foreground hover:text-foreground size-8 shrink-0"
              aria-label={room.hidden ? "Unhide custom chat" : "Hide custom chat"}
              title={room.hidden ? "Unhide chat" : "Hide chat"}
              disabled={savingMeta}
              disabledReason="Updating custom chat."
              onClick={() => void handleToggleHidden()}
            >
              {room.hidden ? (
                <Eye aria-hidden="true" className="size-3.5" />
              ) : (
                <EyeOff aria-hidden="true" className="size-3.5" />
              )}
            </Button>

            {confirmDelete ? (
              <div className="flex items-center gap-1">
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
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="h-7 px-2 text-xs"
                  onClick={() => setConfirmDelete(false)}
                >
                  Cancel
                </Button>
              </div>
            ) : (
              <Button
                type="button"
                variant="ghost"
                size="icon"
                className="text-muted-foreground hover:text-destructive size-8 shrink-0"
                aria-label="Delete custom chat"
                title="Delete custom chat"
                onClick={() => setConfirmDelete(true)}
              >
                <Trash2 aria-hidden="true" className="size-3.5" />
              </Button>
            )}
          </div>
        </div>

        {/* Participant pills */}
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
                className={cn(
                  "inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-[11px] font-medium transition-colors",
                  isAgent
                    ? "border-primary/25 bg-primary/8 text-foreground hover:bg-primary/15"
                    : "border-emerald-500/25 bg-emerald-500/10 text-foreground hover:bg-emerald-500/18",
                )}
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
                  isRunning && <span className="size-1.5 animate-pulse rounded-full bg-amber-500" />
                )}
              </button>
            );
          })}
          {roomAgents.length > 1 && (
            <button
              type="button"
              className="border-border/80 bg-muted/40 text-muted-foreground hover:text-foreground hover:bg-muted inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-medium transition-colors"
              onClick={() => insertMentionHandle("all")}
            >
              @all
            </button>
          )}
        </div>

        {/* Inline member editor drawer */}
        {managingParticipants && (
          <div className="border-border bg-muted/30 mt-2.5 rounded-lg border p-2.5">
            <div className="mb-2 flex items-center gap-2">
              <input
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
                onClick={() => setManagingParticipants(false)}
              >
                Done
              </Button>
            </div>
            {fleetUsersQuery.isPending && (
              <p className="text-muted-foreground mb-1.5 flex items-center gap-1.5 text-[11px]">
                <Loader2 aria-hidden="true" className="size-3 animate-spin" />
                Loading paired users…
              </p>
            )}
            {fleetUsersQuery.isError && (
              <div
                role="alert"
                className="border-destructive/30 bg-destructive/5 text-destructive mb-1.5 flex items-center justify-between gap-2 rounded border px-2 py-1 text-[11px]"
              >
                <span className="min-w-0 flex-1">
                  Could not load paired users: {errorText(fleetUsersQuery.error)}
                </span>
                <button
                  type="button"
                  className="shrink-0 font-medium underline underline-offset-2"
                  onClick={() => void fleetUsersQuery.refetch()}
                >
                  Retry
                </button>
              </div>
            )}
            <div className="grid max-h-40 grid-cols-1 gap-1 overflow-y-auto sm:grid-cols-2">
              {candidateParticipants.map(({ participant: candidate, unavailable }) => {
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
                      <User aria-hidden="true" className="size-3.5 shrink-0 opacity-75" />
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
              })}
            </div>
          </div>
        )}
      </header>

      {/* Non-404 refresh error banner even when cached room exists */}
      {roomQuery.isError && !isNotFound && (
        <div
          role="alert"
          className="border-destructive/30 bg-destructive/8 text-destructive flex shrink-0 items-center justify-between gap-2 border-b px-4 py-1.5 text-xs"
        >
          <span className="flex min-w-0 items-center gap-1.5">
            <AlertCircle aria-hidden="true" className="size-3.5 shrink-0" />
            <span className="truncate">Could not refresh chat: {errorText(roomQuery.error)}</span>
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

      <CallStage roomKey={callRoomKey} title={room.title} href={roomPath} />

      {/* Transcript using the exact same ChatThread / ChatMessage / ChatMessageContent components */}
      <ChatThread
        key={`${source ?? ""}:${room.id}`}
        label="Custom chat messages"
        aria-live="off"
        contentClassName="mx-auto w-full max-w-4xl"
      >
        {room.messages.length === 0 ? (
          <div className="border-border/70 bg-muted/20 my-8 rounded-xl border border-dashed p-6 text-center">
            <Users
              aria-hidden="true"
              className="text-muted-foreground mx-auto mb-2 size-6 opacity-70"
            />
            <p className="text-sm font-medium">{room.title}</p>
            <p className="text-muted-foreground mt-1 text-xs">
              {roomReplyRuleHint(room.participants)}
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
          room.messages.map((msg) => {
            if (msg.sender_id === "system") {
              return (
                <div
                  key={msg.id}
                  id={msg.id}
                  role="note"
                  className="text-muted-foreground my-2 flex items-center justify-center gap-1.5 px-4 text-center text-xs"
                >
                  <AlertCircle aria-hidden="true" className="size-3.5 shrink-0 opacity-75" />
                  <span>{msg.text}</span>
                </div>
              );
            }

            const isAgent = msg.sender_kind === "agent";
            const isOwnUser = isOwnCustomChatMessage(msg, {
              viewerId: effectiveViewerId,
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
            const replyHandle = participantMatch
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
            const isHighlighted = highlightedMessageId === msg.id;

            const actionBar = (
              <div
                className={cn(
                  "mt-1 flex items-center gap-0.5 text-[11px] opacity-0 transition-opacity group-focus-within/chat-message:opacity-100 group-hover/chat-message:opacity-100 pointer-coarse:opacity-100",
                  isOwnUser ? "justify-end" : "justify-start",
                )}
              >
                <button
                  type="button"
                  title="Copy message"
                  aria-label="Copy message"
                  className="text-muted-foreground hover:bg-accent hover:text-foreground inline-flex h-6 items-center gap-1 rounded px-1.5 transition-colors"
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
                  <span>Copy</span>
                </button>
                <button
                  type="button"
                  title="Copy link to message"
                  aria-label="Copy link to message"
                  className="text-muted-foreground hover:bg-accent hover:text-foreground inline-flex h-6 items-center gap-1 rounded px-1.5 transition-colors"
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
                  <span>Link</span>
                </button>
                {!isOwnUser && (
                  <button
                    type="button"
                    title={`Mention @${replyHandle}`}
                    aria-label={`Mention @${replyHandle}`}
                    className="text-muted-foreground hover:bg-accent hover:text-foreground inline-flex h-6 items-center gap-1 rounded px-1.5 transition-colors"
                    onClick={() => insertMentionHandle(replyHandle)}
                  >
                    <AtSign aria-hidden="true" className="size-3" />
                    <span>Tag</span>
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
                        label: `${msg.sender_label} · ${room.title}`,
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
                    className="text-muted-foreground hover:bg-accent hover:text-foreground inline-flex h-6 items-center gap-0.5 rounded px-1.5 transition-colors"
                  >
                    <span>Trace</span>
                    <ArrowUpRight aria-hidden="true" className="size-3" />
                  </Link>
                )}
              </div>
            );

            if (isOwnUser) {
              return (
                <ChatMessage
                  key={msg.id}
                  id={msg.id}
                  from="user"
                  className={cn(isHighlighted && "ring-primary/50 rounded-xl ring-2 ring-offset-2")}
                >
                  <div className="min-w-0">
                    <ChatMessageContent className="whitespace-normal">
                      <ChatMarkdown
                        source={source}
                        mentions={markdownMentions}
                        onMentionClick={insertMentionHandle}
                      >
                        {msg.text}
                      </ChatMarkdown>
                    </ChatMessageContent>
                    {actionBar}
                  </div>
                </ChatMessage>
              );
            }

            return (
              <ChatMessage
                key={msg.id}
                id={msg.id}
                from="assistant"
                className={cn(
                  "w-full",
                  isHighlighted && "ring-primary/50 rounded-xl ring-2 ring-offset-2",
                )}
              >
                <div className="min-w-0 flex-1">
                  <div className="mb-1.5 flex items-center gap-2">
                    {isAgent ? (
                      agentMeta ? (
                        <AgentAvatar
                          avatar={agentMeta.avatar}
                          source={agentMeta.source}
                          size="sm"
                        />
                      ) : (
                        <span className="bg-primary/15 text-primary flex size-6 shrink-0 items-center justify-center rounded-full">
                          <Bot aria-hidden="true" className="size-3.5" />
                        </span>
                      )
                    ) : (
                      <span className="flex size-6 shrink-0 items-center justify-center rounded-full bg-emerald-500/15 text-[10px] font-semibold text-emerald-700 dark:text-emerald-300">
                        {initialsOf(msg.sender_label)}
                      </span>
                    )}
                    <button
                      type="button"
                      className="text-xs font-semibold hover:underline"
                      title={`Click to tag @${replyHandle}`}
                      onClick={() => insertMentionHandle(replyHandle)}
                    >
                      {msg.sender_label}
                    </button>
                    {isAgent && (
                      <span className="text-muted-foreground rounded-full bg-muted px-1.5 py-0.5 font-mono text-[10px]">
                        @{msgHandle}
                      </span>
                    )}
                    {msg.at > 0 && (
                      <span className="text-muted-foreground text-[11px]">
                        {formatRelativeAge(msg.at)}
                      </span>
                    )}
                  </div>
                  <ChatMessageContent className="whitespace-normal">
                    <ChatMarkdown
                      source={effectiveAgentSource}
                      allowSnippets={isAgent}
                      mentions={markdownMentions}
                      onMentionClick={insertMentionHandle}
                      onSendMessage={isAgent ? handleSnippetSend : undefined}
                      onUpdateModelContext={isAgent ? setAppContext : undefined}
                    >
                      {msg.text}
                    </ChatMarkdown>
                  </ChatMessageContent>
                  {actionBar}
                </div>
              </ChatMessage>
            );
          })
        )}

        {runningAgents.length > 0 && (
          <ChatMessage
            key="typing-indicator"
            from="assistant"
            className="w-full"
            data-pending="true"
          >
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
          </ChatMessage>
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

        {sendError && (
          <p role="alert" className="text-destructive mb-2 text-xs">
            {sendError}
          </p>
        )}

        <ChatComposer
          key={`${source ?? ""}:${room.id}`}
          value={draft}
          onValueChange={(next) => {
            setDraft(next);
            window.requestAnimationFrame(syncCaretFromDom);
          }}
          onSend={handleComposerSend}
          disabled={Boolean(composerDisabledReason)}
          disabledReason={composerDisabledReason || "The chat is unavailable."}
          placeholder={
            roomAgents.length > 1
              ? "Write a message… use @agent or @all to trigger replies"
              : `Write a message to ${room.title}…`
          }
          sendLabel="Send message"
          renderInput={(inputProps) => (
            <RichComposerInput
              {...inputProps}
              onKeyDownIntercept={(event) => {
                if (filteredMentions.length === 0) return false;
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
          <ChatMicrophone
            key={`${source ?? ""}:${room.id}`}
            onText={appendDraftText}
            chat={{
              agent: room.title,
              context: () => renderRoomMessagesContext(room.messages),
              onCommit: (text) => {
                void handleSnippetSend(text);
              },
            }}
            disabledReason={sending ? "Sending message." : ""}
            onBusyChange={setVoiceBusy}
          />
        </ChatComposer>

        <p className="text-muted-foreground mt-1.5 px-1 text-[11px]">
          {roomReplyRuleHint(room.participants)}
        </p>
      </div>
    </main>
  );
}

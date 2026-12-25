import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useLocation, useNavigate } from "react-router-dom";

import { appApiBase, IS_PRIMARY_APP } from "./app-api";
import { answerQuestion } from "./app-chat/conversations";
import { useChatList } from "./app-chat-list";
import { chatQueryKeys } from "./app-chat-queries";
import { useChatSelection } from "./app-chat-selection";
import { sourceKey } from "./app-chat-sources";
import { useChatThread } from "./app-chat-thread";
import { conversationHref } from "./app-chat-transcript";
import { liveHub } from "./live-ws";
import {
  notificationPermission,
  playChime,
  requestNotificationPermission,
  showDesktopNotification,
} from "./notifications";
import {
  ackNotification,
  defaultNotificationSettings,
  fetchNotifications,
  isConversationStartedByMe,
  isRunTrulyFinished,
  isViewingNotificationTarget,
  markAllNotificationsRead,
  normalizeNotificationsState,
  NotificationApiError,
  notificationKey,
  remoteThreadWatchKey,
  saveNotificationSettings,
  sortNotifications,
  threadWatchKey,
  type NotificationAckAction,
  type NotificationItem,
  type NotificationSettings,
  type NotificationsState,
} from "./notifications-api";

const FALLBACK_POLL_MS = 10_000;
const CHIME_COOLDOWN_MS = 1_500;
const MAX_INDIVIDUAL_DESKTOP_ALERTS = 2;
const CHAT_SYNC_BEFORE_NOTIFY_MS = 800;

export type ThreadNotificationReason = "started_by_me" | "watched" | "muted" | "off";

export interface ThreadNotificationState {
  enabled: boolean;
  reason: ThreadNotificationReason;
}

export interface NotificationsContextValue {
  items: NotificationItem[];
  unreadCount: number;
  attentionCount: number;
  settings: NotificationSettings;
  watchedThreadsBySource: ReadonlyMap<string, ReadonlySet<string>>;
  mutedThreadsBySource: ReadonlyMap<string, ReadonlySet<string>>;
  isLoading: boolean;
  isMuted: boolean;
  mutedUntil: number | null;
  permission: NotificationPermission | "unsupported";
  inboxOpen: boolean;
  setInboxOpen: (open: boolean) => void;
  toggleInbox: () => void;
  refresh: () => Promise<void>;
  markRead: (item: NotificationItem) => Promise<void>;
  markUnread: (item: NotificationItem) => Promise<void>;
  dismiss: (item: NotificationItem) => Promise<void>;
  snooze: (item: NotificationItem, snoozeMs?: number) => Promise<void>;
  markAllRead: () => Promise<void>;
  updateSettings: (settings: NotificationSettings) => Promise<void>;
  setMutedFor: (durationMs: number | null) => Promise<void>;
  isThreadWatched: (agent: string, runId: string, source?: string) => boolean;
  isThreadMuted: (agent: string, runId: string, source?: string) => boolean;
  getThreadNotificationState: (
    agent: string,
    runId: string,
    source?: string,
    startedByMe?: boolean,
  ) => ThreadNotificationState;
  toggleThreadNotifications: (
    agent: string,
    runId: string,
    source?: string,
    startedByMe?: boolean,
  ) => Promise<void>;
  toggleWatchThread: (agent: string, runId: string, source?: string) => Promise<void>;
  answerNotification: (item: NotificationItem, replies: string[]) => Promise<void>;
  requestPermission: () => Promise<NotificationPermission | "unsupported">;
}

const NotificationsContext = createContext<NotificationsContextValue | null>(null);

function isDocumentActivelyFocused(): boolean {
  if (typeof document === "undefined") return false;
  if (document.visibilityState !== "visible") return false;
  return typeof document.hasFocus === "function" ? document.hasFocus() : true;
}

export function NotificationsProvider({ children }: { children: ReactNode }) {
  const { sources, fleetNodes, active } = useChatSelection();
  const { conversations, activeThreads } = useChatList();
  const { snapshot } = useChatThread();
  const location = useLocation();
  const navigate = useNavigate();
  const queryClient = useQueryClient();

  const [statesBySource, setStatesBySource] = useState<Record<string, NotificationsState>>({});
  // Optimistic local overrides for thread watch/mute so the bell toggles instantaneously.
  const [optimisticThread, setOptimisticThread] = useState<
    Record<string, "watched" | "muted" | "default">
  >({});
  // Client-synthesized notifications for older paired nodes that lack `/api/notifications`.
  const [fallbackItems, setFallbackItems] = useState<NotificationItem[]>([]);
  const [unsupportedSources, setUnsupportedSources] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [isLoading, setIsLoading] = useState(true);
  const [inboxOpen, setInboxOpen] = useState(false);
  const [permission, setPermission] = useState<NotificationPermission | "unsupported">(() =>
    notificationPermission(),
  );

  // Keep latest location in a ref so incoming WS frames never need to re-subscribe.
  const locationRef = useRef({ pathname: location.pathname, search: location.search });
  locationRef.current = { pathname: location.pathname, search: location.search };

  const navigateRef = useRef(navigate);
  navigateRef.current = navigate;

  // Track which notification IDs have already been seen per source so initial hydration is silent.
  const seededSourcesRef = useRef(new Set<string>());
  const seenKeysRef = useRef(new Set<string>());
  const lastChimeAtRef = useRef(0);
  const unsupportedRef = useRef(unsupportedSources);
  unsupportedRef.current = unsupportedSources;

  const markSourceUnsupported = useCallback((source: string) => {
    setUnsupportedSources((prev) => {
      if (prev.has(source)) return prev;
      const next = new Set(prev);
      next.add(source);
      return next;
    });
  }, []);

  // Active sources: always local plus unlocked selected fleet nodes and the active chat's node.
  const activeSources = useMemo<Array<string | undefined>>(() => {
    const locked = new Set(fleetNodes.filter((n) => n.locked).map((n) => n.node));
    const list: Array<string | undefined> = [undefined];
    const seen = new Set<string>();
    const addNode = (node?: string) => {
      if (node && !locked.has(node) && !seen.has(node)) {
        seen.add(node);
        list.push(node);
      }
    };
    for (const node of sources.nodes) addNode(node);
    addNode(active?.source);
    return list;
  }, [fleetNodes, sources.nodes, active?.source]);

  const activeSourcesKey = useMemo(
    () => activeSources.map((s) => sourceKey(s)).join(","),
    [activeSources],
  );

  const localState = statesBySource[sourceKey(undefined)];
  const settings = localState?.settings ?? defaultNotificationSettings();
  const settingsRef = useRef(settings);
  settingsRef.current = settings;

  const deliverItems = useCallback(
    (fresh: NotificationItem[], effectiveSettings: NotificationSettings) => {
      if (fresh.length === 0) return;

      const muted =
        typeof effectiveSettings.muted_until === "number" &&
        effectiveSettings.muted_until > Date.now();
      if (muted) return;

      const activelyFocused = isDocumentActivelyFocused();
      const { pathname, search } = locationRef.current;
      const suppressActive = effectiveSettings.suppress_active_thread;

      const deliverable = fresh.filter(
        (item) =>
          !(suppressActive && isViewingNotificationTarget(item, pathname, search, activelyFocused)),
      );
      if (deliverable.length === 0) return;

      const wantsSound = deliverable.some((item) => item.sound);
      if (wantsSound) {
        const now = Date.now();
        if (now - lastChimeAtRef.current >= CHIME_COOLDOWN_MS) {
          lastChimeAtRef.current = now;
          playChime();
        }
      }

      const desktopItems = deliverable.filter((item) => item.desktop);
      if (desktopItems.length === 0) return;

      if (desktopItems.length > MAX_INDIVIDUAL_DESKTOP_ALERTS) {
        const blockingCount = desktopItems.filter(
          (i) => i.tier === "blocking" || i.tier === "error",
        ).length;
        showDesktopNotification({
          title:
            blockingCount > 0
              ? `${desktopItems.length} ADI notifications (${blockingCount} need attention)`
              : `${desktopItems.length} new ADI notifications`,
          body: desktopItems
            .slice(0, 2)
            .map((i) => i.title)
            .join(" · "),
          tag: "adi-notif:burst",
          onClick: () => setInboxOpen(true),
        });
        return;
      }

      for (const item of desktopItems) {
        showDesktopNotification({
          title: item.source ? `${item.title} (${item.source})` : item.title,
          body: item.body || item.conversation_title || undefined,
          tag: `adi-notif:${notificationKey(item)}`,
          onClick: () => {
            navigateRef.current(item.href);
            if (!item.id.startsWith("fallback:")) {
              void ackNotification({ action: "read", id: item.id }, item.source).catch(() => {});
            } else {
              setFallbackItems((prev) =>
                prev.map((entry) =>
                  entry.id === item.id && entry.source === item.source
                    ? { ...entry, read: true }
                    : entry,
                ),
              );
            }
          },
        });
      }
    },
    [],
  );

  const syncChatDataForNotifications = useCallback(
    async (items: readonly NotificationItem[]) => {
      const seen = new Set<string>();
      const tasks: Promise<unknown>[] = [];
      let needsIndexes = false;

      for (const item of items) {
        if (item.room_id) {
          const roomKey = `room:${sourceKey(item.source)}:${item.room_id}`;
          if (!seen.has(roomKey)) {
            seen.add(roomKey);
            tasks.push(
              queryClient.invalidateQueries({
                queryKey: chatQueryKeys.customChat(item.room_id, item.source),
                refetchType: "active",
              }),
            );
          }
          const listKey = `rooms:${sourceKey(item.source)}`;
          if (!seen.has(listKey)) {
            seen.add(listKey);
            tasks.push(
              queryClient.invalidateQueries({
                queryKey: chatQueryKeys.customChats(item.source),
                refetchType: "active",
              }),
            );
          }
        }
        if (item.agent && item.run_id) {
          const threadRef = {
            agent: item.agent,
            runId: item.run_id,
            ...(item.source ? { source: item.source } : {}),
          };
          const tKey = `thread:${sourceKey(item.source)}:${item.agent}:${item.run_id}`;
          if (!seen.has(tKey)) {
            seen.add(tKey);
            tasks.push(
              queryClient.invalidateQueries({
                queryKey: chatQueryKeys.thread(threadRef),
                refetchType: "active",
              }),
            );
          }
          needsIndexes = true;
        }
      }

      if (needsIndexes) {
        tasks.push(
          queryClient.invalidateQueries({
            queryKey: chatQueryKeys.allIndexes,
            refetchType: "active",
          }),
          queryClient.invalidateQueries({
            queryKey: chatQueryKeys.allActiveThreads,
            refetchType: "active",
          }),
        );
      }

      if (tasks.length === 0) return;
      await Promise.race([
        Promise.allSettled(tasks),
        new Promise<void>((resolve) => window.setTimeout(resolve, CHAT_SYNC_BEFORE_NOTIFY_MS)),
      ]);
    },
    [queryClient],
  );

  const deliverNewAlerts = useCallback(
    (source: string | undefined, next: NotificationsState) => {
      const sKey = sourceKey(source);
      if (!seededSourcesRef.current.has(sKey)) {
        seededSourcesRef.current.add(sKey);
        for (const item of next.items) {
          seenKeysRef.current.add(notificationKey(item));
        }
        return;
      }

      const fresh: NotificationItem[] = [];
      for (const item of next.items) {
        const key = notificationKey(item);
        if (seenKeysRef.current.has(key)) continue;
        seenKeysRef.current.add(key);
        if (item.read || item.snoozed_until) continue;
        fresh.push(item);
      }

      if (fresh.length === 0) return;
      // Refresh the affected chat room / thread before chiming or showing the desktop alert so
      // messages are already rendered rather than lagging behind their notification.
      void syncChatDataForNotifications(fresh).finally(() => {
        deliverItems(fresh, next.settings);
      });
    },
    [deliverItems, syncChatDataForNotifications],
  );

  const applySourceState = useCallback(
    (source: string | undefined, next: NotificationsState) => {
      const sKey = sourceKey(source);
      deliverNewAlerts(source, next);
      setStatesBySource((prev) => ({ ...prev, [sKey]: next }));
      setIsLoading(false);
    },
    [deliverNewAlerts],
  );

  const refreshSource = useCallback(
    async (source?: string, signal?: AbortSignal) => {
      if (source && unsupportedRef.current.has(source)) return;
      try {
        const state = await fetchNotifications(source, signal);
        applySourceState(source, state);
      } catch (err) {
        if (source && err instanceof NotificationApiError && err.status === 404) {
          markSourceUnsupported(source);
        }
        setIsLoading(false);
      }
    },
    [applySourceState, markSourceUnsupported],
  );

  const refresh = useCallback(async () => {
    await Promise.all(activeSources.map((source) => refreshSource(source)));
  }, [activeSources, refreshSource]);

  // Subscribe to `/api/notifications` on every active source via `/api/ws` (or polling fallback).
  useEffect(() => {
    const cleanups: Array<() => void> = [];
    const controller = new AbortController();

    for (const source of activeSources) {
      if (source && unsupportedSources.has(source)) continue;
      if (IS_PRIMARY_APP && typeof WebSocket !== "undefined") {
        let path: string;
        try {
          path = `${appApiBase(source)}/notifications`;
        } catch {
          continue;
        }
        const unsub = liveHub.subscribe({ method: "GET", path }, (frame) => {
          if (frame.status === 200) {
            applySourceState(source, normalizeNotificationsState(frame.data, source));
          } else if (source && frame.status === 404) {
            markSourceUnsupported(source);
          }
        });
        cleanups.push(unsub);
      } else {
        void refreshSource(source, controller.signal);
        const timer = window.setInterval(() => {
          void refreshSource(source);
        }, FALLBACK_POLL_MS);
        cleanups.push(() => window.clearInterval(timer));
      }
    }

    // Prune removed sources from state map.
    const validKeys = new Set(activeSources.map((s) => sourceKey(s)));
    setStatesBySource((prev) => {
      const next: Record<string, NotificationsState> = {};
      let changed = false;
      for (const [k, v] of Object.entries(prev)) {
        if (validKeys.has(k)) next[k] = v;
        else changed = true;
      }
      return changed ? next : prev;
    });

    return () => {
      controller.abort();
      for (const fn of cleanups) fn();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    activeSourcesKey,
    unsupportedSources,
    applySourceState,
    refreshSource,
    markSourceUnsupported,
  ]);

  // Global keyboard shortcut: ⌘⇧N / Ctrl+Shift+N toggles the notifications inbox.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.shiftKey && event.code === "KeyN") {
        event.preventDefault();
        setInboxOpen((open) => !open);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  const watchedThreadsBySource = useMemo(() => {
    const map = new Map<string, Set<string>>();
    for (const [sKey, state] of Object.entries(statesBySource)) {
      map.set(sKey, new Set(state.watched_threads));
    }
    return map;
  }, [statesBySource]);

  const mutedThreadsBySource = useMemo(() => {
    const map = new Map<string, Set<string>>();
    for (const [sKey, state] of Object.entries(statesBySource)) {
      map.set(sKey, new Set(state.muted_threads));
    }
    return map;
  }, [statesBySource]);

  const isThreadWatched = useCallback(
    (agent: string, runId: string, source?: string) => {
      const optKey = `${sourceKey(source)}::${threadWatchKey(agent, runId)}`;
      if (optKey in optimisticThread) return optimisticThread[optKey] === "watched";
      const nativeSet = watchedThreadsBySource.get(sourceKey(source));
      if (nativeSet?.has(threadWatchKey(agent, runId))) return true;
      if (source) {
        const localSet = watchedThreadsBySource.get(sourceKey(undefined));
        if (localSet?.has(remoteThreadWatchKey(source, agent, runId))) return true;
      }
      return false;
    },
    [optimisticThread, watchedThreadsBySource],
  );

  const isThreadMuted = useCallback(
    (agent: string, runId: string, source?: string) => {
      const optKey = `${sourceKey(source)}::${threadWatchKey(agent, runId)}`;
      if (optKey in optimisticThread) return optimisticThread[optKey] === "muted";
      const nativeSet = mutedThreadsBySource.get(sourceKey(source));
      if (nativeSet?.has(threadWatchKey(agent, runId))) return true;
      if (source) {
        const localSet = mutedThreadsBySource.get(sourceKey(undefined));
        if (localSet?.has(remoteThreadWatchKey(source, agent, runId))) return true;
      }
      return false;
    },
    [optimisticThread, mutedThreadsBySource],
  );

  const getThreadNotificationState = useCallback(
    (
      agent: string,
      runId: string,
      source?: string,
      startedByMe = false,
    ): ThreadNotificationState => {
      if (isThreadMuted(agent, runId, source)) {
        return { enabled: false, reason: "muted" };
      }
      if (isThreadWatched(agent, runId, source)) {
        return { enabled: true, reason: "watched" };
      }
      if (startedByMe && settings.started_by_me.enabled) {
        return { enabled: true, reason: "started_by_me" };
      }
      return { enabled: false, reason: "off" };
    },
    [isThreadMuted, isThreadWatched, settings.started_by_me.enabled],
  );

  // Client-side fallback notifications for older paired nodes (404 on `/api/notifications`):
  // detects running->truly-finished (no awaits/queue/questions/waiting state) and pendingQuestion
  // transitions on watched or started-by-me chats.
  const prevFallbackRunsRef = useRef(
    new Map<
      string,
      {
        running: boolean;
        awaiting: boolean;
        hasQueued: boolean;
        pendingQuestion: boolean;
        state?: string;
      }
    >(),
  );
  useEffect(() => {
    if (unsupportedSources.size === 0) return;

    const byKey = new Map<
      string,
      {
        source: string;
        agent: string;
        runId: string;
        title: string;
        running: boolean;
        awaiting: boolean;
        hasQueued: boolean;
        pendingQuestion: boolean;
        state?: string;
        questionHeadline?: string;
        startedByMe: boolean;
      }
    >();

    for (const conv of [...conversations, ...activeThreads]) {
      if (!conv.source || !unsupportedSources.has(conv.source)) continue;
      const key = `${conv.source}::${conv.agent}:${conv.runId}`;
      byKey.set(key, {
        source: conv.source,
        agent: conv.agent,
        runId: conv.runId,
        title: conv.title,
        running: Boolean(conv.running),
        awaiting: Boolean(conv.awaiting),
        hasQueued: false,
        pendingQuestion: Boolean(conv.pendingQuestion),
        state: conv.state,
        startedByMe: isConversationStartedByMe(conv),
      });
    }

    if (active?.source && unsupportedSources.has(active.source) && snapshot) {
      const key = `${active.source}::${active.agent}:${active.runId}`;
      const existing = byKey.get(key);
      byKey.set(key, {
        source: active.source,
        agent: active.agent,
        runId: active.runId,
        title: existing?.title || active.agent,
        running: Boolean(snapshot.running),
        awaiting: (snapshot.awaits?.length ?? 0) > 0 || Boolean(existing?.awaiting),
        hasQueued: snapshot.turns.some((turn) => Boolean(turn.queued)),
        pendingQuestion: Boolean(snapshot.pending_question),
        state: snapshot.state ?? existing?.state,
        questionHeadline: snapshot.pending_question?.headline,
        startedByMe: existing?.startedByMe ?? true,
      });
    }

    const prevMap = prevFallbackRunsRef.current;
    const currentSettings = settingsRef.current;
    const generated: NotificationItem[] = [];

    for (const [key, cur] of byKey.entries()) {
      const prev = prevMap.get(key);
      prevMap.set(key, {
        running: cur.running,
        awaiting: cur.awaiting,
        hasQueued: cur.hasQueued,
        pendingQuestion: cur.pendingQuestion,
        state: cur.state,
      });
      if (!prev) continue;

      if (isThreadMuted(cur.agent, cur.runId, cur.source)) continue;
      const watched = isThreadWatched(cur.agent, cur.runId, cur.source);
      if (!watched && !cur.startedByMe) continue;
      if (!currentSettings.started_by_me.enabled && !watched) continue;

      const askedNow = !prev.pendingQuestion && cur.pendingQuestion;
      const wasActive = !isRunTrulyFinished(prev);
      const finishedNow = wasActive && isRunTrulyFinished(cur);
      if (!askedNow && !finishedNow) continue;

      const now = Date.now();
      const href = conversationHref({
        agent: cur.agent,
        runId: cur.runId,
        source: cur.source,
      });

      if (askedNow && (watched || currentSettings.started_by_me.need_answer.enabled)) {
        const rule = currentSettings.started_by_me.need_answer;
        generated.push({
          id: `fallback:ask:${cur.agent}:${cur.runId}:${now}`,
          category: "started_by_me",
          kind: "need_answer",
          tier: "blocking",
          title: `${cur.agent} needs your answer`,
          body: cur.questionHeadline || "Waiting for your answer.",
          href,
          agent: cur.agent,
          run_id: cur.runId,
          sender_label: cur.agent,
          conversation_title: cur.title,
          created_at: now,
          read: false,
          resolved: false,
          desktop: currentSettings.desktop_enabled && (watched || rule.desktop),
          sound: currentSettings.sound_enabled && (watched || rule.sound),
          source: cur.source,
        });
      } else if (finishedNow && (watched || currentSettings.started_by_me.finished.enabled)) {
        const rule = currentSettings.started_by_me.finished;
        generated.push({
          id: `fallback:finished:${cur.agent}:${cur.runId}:${now}`,
          category: "started_by_me",
          kind: "finished",
          tier: "outcome",
          title: `${cur.agent} finished`,
          body: cur.title || "The run has finished.",
          href,
          agent: cur.agent,
          run_id: cur.runId,
          sender_label: cur.agent,
          conversation_title: cur.title,
          created_at: now,
          read: false,
          resolved: true,
          desktop: currentSettings.desktop_enabled && (watched || rule.desktop),
          sound: currentSettings.sound_enabled && (watched || rule.sound),
          source: cur.source,
        });
      }
    }

    if (generated.length > 0) {
      setFallbackItems((prev) => [...generated, ...prev].slice(0, 40));
      deliverItems(generated, currentSettings);
    }
  }, [
    unsupportedSources,
    conversations,
    activeThreads,
    active,
    snapshot,
    isThreadMuted,
    isThreadWatched,
    deliverItems,
  ]);

  const mutedUntil =
    settings.muted_until && settings.muted_until > Date.now() ? settings.muted_until : null;
  const isMuted = mutedUntil !== null;

  const items = useMemo(() => {
    const merged: NotificationItem[] = [];
    for (const state of Object.values(statesBySource)) {
      merged.push(...state.items);
    }
    const now = Date.now();
    for (const item of fallbackItems) {
      if (item.snoozed_until && item.snoozed_until <= now) {
        merged.push({ ...item, snoozed_until: null });
      } else {
        merged.push(item);
      }
    }
    return sortNotifications(merged);
  }, [statesBySource, fallbackItems]);

  const unreadCount = useMemo(
    () => items.filter((item) => !item.read && !item.snoozed_until).length,
    [items],
  );

  const attentionCount = useMemo(
    () =>
      items.filter(
        (item) =>
          !item.read && !item.snoozed_until && (item.tier === "blocking" || item.tier === "error"),
      ).length,
    [items],
  );

  const applyMutationResult = useCallback(
    (source: string | undefined, next: NotificationsState) => {
      const sKey = sourceKey(source);
      for (const item of next.items) {
        seenKeysRef.current.add(notificationKey(item));
      }
      setStatesBySource((prev) => ({ ...prev, [sKey]: next }));
    },
    [],
  );

  const markRead = useCallback(
    async (item: NotificationItem) => {
      if (item.read) return;
      if (item.id.startsWith("fallback:")) {
        setFallbackItems((prev) =>
          prev.map((entry) =>
            entry.id === item.id && entry.source === item.source
              ? { ...entry, read: true, snoozed_until: null }
              : entry,
          ),
        );
        return;
      }
      const next = await ackNotification({ action: "read", id: item.id }, item.source);
      applyMutationResult(item.source, next);
    },
    [applyMutationResult],
  );

  const markUnread = useCallback(
    async (item: NotificationItem) => {
      if (item.id.startsWith("fallback:")) {
        setFallbackItems((prev) =>
          prev.map((entry) =>
            entry.id === item.id && entry.source === item.source
              ? { ...entry, read: false, snoozed_until: null }
              : entry,
          ),
        );
        return;
      }
      const next = await ackNotification({ action: "unread", id: item.id }, item.source);
      applyMutationResult(item.source, next);
    },
    [applyMutationResult],
  );

  const dismiss = useCallback(
    async (item: NotificationItem) => {
      if (item.id.startsWith("fallback:")) {
        setFallbackItems((prev) =>
          prev.filter((entry) => !(entry.id === item.id && entry.source === item.source)),
        );
        return;
      }
      const next = await ackNotification({ action: "dismiss", id: item.id }, item.source);
      applyMutationResult(item.source, next);
    },
    [applyMutationResult],
  );

  const snooze = useCallback(
    async (item: NotificationItem, snoozeMs = 15 * 60 * 1000) => {
      if (item.id.startsWith("fallback:")) {
        const until = Date.now() + snoozeMs;
        setFallbackItems((prev) =>
          prev.map((entry) =>
            entry.id === item.id && entry.source === item.source
              ? { ...entry, snoozed_until: until }
              : entry,
          ),
        );
        return;
      }
      const next = await ackNotification(
        { action: "snooze", id: item.id, snooze_ms: snoozeMs },
        item.source,
      );
      applyMutationResult(item.source, next);
    },
    [applyMutationResult],
  );

  const markAllRead = useCallback(async () => {
    setFallbackItems((prev) => prev.map((entry) => ({ ...entry, read: true })));
    await Promise.all(
      activeSources.map(async (source) => {
        if (source && unsupportedRef.current.has(source)) return;
        try {
          const next = await markAllNotificationsRead(source);
          applyMutationResult(source, next);
        } catch {
          // Ignore individual unreachable remote nodes.
        }
      }),
    );
  }, [activeSources, applyMutationResult]);

  const updateSettings = useCallback(
    async (nextSettings: NotificationSettings) => {
      await Promise.all(
        activeSources.map(async (source) => {
          if (source && unsupportedRef.current.has(source)) return;
          try {
            const saved = await saveNotificationSettings(nextSettings, source);
            applyMutationResult(source, saved);
          } catch (err) {
            if (source && err instanceof NotificationApiError && err.status === 404) {
              markSourceUnsupported(source);
              return;
            }
            if (!source) throw new Error("Could not save notification settings.");
          }
        }),
      );
    },
    [activeSources, applyMutationResult, markSourceUnsupported],
  );

  const setMutedFor = useCallback(
    async (durationMs: number | null) => {
      const nextUntil = durationMs === null ? null : Date.now() + durationMs;
      await updateSettings({ ...settings, muted_until: nextUntil });
    },
    [settings, updateSettings],
  );

  const requestPermission = useCallback(async () => {
    const result = await requestNotificationPermission();
    setPermission(result);
    return result;
  }, []);

  const sendThreadOverride = useCallback(
    async (
      agent: string,
      runId: string,
      source: string | undefined,
      action: Extract<NotificationAckAction, "watch" | "unwatch" | "mute" | "unmute">,
      optimisticMode: "watched" | "muted" | "default",
    ) => {
      const nativeKey = threadWatchKey(agent, runId);
      const optKey = `${sourceKey(source)}::${nativeKey}`;

      setOptimisticThread((prev) => ({ ...prev, [optKey]: optimisticMode }));

      if (
        (action === "watch" || action === "unmute") &&
        settingsRef.current.desktop_enabled &&
        notificationPermission() === "default"
      ) {
        void requestPermission();
      }

      const clearOptimistic = () => {
        setOptimisticThread((prev) => {
          if (!(optKey in prev)) return prev;
          const copy = { ...prev };
          delete copy[optKey];
          return copy;
        });
      };

      const saveOnLocalFallback = async (remoteSource: string) => {
        const next = await ackNotification(
          { action, thread_key: remoteThreadWatchKey(remoteSource, agent, runId) },
          undefined,
        );
        applyMutationResult(undefined, next);
      };

      try {
        if (source && unsupportedRef.current.has(source)) {
          await saveOnLocalFallback(source);
        } else {
          try {
            const next = await ackNotification({ action, thread_key: nativeKey }, source);
            applyMutationResult(source, next);
            if (source && (action === "unwatch" || action === "unmute" || action === "mute")) {
              const localWatched = watchedThreadsBySource.get(sourceKey(undefined));
              const localMuted = mutedThreadsBySource.get(sourceKey(undefined));
              const fallbackKey = remoteThreadWatchKey(source, agent, runId);
              if (localWatched?.has(fallbackKey) || localMuted?.has(fallbackKey)) {
                await saveOnLocalFallback(source).catch(() => {});
              }
            }
          } catch (err) {
            if (source && err instanceof NotificationApiError && err.status === 404) {
              markSourceUnsupported(source);
              await saveOnLocalFallback(source);
            } else {
              throw err;
            }
          }
        }
      } catch {
        // Keep UI consistent by clearing optimistic state on unexpected error.
      } finally {
        clearOptimistic();
      }
    },
    [
      applyMutationResult,
      markSourceUnsupported,
      requestPermission,
      watchedThreadsBySource,
      mutedThreadsBySource,
    ],
  );

  const toggleThreadNotifications = useCallback(
    async (agent: string, runId: string, source?: string, startedByMe = false) => {
      const current = getThreadNotificationState(agent, runId, source, startedByMe);
      const defaultOn = startedByMe && settingsRef.current.started_by_me.enabled;
      if (current.enabled) {
        if (defaultOn) {
          await sendThreadOverride(agent, runId, source, "mute", "muted");
        } else {
          await sendThreadOverride(agent, runId, source, "unwatch", "default");
        }
      } else if (current.reason === "muted" && defaultOn) {
        await sendThreadOverride(agent, runId, source, "unmute", "default");
      } else {
        await sendThreadOverride(agent, runId, source, "watch", "watched");
      }
    },
    [getThreadNotificationState, sendThreadOverride],
  );

  const toggleWatchThread = useCallback(
    async (agent: string, runId: string, source?: string) => {
      await toggleThreadNotifications(agent, runId, source, false);
    },
    [toggleThreadNotifications],
  );

  const answerNotification = useCallback(
    async (item: NotificationItem, replies: string[]) => {
      if (!item.agent || !item.run_id || !item.ask) return;
      await answerQuestion(
        { agent: item.agent, runId: item.run_id, source: item.source },
        item.ask.id,
        replies,
      );
      void queryClient.invalidateQueries({ queryKey: chatQueryKeys.all });
      await refreshSource(item.source);
    },
    [queryClient, refreshSource],
  );

  const toggleInbox = useCallback(() => {
    setInboxOpen((open) => !open);
  }, []);

  const value = useMemo<NotificationsContextValue>(
    () => ({
      items,
      unreadCount,
      attentionCount,
      settings,
      watchedThreadsBySource,
      mutedThreadsBySource,
      isLoading,
      isMuted,
      mutedUntil,
      permission,
      inboxOpen,
      setInboxOpen,
      toggleInbox,
      refresh,
      markRead,
      markUnread,
      dismiss,
      snooze,
      markAllRead,
      updateSettings,
      setMutedFor,
      isThreadWatched,
      isThreadMuted,
      getThreadNotificationState,
      toggleThreadNotifications,
      toggleWatchThread,
      answerNotification,
      requestPermission,
    }),
    [
      items,
      unreadCount,
      attentionCount,
      settings,
      watchedThreadsBySource,
      mutedThreadsBySource,
      isLoading,
      isMuted,
      mutedUntil,
      permission,
      inboxOpen,
      setInboxOpen,
      toggleInbox,
      refresh,
      markRead,
      markUnread,
      dismiss,
      snooze,
      markAllRead,
      updateSettings,
      setMutedFor,
      isThreadWatched,
      isThreadMuted,
      getThreadNotificationState,
      toggleThreadNotifications,
      toggleWatchThread,
      answerNotification,
      requestPermission,
    ],
  );

  return <NotificationsContext.Provider value={value}>{children}</NotificationsContext.Provider>;
}

export function useNotificationsOptional(): NotificationsContextValue | null {
  return useContext(NotificationsContext);
}

export function useNotifications(): NotificationsContextValue {
  const ctx = useContext(NotificationsContext);
  if (!ctx) {
    throw new Error("useNotifications must be used inside NotificationsProvider");
  }
  return ctx;
}

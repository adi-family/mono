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
import { useLocation } from "react-router-dom";

import { appApiBase, IS_PRIMARY_APP } from "./app-api";
import { agentFeatureId } from "./app-chat/fleet";
import { AppChatError } from "./app-chat/types";
import { chatQueryKeys, customChatRouteId } from "./app-chat-queries";
import { useChatSelection } from "./app-chat-selection";
import { routeNode, sourceKey } from "./app-chat-sources";
import { folderAgentItemKey, folderPinnedItemKey, folderThreadItemKey } from "./chat-folders";
import type { CustomChatSummary } from "./custom-chats";
import { liveHub } from "./live-ws";
import {
  agentUnreadFromStates,
  applyOptimisticAllRead,
  applyOptimisticConversationRead,
  applyOptimisticRoomRead,
  conversationUnreadFromStates,
  fetchChatUnread,
  markAllChatsReadRequest,
  markChatReadRequest,
  normalizeChatUnreadState,
  roomUnreadFromStates,
  totalUnreadFromStates,
  type ChatUnreadState,
  type MarkAllChatsReadScope,
  type TotalUnreadFilter,
} from "./chat-unread-model";

const FALLBACK_POLL_MS = 10_000;
const UNSUPPORTED_RETRY_MS = 60_000;

export interface ChatUnreadContextValue {
  statesBySource: Readonly<Record<string, ChatUnreadState>>;
  totalUnread: number;
  roomUnread: (roomId: string, source?: string, summaryUnread?: number) => number;
  conversationUnread: (agent: string, runId: string, source?: string) => number;
  agentUnread: (agent: string, source?: string) => number;
  markRoomRead: (
    roomId: string,
    source?: string,
    opts?: { messageId?: string; readAt?: number },
  ) => Promise<boolean>;
  markConversationRead: (
    agent: string,
    runId: string,
    source?: string,
    opts?: { seq?: number; readAt?: number },
  ) => Promise<boolean>;
  markAllRead: (scope?: MarkAllChatsReadScope) => Promise<void>;
}

const DEFAULT_CONTEXT: ChatUnreadContextValue = {
  statesBySource: {},
  totalUnread: 0,
  roomUnread: (_roomId, _source, summaryUnread) =>
    typeof summaryUnread === "number" && Number.isFinite(summaryUnread) && summaryUnread > 0
      ? Math.floor(summaryUnread)
      : 0,
  conversationUnread: () => 0,
  agentUnread: () => 0,
  markRoomRead: async () => false,
  markConversationRead: async () => false,
  markAllRead: async () => {},
};

const ChatUnreadContext = createContext<ChatUnreadContextValue>(DEFAULT_CONTEXT);

function isUnsupportedError(err: unknown): boolean {
  return (
    err instanceof AppChatError && (err.status === 404 || err.status === 405 || err.status === 501)
  );
}

export function ChatUnreadProvider({ children }: { children: ReactNode }) {
  const { sources, fleetNodes, active, filter, featuredAgents, chatFolders, hasUserConfig } =
    useChatSelection();
  const { pathname, search } = useLocation();
  const queryClient = useQueryClient();

  const [statesBySource, setStatesBySource] = useState<Record<string, ChatUnreadState>>({});
  // Timed backoff per source after 404/405/501 so nodes upgraded mid-session recover automatically.
  const unsupportedUntilRef = useRef(new Map<string, number>());
  const initializedRequestRef = useRef(new Set<string>());

  const isSourceUnsupported = useCallback((key: string, now = Date.now()) => {
    const until = unsupportedUntilRef.current.get(key);
    if (until === undefined) return false;
    if (now >= until) {
      unsupportedUntilRef.current.delete(key);
      return false;
    }
    return true;
  }, []);

  const markSourceUnsupported = useCallback((key: string, now = Date.now()) => {
    unsupportedUntilRef.current.set(key, now + UNSUPPORTED_RETRY_MS);
  }, []);

  const clearSourceUnsupported = useCallback((key: string) => {
    unsupportedUntilRef.current.delete(key);
  }, []);

  const activeCustomChatSource = useMemo(() => {
    if (!customChatRouteId(pathname)) return undefined;
    return routeNode(new URLSearchParams(search).get("node"));
  }, [pathname, search]);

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
    addNode(activeCustomChatSource);
    return list;
  }, [fleetNodes, sources.nodes, active?.source, activeCustomChatSource]);

  const activeSourcesKey = useMemo(
    () => activeSources.map((s) => sourceKey(s)).join(","),
    [activeSources],
  );

  const ingestState = useCallback(
    (source: string | undefined, next: ChatUnreadState) => {
      const key = sourceKey(source);
      clearSourceUnsupported(key);
      setStatesBySource((prev) => ({ ...prev, [key]: next }));

      // Seed the agent-conversation unread baseline once per server so historical sessions do not
      // flood the sidebar on first upgrade, while preserving any unread custom-chat messages.
      if (!next.initialized && !initializedRequestRef.current.has(key)) {
        initializedRequestRef.current.add(key);
        void markAllChatsReadRequest("init_conversations", source)
          .then((seeded) => {
            setStatesBySource((prev) => ({ ...prev, [key]: seeded }));
          })
          .catch(() => {
            initializedRequestRef.current.delete(key);
          });
      }
    },
    [clearSourceUnsupported],
  );

  // Drop state for sources that are no longer selected/unlocked.
  useEffect(() => {
    const activeKeys = new Set(activeSources.map((s) => sourceKey(s)));
    setStatesBySource((prev) => {
      let changed = false;
      const next: Record<string, ChatUnreadState> = {};
      for (const [key, value] of Object.entries(prev)) {
        if (activeKeys.has(key)) next[key] = value;
        else changed = true;
      }
      return changed ? next : prev;
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeSourcesKey]);

  // Live WS subscriptions (when available) plus initial fetch + fallback polling.
  useEffect(() => {
    const controller = new AbortController();
    const unsubs: Array<() => void> = [];
    const polledSources = new Map<string, string | undefined>();
    let timer: number | null = null;

    const ensurePollTimer = () => {
      if (timer !== null || controller.signal.aborted) return;
      timer = window.setInterval(() => {
        for (const source of polledSources.values()) {
          void pollOne(source);
        }
      }, FALLBACK_POLL_MS);
    };

    const scheduleFallbackPoll = (source: string | undefined) => {
      polledSources.set(sourceKey(source), source);
      ensurePollTimer();
    };

    const pollOne = async (source: string | undefined) => {
      const key = sourceKey(source);
      if (isSourceUnsupported(key)) return;
      try {
        const state = await fetchChatUnread(source, controller.signal);
        if (!controller.signal.aborted) ingestState(source, state);
      } catch (err) {
        if (controller.signal.aborted) return;
        if (isUnsupportedError(err)) {
          markSourceUnsupported(key);
          scheduleFallbackPoll(source);
        }
      }
    };

    for (const source of activeSources) {
      const key = sourceKey(source);
      if (isSourceUnsupported(key)) {
        scheduleFallbackPoll(source);
        continue;
      }

      if (IS_PRIMARY_APP && typeof WebSocket !== "undefined") {
        let path: string | null = null;
        try {
          path = `${appApiBase(source)}/chats/unread`;
        } catch {
          path = null;
        }
        if (path) {
          const unsub = liveHub.subscribe({ method: "GET", path }, (frame) => {
            if (frame.status === 200) {
              polledSources.delete(key);
              ingestState(source, normalizeChatUnreadState(frame.data));
            } else if (frame.status === 400) {
              // Local WS does not watch /chats/unread (e.g. older local adi-app proxying to a
              // newer remote node); fall back to HTTP polling for this source.
              scheduleFallbackPoll(source);
            } else if (frame.status === 404 || frame.status === 405 || frame.status === 501) {
              markSourceUnsupported(key);
              scheduleFallbackPoll(source);
            }
          });
          unsubs.push(unsub);
        } else {
          scheduleFallbackPoll(source);
        }
      } else {
        scheduleFallbackPoll(source);
      }

      void pollOne(source);
    }

    return () => {
      controller.abort();
      for (const unsub of unsubs) unsub();
      if (timer !== null) window.clearInterval(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeSourcesKey, ingestState, isSourceUnsupported, markSourceUnsupported]);

  const patchCustomChatSummaryUnread = useCallback(
    (source: string | undefined, roomId?: string) => {
      queryClient.setQueryData<CustomChatSummary[] | undefined>(
        chatQueryKeys.customChats(source),
        (current) =>
          current?.map((room) =>
            !roomId || room.id === roomId
              ? room.unread_count
                ? { ...room, unread_count: 0 }
                : room
              : room,
          ),
      );
    },
    [queryClient],
  );

  const cachedRoomSummaryUnread = useCallback(
    (source: string | undefined, roomId?: string): number => {
      const rooms = queryClient.getQueryData<CustomChatSummary[]>(
        chatQueryKeys.customChats(source),
      );
      if (!rooms) return 0;
      if (roomId) {
        return rooms.find((room) => room.id === roomId)?.unread_count ?? 0;
      }
      return rooms.reduce((sum, room) => sum + (room.unread_count ?? 0), 0);
    },
    [queryClient],
  );

  const markRoomRead = useCallback(
    async (roomId: string, source?: string, opts?: { messageId?: string; readAt?: number }) => {
      const trimmed = roomId.trim();
      if (!trimmed) return false;
      const key = sourceKey(source);
      const summaryUnread = cachedRoomSummaryUnread(source, trimmed);
      // If the room summary already reports unread_count > 0, the node supports chat reads even if
      // an earlier probe returned 404 before it upgraded.
      if (isSourceUnsupported(key) && summaryUnread <= 0) return false;

      setStatesBySource((prev) => {
        const updated = applyOptimisticRoomRead(prev[key], trimmed);
        return updated && updated !== prev[key] ? { ...prev, [key]: updated } : prev;
      });
      patchCustomChatSummaryUnread(source, trimmed);

      try {
        const next = await markChatReadRequest(
          {
            room_id: trimmed,
            ...(opts?.messageId ? { message_id: opts.messageId } : {}),
            ...(opts?.readAt ? { read_at: opts.readAt } : {}),
          },
          source,
        );
        ingestState(source, next);
        return true;
      } catch (err) {
        if (isUnsupportedError(err)) {
          markSourceUnsupported(key);
        }
        return false;
      }
    },
    [
      cachedRoomSummaryUnread,
      ingestState,
      isSourceUnsupported,
      markSourceUnsupported,
      patchCustomChatSummaryUnread,
    ],
  );

  const markConversationRead = useCallback(
    async (
      agent: string,
      runId: string,
      source?: string,
      opts?: { seq?: number; readAt?: number },
    ) => {
      const trimmedAgent = agent.trim();
      const trimmedRun = runId.trim();
      if (!trimmedAgent || !trimmedRun) return false;
      const key = sourceKey(source);
      if (isSourceUnsupported(key)) return false;

      setStatesBySource((prev) => {
        const updated = applyOptimisticConversationRead(prev[key], trimmedAgent, trimmedRun);
        return updated && updated !== prev[key] ? { ...prev, [key]: updated } : prev;
      });

      try {
        const next = await markChatReadRequest(
          {
            agent: trimmedAgent,
            run_id: trimmedRun,
            ...(typeof opts?.seq === "number" ? { seq: opts.seq } : {}),
            ...(opts?.readAt ? { read_at: opts.readAt } : {}),
          },
          source,
        );
        ingestState(source, next);
        return true;
      } catch (err) {
        if (isUnsupportedError(err)) {
          markSourceUnsupported(key);
        }
        return false;
      }
    },
    [ingestState, isSourceUnsupported, markSourceUnsupported],
  );

  const markAllRead = useCallback(
    async (scope: MarkAllChatsReadScope = "all") => {
      setStatesBySource((prev) => {
        const next: Record<string, ChatUnreadState> = {};
        for (const [key, state] of Object.entries(prev)) {
          next[key] = applyOptimisticAllRead(state, scope) ?? state;
        }
        return next;
      });
      if (scope === "all" || scope === "rooms") {
        for (const source of activeSources) {
          patchCustomChatSummaryUnread(source);
        }
      }
      await Promise.all(
        activeSources.map(async (source) => {
          const key = sourceKey(source);
          const hasSummaryUnread =
            (scope === "all" || scope === "rooms") && cachedRoomSummaryUnread(source) > 0;
          if (isSourceUnsupported(key) && !hasSummaryUnread) return;
          try {
            const next = await markAllChatsReadRequest(scope, source);
            ingestState(source, next);
          } catch (err) {
            if (isUnsupportedError(err)) {
              markSourceUnsupported(key);
            }
          }
        }),
      );
    },
    [
      activeSources,
      cachedRoomSummaryUnread,
      ingestState,
      isSourceUnsupported,
      markSourceUnsupported,
      patchCustomChatSummaryUnread,
    ],
  );

  const roomUnread = useCallback(
    (roomId: string, source?: string, summaryUnread?: number) =>
      roomUnreadFromStates(statesBySource, roomId, source, summaryUnread),
    [statesBySource],
  );

  const conversationUnread = useCallback(
    (agent: string, runId: string, source?: string) =>
      conversationUnreadFromStates(statesBySource, agent, runId, source),
    [statesBySource],
  );

  const agentUnread = useCallback(
    (agent: string, source?: string) => agentUnreadFromStates(statesBySource, agent, source),
    [statesBySource],
  );

  const totalUnreadFilter = useMemo<TotalUnreadFilter>(() => {
    const featuredSet = new Set(featuredAgents);
    const folderIncludedItems = new Set(chatFolders.flatMap((folder) => folder.include_items));
    const activeSrcKey = active ? sourceKey(active.source) : null;
    return {
      includeConversation: (srcKey, agent, runId) => {
        if (
          active !== null &&
          activeSrcKey === srcKey &&
          active.agent === agent &&
          active.runId === runId
        ) {
          return true;
        }
        if (srcKey === "" && !sources.local) return false;
        if (filter !== "starred" || !hasUserConfig) return true;
        const src = srcKey || undefined;
        if (featuredSet.has(agentFeatureId(agent, src))) return true;
        if (folderIncludedItems.has(folderAgentItemKey(agent, src))) return true;
        const ref = { agent, runId, ...(src ? { source: src } : {}) };
        return (
          folderIncludedItems.has(folderThreadItemKey(ref)) ||
          folderIncludedItems.has(folderPinnedItemKey(ref))
        );
      },
    };
  }, [active, chatFolders, featuredAgents, filter, hasUserConfig, sources.local]);

  const totalUnread = useMemo(
    () => totalUnreadFromStates(statesBySource, totalUnreadFilter),
    [statesBySource, totalUnreadFilter],
  );

  const value = useMemo<ChatUnreadContextValue>(
    () => ({
      statesBySource,
      totalUnread,
      roomUnread,
      conversationUnread,
      agentUnread,
      markRoomRead,
      markConversationRead,
      markAllRead,
    }),
    [
      statesBySource,
      totalUnread,
      roomUnread,
      conversationUnread,
      agentUnread,
      markRoomRead,
      markConversationRead,
      markAllRead,
    ],
  );

  return <ChatUnreadContext.Provider value={value}>{children}</ChatUnreadContext.Provider>;
}

export function useChatUnread(): ChatUnreadContextValue {
  return useContext(ChatUnreadContext);
}

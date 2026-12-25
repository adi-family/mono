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

import { appApiBase, IS_PRIMARY_APP } from "./app-api";
import { AppChatError } from "./app-chat/types";
import { chatQueryKeys } from "./app-chat-queries";
import { useChatSelection } from "./app-chat-selection";
import { sourceKey } from "./app-chat-sources";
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
} from "./chat-unread-model";

const FALLBACK_POLL_MS = 10_000;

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
  ) => Promise<void>;
  markConversationRead: (
    agent: string,
    runId: string,
    source?: string,
    opts?: { seq?: number; readAt?: number },
  ) => Promise<void>;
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
  markRoomRead: async () => {},
  markConversationRead: async () => {},
  markAllRead: async () => {},
};

const ChatUnreadContext = createContext<ChatUnreadContextValue>(DEFAULT_CONTEXT);

function isUnsupportedError(err: unknown): boolean {
  return (
    err instanceof AppChatError && (err.status === 404 || err.status === 405 || err.status === 501)
  );
}

export function ChatUnreadProvider({ children }: { children: ReactNode }) {
  const { sources, fleetNodes, active } = useChatSelection();
  const queryClient = useQueryClient();

  const [statesBySource, setStatesBySource] = useState<Record<string, ChatUnreadState>>({});
  const unsupportedRef = useRef(new Set<string>());
  const initializedRequestRef = useRef(new Set<string>());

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

  const ingestState = useCallback((source: string | undefined, next: ChatUnreadState) => {
    const key = sourceKey(source);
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
  }, []);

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
    const polledSources: Array<string | undefined> = [];

    const pollOne = async (source: string | undefined) => {
      const key = sourceKey(source);
      if (unsupportedRef.current.has(key)) return;
      try {
        const state = await fetchChatUnread(source, controller.signal);
        if (!controller.signal.aborted) ingestState(source, state);
      } catch (err) {
        if (controller.signal.aborted) return;
        if (isUnsupportedError(err)) {
          unsupportedRef.current.add(key);
        }
      }
    };

    for (const source of activeSources) {
      const key = sourceKey(source);
      if (unsupportedRef.current.has(key)) continue;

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
              ingestState(source, normalizeChatUnreadState(frame.data));
            } else if (frame.status === 404 || frame.status === 405 || frame.status === 501) {
              unsupportedRef.current.add(key);
            }
          });
          unsubs.push(unsub);
        } else {
          polledSources.push(source);
        }
      } else {
        polledSources.push(source);
      }

      void pollOne(source);
    }

    const timer =
      polledSources.length > 0
        ? window.setInterval(() => {
            for (const source of polledSources) void pollOne(source);
          }, FALLBACK_POLL_MS)
        : null;

    return () => {
      controller.abort();
      for (const unsub of unsubs) unsub();
      if (timer !== null) window.clearInterval(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeSourcesKey, ingestState]);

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

  const markRoomRead = useCallback(
    async (roomId: string, source?: string, opts?: { messageId?: string; readAt?: number }) => {
      const trimmed = roomId.trim();
      if (!trimmed) return;
      const key = sourceKey(source);
      if (unsupportedRef.current.has(key)) return;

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
        setStatesBySource((prev) => ({ ...prev, [key]: next }));
      } catch (err) {
        if (isUnsupportedError(err)) {
          unsupportedRef.current.add(key);
        }
      }
    },
    [patchCustomChatSummaryUnread],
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
      if (!trimmedAgent || !trimmedRun) return;
      const key = sourceKey(source);
      if (unsupportedRef.current.has(key)) return;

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
        setStatesBySource((prev) => ({ ...prev, [key]: next }));
      } catch (err) {
        if (isUnsupportedError(err)) {
          unsupportedRef.current.add(key);
        }
      }
    },
    [],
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
          if (unsupportedRef.current.has(key)) return;
          try {
            const next = await markAllChatsReadRequest(scope, source);
            setStatesBySource((prev) => ({ ...prev, [key]: next }));
          } catch (err) {
            if (isUnsupportedError(err)) {
              unsupportedRef.current.add(key);
            }
          }
        }),
      );
    },
    [activeSources, patchCustomChatSummaryUnread],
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

  const totalUnread = useMemo(() => totalUnreadFromStates(statesBySource), [statesBySource]);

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

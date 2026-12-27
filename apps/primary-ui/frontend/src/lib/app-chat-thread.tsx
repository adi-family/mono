import {
  createContext,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { partialMatchKey, useQuery, useQueryClient } from "@tanstack/react-query";

import { ConversationDocument, LegacyConversationDocument } from "../graphql/generated/graphql";
import {
  answerQuestion,
  cancelAwait,
  cancelQueuedMessage,
  foldViewGql,
  getConversation,
  peekFromGraphql,
  reactToConversationMessage,
  rewindConversation,
  savedConversation,
  snapshotPageSize,
  stopConversation,
  toggleTurnReactionOptimistically,
  type AgentPeek,
  type AgentTurn,
} from "./app-chat";
import { useReadReport } from "./app-chat/reports";
import { useLiveGraphql } from "./live-ws";
import { errorText, useScopedErrors } from "./app-chat-errors";
import { patchAnswers } from "./app-chat-model";
import {
  busyThreadPollMs,
  chatQueryKeys,
  idleThreadPollMs,
  invalidateAfterAction,
  invalidSourceMessage,
} from "./app-chat-queries";
import { useChatSelection } from "./app-chat-selection";
import { hasSource } from "./app-chat-sources";

function useThreadState() {
  const {
    enabled,
    invalidSource,
    sources,
    activeSource,
    agent,
    runId,
    active,
    selectionKey,
    rememberRunAgent,
  } = useChatSelection();
  const client = useQueryClient();
  const [limits, setLimits] = useState<Record<string, number>>({});
  const [stopping, setStopping] = useState<string | null>(null);
  const [cancelling, setCancelling] = useState<readonly string[]>([]);
  const [rewinding, setRewinding] = useState<string | null>(null);
  const queueWrites = useRef<Promise<void>>(Promise.resolve());
  const actionErrors = useScopedErrors();

  const limit = limits[selectionKey] ?? snapshotPageSize;
  const ref = { agent, runId, source: activeSource };
  const snapshotKey = chatQueryKeys.snapshot(ref, limit);
  const threadKey = chatQueryKeys.thread(ref);
  const threadEnabled =
    enabled && !invalidSource && active !== null && hasSource(sources, activeSource);
  const liveVars = useMemo(
    () => (threadEnabled ? { input: { agent, runId, limit, ...foldViewGql() } } : undefined),
    [threadEnabled, agent, runId, limit],
  );
  const liveThread = useLiveGraphql({
    enabled: threadEnabled,
    source: activeSource,
    document: ConversationDocument,
    fallbackDocument: LegacyConversationDocument as unknown as typeof ConversationDocument,
    variables: liveVars,
    queryKey: snapshotKey,
    transform: peekFromGraphql,
  });
  const snapshotQuery = useQuery({
    queryKey: snapshotKey,
    queryFn: ({ signal }) => getConversation(ref, signal, { limit }),
    enabled: threadEnabled,
    retry: false,
    // A conversation opens with the page this browser last saw of it, then catches up.
    initialData: () => (active?.agent ? savedConversation(ref, { limit })?.data : undefined),
    initialDataUpdatedAt: () =>
      active?.agent ? savedConversation(ref, { limit })?.savedAt : undefined,
    placeholderData: (previous, previousQuery) =>
      previousQuery && partialMatchKey(previousQuery.queryKey, threadKey) ? previous : undefined,
    refetchInterval: (query) =>
      liveThread
        ? false
        : query.state.data?.running ||
            query.state.data?.turns.some((turn) => turn.pending || turn.queued)
          ? busyThreadPollMs
          : idleThreadPollMs,
  });
  const snapshot = active && !invalidSource ? snapshotQuery.data : undefined;

  useEffect(() => {
    if (!active || !snapshot?.name || active.agent === snapshot.name) return;
    client.setQueryData(
      chatQueryKeys.snapshot({ agent: snapshot.name, runId, source: activeSource }, limit),
      snapshot,
    );
    rememberRunAgent(runId, snapshot.name, activeSource);
  }, [active, snapshot, runId, activeSource, limit, client, rememberRunAgent]);

  // A transcript refresh that fails is logged, not shown over a transcript that is already there.
  const threadError =
    active && !invalidSource && snapshotQuery.error ? errorText(snapshotQuery.error) : null;
  useReadReport(snapshotQuery, snapshotKey, {
    area: "Chat",
    source: activeSource,
    id: selectionKey,
  });

  /** A mutation's response holds only the first page, so it must not replace a longer one. */
  function adoptResponse(response: AgentPeek) {
    if (limit <= snapshotPageSize) client.setQueryData(snapshotKey, response);
  }

  /** What Retry runs. Any of the chat's queries may be the one that failed, so it reads them all. */
  async function refresh() {
    actionErrors.clear();
    await client.invalidateQueries({ queryKey: chatQueryKeys.all });
  }

  async function refreshAfterAction() {
    actionErrors.clear();
    await invalidateAfterAction(client);
  }

  async function stopResponse() {
    if (!active || stopping === selectionKey) return;
    const key = selectionKey;
    setStopping(key);
    actionErrors.clear();
    try {
      await stopConversation(active);
      await refreshAfterAction();
    } catch (error) {
      actionErrors.report(key, errorText(error));
    } finally {
      setStopping((current) => (current === key ? null : current));
    }
  }

  async function submitAnswer(ask: string, replies: string[]) {
    if (!active) throw new Error("Open a conversation first.");
    adoptResponse(await answerQuestion(active, ask, replies));
    void refreshAfterAction();
  }

  /** Cuts the conversation back to just before `turn`. Resolves to whether it was cut. */
  async function rewindTo(turn: AgentTurn): Promise<boolean> {
    if (!active || rewinding !== null) return false;
    const [target, key, adopt] = [active, selectionKey, adoptResponse];
    setRewinding(key);
    actionErrors.dismiss(key);
    try {
      adopt(await rewindConversation(target, turn.seq));
      // Longer pages of this thread still hold the dropped turns.
      void client.invalidateQueries({ queryKey: chatQueryKeys.thread(target) });
      return true;
    } catch (error) {
      actionErrors.report(key, errorText(error));
      return false;
    } finally {
      setRewinding(null);
    }
  }

  const queuedToken = (turn: AgentTurn) => `${selectionKey}:queued:${turn.seq}`;
  const awaitToken = (id: string) => `${selectionKey}:await:${id}`;
  const settleCancel = (token: string) =>
    setCancelling((current) => current.filter((item) => item !== token));

  /** `position` is the message's place among the snapshot's queued turns. */
  function cancelQueued(turn: AgentTurn, position: number) {
    const token = queuedToken(turn);
    if (!active || cancelling.includes(token)) return;
    const [target, key, adopt] = [active, selectionKey, adoptResponse];
    setCancelling((current) => [...current, token]);
    actionErrors.dismiss(key);
    // One at a time: each cancellation moves the positions the next one is addressed by.
    queueWrites.current = queueWrites.current.then(async () => {
      try {
        adopt(await cancelQueuedMessage(target, turn, position));
        void client.invalidateQueries({ queryKey: chatQueryKeys.thread(target) });
      } catch (error) {
        actionErrors.report(key, errorText(error));
      } finally {
        settleCancel(token);
      }
    });
  }

  async function cancelWaiting(id: string) {
    const token = awaitToken(id);
    if (!active || cancelling.includes(token)) return;
    const [target, key, cacheKey] = [active, selectionKey, snapshotKey];
    setCancelling((current) => [...current, token]);
    actionErrors.dismiss(key);
    try {
      const awaits = await cancelAwait(target, id);
      patchAnswers<AgentPeek>(client, cacheKey, (current) => ({ ...current, awaits }));
    } catch (error) {
      // An await that fired or was dropped elsewhere is refused; say that rather than relay the refusal.
      const fresh = await getConversation(target).catch(() => undefined);
      actionErrors.report(
        key,
        fresh && !fresh.awaits.some((item) => item.id === id)
          ? "That task is no longer waiting: it finished or was already cancelled."
          : errorText(error),
      );
    } finally {
      settleCancel(token);
      // Not `refreshAfterAction`, which would clear the message reported just above.
      void invalidateAfterAction(client);
    }
  }

  async function reactToMessage(turn: AgentTurn, emoji: string) {
    const trimmed = emoji.trim();
    if (!active || !trimmed) return;
    const [target, key, cacheKey, adopt] = [active, selectionKey, snapshotKey, adoptResponse];
    const previous = client.getQueryData<AgentPeek>(cacheKey);
    if (previous) {
      client.setQueryData<AgentPeek>(
        cacheKey,
        toggleTurnReactionOptimistically(previous, turn.seq, trimmed),
      );
    }
    actionErrors.dismiss(key);
    try {
      adopt(await reactToConversationMessage(target, turn.seq, trimmed));
      void client.invalidateQueries({ queryKey: chatQueryKeys.thread(target) });
    } catch (error) {
      if (previous) client.setQueryData(cacheKey, previous);
      actionErrors.report(key, errorText(error));
    }
  }

  function conversationError() {
    if (invalidSource) return invalidSourceMessage;
    return threadError;
  }

  return {
    snapshot,
    adoptResponse,
    refresh,
    refreshAfterAction,
    stopResponse,
    submitAnswer,
    cancelQueued,
    cancelWaiting,
    rewindTo,
    reactToMessage,
    isRewinding: rewinding === selectionKey,
    isCancellingQueued: (turn: AgentTurn) => cancelling.includes(queuedToken(turn)),
    cancellingWaits: (snapshot?.awaits ?? []).flatMap((item) =>
      cancelling.includes(awaitToken(item.id)) ? [item.id] : [],
    ),
    isLoadingConversation: active !== null && !invalidSource && snapshotQuery.isPending,
    conversationError: conversationError(),
    actionError: actionErrors.message(selectionKey),
    isStopping: stopping === selectionKey,
    loadEarlier: () =>
      setLimits((current) => ({ ...current, [selectionKey]: limit + snapshotPageSize })),
    isLoadingEarlier: snapshotQuery.isFetching && snapshotQuery.isPlaceholderData,
  };
}

const ChatThreadContext = createContext<ReturnType<typeof useThreadState> | null>(null);

export function ChatThreadProvider({ children }: { children: ReactNode }) {
  return (
    <ChatThreadContext.Provider value={useThreadState()}>{children}</ChatThreadContext.Provider>
  );
}

/** The open conversation's transcript and the actions that act on it. */
export function useChatThread() {
  const value = useContext(ChatThreadContext);
  if (!value) throw new Error("useChatThread must be inside AppChatProvider.");
  return value;
}

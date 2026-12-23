import {
  createContext,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { useQueries, useQueryClient } from "@tanstack/react-query";

import { ActiveThreadsDocument, ConversationsDocument } from "../graphql/generated/graphql";
import {
  activeThreadsFromGraphql,
  activeThreadsStore,
  activeThreadsViewId,
  conversationIndexFromGraphql,
  getActiveThreads,
  getConversationIndex,
  hideConversation,
  renameConversation,
  savedConversationIndex,
  starConversation,
  type Agent,
  type AgentConversationsPage,
  type Conversation,
  type ConversationIndex,
  type ConversationIndexOptions,
  type ConversationRef,
} from "./app-chat";
import { ACTIVE_THREAD_RECENT_MS, matchesConversationFilter } from "./app-chat-sidebar";
import { useLiveGraphqlMany } from "./live-ws";
import { persistedEndpointOptions, useStableList } from "./local-model-store";
import { errorText } from "./app-chat-errors";
import {
  buildSourceRows,
  clearOverlayField,
  indexRows,
  patchIndex,
  previewText,
  rememberRows,
  type ChatOverlay,
  type ChatOverlays,
} from "./app-chat-model";
import {
  agentLoadMoreSize,
  agentPageSize,
  chatQueryKeys,
  indexPageSize,
  indexPollMs,
  projectPageSize,
  queryOutcomes,
} from "./app-chat-queries";
import { useChatSelection } from "./app-chat-selection";
import { conversationKey, sameConversation, sourceKey } from "./app-chat-sources";
import { useChatThread } from "./app-chat-thread";
import { reportEvent } from "./event-log";

export interface HiddenChatUndo {
  id: number;
  ref: ConversationRef;
  title: string;
  wasActive: boolean;
}

interface ChatEdit<F extends keyof ChatOverlay> {
  ref: ConversationRef;
  field: F;
  value: NonNullable<ChatOverlay[F]>;
  write: () => Promise<void>;
  failure: string;
  onAccepted?: () => void;
}

function featuredAgentsForSource(featured: readonly string[], source?: string): string[] {
  if (source === undefined) {
    return featured.filter((entry) => !entry.includes(":"));
  }
  const prefix = `${source}:`;
  return featured
    .filter((entry) => entry.startsWith(prefix))
    .map((entry) => entry.slice(prefix.length));
}

function useListState() {
  const {
    enabled,
    sourceList,
    filter,
    includeHidden,
    group,
    active,
    featuredAgents,
    agentsBySource,
    agentResults,
    activeAgentsPending,
    isCurrentSelection,
    openConversation,
    rememberRunAgent,
    newConversationOn,
  } = useChatSelection();
  const { snapshot } = useChatThread();
  const client = useQueryClient();
  const [indexLimits, setIndexLimits] = useState<Record<string, number>>({});
  const [projectMore, setProjectMore] = useState<Record<string, Record<string, number>>>({});
  const [agentMore, setAgentMore] = useState<Record<string, Record<string, number>>>({});
  const [overlays, setOverlays] = useState<ChatOverlays>({});
  const [mutationError, setMutationError] = useState<string | null>(null);
  const [hiddenUndoStack, setHiddenUndoStack] = useState<HiddenChatUndo[]>([]);
  const [undoingHide, setUndoingHide] = useState(false);
  const [remembered, setRemembered] = useState<ReadonlyMap<string, Conversation>>(() => new Map());
  const pendingEdits = useRef(new Set<string>());
  const nextUndoId = useRef(0);

  // Agent starring is client-side (including personal overrides), so don't let the server drop
  // chats belonging to locally starred agents.
  const serverFilter = filter === "starred" ? "all" : filter;

  const sourceSpecs = sourceList.map((source) => {
    const key = sourceKey(source);
    const limit = indexLimits[key] ?? indexPageSize;
    const groupMoreForSource =
      group === "project" ? projectMore[key] : group === "agent" ? agentMore[key] : undefined;
    const agentsForSource = featuredAgentsForSource(featuredAgents, source);
    const extraPerGroup = Object.values(groupMoreForSource ?? {}).reduce(
      (max, n) => (Number.isSafeInteger(n) && n > max ? n : max),
      0,
    );
    const chatLimit =
      group === "project"
        ? projectPageSize + extraPerGroup
        : group === "agent"
          ? agentPageSize + extraPerGroup
          : limit;
    const indexKey = chatQueryKeys.index(
      source,
      serverFilter,
      includeHidden,
      group,
      limit,
      groupMoreForSource ?? {},
    );
    const indexVars = {
      ...(agentsForSource.length > 0 ? { agents: agentsForSource } : {}),
      ...(includeHidden ? {} : { hidden: false }),
      ...(serverFilter !== "all" ? { filter: serverFilter } : {}),
      chatLimit,
    };
    const indexOptions: ConversationIndexOptions = {
      ...(agentsForSource.length > 0 ? { agents: agentsForSource } : {}),
      filter: serverFilter,
      limit,
      ...(includeHidden ? { hidden: "include" as const } : {}),
      ...(group === "project"
        ? { group: "project" as const, groupLimit: projectPageSize, groupMore: projectMore[key] }
        : group === "agent"
          ? { group: "agent" as const, groupLimit: agentPageSize, groupMore: agentMore[key] }
          : {}),
    };
    const activeSavedOptions = {
      filter: serverFilter,
      ...(includeHidden ? { hidden: "include" as const } : {}),
    };
    const activeThreadsKey = chatQueryKeys.activeThreads(source, serverFilter, includeHidden);
    const activeThreadsVars = {
      recentMs: ACTIVE_THREAD_RECENT_MS,
      ...(includeHidden ? {} : { hidden: false }),
      ...(serverFilter !== "all" ? { filter: serverFilter } : {}),
    };
    const activeThreadsView = activeThreadsViewId(source, activeSavedOptions);
    return {
      source,
      indexKey,
      indexVars,
      indexOptions,
      activeSavedOptions,
      activeThreadsKey,
      activeThreadsVars,
      activeThreadsView,
    };
  });

  const liveIndexes = useLiveGraphqlMany(
    ConversationsDocument,
    sourceSpecs.map((spec) => ({
      enabled,
      source: spec.source,
      variables: spec.indexVars,
      queryKey: spec.indexKey,
      transform: (data) => conversationIndexFromGraphql(data, spec.source, includeHidden, group),
    })),
  );

  const liveActiveThreads = useLiveGraphqlMany(
    ActiveThreadsDocument,
    sourceSpecs.map((spec) => ({
      enabled: enabled && group === "agent",
      source: spec.source,
      variables: spec.activeThreadsVars,
      queryKey: spec.activeThreadsKey,
      transform: (data) =>
        activeThreadsStore.replace(
          spec.activeThreadsView,
          activeThreadsFromGraphql(data, spec.source),
        ),
    })),
  );

  const activeThreadsResults = useQueries({
    queries: sourceSpecs.map((spec, position) =>
      persistedEndpointOptions({
        queryKey: spec.activeThreadsKey,
        viewId: spec.activeThreadsView,
        store: activeThreadsStore,
        fetchFn: ({ signal }) =>
          getActiveThreads(signal, spec.source, {
            recentMs: ACTIVE_THREAD_RECENT_MS,
            ...spec.activeSavedOptions,
          }),
        enabled: enabled && group === "agent",
        refetchInterval: liveActiveThreads[position] ? false : indexPollMs,
        retry: false,
      }),
    ),
    combine: queryOutcomes<Conversation[]>,
  });

  const indexResults = useQueries({
    queries: sourceSpecs.map((spec, position) => ({
      queryKey: spec.indexKey,
      queryFn: ({ signal }: { signal: AbortSignal }) =>
        getConversationIndex(signal, spec.source, spec.indexOptions),
      enabled,
      refetchInterval: liveIndexes[position] ? false : indexPollMs,
      retry: false,
      // The list opens with the rows this browser last saw for this machine and view.
      initialData: () => savedConversationIndex(spec.source, spec.indexOptions)?.data,
      initialDataUpdatedAt: () => savedConversationIndex(spec.source, spec.indexOptions)?.savedAt,
    })),
    combine: queryOutcomes<ConversationIndex>,
  });

  useEffect(() => {
    const rows = [
      ...indexResults.flatMap((result) => indexRows(result.data)),
      ...activeThreadsResults.flatMap((result) => result.data ?? []),
    ];
    setRemembered((current) => rememberRows(current, rows));
    if (active && !active.agent) {
      const matched = rows.find(
        (row) => row.runId === active.runId && row.source === active.source && row.agent,
      );
      if (matched) rememberRunAgent(matched.runId, matched.agent, matched.source);
    }
    // Merge live agent metadata from Conversations' nested `agentInfo` into the full agent catalog
    // without clobbering unstarred agents (since `Conversations` may filter to `featuredAgents`).
    sourceList.forEach((source, position) => {
      const agentsInfo = indexResults[position]?.data?.agentsInfo;
      if (!agentsInfo || agentsInfo.length === 0) return;
      client.setQueryData<Agent[]>(chatQueryKeys.agents(source), (existing) => {
        if (!existing || existing.length === 0) return agentsInfo;
        const incomingByName = new Map(agentsInfo.map((a) => [a.name, a]));
        const merged = existing.map((a) => incomingByName.get(a.name) ?? a);
        const existingNames = new Set(existing.map((a) => a.name));
        for (const a of agentsInfo) {
          if (!existingNames.has(a.name)) merged.push(a);
        }
        return merged;
      });
    });
  }, [indexResults, activeThreadsResults, sourceList, client, active, rememberRunAgent]);

  const sourceStates = sourceList.map((source, position) => {
    const result = indexResults[position];
    const error = result.error ?? agentResults[position]?.error;
    return {
      ...buildSourceRows({
        source,
        index: result.data,
        agents: agentsBySource[position] ?? [],
        overlays,
        filter,
        includeHidden,
        group,
        active,
        snapshot,
        remembered,
      }),
      isLoading: result.isPending,
      /** Still the rows saved on an earlier visit; this machine has not answered on this one. */
      saved: result.data?.saved === true,
      error: error ? errorText(error) : null,
    };
  });
  const conversations = sourceStates
    .flatMap((state) => state.conversations)
    .sort((a, b) => b.lastActivity - a.lastActivity);

  // Extract only the status flags from `snapshot` so streaming tokens / turns don't invalidate
  // `activeThreads` when the active thread's status hasn't changed.
  const snapshotRunning = snapshot?.running;
  const snapshotPendingQuestion = snapshot ? Boolean(snapshot.pending_question) : undefined;
  const snapshotAwaiting = snapshot ? snapshot.awaits.length > 0 : undefined;
  const hasSnapshot = snapshot !== undefined;

  const rawActiveThreads = useMemo(
    () =>
      sourceList
        .flatMap((_, position) => {
          const result = activeThreadsResults[position];
          // Fall back to the source's loaded conversations if an older remote node does not support activeThreads.
          if (!result?.data) {
            return result?.error ? sourceStates[position].conversations : [];
          }
          const agents = agentsBySource[position] ?? [];
          return result.data
            .map((row): Conversation => {
              const owner = agents.find((agent) => agent.name === row.agent);
              const isLiveActive = hasSnapshot && sameConversation(row, active);
              return {
                ...row,
                ...(isLiveActive
                  ? {
                      running: snapshotRunning ?? row.running,
                      pendingQuestion: snapshotPendingQuestion ?? row.pendingQuestion,
                      awaiting: snapshotAwaiting ?? row.awaiting,
                    }
                  : {}),
                ...overlays[conversationKey(row)],
                ...(owner
                  ? {
                      agentStarred: owner.starred,
                      agentDisplayName: owner.displayName,
                      project: row.project ?? owner.project,
                    }
                  : {}),
              };
            })
            .filter((row) => {
              const putAway =
                !includeHidden &&
                !row.pendingQuestion &&
                overlays[conversationKey(row)]?.hidden === true;
              return !putAway && matchesConversationFilter(row, filter, active);
            });
        })
        .sort((a, b) => b.lastActivity - a.lastActivity),
    [
      sourceList,
      activeThreadsResults,
      sourceStates,
      agentsBySource,
      hasSnapshot,
      snapshotRunning,
      snapshotPendingQuestion,
      snapshotAwaiting,
      overlays,
      includeHidden,
      filter,
      active,
    ],
  );
  const activeThreads = useStableList(rawActiveThreads, conversationKey);

  // A machine's polls fail in the background, so a failure goes to the event log rather than
  // the page: once when it starts, and a note when the machine answers again. The signature is
  // a string so that steady failure across polls reports nothing new.
  const errorSignature = JSON.stringify(
    sourceStates.map((state) => [sourceKey(state.source), state.error]),
  );
  const previousErrors = useRef<ReadonlyMap<string, string | null>>(new Map());
  useEffect(() => {
    const entries = JSON.parse(errorSignature) as [string, string | null][];
    for (const [key, error] of entries) {
      const before = previousErrors.current.get(key) ?? null;
      if (error && error !== before)
        reportEvent({ level: "error", area: "Chats", source: key || undefined, message: error });
      else if (!error && before)
        reportEvent({
          level: "info",
          area: "Chats",
          source: key || undefined,
          message: "Responding again.",
        });
    }
    previousErrors.current = new Map(entries);
  }, [errorSignature]);

  function loadMore(source?: string, groupKey?: string) {
    const key = sourceKey(source);
    if (groupKey === undefined) {
      setIndexLimits((current) => ({
        ...current,
        [key]: (current[key] ?? indexPageSize) + indexPageSize,
      }));
      return;
    }
    if (group === "agent") {
      setAgentMore((current) => ({
        ...current,
        [key]: { ...current[key], [groupKey]: (current[key]?.[groupKey] ?? 0) + agentLoadMoreSize },
      }));
      return;
    }
    setProjectMore((current) => ({
      ...current,
      [key]: { ...current[key], [groupKey]: (current[key]?.[groupKey] ?? 0) + projectPageSize },
    }));
  }

  // Keep each field overlaid through the write and subsequent reads. Polling cannot
  // flash stale values, and rolling back one field preserves other pending edits.
  async function editChat<F extends keyof ChatOverlay>({
    ref,
    field,
    value,
    write,
    failure,
    onAccepted,
  }: ChatEdit<F>): Promise<boolean> {
    const key = conversationKey(ref);
    const editKey = `${key}:${field}`;
    if (pendingEdits.current.has(editKey)) return false;
    pendingEdits.current.add(editKey);
    const overlay = { [field]: value } as ChatOverlay;
    setMutationError(null);
    setOverlays((current) => ({ ...current, [key]: { ...current[key], ...overlay } }));
    try {
      await write();
      // A chat hidden while hidden chats are listed keeps its row, so it stays open too.
      if (overlay.hidden && !includeHidden && isCurrentSelection(key))
        newConversationOn(ref.source, ref.agent);
      onAccepted?.();
      // Update inactive filter/group caches too. A failed follow-up read must not
      // roll back a write the server has already accepted.
      client.setQueriesData<ConversationIndex>(
        { queryKey: chatQueryKeys.allIndexes },
        (index) => index && patchIndex(index, key, overlay),
      );
      client.setQueriesData<AgentConversationsPage>(
        { queryKey: chatQueryKeys.allAgentThreads },
        (page) =>
          page && {
            ...page,
            conversations: page.conversations
              .map((row) => (conversationKey(row) === key ? { ...row, ...overlay } : row))
              .filter((row) => includeHidden || !row.hidden || row.pendingQuestion),
          },
      );
      activeThreadsStore.patchAllViews(key, (row) => {
        const next = { ...row, ...overlay };
        return includeHidden || !next.hidden || next.pendingQuestion ? next : null;
      });
      client.setQueriesData<Conversation[]>({ queryKey: chatQueryKeys.allActiveThreads }, (rows) =>
        rows
          ?.map((row) => (conversationKey(row) === key ? { ...row, ...overlay } : row))
          .filter((row) => includeHidden || !row.hidden || row.pendingQuestion),
      );
      const refPosition = sourceList.indexOf(ref.source);
      const invalidations: Promise<void>[] = [
        client.invalidateQueries({ queryKey: chatQueryKeys.allAgentThreads }),
      ];
      if (refPosition === -1 || !liveIndexes[refPosition]) {
        invalidations.push(client.invalidateQueries({ queryKey: chatQueryKeys.allIndexes }));
      }
      if (refPosition === -1 || !liveActiveThreads[refPosition]) {
        invalidations.push(client.invalidateQueries({ queryKey: chatQueryKeys.allActiveThreads }));
      }
      if (invalidations.length > 0) {
        await Promise.all(invalidations);
      }
      return true;
    } catch (error) {
      setMutationError(`${failure} ${errorText(error)}`);
      reportEvent({
        level: "error",
        area: "Chats",
        source: ref.source,
        message: `${failure} ${errorText(error)}`,
      });
      return false;
    } finally {
      setOverlays((current) => clearOverlayField(current, key, field));
      pendingEdits.current.delete(editKey);
    }
  }

  async function renameChat(ref: ConversationRef, title: string) {
    const existing = remembered.get(conversationKey(ref));
    const defaultTitle =
      existing?.agentTitle?.trim() || previewText(existing?.message) || "Untitled chat";
    await editChat({
      ref,
      field: "title",
      value: title.trim() || defaultTitle,
      write: () => renameConversation(ref, title),
      failure: "Could not rename this chat.",
    });
  }

  /** Hides a chat, or with `hidden` false brings a hidden one back. */
  async function hideChat(ref: ConversationRef, hidden = true) {
    const key = conversationKey(ref);
    const title =
      conversations.find((item) => conversationKey(item) === key)?.title ??
      activeThreads.find((item) => conversationKey(item) === key)?.title ??
      remembered.get(key)?.title ??
      "Untitled chat";
    const wasActive = hidden && !includeHidden && isCurrentSelection(key);
    await editChat({
      ref,
      field: "hidden",
      value: hidden,
      write: () => hideConversation(ref, hidden),
      failure: hidden ? "Could not hide this chat." : "Could not unhide this chat.",
      onAccepted: () => {
        if (hidden) {
          const entry: HiddenChatUndo = {
            id: ++nextUndoId.current,
            ref: { agent: ref.agent, runId: ref.runId, source: ref.source },
            title,
            wasActive,
          };
          setHiddenUndoStack((current) => [
            ...current.filter((item) => conversationKey(item.ref) !== key),
            entry,
          ]);
        } else {
          setHiddenUndoStack((current) =>
            current.filter((item) => conversationKey(item.ref) !== key),
          );
        }
      },
    });
  }

  async function undoHideChat() {
    const entry = hiddenUndoStack[hiddenUndoStack.length - 1];
    if (!entry || undoingHide) return;
    setUndoingHide(true);
    setHiddenUndoStack((current) => current.filter((item) => item.id !== entry.id));
    try {
      const ok = await editChat({
        ref: entry.ref,
        field: "hidden",
        value: false,
        write: () => hideConversation(entry.ref, false),
        failure: "Could not unhide this chat.",
      });
      if (ok && entry.wasActive) openConversation(entry.ref);
    } finally {
      setUndoingHide(false);
    }
  }

  async function starChat(ref: ConversationRef, starred: boolean) {
    await editChat({
      ref,
      field: "starred",
      value: starred,
      write: () => starConversation(ref, starred),
      failure: "Could not update the chat star.",
    });
  }

  return {
    sourceStates,
    conversations,
    activeThreads,
    loadMore,
    renameChat,
    hideChat,
    undoHideChat,
    starChat,
    isLoading: activeAgentsPending || indexResults.some((result) => result.isPending),
    /** Whether any selected machine is failing to answer; the messages themselves are in the event log. */
    indexFailing: sourceStates.some((state) => state.error),
    mutationError,
    dismissMutationError: () => setMutationError(null),
    hiddenUndo: hiddenUndoStack[hiddenUndoStack.length - 1] ?? null,
    hiddenUndoCount: hiddenUndoStack.length,
    undoingHide,
    dismissHiddenUndo: () => setHiddenUndoStack([]),
  };
}

const ChatListContext = createContext<ReturnType<typeof useListState> | null>(null);

export function ChatListProvider({ children }: { children: ReactNode }) {
  return <ChatListContext.Provider value={useListState()}>{children}</ChatListContext.Provider>;
}

/** The sidebar's rows and the edits that act on any of them. */
export function useChatList() {
  const value = useContext(ChatListContext);
  if (!value) throw new Error("useChatList must be inside AppChatProvider.");
  return value;
}

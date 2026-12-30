import {
  createContext,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { useQueries, useQueryClient, type UseQueryResult } from "@tanstack/react-query";

import { ActiveThreadsDocument, ConversationsDocument } from "../graphql/generated/graphql";
import { aclMeKey } from "./acl";
import { appApiBase } from "./app-api";
import {
  activeThreadsFromGraphql,
  activeThreadsStore,
  activeThreadsViewId,
  conversationIndexFromGraphql,
  conversationIndexFromWire,
  conversationIndexPath,
  getActiveThreads,
  getConversationIndex,
  hideConversation,
  isReadPerAgent,
  renameConversation,
  savedConversationIndex,
  starConversation,
  type AgentConversationsPage,
  type Conversation,
  type ConversationIndex,
  type ConversationIndexOptions,
  type ConversationRef,
} from "./app-chat";
import { fileReport } from "./app-chat/reports";
import {
  ACTIVE_THREAD_RECENT_MS,
  ACTIVE_THREADS_MIN_COUNT,
  ACTIVE_THREADS_PAGE_SIZE,
  matchesConversationFilter,
  mergeThreadPages,
  nextOlderThreadsCursor,
  sourceHasMoreOlderThreads,
  type ConversationFilter,
} from "./app-chat-sidebar";
import { useLiveEndpoints, useLiveGraphqlMany } from "./live-ws";
import { persistedEndpointOptions, useStableList } from "./local-model-store";
import { errorText } from "./app-chat-errors";
import {
  buildSourceRows,
  cleanTitleText,
  clearOverlayField,
  indexRows,
  mergeAgentsInfo,
  patchAnswers,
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
  queryOutcomes,
} from "./app-chat-queries";
import { useChatSelection } from "./app-chat-selection";
import { conversationKey, sameConversation, sourceKey } from "./app-chat-sources";
import { useChatThread } from "./app-chat-thread";
import { reportEvent } from "./event-log";
import { getUserProfile, savedUserProfile } from "./user-profiles";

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

/** `queryOutcomes`, and whether the view has been read since it was opened. */
const indexOutcomes = (results: UseQueryResult<ConversationIndex>[]) =>
  queryOutcomes(results).map((outcome, position) => ({
    ...outcome,
    isFetchedAfterMount: results[position].isFetchedAfterMount,
  }));

function useListState() {
  const {
    enabled,
    sourceList,
    filter,
    includeHidden,
    group,
    starredOnly,
    active,
    featuredAgents,
    agentsBySource,
    agentResults,
    activeSource,
    isCurrentSelection,
    openConversation,
    rememberRunAgent,
    newConversationOn,
  } = useChatSelection();
  const { snapshot } = useChatThread();
  const client = useQueryClient();
  const [indexLimits, setIndexLimits] = useState<Record<string, number>>({});
  const [agentMore, setAgentMore] = useState<Record<string, Record<string, number>>>({});
  const [olderActiveThreadsBySource, setOlderActiveThreadsBySource] = useState<
    Record<string, Conversation[]>
  >({});
  const [exhaustedActiveThreadSources, setExhaustedActiveThreadSources] = useState<
    Record<string, boolean>
  >({});
  const [loadingMoreActiveThreads, setLoadingMoreActiveThreads] = useState(false);
  const loadMoreActiveThreadsAbort = useRef<AbortController | null>(null);
  const [overlays, setOverlays] = useState<ChatOverlays>({});
  const [mutationError, setMutationError] = useState<string | null>(null);
  const [hiddenUndoStack, setHiddenUndoStack] = useState<HiddenChatUndo[]>([]);
  const [undoingHide, setUndoingHide] = useState(false);
  const [remembered, setRemembered] = useState<ReadonlyMap<string, Conversation>>(() => new Map());
  const pendingEdits = useRef(new Set<string>());
  /** What each list had last, by `listId`. */
  const lastIndexes = useRef(new Map<string, ConversationIndex>());
  /** Previous active threads page per source view so scope changes never flash empty. */
  const lastActiveThreads = useRef(new Map<string, Conversation[]>());
  const nextUndoId = useRef(0);

  // Agent starring is client-side (including personal overrides), so don't let the server drop
  // chats belonging to locally starred agents for the per-agent index.
  const serverFilter = filter === "starred" ? "all" : filter;
  // The Recent threads list shows chats started by the current user (pushed to SQL via `me`),
  // never automation/subagent/other-peer runs, unless a wider filter (`all`/`mine`) was chosen.
  const activeThreadsFilter: ConversationFilter = filter === "starred" ? "me" : filter;

  const sourceSpecs = sourceList.map((source) => {
    const key = sourceKey(source);
    const limit = indexLimits[key] ?? indexPageSize;
    const groupMoreForSource = agentMore[key];
    const agentsForSource = starredOnly ? featuredAgentsForSource(featuredAgents, source) : [];
    const activeThreadsAgents: string[] | undefined = undefined;
    const extraPerGroup = Object.values(groupMoreForSource ?? {}).reduce(
      (max, n) => (Number.isSafeInteger(n) && n > max ? n : max),
      0,
    );
    const chatLimit = agentPageSize + extraPerGroup;
    // One list, however far it is loaded, and also if it is read for the starred agents only: the
    // page filters the rows too.
    const listId = JSON.stringify([key, serverFilter, includeHidden, group]);
    const indexKey = chatQueryKeys.index(
      source,
      serverFilter,
      starredOnly,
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
      starredOnly,
      filter: serverFilter,
      limit,
      ...(includeHidden ? { hidden: "include" as const } : {}),
      group: "agent" as const,
      groupLimit: agentPageSize,
      groupMore: agentMore[key],
    };
    const activeSavedOptions = {
      filter: activeThreadsFilter,
      ...(includeHidden ? { hidden: "include" as const } : {}),
    };
    const activeThreadsKey = chatQueryKeys.activeThreads(
      source,
      activeThreadsFilter,
      includeHidden,
      ACTIVE_THREADS_MIN_COUNT,
      activeThreadsAgents,
    );
    const activeThreadsVars = {
      recentMs: ACTIVE_THREAD_RECENT_MS,
      minCount: ACTIVE_THREADS_MIN_COUNT,
      ...(includeHidden ? {} : { hidden: false }),
      ...(activeThreadsFilter !== "all" ? { filter: activeThreadsFilter } : {}),
    };
    const activeThreadsView = activeThreadsViewId(source, activeSavedOptions);
    return {
      source,
      listId,
      indexKey,
      indexVars,
      indexOptions,
      perAgent: isReadPerAgent(indexOptions),
      activeSavedOptions,
      activeThreadsAgents,
      activeThreadsKey,
      activeThreadsVars,
      activeThreadsView,
    };
  });

  const activeThreadsScopeKey = JSON.stringify([
    activeThreadsFilter,
    includeHidden,
    sourceSpecs.map((spec) => [sourceKey(spec.source), spec.activeThreadsAgents ?? null]),
  ]);
  const activeThreadsScopeRef = useRef(activeThreadsScopeKey);
  activeThreadsScopeRef.current = activeThreadsScopeKey;
  useEffect(() => {
    loadMoreActiveThreadsAbort.current?.abort();
    loadMoreActiveThreadsAbort.current = null;
    setOlderActiveThreadsBySource({});
    setExhaustedActiveThreadSources({});
    setLoadingMoreActiveThreads(false);
    return () => {
      loadMoreActiveThreadsAbort.current?.abort();
    };
  }, [activeThreadsScopeKey]);

  const liveAgentIndexes = useLiveGraphqlMany(
    ConversationsDocument,
    sourceSpecs.map((spec) => ({
      enabled: enabled && spec.perAgent,
      source: spec.source,
      variables: spec.indexVars,
      queryKey: spec.indexKey,
      transform: (data) => conversationIndexFromGraphql(data, spec.source, includeHidden, group),
    })),
  );
  const liveWholeIndexes = useLiveEndpoints(
    sourceSpecs.map((spec) => ({
      enabled: enabled && !spec.perAgent,
      path: `${appApiBase(spec.source)}${conversationIndexPath(spec.indexOptions)}`,
      queryKey: spec.indexKey,
      transform: (data) => conversationIndexFromWire(data, spec.source, includeHidden),
    })),
  );
  const liveIndexes = sourceSpecs.map(
    (_, position) => liveAgentIndexes[position] || liveWholeIndexes[position],
  );

  const liveActiveThreads = useLiveGraphqlMany(
    ActiveThreadsDocument,
    sourceSpecs.map((spec) => ({
      enabled,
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
            minCount: ACTIVE_THREADS_MIN_COUNT,
            ...(spec.activeThreadsAgents !== undefined ? { agents: spec.activeThreadsAgents } : {}),
            ...spec.activeSavedOptions,
          }),
        enabled,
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
    combine: indexOutcomes,
  });

  // "Load more" reads a longer page under a key of its own, and so does a change between "All
  // sessions" and "Only starred". Until that has an answer the rows stay, or their section would be
  // taken down and come back folded up. `placeholderData` could not keep them: it passes for an
  // answer, and React Query drops it when the read fails.
  const shownIndexes = sourceSpecs.map(
    ({ listId }, position) => indexResults[position].data ?? lastIndexes.current.get(listId),
  );
  useEffect(() => {
    sourceSpecs.forEach(({ listId, activeThreadsView }, position) => {
      const { data } = indexResults[position];
      if (data) lastIndexes.current.set(listId, data);
      const threadData = activeThreadsResults[position]?.data;
      if (threadData) lastActiveThreads.current.set(activeThreadsView, threadData);
    });
  });

  useEffect(() => {
    const rows = [
      ...indexResults.flatMap((result) => indexRows(result.data)),
      ...activeThreadsResults.flatMap((result) => result.data ?? []),
      ...Object.values(olderActiveThreadsBySource).flat(),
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
      mergeAgentsInfo(client, chatQueryKeys.agents(source), agentsInfo);
    });
  }, [
    indexResults,
    activeThreadsResults,
    olderActiveThreadsBySource,
    sourceList,
    client,
    active,
    rememberRunAgent,
  ]);

  const viewerProfileResults = useQueries({
    queries: sourceList.map((source) => ({
      queryKey: chatQueryKeys.userProfile(source),
      queryFn: ({ signal }: { signal: AbortSignal }) => getUserProfile(signal, source),
      enabled: enabled && source !== undefined,
      staleTime: 60_000,
      retry: false,
      initialData: () => savedUserProfile(source)?.data,
      initialDataUpdatedAt: () => savedUserProfile(source)?.savedAt,
    })),
    combine: (results) => results.map(({ data }) => data?.id),
  });

  const sourceStates = sourceList.map((source, position) => {
    const result = indexResults[position];
    const index = shownIndexes[position];
    const error = result.error ?? agentResults[position]?.error;
    const agents = agentsBySource[position] ?? [];
    const viewerMachine = viewerProfileResults[position];
    return {
      ...buildSourceRows({
        source,
        index,
        agents,
        overlays,
        filter,
        includeHidden,
        group,
        active,
        snapshot,
        remembered,
        viewerMachine,
      }),
      isLoading: result.isPending,
      /** Still the rows saved on an earlier visit; this machine has not answered on this one. */
      saved: index?.saved === true,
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
          const spec = sourceSpecs[position];
          const headRows = result?.data ?? lastActiveThreads.current.get(spec.activeThreadsView);
          // Fall back to the source's loaded conversations if an older remote node does not support activeThreads.
          if (!headRows) {
            return result?.error ? sourceStates[position].conversations : [];
          }
          const olderRows = olderActiveThreadsBySource[sourceKey(spec.source)] ?? [];
          const rows = mergeThreadPages(headRows, olderRows);
          const agents = agentsBySource[position] ?? [];
          const viewerMachine = viewerProfileResults[position];
          const viewerSiblings = client.getQueryData<{ siblings?: string[] }>(
            aclMeKey(spec.source),
          )?.siblings;
          return rows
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
              const putAway = !includeHidden && !row.pendingQuestion && Boolean(row.hidden);
              return (
                !putAway &&
                matchesConversationFilter(
                  row,
                  activeThreadsFilter,
                  active,
                  viewerMachine,
                  viewerSiblings,
                )
              );
            });
        })
        .sort((a, b) => b.lastActivity - a.lastActivity),
    [
      sourceList,
      sourceSpecs,
      activeThreadsResults,
      olderActiveThreadsBySource,
      sourceStates,
      agentsBySource,
      viewerProfileResults,
      client,
      hasSnapshot,
      snapshotRunning,
      snapshotPendingQuestion,
      snapshotAwaiting,
      overlays,
      includeHidden,
      activeThreadsFilter,
      active,
    ],
  );
  const activeThreads = useStableList(rawActiveThreads, conversationKey);

  const olderLoadedCount = useMemo(
    () => Object.values(olderActiveThreadsBySource).reduce((sum, list) => sum + list.length, 0),
    [olderActiveThreadsBySource],
  );
  const activeThreadsMinCount = ACTIVE_THREADS_MIN_COUNT + olderLoadedCount;

  const hasMoreActiveThreads = sourceSpecs.some((spec, position) =>
    sourceHasMoreOlderThreads(
      activeThreadsResults[position]?.data,
      Boolean(exhaustedActiveThreadSources[sourceKey(spec.source)]),
    ),
  );

  function loadMoreActiveThreads() {
    if (loadingMoreActiveThreads) return;
    const targets = sourceSpecs
      .map((spec, position) => {
        const key = sourceKey(spec.source);
        const headRows = activeThreadsResults[position]?.data;
        if (!sourceHasMoreOlderThreads(headRows, Boolean(exhaustedActiveThreadSources[key]))) {
          return null;
        }
        const cursor = nextOlderThreadsCursor(
          headRows ?? [],
          olderActiveThreadsBySource[key] ?? [],
        );
        return { spec, key, cursor };
      })
      .filter((entry): entry is NonNullable<typeof entry> => entry !== null);
    if (targets.length === 0) return;

    loadMoreActiveThreadsAbort.current?.abort();
    const controller = new AbortController();
    loadMoreActiveThreadsAbort.current = controller;
    const requestScope = activeThreadsScopeKey;
    setLoadingMoreActiveThreads(true);

    void Promise.allSettled(
      targets.map(async ({ spec, key, cursor }) => {
        const fetched = await getActiveThreads(controller.signal, spec.source, {
          recentMs: ACTIVE_THREAD_RECENT_MS,
          beforeLastActivity: cursor.beforeLastActivity,
          beforeId: cursor.beforeId,
          limit: ACTIVE_THREADS_PAGE_SIZE + 1,
          ...(spec.activeThreadsAgents !== undefined ? { agents: spec.activeThreadsAgents } : {}),
          ...spec.activeSavedOptions,
        });
        return { key, fetched };
      }),
    ).then((outcomes) => {
      if (controller.signal.aborted || activeThreadsScopeRef.current !== requestScope) return;
      const nextOlder: Record<string, Conversation[]> = {};
      const nextExhausted: Record<string, boolean> = {};
      let anyNewRows = false;
      let anyExhaustedChange = false;
      for (const outcome of outcomes) {
        if (outcome.status !== "fulfilled") continue;
        const { key, fetched } = outcome.value;
        const hasMore = fetched.length > ACTIVE_THREADS_PAGE_SIZE;
        const pageRows = hasMore ? fetched.slice(0, ACTIVE_THREADS_PAGE_SIZE) : fetched;
        if (pageRows.length > 0) {
          nextOlder[key] = pageRows;
          anyNewRows = true;
        }
        if (!hasMore || pageRows.length === 0) {
          nextExhausted[key] = true;
          anyExhaustedChange = true;
        }
      }
      if (anyNewRows) {
        setOlderActiveThreadsBySource((current) => {
          const updated = { ...current };
          for (const [key, pageRows] of Object.entries(nextOlder)) {
            updated[key] = mergeThreadPages(current[key] ?? [], pageRows);
          }
          return updated;
        });
      }
      if (anyExhaustedChange) {
        setExhaustedActiveThreadSources((current) => ({ ...current, ...nextExhausted }));
      }
      setLoadingMoreActiveThreads(false);
    });
  }

  // A machine's polls fail in the background, so a failure goes to the event log rather than
  // the page: once when it starts, once more if the reason changes, and a note when the machine
  // answers again. A machine that is deselected keeps its report, for when it is selected again.
  useEffect(() => {
    sourceList.forEach((source, position) => {
      // Only the cache counts the failures. `agentResults` is what runs this after each of them.
      const agents = client.getQueryState(chatQueryKeys.agents(source))!;
      fileReport(client, { area: "Chats", source }, indexResults[position], agents);
    });
  }, [client, sourceList, indexResults, agentResults]);

  /** What there is to wait for before the list can say that it has no conversations. */
  const awaited = [
    ...indexResults,
    ...agentResults.filter((_, position) => sourceList[position] === activeSource),
  ];

  function loadMore(source?: string, groupKey?: string) {
    const key = sourceKey(source);
    if (groupKey === undefined) {
      setIndexLimits((current) => ({
        ...current,
        [key]: (current[key] ?? indexPageSize) + indexPageSize,
      }));
      return;
    }
    setAgentMore((current) => ({
      ...current,
      [key]: { ...current[key], [groupKey]: (current[key]?.[groupKey] ?? 0) + agentLoadMoreSize },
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
      patchAnswers<ConversationIndex>(client, chatQueryKeys.allIndexes, (index) =>
        patchIndex(index, key, overlay),
      );
      lastIndexes.current.forEach((index, listId, all) => {
        all.set(listId, patchIndex(index, key, overlay));
      });
      patchAnswers<AgentConversationsPage>(client, chatQueryKeys.allAgentThreads, (page) => ({
        ...page,
        conversations: page.conversations
          .map((row) => (conversationKey(row) === key ? { ...row, ...overlay } : row))
          .filter((row) => includeHidden || !row.hidden || row.pendingQuestion),
      }));
      activeThreadsStore.patchAllViews(key, (row) => {
        const next = { ...row, ...overlay };
        return includeHidden || !next.hidden || next.pendingQuestion ? next : null;
      });
      patchAnswers<Conversation[]>(client, chatQueryKeys.allActiveThreads, (rows) =>
        rows
          .map((row) => (conversationKey(row) === key ? { ...row, ...overlay } : row))
          .filter((row) => includeHidden || !row.hidden || row.pendingQuestion),
      );
      setOlderActiveThreadsBySource((current) => {
        let changed = false;
        const updated: Record<string, Conversation[]> = {};
        for (const [src, rows] of Object.entries(current)) {
          const next = rows
            .map((row) => (conversationKey(row) === key ? { ...row, ...overlay } : row))
            .filter((row) => includeHidden || !row.hidden || row.pendingQuestion);
          if (next.length !== rows.length || next.some((row, idx) => row !== rows[idx])) {
            changed = true;
          }
          updated[src] = next;
        }
        return changed ? updated : current;
      });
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
      cleanTitleText(existing?.agentTitle) || previewText(existing?.message) || "Untitled chat";
    await editChat({
      ref,
      field: "title",
      value: cleanTitleText(title) || defaultTitle,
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
      failure: "Could not update the pinned chat.",
    });
  }

  return {
    sourceStates,
    conversations,
    activeThreads,
    activeThreadsMinCount,
    hasMoreActiveThreads,
    loadingMoreActiveThreads,
    loadMoreActiveThreads,
    loadMore,
    renameChat,
    hideChat,
    undoHideChat,
    starChat,
    isLoading: awaited.some((read) => read.isPending),
    /**
     * Whether any selected machine is failing to answer, also while it is asked again; `false` until
     * all have been asked. The messages themselves are in the event log.
     */
    indexFailing:
      [...indexResults, ...agentResults].some((read) => read.isFailing) &&
      awaited.every((read) => read.isFailing || !read.isPending),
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

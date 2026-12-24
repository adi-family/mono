import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import { useLocation, useNavigate, useSearchParams } from "react-router-dom";
import { useLocalStorageState } from "@design-system/ui";

import { IS_PRIMARY_APP, appApiBase } from "./app-api";
import {
  agentFeatureId,
  userFeatureId,
  agentsFromWire,
  fleetNodesFromWire,
  getAgents,
  getFleetNodes,
  getUserConfig,
  savedAgents,
  savedConversationIndex,
  savedFleetNodes,
  savedUserConfig,
  updateUserConfig,
  type Agent,
  type ChatFolder,
  type ConversationIndex,
  type ConversationRef,
  type UserConfigChange,
} from "./app-chat";
import { useLiveEndpoint, useLiveEndpoints, useRemoteGraphqlStates } from "./live-ws";
import { errorText } from "./app-chat-errors";
import {
  chooseAgentName,
  indexRows,
  newChatHref,
  resolveActiveSource,
  selectionKeyOf,
} from "./app-chat-model";
import {
  agentPollMs,
  chatQueryKeys,
  chatRouteRunId,
  fleetPollMs,
  isChatRoute,
  isCustomChatRoute,
  queryOutcomes,
} from "./app-chat-queries";
import {
  defaultSources,
  filterPreferenceKey,
  filterStorageCodec,
  groupPreferenceKey,
  groupStorageCodec,
  hasSource,
  lastLaunchedAgentCodec,
  lastLaunchedAgentKey,
  readLastLaunchedAgent,
  routeNode,
  selectedSources,
  sourceKey,
  sourcesPreferenceKey,
  sourcesStorageCodec,
  toggledSource,
  withSource,
  type ChatFilter,
  type ChatGroup,
  type LastLaunchedAgent,
} from "./app-chat-sources";
import { conversationHref } from "./app-chat-transcript";
import { reportEvent } from "./event-log";
import { applyOverrides, entityOverrideKey, usePersonalOverrides } from "./personal-overrides";

const noAgents: Agent[] = [];

function withMember(list: string[], id: string, member: boolean): string[] {
  if (list.includes(id) === member) return list;
  return member ? [...list, id] : list.filter((entry) => entry !== id);
}

function useSelectionState() {
  const { pathname, search, state: locationState } = useLocation();
  const navigate = useNavigate();
  const [params] = useSearchParams();
  const queryClient = useQueryClient();
  const enabled = isChatRoute(pathname);
  const routeRun = chatRouteRunId(pathname);
  const routeSource = routeNode(params.get("node"));
  const invalidSource = params.has("node") && !routeSource;
  const [runAgents, setRunAgents] = useState<Record<string, string>>({});

  const rememberRunAgent = useCallback((id: string, agentName: string, source?: string) => {
    if (!id || !agentName) return;
    const key = `${sourceKey(source)}:${id}`;
    setRunAgents((current) =>
      current[key] === agentName ? current : { ...current, [key]: agentName },
    );
  }, []);

  const [lastLaunchedAgent, setLastLaunchedAgent] = useLocalStorageState<
    LastLaunchedAgent | undefined
  >(lastLaunchedAgentKey, undefined, lastLaunchedAgentCodec);
  const [storedSources, setSources] = useLocalStorageState(
    sourcesPreferenceKey,
    defaultSources,
    sourcesStorageCodec,
  );
  const sources = useMemo(
    () =>
      enabled && routeSource && !hasSource(storedSources, routeSource)
        ? withSource(storedSources, routeSource)
        : storedSources,
    [enabled, storedSources, routeSource],
  );
  const [filter, setFilter] = useLocalStorageState<ChatFilter>(
    filterPreferenceKey,
    "starred",
    filterStorageCodec,
  );
  // Like the filter it starts off on every visit: hidden chats are looked up, not lived with.
  const [includeHidden, setIncludeHidden] = useState(false);
  const [group, setGroup] = useLocalStorageState<ChatGroup>(
    groupPreferenceKey,
    "agent",
    groupStorageCodec,
  );
  // Whether the list asks for the chats of starred agents alone. Grouped by agent it always does,
  // because the sidebar then shows agents and not their chats.
  const starredOnly = filter === "starred" || group === "agent";
  const sourceList = useMemo(() => selectedSources(sources), [sources]);
  const activeSource = resolveActiveSource(params, sources, lastLaunchedAgent, Boolean(routeRun));

  // The machine selector sits in every page's topbar, so the fleet is read everywhere; the
  // session reads stay confined to the chat page.
  // Every read here starts from what this browser last saw and refreshes in the background, so
  // the page opens whole instead of filling in as each machine answers.
  const liveFleet = useLiveEndpoint({
    path: "/api/fleet/nodes",
    queryKey: chatQueryKeys.fleet,
    transform: fleetNodesFromWire,
  });
  const fleetQuery = useQuery({
    queryKey: chatQueryKeys.fleet,
    queryFn: ({ signal }) => getFleetNodes(signal),
    retry: false,
    refetchInterval: liveFleet ? false : fleetPollMs,
    initialData: () => savedFleetNodes()?.data,
    initialDataUpdatedAt: () => savedFleetNodes()?.savedAt,
  });
  const fleetError = fleetQuery.error ? errorText(fleetQuery.error) : null;
  // The fleet is polled on every page; a failure goes to the event log once per outage.
  useEffect(() => {
    if (fleetError) reportEvent({ level: "error", area: "Fleet", message: fleetError });
  }, [fleetError]);
  const userConfigQuery = useQuery({
    queryKey: chatQueryKeys.userConfig,
    queryFn: ({ signal }) => getUserConfig(signal),
    retry: false,
    initialData: () => savedUserConfig()?.data,
    initialDataUpdatedAt: () => savedUserConfig()?.savedAt,
  });
  // The query holds only what the server answered. Edits it has not answered yet are replayed
  // over that copy for the page, oldest first: a refresh that lands meanwhile cannot hide them,
  // and one that fails leaves nothing in the cache that was never saved.
  const [unsavedConfigChanges, setUnsavedConfigChanges] = useState<UserConfigChange[]>([]);
  const userConfig = useMemo(
    () =>
      userConfigQuery.data &&
      unsavedConfigChanges.reduce((config, change) => change(config), userConfigQuery.data),
    [userConfigQuery.data, unsavedConfigChanges],
  );
  const featuredAgents = useMemo(() => userConfig?.featured_agents ?? [], [userConfig]);
  const featuredUsers = useMemo(() => userConfig?.featured_users ?? [], [userConfig]);
  const chatFolders = useMemo(() => userConfig?.chat_folders ?? [], [userConfig]);
  const seenFindAgent = userConfig?.seen_find_agent === true;
  const featuredSet = useMemo(() => new Set(featuredAgents), [featuredAgents]);
  const featuredUserSet = useMemo(() => new Set(featuredUsers), [featuredUsers]);
  const hasUserConfig = userConfig !== undefined;
  const { states: remoteGraphqlStates } = useRemoteGraphqlStates(sourceList);
  const liveLegacyAgents = useLiveEndpoints(
    sourceList.map((source, position) => {
      const legacy = IS_PRIMARY_APP && remoteGraphqlStates[position] === "unsupported";
      let path = "/api/agents";
      let validPath = legacy;
      if (legacy) {
        try {
          path = `${appApiBase(source)}/agents`;
        } catch {
          validPath = false;
        }
      }
      return {
        enabled: enabled && validPath,
        path,
        queryKey: chatQueryKeys.agents(source),
        transform: (data) => agentsFromWire(data, source),
      };
    }),
  );
  const agentResults = useQueries({
    queries: sourceList.map((source, position) => ({
      queryKey: chatQueryKeys.agents(source),
      queryFn: ({ signal }: { signal: AbortSignal }) => getAgents(signal, source),
      enabled,
      staleTime: 30_000,
      refetchInterval: liveLegacyAgents[position] ? false : agentPollMs,
      retry: false,
      initialData: () => savedAgents(source)?.data,
      initialDataUpdatedAt: () => savedAgents(source)?.savedAt,
    })),
    combine: queryOutcomes<Agent[]>,
  });
  const { overrides, setOverride } = usePersonalOverrides();
  const agentsBySource = agentResults.map((result) =>
    (result.data ?? noAgents).map((item) => {
      const overridden = applyOverrides(
        item,
        overrides,
        entityOverrideKey("agent", item.name, item.source),
      );
      if (!hasUserConfig) return overridden;
      return {
        ...overridden,
        starred: featuredSet.has(agentFeatureId(item.name, item.source)),
      };
    }),
  );
  const activeSourceIndex = sourceList.indexOf(activeSource);
  const agents = agentsBySource[activeSourceIndex] ?? noAgents;
  const rememberedAgent =
    lastLaunchedAgent?.source === activeSource ? lastLaunchedAgent?.agent : undefined;
  const runId = routeRun || params.get("run") || "";
  const stateAgent =
    locationState && typeof locationState === "object" && "agent" in locationState
      ? typeof (locationState as { agent?: unknown }).agent === "string"
        ? (locationState as { agent: string }).agent
        : undefined
      : undefined;
  const cachedRunAgent = useMemo(() => {
    if (!runId) return "";
    const direct =
      params.get("agent") || runAgents[`${sourceKey(activeSource)}:${runId}`] || stateAgent;
    if (direct) return direct;
    const cachedIndexes = queryClient.getQueriesData<ConversationIndex>({
      queryKey: chatQueryKeys.allIndexes,
    });
    for (const [, index] of cachedIndexes) {
      const match = indexRows(index).find(
        (row) => row.runId === runId && row.source === activeSource && row.agent,
      );
      if (match) return match.agent;
    }
    const saved =
      savedConversationIndex(activeSource, {
        filter: filter === "starred" ? "all" : filter,
        starredOnly,
        hidden: includeHidden ? "include" : undefined,
        group: group === "project" || group === "agent" ? group : undefined,
      })?.data ?? savedConversationIndex(activeSource, {})?.data;
    const savedMatch = indexRows(saved).find(
      (row) => row.runId === runId && row.source === activeSource && row.agent,
    );
    return savedMatch?.agent ?? "";
  }, [runId, params, runAgents, activeSource, stateAgent, queryClient]);
  const agent = runId
    ? cachedRunAgent
    : params.get("agent") || chooseAgentName(agents, rememberedAgent);
  const active = useMemo(
    () => (runId ? { agent, runId, ...(activeSource ? { source: activeSource } : {}) } : null),
    [agent, runId, activeSource],
  );
  const selectionKey = selectionKeyOf(active, agent, activeSource);

  // Async work checks this when it settles, because the user may have moved on meanwhile.
  const latestSelection = useRef({ key: selectionKey, pathname });
  const latestStoredSources = useRef(storedSources);
  useLayoutEffect(() => {
    latestSelection.current = { key: selectionKey, pathname };
    latestStoredSources.current = storedSources;
  }, [selectionKey, pathname, storedSources]);

  // Deep links and browser history select their owning machine as well as the conversation.
  useEffect(() => {
    if (enabled && !invalidSource && !hasSource(latestStoredSources.current, activeSource)) {
      setSources((current) =>
        hasSource(current, activeSource) ? current : withSource(current, activeSource),
      );
    }
  }, [enabled, activeSource, invalidSource, setSources]);

  function openConversation(ref: ConversationRef) {
    rememberRunAgent(ref.runId, ref.agent, ref.source);
    const href = conversationHref(ref);
    if (`${pathname}${search}` === href) return;
    navigate(href, { state: { agent: ref.agent } });
  }

  function savedLaunch() {
    return readLastLaunchedAgent() ?? lastLaunchedAgent;
  }

  function navigateToNewChat(
    source: string | undefined,
    name: string | undefined,
    saved: LastLaunchedAgent | undefined,
  ) {
    const available = agentResults[sourceList.indexOf(source)]?.data;
    const desired = name ?? (saved?.source === source ? saved?.agent : undefined);
    // An empty explicit agent keeps this a new chat while the destination's agents load.
    const href = newChatHref(
      available ? chooseAgentName(available, desired) : (desired ?? ""),
      source,
    );
    if (`${pathname}${search}` === href) return;
    navigate(href);
  }

  function openAgent(source: string | undefined, name: string) {
    const href = newChatHref(name, source);
    if (`${pathname}${search}` === href) return;
    navigate(href);
  }

  /** Starts a new chat, inferring the machine from the agent choice and the last launch. */
  function newConversation(name?: string) {
    const saved = savedLaunch();
    navigateToNewChat(
      !name && saved && hasSource(sources, saved.source) ? saved.source : activeSource,
      name,
      saved,
    );
  }

  /** Starts a new chat on one specific machine; `undefined` means this machine. */
  function newConversationOn(source: string | undefined, name?: string) {
    navigateToNewChat(source, name, savedLaunch());
  }

  function toggleSource(source?: string) {
    const next = toggledSource(sources, source);
    setSources(next);
    // Only the chat page has an open conversation to move off a deselected machine; on Home the
    // same control just changes whose apps are listed, and must not navigate away.
    if (enabled && !hasSource(next, activeSource)) newConversationOn(selectedSources(next)[0]);
  }

  function recordLaunch(launched: LastLaunchedAgent) {
    setLastLaunchedAgent(launched);
  }

  function changeUserConfig(change: UserConfigChange) {
    setUnsavedConfigChanges((unsaved) => [...unsaved, change]);
    void (async () => {
      try {
        const saved = await updateUserConfig(change);
        // A read that left before this write reached the server would put the older copy back.
        await queryClient.cancelQueries({ queryKey: chatQueryKeys.userConfig });
        queryClient.setQueryData(chatQueryKeys.userConfig, saved);
      } catch (error) {
        reportEvent({
          level: "error",
          area: "Chats",
          message: `Could not save your starred agents, users and chat folders. ${errorText(error)}`,
        });
        // The write may have reached the server even though its answer did not come back.
        void queryClient.invalidateQueries({ queryKey: chatQueryKeys.userConfig });
      } finally {
        setUnsavedConfigChanges((unsaved) => unsaved.filter((entry) => entry !== change));
      }
    })();
  }

  // A reorder has no smaller form than the whole list, so this, `updateFeaturedAgents` and
  // `updateFeaturedUsers` replace their field with this tab's list. An entry another tab added
  // since this tab last read is dropped: for that one field the last writer wins.
  function updateChatFolders(next: ChatFolder[]) {
    changeUserConfig((config) => ({ ...config, chat_folders: next }));
  }

  function saveChatFolder(folder: ChatFolder) {
    changeUserConfig((config) => {
      const folders = config.chat_folders ?? [];
      return {
        ...config,
        chat_folders: folders.some((entry) => entry.id === folder.id)
          ? folders.map((entry) => (entry.id === folder.id ? folder : entry))
          : [...folders, folder],
      };
    });
  }

  function deleteChatFolder(folderId: string) {
    changeUserConfig((config) => ({
      ...config,
      chat_folders: (config.chat_folders ?? []).filter((entry) => entry.id !== folderId),
    }));
  }

  function updateFeaturedAgents(next: string[]) {
    const featured_agents = [...new Set(next.map((id) => id.trim()).filter(Boolean))];
    changeUserConfig((config) => ({ ...config, featured_agents }));
  }

  // A star is sent as the state the click asked for, read off the `item` that the page showed.
  // Flipping whatever the server holds would undo a star that another tab had already set, and
  // `featuredSet` is empty until a config is read, while the page shows the agents' own stars.
  function toggleFeaturedAgent(item: Pick<Agent, "name" | "source" | "starred">) {
    const id = agentFeatureId(item.name, item.source);
    const starred = !item.starred;
    changeUserConfig((config) => ({
      ...config,
      featured_agents: withMember(config.featured_agents, id, starred),
    }));
  }

  function updateFeaturedUsers(next: string[]) {
    const featured_users = [...new Set(next.map((id) => id.trim()).filter(Boolean))];
    changeUserConfig((config) => ({ ...config, featured_users }));
  }

  function toggleFeaturedUser(petname: string, source?: string) {
    const id = userFeatureId(petname, source);
    const starred = !featuredUserSet.has(id);
    changeUserConfig((config) => ({
      ...config,
      featured_users: withMember(config.featured_users, id, starred),
    }));
  }

  function markFindAgentSeen() {
    if (seenFindAgent) return;
    changeUserConfig((config) => ({ ...config, seen_find_agent: true }));
  }

  return {
    enabled,
    invalidSource,
    sources,
    sourceList,
    activeSource,
    toggleSource,
    filter,
    setFilter,
    includeHidden,
    setIncludeHidden,
    group,
    setGroup,
    starredOnly,
    fleetNodes: fleetQuery.data ?? [],
    fleetLoading: fleetQuery.isPending,
    fleetError,
    featuredAgents,
    featuredUsers,
    featuredUserSet,
    chatFolders,
    updateChatFolders,
    saveChatFolder,
    deleteChatFolder,
    hasUserConfig,
    seenFindAgent,
    markFindAgentSeen,
    toggleFeaturedAgent,
    updateFeaturedAgents,
    toggleFeaturedUser,
    updateFeaturedUsers,
    agents,
    agentsBySource,
    agentResults,
    newChatAgents: agentsBySource.flat(),
    agentsLoading: agentResults.some((result) => result.isPending) || userConfigQuery.isPending,
    activeAgentsPending: agentResults[activeSourceIndex]?.isPending === true,
    personalAgentOverrides: overrides,
    setAgentOverride: <K extends keyof Agent>(item: Agent, field: K, value: Agent[K] | undefined) =>
      setOverride(entityOverrideKey("agent", item.name, item.source), field, value),
    agent,
    runId,
    active,
    selectionKey,
    routeNamesConversation:
      Boolean(routeRun) ||
      isCustomChatRoute(pathname) ||
      params.has("agent") ||
      params.has("run") ||
      params.has("draft"),
    isCurrentSelection: (key: string) =>
      latestSelection.current.key === key && isChatRoute(latestSelection.current.pathname),
    openConversation,
    openAgent,
    rememberRunAgent,
    newConversation,
    newConversationOn,
    recordLaunch,
  };
}

const ChatSelectionContext = createContext<ReturnType<typeof useSelectionState> | null>(null);

interface ChatFleetValue {
  sources: ReturnType<typeof useSelectionState>["sources"];
  toggleSource: ReturnType<typeof useSelectionState>["toggleSource"];
  fleetNodes: ReturnType<typeof useSelectionState>["fleetNodes"];
  fleetLoading: ReturnType<typeof useSelectionState>["fleetLoading"];
  fleetError: ReturnType<typeof useSelectionState>["fleetError"];
}

const ChatFleetContext = createContext<ChatFleetValue | null>(null);

export function ChatSelectionProvider({ children }: { children: ReactNode }) {
  const state = useSelectionState();
  const toggleSourceRef = useRef(state.toggleSource);
  toggleSourceRef.current = state.toggleSource;
  const stableToggleSource = useCallback((source?: string) => {
    toggleSourceRef.current(source);
  }, []);
  const fleetValue = useMemo<ChatFleetValue>(
    () => ({
      sources: state.sources,
      toggleSource: stableToggleSource,
      fleetNodes: state.fleetNodes,
      fleetLoading: state.fleetLoading,
      fleetError: state.fleetError,
    }),
    [state.sources, stableToggleSource, state.fleetNodes, state.fleetLoading, state.fleetError],
  );
  return (
    <ChatFleetContext.Provider value={fleetValue}>
      <ChatSelectionContext.Provider value={state}>{children}</ChatSelectionContext.Provider>
    </ChatFleetContext.Provider>
  );
}

/** Fleet machines and selected sources only. Stable across conversation switches. */
export function useChatFleet() {
  const value = useContext(ChatFleetContext);
  if (!value) throw new Error("useChatFleet must be inside AppChatProvider.");
  return value;
}

/** Which machines, agent and conversation are selected. Stable while a transcript polls or a draft changes. */
export function useChatSelection() {
  const value = useContext(ChatSelectionContext);
  if (!value) throw new Error("useChatSelection must be inside AppChatProvider.");
  return value;
}

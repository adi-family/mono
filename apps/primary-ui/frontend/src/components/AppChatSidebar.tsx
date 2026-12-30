import { useEffect, useId, useMemo, useRef, useState } from "react";
import { useQueries, useQueryClient, type Query } from "@tanstack/react-query";
import { useLocation, useNavigate } from "react-router-dom";
import { CheckCheck, FolderKanban, MessageSquarePlus, Search, X } from "lucide-react";

import { Button, cn, useLocalStorageState } from "@design-system/ui";

import { ActiveThreadsDocument } from "../graphql/generated/graphql";
import { errorText } from "../lib/app-chat-errors";
import {
  activeThreadsFromGraphql,
  getActiveThreads,
  type Conversation,
  type ConversationRef,
} from "../lib/app-chat";
import { useChatList } from "../lib/app-chat-list";
import {
  chatQueryKeys,
  customChatRouteId,
  customChatsPollMs,
  indexPollMs,
  queryOutcomes,
} from "../lib/app-chat-queries";
import { useChatSelection } from "../lib/app-chat-selection";
import { useChatUnread } from "../lib/chat-unread";
import { formatUnreadBadge, unreadMessagesAriaLabel } from "../lib/chat-unread-model";
import { useLiveGraphqlMany } from "../lib/live-ws";
import {
  agentRunningKey,
  createCustomChat,
  customChatDisplayTitle,
  customChatHref,
  deleteCustomChat,
  findDirectUserRoom,
  listCustomChats,
  removeSavedCustomChat,
  savedCustomChats,
  updateCustomChat,
  type CustomChatParticipant,
  type CustomChatSummary,
} from "../lib/custom-chats";
import { useStableList } from "../lib/local-model-store";
import {
  getUserProfile,
  indexUserProfiles,
  listUserProfiles,
  resolveUserDisplay,
  savedUserProfile,
  savedUserProfiles,
  type UserProfile,
} from "../lib/user-profiles";
import { loadUsers, usersKey, type FleetNode } from "../lib/users";
import {
  ALL_FOLDER_ID,
  activeFolderPreferenceKey,
  activeFolderStorageCodec,
  computeFolderBadge,
  folderAgentItemKey,
  folderItemKeyFromSidebarKey,
  folderPinnedItemKey,
  folderRoomItemKey,
  folderThreadItemKey,
  folderThreadQueryAgentsForSource,
  folderUserItemKey,
  matchesChatFolder,
  moveChatFolder,
  setItemInChatFolder,
  type ChatFolderBadge,
  type ChatFolderMatchCandidate,
} from "../lib/chat-folders";
import {
  ACTIVE_THREAD_RECENT_MS,
  ACTIVE_THREADS_MIN_COUNT,
  ACTIVE_THREADS_PAGE_SIZE,
  activeThreadConversations,
  conversationSections,
  matchesConversationFilter,
  mergeThreadPages,
  nextOlderThreadsCursor,
  orderUnifiedSidebarItems,
  pinnedChatItemKey,
  pinnedConversations,
  sourceHasMoreOlderThreads,
  type ConversationFilter,
  type ConversationSection,
} from "../lib/app-chat-sidebar";
import {
  agentOrderPreferenceKey,
  agentOrderStorageCodec,
  routeNode,
  sameConversation,
  sourceKey,
} from "../lib/app-chat-sources";
import { aclMeKey, loadMyAcl } from "../lib/acl";
import { conversationHref } from "../lib/app-chat-transcript";

import { AgentContextMenu, type AgentContextTarget } from "./AgentContextMenu";
import { ChatContextMenu, type ChatContextTarget } from "./ChatContextMenu";
import { CustomChatContextMenu, type CustomChatContextTarget } from "./CustomChatContextMenu";
import { FindAgentDialog } from "./FindAgentDialog";
import { FindAgentHintArrow } from "./chat/FindAgentHintArrow";
import { NodeSelector } from "./NodeSelector";
import { ActiveThreadsSection } from "./chat-sidebar/ActiveThreadsSection";
import { AgentDragPreview } from "./chat-sidebar/AgentCardContent";
import { AgentMachinePopover } from "./chat-sidebar/AgentMachinePopover";
import { ChatFoldersDialog, type ChatFolderPickableItem } from "./chat-sidebar/ChatFoldersDialog";
import { ChatFolderTabs } from "./chat-sidebar/ChatFolderTabs";
import { ConversationSectionItem } from "./chat-sidebar/ConversationSectionItem";
import {
  CUSTOM_CHAT_KEY_PREFIX,
  CustomChatDragPreview,
  CustomChatSidebarRow,
  StarredUsersSection,
  customChatItemKey,
  customChatKeySource,
  type StarredUserItem,
} from "./chat-sidebar/CustomChatsSection";
import { PinnedChatDragPreview, PinnedChatSidebarRow } from "./chat-sidebar/PinnedChatRow";
import { SidebarEmptyState } from "./chat-sidebar/SidebarEmptyState";
import {
  sameSection,
  type AgentMachinePopoverHandle,
  type SidebarSectionActions,
} from "./chat-sidebar/sidebar-utils";
import { mergeReorderedSubset, useAgentDrag } from "./chat-sidebar/useAgentDrag";

export function AppChatSidebar() {
  const {
    active,
    agent: selectedAgent,
    activeSource,
    sources,
    sourceList,
    agentsBySource,
    fleetNodes,
    newChatAgents,
    agentsLoading,
    featuredAgents,
    featuredUsers,
    chatFolders,
    updateChatFolders,
    saveChatFolder,
    deleteChatFolder,
    hasUserConfig,
    seenFindAgent,
    markFindAgentSeen,
    updateFeaturedAgents,
    toggleFeaturedUser,
    filter,
    includeHidden,
    group,
    openConversation,
    openAgent,
    newConversationOn,
  } = useChatSelection();
  const {
    conversations,
    activeThreads: loadedActiveThreads,
    activeThreadsMinCount,
    hasMoreActiveThreads,
    loadingMoreActiveThreads,
    loadMoreActiveThreads,
    isLoading,
    indexFailing,
    sourceStates,
    loadMore,
    hideChat,
    starChat,
  } = useChatList();
  const {
    statesBySource: unreadStatesBySource,
    totalUnread,
    roomUnread,
    conversationUnread,
    agentUnread,
    markAllRead,
  } = useChatUnread();

  const [contextTarget, setContextTarget] = useState<ChatContextTarget | null>(null);
  const [agentContextTarget, setAgentContextTarget] = useState<AgentContextTarget | null>(null);
  const [customContextTarget, setCustomContextTarget] = useState<CustomChatContextTarget | null>(
    null,
  );
  const [query, setQuery] = useState("");
  const [agentOrder, setAgentOrder] = useLocalStorageState<string[]>(
    agentOrderPreferenceKey,
    [],
    agentOrderStorageCodec,
  );
  const [storedActiveFolderId, setActiveFolderId] = useLocalStorageState<string>(
    activeFolderPreferenceKey,
    ALL_FOLDER_ID,
    activeFolderStorageCodec,
  );
  const [foldersDialog, setFoldersDialog] = useState<{
    open: boolean;
    editFolderId?: string | null;
    createWithItem?: ChatFolderPickableItem | null;
  }>({ open: false });
  const [findAgentOpen, setFindAgentOpen] = useState(false);
  const [findDialogMode, setFindDialogMode] = useState<"browse" | "custom">("browse");
  const [findInitialSelected, setFindInitialSelected] = useState<CustomChatParticipant[]>([]);
  const [customActionError, setCustomActionError] = useState<string | null>(null);
  const [now, setNow] = useState(Date.now);
  const openingDirectUserRef = useRef(new Set<string>());
  const { pathname, search } = useLocation();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const activeCustomChatId = customChatRouteId(pathname);
  const activeCustomChatSource = useMemo(
    () => (activeCustomChatId ? routeNode(new URLSearchParams(search).get("node")) : undefined),
    [activeCustomChatId, search],
  );

  // Include this machine's custom chats (the local multimachine hub) plus custom chats created on
  // any selected unlocked remote machine.
  const customChatSources = useMemo<Array<string | undefined>>(() => {
    const lockedNodes = new Set(fleetNodes.filter((n) => n.locked).map((n) => n.node));
    const list: Array<string | undefined> = [undefined];
    const seen = new Set<string>();
    for (const node of sources.nodes) {
      if (node && !lockedNodes.has(node) && !seen.has(node)) {
        seen.add(node);
        list.push(node);
      }
    }
    if (
      activeCustomChatSource &&
      !lockedNodes.has(activeCustomChatSource) &&
      !seen.has(activeCustomChatSource)
    ) {
      list.push(activeCustomChatSource);
    }
    return list;
  }, [fleetNodes, sources.nodes, activeCustomChatSource]);

  const customChatsResults = useQueries({
    queries: customChatSources.map((source) => ({
      queryKey: chatQueryKeys.customChats(source),
      queryFn: ({ signal }: { signal: AbortSignal }) => listCustomChats(signal, source),
      refetchInterval: (query: Query<CustomChatSummary[]>) => customChatsPollMs(query.state.data),
      retry: false,
      initialData: () => savedCustomChats(source)?.data,
      initialDataUpdatedAt: () => savedCustomChats(source)?.savedAt,
    })),
    combine: (results) =>
      results.map(({ data, error, isError, isSuccess, isFetchedAfterMount }) => ({
        data,
        error,
        isError,
        isSuccess,
        isFetchedAfterMount,
      })),
  });
  const localCustomChatsResult = customChatsResults[0];
  const rawCustomChats = useMemo(
    () =>
      customChatsResults
        .flatMap((result) => result.data ?? [])
        .sort(
          (a, b) =>
            b.updated_at - a.updated_at ||
            b.created_at - a.created_at ||
            a.id.localeCompare(b.id) ||
            sourceKey(a.source).localeCompare(sourceKey(b.source)),
        ),
    [customChatsResults],
  );
  const allCustomChats = useStableList(rawCustomChats, (room) =>
    customChatItemKey(room.id, room.source),
  );
  const fleetUsersResults = useQueries({
    queries: customChatSources.map((source) => ({
      queryKey: usersKey(source),
      queryFn: loadUsers(source),
      staleTime: 30_000,
      retry: false,
    })),
  });

  const userProfilesResults = useQueries({
    queries: customChatSources.map((source) => ({
      queryKey: chatQueryKeys.userProfiles(source),
      queryFn: ({ signal }: { signal: AbortSignal }) => listUserProfiles(signal, source),
      staleTime: 30_000,
      refetchInterval: 30_000,
      retry: false,
      initialData: () => savedUserProfiles(source)?.data,
      initialDataUpdatedAt: () => savedUserProfiles(source)?.savedAt,
    })),
    combine: (results) => results.map(({ data }) => data),
  });
  const userProfilesBySource = useMemo(() => {
    const map = new Map<string, ReadonlyMap<string, UserProfile>>();
    customChatSources.forEach((source, index) => {
      const profiles = userProfilesResults[index];
      if (profiles && profiles.length > 0) {
        map.set(sourceKey(source), indexUserProfiles(profiles));
      }
    });
    return map;
  }, [customChatSources, userProfilesResults]);

  const viewerProfileResults = useQueries({
    queries: customChatSources.map((source) => ({
      queryKey: chatQueryKeys.userProfile(source),
      queryFn: ({ signal }: { signal: AbortSignal }) => getUserProfile(signal, source),
      staleTime: 60_000,
      retry: false,
      initialData: () => savedUserProfile(source)?.data,
      initialDataUpdatedAt: () => savedUserProfile(source)?.savedAt,
    })),
    combine: (results) => results.map(({ data }) => data?.id),
  });
  const viewerIdBySource = useMemo(() => {
    const map = new Map<string, string>();
    customChatSources.forEach((source, index) => {
      const id = viewerProfileResults[index];
      if (id) map.set(sourceKey(source), id);
    });
    return map;
  }, [customChatSources, viewerProfileResults]);

  const aclMeResults = useQueries({
    queries: customChatSources.map((source) => ({
      queryKey: aclMeKey(source),
      queryFn: loadMyAcl(source),
      staleTime: 60_000,
      retry: false,
    })),
    combine: (results) => results.map(({ data }) => data?.siblings),
  });
  const viewerSiblingsBySource = useMemo(() => {
    const map = new Map<string, string[]>();
    customChatSources.forEach((source, index) => {
      const siblings = aclMeResults[index];
      if (siblings && siblings.length > 0) map.set(sourceKey(source), siblings);
    });
    return map;
  }, [customChatSources, aclMeResults]);

  const agentsByKey = useMemo(
    () => new Map(newChatAgents.map((a) => [agentRunningKey(a.name, a.source), a])),
    [newChatAgents],
  );

  const searchText = query.trim().toLocaleLowerCase();
  const visibleCustomChats = useMemo(() => {
    const rooms = allCustomChats.filter((room) => {
      const isOpen = activeCustomChatId === room.id && activeCustomChatSource === room.source;
      return includeHidden || !room.hidden || isOpen;
    });
    if (!searchText) return rooms;
    return rooms.filter((room) => {
      const profiles = userProfilesBySource.get(sourceKey(room.source));
      const displayTitle = customChatDisplayTitle(room, profiles);
      return [
        displayTitle,
        room.title,
        room.source ?? "This machine",
        ...room.participants.map((p) => `${p.label} ${p.id}`),
        room.last_message?.text ?? "",
      ]
        .join(" ")
        .toLocaleLowerCase()
        .includes(searchText);
    });
  }, [
    allCustomChats,
    includeHidden,
    activeCustomChatId,
    activeCustomChatSource,
    searchText,
    userProfilesBySource,
  ]);

  const fleetUsersBySource = useMemo(() => {
    const map = new Map<string, FleetNode[]>();
    customChatSources.forEach((source, idx) => {
      map.set(sourceKey(source), fleetUsersResults[idx]?.data?.nodes ?? []);
    });
    return map;
  }, [customChatSources, fleetUsersResults]);

  const starredUsers = useMemo<StarredUserItem[]>(() => {
    return featuredUsers
      .map((entry): StarredUserItem => {
        const sep = entry.indexOf(":");
        const source = sep === -1 ? undefined : entry.slice(0, sep);
        const petname = sep === -1 ? entry : entry.slice(sep + 1);
        const nodes = fleetUsersBySource.get(sourceKey(source)) ?? [];
        const node = nodes.find((n) => n.petname.toLowerCase() === petname.toLowerCase());
        const profile = userProfilesBySource.get(sourceKey(source))?.get(petname.toLowerCase());
        const resolved = resolveUserDisplay(petname, node?.nickname.trim() || petname, profile);
        return {
          petname,
          source,
          label: resolved.displayName,
          active: Boolean(node?.active),
          node,
        };
      })
      .filter((item) => {
        if (!searchText) return true;
        return `${item.label} ${item.petname} ${item.source ?? ""}`
          .toLocaleLowerCase()
          .includes(searchText);
      });
  }, [featuredUsers, fleetUsersBySource, userProfilesBySource, searchText]);

  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 30_000);
    return () => window.clearInterval(timer);
  }, []);

  // Prune deleted custom:<id> / custom:<source>:<id> keys from agentOrder only for sources whose
  // live server list has loaded.
  useEffect(() => {
    const loadedSources = new Set<string>();
    const validKeys = new Set<string>();
    customChatSources.forEach((source, index) => {
      const result = customChatsResults[index];
      if (!result?.isFetchedAfterMount || !result.isSuccess) return;
      loadedSources.add(sourceKey(source));
      for (const room of result.data ?? []) {
        validKeys.add(customChatItemKey(room.id, room.source));
      }
    });
    if (loadedSources.size === 0) return;
    const pruned = agentOrder.filter((key) => {
      if (!key.startsWith(CUSTOM_CHAT_KEY_PREFIX)) return true;
      const keySource = sourceKey(customChatKeySource(key));
      if (!loadedSources.has(keySource)) return true;
      return validKeys.has(key);
    });
    if (pruned.length !== agentOrder.length) {
      setAgentOrder(pruned);
    }
  }, [customChatSources, customChatsResults, agentOrder, setAgentOrder]);

  const hoverPopoverRef = useRef<AgentMachinePopoverHandle>(null);
  const findAgentRef = useRef<HTMLButtonElement>(null);
  const folderTabRefs = useRef(new Map<string, HTMLElement>());
  const navigationId = useId();

  const activeFolder = useMemo(
    () => chatFolders.find((folder) => folder.id === storedActiveFolderId) ?? null,
    [chatFolders, storedActiveFolderId],
  );
  const activeFolderId = activeFolder ? activeFolder.id : ALL_FOLDER_ID;

  const effectiveAgentOrder = useMemo(() => {
    if (agentOrder.length > 0) return agentOrder;
    return featuredAgents.map((id) => {
      const sep = id.indexOf(":");
      return sep === -1
        ? JSON.stringify(["", id])
        : JSON.stringify([id.slice(0, sep), id.slice(sep + 1)]);
    });
  }, [agentOrder, featuredAgents]);

  const activeBaseOrder = useMemo(
    () =>
      activeFolder && activeFolder.order.length > 0 ? activeFolder.order : effectiveAgentOrder,
    [activeFolder, effectiveAgentOrder],
  );

  const dismissMenus = () => {
    setContextTarget(null);
    setAgentContextTarget(null);
    setCustomContextTarget(null);
  };

  const orderedKeysRef = useRef<string[]>([]);
  const folderCandidatesByKeyRef = useRef(new Map<string, ChatFolderMatchCandidate>());

  const { agentDrag, dropTargetFolderId, sectionRefs, suppressClickKeyRef, beginAgentDrag } =
    useAgentDrag({
      orderedKeysRef,
      query,
      effectiveAgentOrder,
      featuredAgents,
      setAgentOrder,
      updateFeaturedAgents,
      onCommitOrder: activeFolder
        ? (reorderedSubset) => {
            const nextOrder = mergeReorderedSubset(activeFolder.order, reorderedSubset);
            saveChatFolder({ ...activeFolder, order: nextOrder });
          }
        : undefined,
      folderTabRefs,
      onDropOnFolder: (draggedKey, folderId) => {
        const folder = chatFolders.find((entry) => entry.id === folderId);
        if (!folder) return;
        const folderKey = folderItemKeyFromSidebarKey(draggedKey);
        if (!folderKey) return;
        const candidate = folderCandidatesByKeyRef.current.get(folderKey) ?? {
          folderKey,
          type: folderKey.startsWith(CUSTOM_CHAT_KEY_PREFIX)
            ? ("rooms" as const)
            : folderKey.startsWith("pinned:")
              ? ("pinned" as const)
              : ("agents" as const),
        };
        saveChatFolder(setItemInChatFolder(folder, candidate, true));
      },
      onDragStart: () => {
        dismissMenus();
        hoverPopoverRef.current?.hide();
      },
    });

  const noStarredAgents =
    group === "agent" &&
    filter === "starred" &&
    !searchText &&
    !activeFolder &&
    !agentsLoading &&
    !newChatAgents.some((item) => item.starred);

  // Agents explicitly included in the active folder survive `filter === "starred"` so placing an
  // unstarred agent into a custom folder actually shows it inside that folder.
  const activeFolderIncludedAgentKeys = useMemo(() => {
    if (!activeFolder) return undefined;
    const set = new Set<string>();
    for (const agent of newChatAgents) {
      const folderKey = folderAgentItemKey(agent.name, agent.source);
      if (activeFolder.include_items.includes(folderKey)) {
        set.add(JSON.stringify([sourceKey(agent.source), agent.name]));
      }
    }
    return set.size > 0 ? set : undefined;
  }, [activeFolder, newChatAgents]);

  const unreadByAgent = useMemo(() => {
    const map = new Map<string, number>();
    for (const [srcKey, state] of Object.entries(unreadStatesBySource)) {
      for (const [convKey, count] of Object.entries(state.conversations)) {
        if (count <= 0) continue;
        const sep = convKey.indexOf(":");
        if (sep <= 0) continue;
        const agentName = convKey.slice(0, sep);
        const sidebarKey = JSON.stringify([srcKey, agentName]);
        map.set(sidebarKey, (map.get(sidebarKey) ?? 0) + count);
      }
    }
    return map;
  }, [unreadStatesBySource]);

  const dragPreviewOrder = agentDrag?.previewOrder;
  const stableSectionsRef = useRef(new Map<string, ConversationSection>());
  const sections = useMemo(() => {
    const raw = noStarredAgents
      ? []
      : conversationSections(conversations, sourceStates, group, query, {
          agents: newChatAgents,
          filter,
          agentOrder: dragPreviewOrder ?? effectiveAgentOrder,
          includeAgentKeys: activeFolderIncludedAgentKeys,
          unreadByAgent,
        });
    const nextMap = new Map<string, ConversationSection>();
    const stabilized = raw.map((section) => {
      const prev = stableSectionsRef.current.get(section.key);
      const chosen = prev && sameSection(prev, section) ? prev : section;
      nextMap.set(section.key, chosen);
      return chosen;
    });
    stableSectionsRef.current = nextMap;
    return stabilized;
  }, [
    noStarredAgents,
    conversations,
    sourceStates,
    group,
    query,
    newChatAgents,
    filter,
    dragPreviewOrder,
    effectiveAgentOrder,
    activeFolderIncludedAgentKeys,
    unreadByAgent,
  ]);
  const activeOrder = dragPreviewOrder ?? activeBaseOrder;

  const allPinnedChats = useMemo(
    () => (noStarredAgents ? [] : pinnedConversations(loadedActiveThreads, conversations, "")),
    [noStarredAgents, loadedActiveThreads, conversations],
  );
  const pinnedChats = useMemo(
    () => (noStarredAgents ? [] : pinnedConversations(loadedActiveThreads, conversations, query)),
    [noStarredAgents, loadedActiveThreads, conversations, query],
  );

  // Prune pinned:<key> entries from agentOrder when that conversation is seen unstarred.
  useEffect(() => {
    const pinnedKeys = new Set(allPinnedChats.map((conv) => pinnedChatItemKey(conv)));
    const unstarredKeys = new Set<string>();
    for (const conv of loadedActiveThreads) {
      const key = pinnedChatItemKey(conv);
      if (!conv.starred && !pinnedKeys.has(key)) unstarredKeys.add(key);
    }
    for (const conv of conversations) {
      const key = pinnedChatItemKey(conv);
      if (!conv.starred && !pinnedKeys.has(key)) unstarredKeys.add(key);
    }
    if (unstarredKeys.size === 0) return;
    const pruned = agentOrder.filter((key) => !unstarredKeys.has(key));
    if (pruned.length !== agentOrder.length) {
      setAgentOrder(pruned);
    }
  }, [allPinnedChats, loadedActiveThreads, conversations, agentOrder, setAgentOrder]);

  const allActiveThreads = useMemo(
    () =>
      group === "agent" && !noStarredAgents
        ? activeThreadConversations(loadedActiveThreads, "", now)
        : [],
    [group, noStarredAgents, loadedActiveThreads, now],
  );
  const activeThreads = useMemo(
    () =>
      group === "agent" && !noStarredAgents
        ? activeThreadConversations(loadedActiveThreads, query, now, {
            minCount: activeThreadsMinCount,
          })
        : [],
    [group, noStarredAgents, loadedActiveThreads, query, now, activeThreadsMinCount],
  );

  const activeThreadsFilter: ConversationFilter = filter === "starred" ? "me" : filter;
  const [olderFolderThreadsBySource, setOlderFolderThreadsBySource] = useState<
    Record<string, Conversation[]>
  >({});
  const [exhaustedFolderThreadSources, setExhaustedFolderThreadSources] = useState<
    Record<string, boolean>
  >({});
  const [loadingMoreFolderThreads, setLoadingMoreFolderThreads] = useState(false);
  const folderLoadMoreAbortRef = useRef<AbortController | null>(null);
  const lastFolderThreadsRef = useRef(new Map<string, Conversation[]>());

  const folderThreadSpecs = useMemo(
    () =>
      sourceList.map((source, position) => {
        const plan = folderThreadQueryAgentsForSource(
          activeFolder,
          source,
          agentsBySource[position] ?? [],
        );
        const scopeKey = JSON.stringify([
          activeFolderId,
          sourceKey(source),
          activeThreadsFilter,
          includeHidden,
          plan.agents ?? null,
        ]);
        return {
          source,
          position,
          plan,
          scopeKey,
          queryKey: chatQueryKeys.activeThreads(
            source,
            activeThreadsFilter,
            includeHidden,
            ACTIVE_THREADS_MIN_COUNT,
            plan.agents,
          ),
          vars: {
            recentMs: ACTIVE_THREAD_RECENT_MS,
            minCount: ACTIVE_THREADS_MIN_COUNT,
            ...(plan.agents !== undefined ? { agents: plan.agents } : {}),
            ...(includeHidden ? {} : { hidden: false }),
            ...(activeThreadsFilter !== "all" ? { filter: activeThreadsFilter } : {}),
          },
        };
      }),
    [sourceList, activeFolder, activeFolderId, agentsBySource, activeThreadsFilter, includeHidden],
  );

  const folderThreadsScopeKey = folderThreadSpecs.map((spec) => spec.scopeKey).join("|");
  const folderThreadsScopeRef = useRef(folderThreadsScopeKey);
  folderThreadsScopeRef.current = folderThreadsScopeKey;
  useEffect(() => {
    folderLoadMoreAbortRef.current?.abort();
    folderLoadMoreAbortRef.current = null;
    setOlderFolderThreadsBySource({});
    setExhaustedFolderThreadSources({});
    setLoadingMoreFolderThreads(false);
    return () => {
      folderLoadMoreAbortRef.current?.abort();
    };
  }, [folderThreadsScopeKey]);

  const usesDedicatedFolderThreads =
    Boolean(activeFolder) &&
    group === "agent" &&
    folderThreadSpecs.some((spec) => !spec.plan.enabled || spec.plan.agents !== undefined);

  const liveFolderThreads = useLiveGraphqlMany(
    ActiveThreadsDocument,
    folderThreadSpecs.map((spec) => ({
      enabled: usesDedicatedFolderThreads && spec.plan.enabled,
      source: spec.source,
      variables: spec.vars,
      queryKey: spec.queryKey,
      transform: (data) => activeThreadsFromGraphql(data, spec.source),
    })),
  );

  const folderThreadsResults = useQueries({
    queries: folderThreadSpecs.map((spec, idx) => ({
      queryKey: spec.queryKey,
      queryFn: ({ signal }: { signal: AbortSignal }) =>
        getActiveThreads(signal, spec.source, {
          recentMs: ACTIVE_THREAD_RECENT_MS,
          minCount: ACTIVE_THREADS_MIN_COUNT,
          ...(spec.plan.agents !== undefined ? { agents: spec.plan.agents } : {}),
          filter: activeThreadsFilter,
          ...(includeHidden ? { hidden: "include" as const } : {}),
        }),
      enabled: usesDedicatedFolderThreads && spec.plan.enabled,
      refetchInterval: liveFolderThreads[idx] ? false : indexPollMs,
      retry: false,
    })),
    combine: queryOutcomes<Conversation[]>,
  });

  useEffect(() => {
    if (!usesDedicatedFolderThreads) return;
    folderThreadSpecs.forEach((spec, idx) => {
      const rows = folderThreadsResults[idx]?.data;
      if (rows) lastFolderThreadsRef.current.set(spec.scopeKey, rows);
    });
  });

  const olderFolderLoadedCount = useMemo(
    () => Object.values(olderFolderThreadsBySource).reduce((sum, list) => sum + list.length, 0),
    [olderFolderThreadsBySource],
  );
  const folderThreadsMinCount = ACTIVE_THREADS_MIN_COUNT + olderFolderLoadedCount;

  const dedicatedFolderThreads = useMemo(() => {
    if (!usesDedicatedFolderThreads) return [];
    const merged = folderThreadSpecs
      .flatMap((spec, idx) => {
        if (!spec.plan.enabled) return [];
        const result = folderThreadsResults[idx];
        const headRows = result?.data ?? lastFolderThreadsRef.current.get(spec.scopeKey);
        if (!headRows) {
          return result?.error ? (sourceStates[spec.position]?.conversations ?? []) : [];
        }
        const olderRows = olderFolderThreadsBySource[sourceKey(spec.source)] ?? [];
        const rows = mergeThreadPages(headRows, olderRows);
        const agents = agentsBySource[spec.position] ?? [];
        const srcKey = sourceKey(spec.source);
        const viewerMachine = viewerIdBySource.get(srcKey);
        const viewerSiblings = viewerSiblingsBySource.get(srcKey);
        return rows
          .map((row): Conversation => {
            const owner = agents.find((agent) => agent.name === row.agent);
            return {
              ...row,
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
      .sort((a, b) => b.lastActivity - a.lastActivity);
    return activeThreadConversations(merged, query, now, {
      minCount: folderThreadsMinCount,
    });
  }, [
    usesDedicatedFolderThreads,
    folderThreadSpecs,
    folderThreadsResults,
    olderFolderThreadsBySource,
    sourceStates,
    agentsBySource,
    viewerIdBySource,
    viewerSiblingsBySource,
    includeHidden,
    activeThreadsFilter,
    active,
    query,
    now,
    folderThreadsMinCount,
  ]);

  // Full set of folder candidates (unfiltered by active folder or search) for live tab badges,
  // drag-to-folder lookup, and the folder editor picker.
  const allFolderItems = useMemo<ChatFolderPickableItem[]>(() => {
    const list: ChatFolderPickableItem[] = [];
    const seenKeys = new Set<string>();
    const pushUnique = (item: ChatFolderPickableItem) => {
      if (seenKeys.has(item.folderKey)) return;
      seenKeys.add(item.folderKey);
      list.push(item);
    };

    for (const room of allCustomChats) {
      if (!includeHidden && room.hidden) continue;
      const displayTitle = customChatDisplayTitle(
        room,
        userProfilesBySource.get(sourceKey(room.source)),
      );
      pushUnique({
        folderKey: folderRoomItemKey(room.id, room.source),
        type: "rooms",
        source: room.source,
        running: room.running_agents.length > 0,
        unreadCount: roomUnread(room.id, room.source, room.unread_count),
        label: displayTitle,
        subtitle: room.source ?? "Custom chat",
      });
    }
    for (const conv of allPinnedChats) {
      pushUnique({
        folderKey: folderPinnedItemKey(conv),
        agentFolderKey: folderAgentItemKey(conv.agent, conv.source),
        type: "pinned",
        source: conv.source,
        project: conv.project,
        projectName: conv.projectName,
        needsAnswer: Boolean(conv.pendingQuestion),
        running: conv.running,
        unreadCount: conversationUnread(conv.agent, conv.runId, conv.source),
        label: conv.title || "Pinned chat",
        subtitle: conv.agentDisplayName ?? conv.agent,
      });
    }
    for (const section of sections) {
      if (!section.agent) continue;
      const meta = section.agent;
      pushUnique({
        folderKey: folderAgentItemKey(meta.name, meta.source),
        type: "agents",
        source: meta.source,
        project: meta.record?.project,
        needsAnswer: meta.attentionCount > 0,
        running: meta.status === "running",
        unreadCount: meta.unreadCount ?? agentUnread(meta.name, meta.source),
        label: meta.displayName,
        subtitle: meta.source ?? "This machine",
      });
    }
    const explicitlyIncludedKeys = new Set(chatFolders.flatMap((f) => f.include_items));
    for (const agent of newChatAgents) {
      const folderKey = folderAgentItemKey(agent.name, agent.source);
      if (!agent.starred && !explicitlyIncludedKeys.has(folderKey)) continue;
      pushUnique({
        folderKey,
        type: "agents",
        source: agent.source,
        project: agent.project,
        running: agent.running,
        unreadCount: agentUnread(agent.name, agent.source),
        label: agent.displayName ?? agent.name,
        subtitle: agent.source ?? "This machine",
      });
    }
    for (const user of starredUsers) {
      pushUnique({
        folderKey: folderUserItemKey(user.petname, user.source),
        type: "users",
        source: user.source,
        label: user.label,
        subtitle: `@${user.petname}`,
      });
    }
    for (const conv of allActiveThreads) {
      pushUnique({
        folderKey: folderThreadItemKey(conv),
        agentFolderKey: folderAgentItemKey(conv.agent, conv.source),
        type: "threads",
        source: conv.source,
        project: conv.project,
        projectName: conv.projectName,
        needsAnswer: Boolean(conv.pendingQuestion),
        running: conv.running,
        unreadCount: conversationUnread(conv.agent, conv.runId, conv.source),
        label: conv.title || "Recent thread",
        subtitle: conv.agentDisplayName ?? conv.agent,
      });
    }
    return list;
  }, [
    allCustomChats,
    includeHidden,
    allPinnedChats,
    sections,
    newChatAgents,
    chatFolders,
    starredUsers,
    allActiveThreads,
    roomUnread,
    conversationUnread,
    agentUnread,
  ]);

  // Complete pickable catalog for the Chat Folders modal (includes unstarred agents and all
  // paired fleet users so search inside the folder editor finds everything).
  const pickerFolderItems = useMemo<ChatFolderPickableItem[]>(() => {
    const list: ChatFolderPickableItem[] = [...allFolderItems];
    const seenKeys = new Set(list.map((item) => item.folderKey));
    for (const agent of newChatAgents) {
      const folderKey = folderAgentItemKey(agent.name, agent.source);
      if (seenKeys.has(folderKey)) continue;
      seenKeys.add(folderKey);
      list.push({
        folderKey,
        type: "agents",
        source: agent.source,
        project: agent.project,
        running: agent.running,
        label: agent.displayName ?? agent.name,
        subtitle: agent.source ?? "This machine",
      });
    }
    for (const userSource of customChatSources) {
      const profiles = userProfilesBySource.get(sourceKey(userSource));
      for (const node of fleetUsersBySource.get(sourceKey(userSource)) ?? []) {
        const folderKey = folderUserItemKey(node.petname, userSource);
        if (seenKeys.has(folderKey)) continue;
        seenKeys.add(folderKey);
        const resolved = resolveUserDisplay(
          node.petname,
          node.nickname.trim() || node.petname,
          profiles?.get(node.petname.toLowerCase()),
        );
        list.push({
          folderKey,
          type: "users",
          source: userSource,
          label: resolved.displayName,
          subtitle: userSource
            ? `@${resolved.username || node.petname} · ${userSource}`
            : `@${resolved.username || node.petname}`,
        });
      }
    }
    return list;
  }, [allFolderItems, newChatAgents, customChatSources, fleetUsersBySource, userProfilesBySource]);

  folderCandidatesByKeyRef.current = new Map(allFolderItems.map((item) => [item.folderKey, item]));

  const folderBadges = useMemo(() => {
    const map = new Map<string, ChatFolderBadge>();
    for (const folder of chatFolders) {
      map.set(folder.id, computeFolderBadge(folder, allFolderItems));
    }
    return map;
  }, [chatFolders, allFolderItems]);

  const allBadge = useMemo<ChatFolderBadge>(() => {
    let attentionCount = 0;
    let runningCount = 0;
    for (const item of allFolderItems) {
      if (item.needsAnswer) attentionCount += 1;
      if (item.running) runningCount += 1;
    }
    return {
      attentionCount,
      runningCount,
      unreadCount: totalUnread,
      totalCount: allFolderItems.length,
    };
  }, [allFolderItems, totalUnread]);

  const availableRemoteNodes = useMemo(
    () => fleetNodes.filter((n) => !n.locked).map((n) => n.node),
    [fleetNodes],
  );
  const availableProjects = useMemo(() => {
    const set = new Set<string>();
    for (const agent of newChatAgents) {
      if (agent.project?.trim()) set.add(agent.project.trim());
    }
    for (const conv of conversations) {
      const p = (conv.projectName ?? conv.project)?.trim();
      if (p) set.add(p);
    }
    return [...set].sort((a, b) => a.localeCompare(b));
  }, [newChatAgents, conversations]);

  const folderCustomChats = useMemo(() => {
    if (!activeFolder) return visibleCustomChats;
    return visibleCustomChats.filter((room) =>
      matchesChatFolder(activeFolder, {
        folderKey: folderRoomItemKey(room.id, room.source),
        type: "rooms",
        source: room.source,
      }),
    );
  }, [activeFolder, visibleCustomChats]);

  const folderPinnedChats = useMemo(() => {
    if (!activeFolder) return pinnedChats;
    return pinnedChats.filter((conv) =>
      matchesChatFolder(activeFolder, {
        folderKey: folderPinnedItemKey(conv),
        agentFolderKey: folderAgentItemKey(conv.agent, conv.source),
        type: "pinned",
        source: conv.source,
        project: conv.project,
        projectName: conv.projectName,
      }),
    );
  }, [activeFolder, pinnedChats]);

  const folderSections = useMemo(() => {
    if (!activeFolder) return sections;
    const out: ConversationSection[] = [];
    for (const section of sections) {
      if (section.agent) {
        const meta = section.agent;
        if (
          matchesChatFolder(activeFolder, {
            folderKey: folderAgentItemKey(meta.name, meta.source),
            type: "agents",
            source: meta.source,
            project: meta.record?.project,
          })
        ) {
          out.push(section);
        }
        continue;
      }
      const matchingConvs = section.conversations.filter((conv) =>
        matchesChatFolder(activeFolder, {
          folderKey: folderAgentItemKey(conv.agent, conv.source),
          type: "agents",
          source: conv.source,
          project: conv.project,
          projectName: conv.projectName,
        }),
      );
      if (matchingConvs.length > 0) {
        out.push({ ...section, conversations: matchingConvs });
      }
    }
    return out;
  }, [activeFolder, sections]);

  const folderStarredUsers = useMemo(() => {
    if (!activeFolder) return starredUsers;
    const out: StarredUserItem[] = starredUsers.filter((user) =>
      matchesChatFolder(activeFolder, {
        folderKey: folderUserItemKey(user.petname, user.source),
        type: "users",
        source: user.source,
      }),
    );
    const seen = new Set(out.map((u) => folderUserItemKey(u.petname, u.source)));
    for (const userSource of customChatSources) {
      const profiles = userProfilesBySource.get(sourceKey(userSource));
      for (const node of fleetUsersBySource.get(sourceKey(userSource)) ?? []) {
        const folderKey = folderUserItemKey(node.petname, userSource);
        if (seen.has(folderKey) || !activeFolder.include_items.includes(folderKey)) continue;
        const resolved = resolveUserDisplay(
          node.petname,
          node.nickname.trim() || node.petname,
          profiles?.get(node.petname.toLowerCase()),
        );
        if (
          searchText &&
          !`${resolved.displayName} ${resolved.username ?? ""} ${node.petname} ${userSource ?? ""}`
            .toLocaleLowerCase()
            .includes(searchText)
        ) {
          continue;
        }
        seen.add(folderKey);
        out.push({
          petname: node.petname,
          source: userSource,
          label: resolved.displayName,
          active: Boolean(node.active),
          node,
        });
      }
    }
    return out;
  }, [
    activeFolder,
    starredUsers,
    customChatSources,
    fleetUsersBySource,
    userProfilesBySource,
    searchText,
  ]);

  const folderActiveThreads = useMemo(() => {
    if (!activeFolder) return activeThreads;
    const pool = usesDedicatedFolderThreads ? dedicatedFolderThreads : activeThreads;
    return pool.filter((conv) =>
      matchesChatFolder(activeFolder, {
        folderKey: folderThreadItemKey(conv),
        agentFolderKey: folderAgentItemKey(conv.agent, conv.source),
        type: "threads",
        source: conv.source,
        project: conv.project,
        projectName: conv.projectName,
      }),
    );
  }, [activeFolder, usesDedicatedFolderThreads, dedicatedFolderThreads, activeThreads]);

  const hasMoreFolderThreads =
    usesDedicatedFolderThreads &&
    folderThreadSpecs.some((spec, idx) => {
      if (!spec.plan.enabled) return false;
      return sourceHasMoreOlderThreads(
        folderThreadsResults[idx]?.data,
        Boolean(exhaustedFolderThreadSources[sourceKey(spec.source)]),
      );
    });

  const loadMoreFolderThreads = () => {
    if (loadingMoreFolderThreads) return;
    const targets = folderThreadSpecs
      .map((spec, idx) => {
        if (!spec.plan.enabled) return null;
        const key = sourceKey(spec.source);
        const headRows = folderThreadsResults[idx]?.data;
        if (!sourceHasMoreOlderThreads(headRows, Boolean(exhaustedFolderThreadSources[key]))) {
          return null;
        }
        const cursor = nextOlderThreadsCursor(
          headRows ?? [],
          olderFolderThreadsBySource[key] ?? [],
        );
        return { spec, key, cursor };
      })
      .filter((entry): entry is NonNullable<typeof entry> => entry !== null);
    if (targets.length === 0) return;

    folderLoadMoreAbortRef.current?.abort();
    const controller = new AbortController();
    folderLoadMoreAbortRef.current = controller;
    const requestScope = folderThreadsScopeKey;
    setLoadingMoreFolderThreads(true);

    void Promise.allSettled(
      targets.map(async ({ spec, key, cursor }) => {
        const fetched = await getActiveThreads(controller.signal, spec.source, {
          recentMs: ACTIVE_THREAD_RECENT_MS,
          beforeLastActivity: cursor.beforeLastActivity,
          beforeId: cursor.beforeId,
          limit: ACTIVE_THREADS_PAGE_SIZE + 1,
          ...(spec.plan.agents !== undefined ? { agents: spec.plan.agents } : {}),
          filter: activeThreadsFilter,
          ...(includeHidden ? { hidden: "include" as const } : {}),
        });
        return { key, fetched };
      }),
    ).then((outcomes) => {
      if (controller.signal.aborted || folderThreadsScopeRef.current !== requestScope) return;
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
        setOlderFolderThreadsBySource((current) => {
          const updated = { ...current };
          for (const [key, pageRows] of Object.entries(nextOlder)) {
            updated[key] = mergeThreadPages(current[key] ?? [], pageRows);
          }
          return updated;
        });
      }
      if (anyExhaustedChange) {
        setExhaustedFolderThreadSources((current) => ({ ...current, ...nextExhausted }));
      }
      setLoadingMoreFolderThreads(false);
    });
  };

  const activeThreadsHasMore = usesDedicatedFolderThreads
    ? hasMoreFolderThreads
    : hasMoreActiveThreads;
  const activeThreadsLoadingMore = usesDedicatedFolderThreads
    ? loadingMoreFolderThreads
    : loadingMoreActiveThreads;
  const handleLoadMoreActiveThreads = usesDedicatedFolderThreads
    ? loadMoreFolderThreads
    : loadMoreActiveThreads;

  type UnifiedSidebarItem =
    | { kind: "section"; key: string; section: ConversationSection }
    | {
        kind: "room";
        key: string;
        room: (typeof folderCustomChats)[number];
        updatedAt: number;
      }
    | { kind: "pinned"; key: string; conversation: Conversation };

  const unifiedItems = useMemo<UnifiedSidebarItem[]>(() => {
    const items: UnifiedSidebarItem[] = [];
    for (const room of folderCustomChats) {
      items.push({
        kind: "room",
        key: customChatItemKey(room.id, room.source),
        room,
        updatedAt: room.updated_at,
      });
    }
    for (const conversation of folderPinnedChats) {
      items.push({
        kind: "pinned",
        key: pinnedChatItemKey(conversation),
        conversation,
      });
    }
    for (const section of folderSections) {
      items.push({ kind: "section", key: section.key, section });
    }
    return orderUnifiedSidebarItems(items, activeOrder, group);
  }, [activeOrder, group, folderCustomChats, folderPinnedChats, folderSections]);

  const draggableKeys = useMemo(
    () =>
      unifiedItems
        .filter((item) => item.kind !== "section" || item.section.agent !== undefined)
        .map((item) => item.key),
    [unifiedItems],
  );
  orderedKeysRef.current = draggableKeys;

  const draggedSection = agentDrag
    ? folderSections.find((section) => section.key === agentDrag.key)
    : undefined;
  const draggedRoom = agentDrag
    ? folderCustomChats.find((room) => customChatItemKey(room.id, room.source) === agentDrag.key)
    : undefined;
  const draggedPinned = agentDrag
    ? folderPinnedChats.find((conversation) => pinnedChatItemKey(conversation) === agentDrag.key)
    : undefined;
  const count = folderSections.reduce((total, section) => total + section.conversations.length, 0);
  const hasVisibleContent =
    folderCustomChats.length > 0 ||
    folderPinnedChats.length > 0 ||
    folderStarredUsers.length > 0 ||
    (group === "agent" ? folderSections.length > 0 || folderActiveThreads.length > 0 : count > 0);
  const canDragItems = !searchText && (draggableKeys.length > 1 || chatFolders.length > 0);
  const sourceCount = Number(sources.local) + sources.nodes.length;

  const openFindAgent = (
    mode: "browse" | "custom" = "browse",
    initialSelected: CustomChatParticipant[] = [],
  ) => {
    dismissMenus();
    markFindAgentSeen();
    setFindDialogMode(mode);
    setFindInitialSelected(initialSelected);
    setFindAgentOpen(true);
  };

  async function renameCustomRoom(roomId: string, title: string, source?: string) {
    setCustomActionError(null);
    try {
      const updated = await updateCustomChat({ id: roomId, title }, source);
      queryClient.setQueryData(chatQueryKeys.customChat(roomId, source), updated);
      await queryClient.invalidateQueries({ queryKey: chatQueryKeys.customChats(source) });
    } catch (error) {
      setCustomActionError(errorText(error));
      throw error;
    }
  }

  async function hideCustomRoom(roomId: string, hidden: boolean, source?: string) {
    setCustomActionError(null);
    const listKey = chatQueryKeys.customChats(source);
    const previous = queryClient.getQueryData<CustomChatSummary[]>(listKey);
    queryClient.setQueryData(listKey, (current: CustomChatSummary[] | undefined) =>
      current?.map((room) => (room.id === roomId ? { ...room, hidden } : room)),
    );
    try {
      const updated = await updateCustomChat({ id: roomId, hidden }, source);
      queryClient.setQueryData(chatQueryKeys.customChat(roomId, source), updated);
      await queryClient.invalidateQueries({ queryKey: listKey });
      if (
        hidden &&
        !includeHidden &&
        activeCustomChatId === roomId &&
        activeCustomChatSource === source
      ) {
        navigate("/chats", { replace: true });
      }
    } catch (error) {
      queryClient.setQueryData(listKey, previous);
      setCustomActionError(errorText(error));
      throw error;
    }
  }

  async function deleteCustomRoom(roomId: string, source?: string) {
    setCustomActionError(null);
    try {
      await deleteCustomChat(roomId, source);
      removeSavedCustomChat(roomId, source);
      const key = customChatItemKey(roomId, source);
      if (agentOrder.includes(key)) {
        setAgentOrder(agentOrder.filter((entry) => entry !== key));
      }
      await queryClient.invalidateQueries({ queryKey: chatQueryKeys.customChats(source) });
      if (activeCustomChatId === roomId && activeCustomChatSource === source) {
        navigate("/chats", { replace: true });
      }
      // Dropped any earlier, the chat would be asked for again by its page, if that is open.
      queryClient.removeQueries({ queryKey: chatQueryKeys.customChat(roomId, source) });
    } catch (error) {
      setCustomActionError(errorText(error));
      throw error;
    }
  }

  async function openDirectUserChat(user: StarredUserItem) {
    const hub = user.source;
    const guardKey = `${hub ?? ""}:${user.petname.trim().toLowerCase()}`;
    if (!user.petname.trim() || openingDirectUserRef.current.has(guardKey)) return;
    openingDirectUserRef.current.add(guardKey);
    setCustomActionError(null);
    try {
      const sourceIndex = customChatSources.indexOf(hub);
      const hubRooms = sourceIndex >= 0 ? (customChatsResults[sourceIndex]?.data ?? []) : [];
      const existing = findDirectUserRoom(hubRooms, user.petname);
      if (existing) {
        if (existing.hidden) {
          const updated = await updateCustomChat({ id: existing.id, hidden: false }, hub);
          queryClient.setQueryData(chatQueryKeys.customChat(existing.id, hub), updated);
          await queryClient.invalidateQueries({ queryKey: chatQueryKeys.customChats(hub) });
        }
        navigate(customChatHref(existing.id, hub));
        return;
      }
      const view = await createCustomChat(
        {
          title: user.label,
          participants: [{ kind: "user", id: user.petname, label: user.label }],
        },
        hub,
      );
      await queryClient.invalidateQueries({ queryKey: chatQueryKeys.customChats(hub) });
      navigate(customChatHref(view.room.id, hub));
    } catch (error) {
      setCustomActionError(errorText(error));
    } finally {
      openingDirectUserRef.current.delete(guardKey);
    }
  }

  function unstarPinnedChat(conversation: Conversation) {
    dismissMenus();
    const key = pinnedChatItemKey(conversation);
    if (agentOrder.includes(key)) {
      setAgentOrder(agentOrder.filter((entry) => entry !== key));
    }
    void starChat(conversation, false);
  }

  const openChatContextTarget = (target: ChatContextTarget | null) => {
    if (target) setCustomContextTarget(null);
    setContextTarget(target);
  };
  const openAgentContextTarget = (target: AgentContextTarget | null) => {
    if (target) setCustomContextTarget(null);
    setAgentContextTarget(target);
  };

  const handleHideChat = async (ref: ConversationRef, hidden = true) => {
    if (hidden && !includeHidden) {
      const targetKey = `${sourceKey(ref.source)}:${ref.agent}:${ref.runId}`;
      setOlderFolderThreadsBySource((current) => {
        let changed = false;
        const updated: Record<string, Conversation[]> = {};
        for (const [src, rows] of Object.entries(current)) {
          const next = rows.filter(
            (row) => `${sourceKey(row.source)}:${row.agent}:${row.runId}` !== targetKey,
          );
          if (next.length !== rows.length) changed = true;
          updated[src] = next;
        }
        return changed ? updated : current;
      });
    }
    return hideChat(ref, hidden);
  };

  const sectionActionsRef = useRef<SidebarSectionActions>({
    sectionRefs,
    suppressClickKeyRef,
    hoverPopoverRef,
    isDraggingAny: () => Boolean(agentDrag),
    beginAgentDrag,
    setContextTarget: openChatContextTarget,
    setAgentContextTarget: openAgentContextTarget,
    openConversation,
    openAgent,
    newConversationOn,
    hideChat: handleHideChat,
    loadMore,
  });
  sectionActionsRef.current = {
    sectionRefs,
    suppressClickKeyRef,
    hoverPopoverRef,
    isDraggingAny: () => Boolean(agentDrag),
    beginAgentDrag,
    setContextTarget: openChatContextTarget,
    setAgentContextTarget: openAgentContextTarget,
    openConversation,
    openAgent,
    newConversationOn,
    hideChat: handleHideChat,
    loadMore,
  };

  const hasQuery = Boolean(query.trim());
  const activeConversationHref = active ? conversationHref(active) : null;
  const activeIsPinned = Boolean(
    !activeCustomChatId && active && pinnedChats.some((conv) => sameConversation(conv, active)),
  );
  const activeThreadHref =
    active &&
    activeConversationHref &&
    folderActiveThreads.some((conversation) => sameConversation(conversation, active))
      ? activeConversationHref
      : null;

  return (
    <aside data-slot="app-chat-sidebar" className="flex h-full min-h-0 min-w-0 flex-col">
      <div id={navigationId} className="flex min-h-0 flex-1 flex-col">
        <div className="mb-2 flex shrink-0 items-center gap-1 px-1 pt-3 md:pt-0">
          <div className="mr-auto flex min-w-0 items-center gap-1.5 pl-1">
            <h2 className="text-sm font-semibold">Chats</h2>
            {totalUnread > 0 && (
              <span
                data-slot="app-chats-total-unread-badge"
                title={unreadMessagesAriaLabel(totalUnread)}
                aria-label={unreadMessagesAriaLabel(totalUnread)}
                className="bg-brand text-brand-foreground inline-flex h-4.5 min-w-4.5 shrink-0 items-center justify-center rounded-full px-1.5 text-[10px] font-semibold tabular-nums"
              >
                {formatUnreadBadge(totalUnread)}
              </span>
            )}
          </div>
          <NodeSelector mobileOnly />
          {totalUnread > 0 && (
            <Button
              variant="ghost"
              size="icon"
              data-slot="app-chats-mark-all-read"
              className="text-muted-foreground hover:text-foreground size-7 shrink-0"
              aria-label="Mark all chats as read"
              title="Mark all chats as read"
              onClick={() => {
                dismissMenus();
                void markAllRead("all");
              }}
            >
              <CheckCheck aria-hidden="true" className="size-3.5" />
            </Button>
          )}
          <Button
            variant="ghost"
            size="icon"
            className={cn(
              "size-7 shrink-0",
              activeFolder
                ? "text-foreground bg-foreground/8"
                : "text-muted-foreground hover:text-foreground",
            )}
            aria-label="Chat folders"
            title={activeFolder ? `Chat folders (${activeFolder.name})` : "Chat folders"}
            onClick={() => {
              dismissMenus();
              setFoldersDialog({ open: true });
            }}
          >
            <FolderKanban aria-hidden="true" className="size-3.5" />
          </Button>
        </div>

        <div className="relative mb-2 shrink-0">
          <Search
            aria-hidden="true"
            className="text-muted-foreground pointer-events-none absolute top-2.5 left-2.5 size-3.5"
          />
          <input
            type="search"
            aria-label="Search conversations"
            placeholder="Search chats"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            className="border-input/60 bg-background/40 placeholder:text-muted-foreground focus-visible:ring-ring h-8 w-full rounded-md border py-1 pr-2 pl-8 text-xs outline-none focus-visible:ring-2"
          />
        </div>

        {chatFolders.length > 0 && (
          <ChatFolderTabs
            folders={chatFolders}
            activeFolderId={activeFolderId}
            badges={folderBadges}
            allBadge={allBadge}
            dropTargetFolderId={dropTargetFolderId}
            folderTabRefs={folderTabRefs}
            onSelectFolder={setActiveFolderId}
            onEditFolder={(folderId) => {
              dismissMenus();
              setFoldersDialog({ open: true, editFolderId: folderId });
            }}
            onMoveFolder={(folderId, delta) => {
              updateChatFolders(moveChatFolder(chatFolders, folderId, delta));
            }}
            onDeleteFolder={(folderId) => {
              if (activeFolderId === folderId) setActiveFolderId(ALL_FOLDER_ID);
              deleteChatFolder(folderId);
            }}
          />
        )}

        {(customActionError || localCustomChatsResult?.isError) && (
          <div
            role="alert"
            className="border-destructive/30 bg-destructive/8 text-destructive mb-2 flex items-start gap-1.5 rounded-md border px-2 py-1.5 text-[11px]"
          >
            <span className="min-w-0 flex-1">
              {customActionError ?? `Custom chats: ${errorText(localCustomChatsResult?.error)}`}
            </span>
            {customActionError ? (
              <button
                type="button"
                aria-label="Dismiss error"
                className="text-destructive/80 hover:text-destructive shrink-0 rounded p-0.5"
                onClick={() => setCustomActionError(null)}
              >
                <X aria-hidden="true" className="size-3" />
              </button>
            ) : (
              <button
                type="button"
                className="shrink-0 font-medium underline underline-offset-2"
                onClick={() =>
                  void queryClient.refetchQueries({
                    queryKey: chatQueryKeys.customChats(undefined),
                  })
                }
              >
                Retry
              </button>
            )}
          </div>
        )}

        {/* A machine that stops answering is reported in the event log; the list keeps what it has. */}
        <nav
          aria-label="Conversations"
          aria-busy={isLoading}
          className="chat-sidebar-scroll min-h-0 flex-1 overflow-y-auto overscroll-contain [overflow-anchor:none]"
        >
          {unifiedItems.map((item) => {
            if (item.kind === "room") {
              const isDragging = agentDrag?.key === item.key;
              const canDragRoom = canDragItems;
              return (
                <CustomChatSidebarRow
                  key={item.key}
                  room={item.room}
                  unreadCount={roomUnread(item.room.id, item.room.source, item.room.unread_count)}
                  agentsByKey={agentsByKey}
                  userProfiles={userProfilesBySource.get(sourceKey(item.room.source))}
                  fleetUsers={fleetUsersBySource.get(sourceKey(item.room.source))}
                  viewerId={viewerIdBySource.get(sourceKey(item.room.source))}
                  itemKey={item.key}
                  isActive={
                    activeCustomChatId === item.room.id &&
                    activeCustomChatSource === item.room.source
                  }
                  isDragging={isDragging}
                  dragHeight={isDragging ? agentDrag.rect.height : undefined}
                  canDrag={canDragRoom}
                  sectionRefs={sectionRefs}
                  suppressClickKeyRef={suppressClickKeyRef}
                  onBeginDrag={beginAgentDrag}
                  onOpenRoom={(roomId, source) => navigate(customChatHref(roomId, source))}
                  onContextMenu={(room, event) => {
                    dismissMenus();
                    setCustomContextTarget({
                      kind: "room",
                      room,
                      x: event.x,
                      y: event.y,
                      trigger: event.trigger,
                    });
                  }}
                />
              );
            }

            if (item.kind === "pinned") {
              const isDragging = agentDrag?.key === item.key;
              const canDragPinned = canDragItems;
              const isPinnedActive = Boolean(
                !activeCustomChatId && active && sameConversation(item.conversation, active),
              );
              return (
                <PinnedChatSidebarRow
                  key={item.key}
                  conversation={item.conversation}
                  unreadCount={conversationUnread(
                    item.conversation.agent,
                    item.conversation.runId,
                    item.conversation.source,
                  )}
                  agentsByKey={agentsByKey}
                  itemKey={item.key}
                  isActive={isPinnedActive}
                  isDragging={isDragging}
                  dragHeight={isDragging ? agentDrag.rect.height : undefined}
                  canDrag={canDragPinned}
                  sourceCount={sourceCount}
                  now={now}
                  sectionRefs={sectionRefs}
                  suppressClickKeyRef={suppressClickKeyRef}
                  onBeginDrag={beginAgentDrag}
                  onOpen={openConversation}
                  onUnstar={unstarPinnedChat}
                  onContextMenu={(conversation, event) => {
                    dismissMenus();
                    openChatContextTarget({
                      conversation,
                      x: event.x,
                      y: event.y,
                      trigger: event.trigger,
                    });
                  }}
                />
              );
            }

            const section = item.section;
            const sectionKey = `${group}:${filter}:${section.key}`;
            const agentMeta = section.agent;
            const isSelectedAgent =
              !activeCustomChatId &&
              !activeIsPinned &&
              !activeThreadHref &&
              agentMeta !== undefined &&
              (active
                ? active.agent === agentMeta.name && active.source === agentMeta.source
                : selectedAgent === agentMeta.name && activeSource === agentMeta.source);
            const isComposingForAgent = agentMeta !== undefined && !active && isSelectedAgent;
            const activeHref =
              active &&
              activeConversationHref &&
              section.conversations.some((conversation) => sameConversation(conversation, active))
                ? activeConversationHref
                : null;
            const isDragging = agentMeta !== undefined && agentDrag?.key === section.key;
            const canDragAgent = agentMeta !== undefined && canDragItems;
            return (
              <ConversationSectionItem
                key={section.key}
                section={section}
                sectionKey={sectionKey}
                group={group}
                hasQuery={hasQuery}
                isSelectedAgent={isSelectedAgent}
                isComposingForAgent={isComposingForAgent}
                activeHref={activeHref}
                isDragging={isDragging}
                dragHeight={isDragging ? agentDrag.rect.height : undefined}
                canDragAgent={canDragAgent}
                sourceCount={sourceCount}
                now={now}
                conversationUnread={conversationUnread}
                actionsRef={sectionActionsRef}
              />
            );
          })}

          <StarredUsersSection
            starredUsers={folderStarredUsers}
            userProfilesBySource={userProfilesBySource}
            onOpenUser={(user) => void openDirectUserChat(user)}
            onUserContextMenu={(user, event) => {
              dismissMenus();
              setCustomContextTarget({
                kind: "user",
                user,
                x: event.x,
                y: event.y,
                trigger: event.trigger,
              });
            }}
            onUnstarUser={(user) => toggleFeaturedUser(user.petname, user.source)}
          />

          <ActiveThreadsSection
            activeThreads={folderActiveThreads}
            agentsByKey={agentsByKey}
            activeHref={activeThreadHref}
            sourceCount={sourceCount}
            now={now}
            showDivider={unifiedItems.length > 0 || folderStarredUsers.length > 0}
            conversationUnread={conversationUnread}
            hasMore={activeThreadsHasMore}
            loadingMore={activeThreadsLoadingMore}
            onLoadMore={handleLoadMoreActiveThreads}
            actionsRef={sectionActionsRef}
          />

          {!hasVisibleContent &&
            (activeFolder && !hasQuery ? (
              <div className="px-3 py-8 text-center">
                <p className="text-sm font-medium">No chats in “{activeFolder.name}”</p>
                <p className="text-muted-foreground mt-1 text-xs">
                  Add chats or rules to this folder, or drag any chat onto its tab.
                </p>
                <div className="mt-3 flex items-center justify-center gap-2">
                  <Button
                    type="button"
                    size="sm"
                    variant="secondary"
                    onClick={() => setFoldersDialog({ open: true, editFolderId: activeFolder.id })}
                  >
                    Edit folder
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    onClick={() => setActiveFolderId(ALL_FOLDER_ID)}
                  >
                    All chats
                  </Button>
                </div>
              </div>
            ) : (
              <SidebarEmptyState
                isLoading={isLoading}
                conversationCount={conversations.length}
                hasQuery={hasQuery}
                indexFailing={indexFailing}
                filter={filter}
                group={group}
                onOpenFindAgent={() => openFindAgent("browse")}
              />
            ))}
        </nav>

        <div className="border-border/60 mt-2 flex shrink-0 items-center gap-1 border-t pt-2">
          <button
            ref={findAgentRef}
            type="button"
            data-slot="app-find-agent"
            className={cn(
              "focus-visible:ring-ring flex min-w-0 flex-1 items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs font-medium outline-none transition-colors focus-visible:ring-2 focus-visible:ring-inset",
              (hasUserConfig && !seenFindAgent) ||
                (noStarredAgents &&
                  starredUsers.length === 0 &&
                  visibleCustomChats.length === 0 &&
                  pinnedChats.length === 0)
                ? "bg-amber-500/12 text-foreground ring-2 ring-amber-500/60 hover:bg-amber-500/18"
                : "text-muted-foreground hover:bg-foreground/5 hover:text-foreground",
            )}
            onClick={() => openFindAgent("browse")}
          >
            <Search aria-hidden="true" className="size-3.5 shrink-0" />
            <span className="truncate">Find agent or user</span>
          </button>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className="text-muted-foreground size-7 shrink-0 hover:text-foreground"
            aria-label="New custom chat"
            title="New custom chat"
            onClick={() => openFindAgent("custom")}
          >
            <MessageSquarePlus aria-hidden="true" className="size-3.5" />
          </Button>
        </div>
      </div>

      {contextTarget && (
        <ChatContextMenu
          key={conversationHref(contextTarget.conversation)}
          target={contextTarget}
          onClose={() => setContextTarget(null)}
          onCreateFolderWithItem={(item) => setFoldersDialog({ open: true, createWithItem: item })}
        />
      )}
      {agentContextTarget && (
        <AgentContextMenu
          key={JSON.stringify([
            agentContextTarget.agent.source ?? "",
            agentContextTarget.agent.name,
          ])}
          target={agentContextTarget}
          onClose={() => setAgentContextTarget(null)}
          onCreateFolderWithItem={(item) => setFoldersDialog({ open: true, createWithItem: item })}
        />
      )}
      {customContextTarget && (
        <CustomChatContextMenu
          key={
            customContextTarget.kind === "room"
              ? customChatItemKey(customContextTarget.room.id, customContextTarget.room.source)
              : `user:${customContextTarget.user.petname}`
          }
          target={customContextTarget}
          userProfiles={
            customContextTarget.kind === "room"
              ? userProfilesBySource.get(sourceKey(customContextTarget.room.source))
              : undefined
          }
          onClose={() => setCustomContextTarget(null)}
          onOpenRoom={(roomId, source) => navigate(customChatHref(roomId, source))}
          onRenameRoom={renameCustomRoom}
          onHideRoom={hideCustomRoom}
          onDeleteRoom={deleteCustomRoom}
          onOpenUser={(user) => void openDirectUserChat(user)}
          onCreateCustomChatWithUser={(user) =>
            openFindAgent("custom", [
              {
                kind: "user",
                id: user.petname,
                label: user.label,
                ...(user.source ? { source: user.source } : {}),
              },
            ])
          }
          onUnstarUser={(user) => toggleFeaturedUser(user.petname, user.source)}
          onCreateFolderWithItem={(item) => setFoldersDialog({ open: true, createWithItem: item })}
        />
      )}
      {foldersDialog.open && (
        <ChatFoldersDialog
          folders={chatFolders}
          items={pickerFolderItems}
          remoteNodes={availableRemoteNodes}
          projects={availableProjects}
          initialEditFolderId={foldersDialog.editFolderId}
          initialCreateWithItem={foldersDialog.createWithItem}
          onSaveFolder={saveChatFolder}
          onDeleteFolder={(folderId) => {
            if (activeFolderId === folderId) setActiveFolderId(ALL_FOLDER_ID);
            deleteChatFolder(folderId);
          }}
          onReorderFolders={updateChatFolders}
          onSelectFolder={setActiveFolderId}
          onClose={() => setFoldersDialog({ open: false })}
        />
      )}
      {findAgentOpen && (
        <FindAgentDialog
          anchor={findAgentRef}
          initialMode={findDialogMode}
          initialSelected={findInitialSelected}
          onClose={() => setFindAgentOpen(false)}
        />
      )}
      {hasUserConfig && !seenFindAgent && !noStarredAgents && !findAgentOpen && (
        <FindAgentHintArrow />
      )}
      {agentDrag && draggedSection?.agent && (
        <AgentDragPreview drag={agentDrag} agent={draggedSection.agent} />
      )}
      {agentDrag && draggedRoom && (
        <CustomChatDragPreview
          drag={agentDrag}
          room={draggedRoom}
          agentsByKey={agentsByKey}
          userProfiles={userProfilesBySource.get(sourceKey(draggedRoom.source))}
          fleetUsers={fleetUsersBySource.get(sourceKey(draggedRoom.source))}
          viewerId={viewerIdBySource.get(sourceKey(draggedRoom.source))}
        />
      )}
      {agentDrag && draggedPinned && (
        <PinnedChatDragPreview
          drag={agentDrag}
          conversation={draggedPinned}
          agentsByKey={agentsByKey}
          sourceCount={sourceCount}
        />
      )}
      <AgentMachinePopover handleRef={hoverPopoverRef} hidden={Boolean(agentDrag)} />
    </aside>
  );
}

import { useEffect, useId, useMemo, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useLocation, useNavigate } from "react-router-dom";
import { Filter, MessageSquarePlus, Plus, Search, X } from "lucide-react";

import { Button, cn, useLocalStorageState } from "@design-system/ui";

import { errorText } from "../lib/app-chat-errors";
import type { Conversation } from "../lib/app-chat";
import { useChatList } from "../lib/app-chat-list";
import { chatQueryKeys, customChatRouteId } from "../lib/app-chat-queries";
import { useChatSelection } from "../lib/app-chat-selection";
import {
  agentRunningKey,
  createCustomChat,
  customChatHref,
  deleteCustomChat,
  findDirectUserRoom,
  listCustomChats,
  removeSavedCustomChat,
  savedCustomChats,
  updateCustomChat,
  type CustomChatParticipant,
} from "../lib/custom-chats";
import { loadUsers, usersKey } from "../lib/users";
import {
  activeThreadConversations,
  conversationFilters,
  conversationSections,
  orderUnifiedSidebarItems,
  pinnedChatItemKey,
  pinnedConversations,
  type ConversationSection,
} from "../lib/app-chat-sidebar";
import {
  agentOrderPreferenceKey,
  agentOrderStorageCodec,
  sameConversation,
} from "../lib/app-chat-sources";
import { conversationHref } from "../lib/app-chat-transcript";

import { AgentContextMenu, type AgentContextTarget } from "./AgentContextMenu";
import { ChatContextMenu, type ChatContextTarget } from "./ChatContextMenu";
import { CustomChatContextMenu, type CustomChatContextTarget } from "./CustomChatContextMenu";
import { FindAgentDialog } from "./FindAgentDialog";
import { NodeSelector } from "./NodeSelector";
import { ActiveThreadsSection } from "./chat-sidebar/ActiveThreadsSection";
import { AgentDragPreview } from "./chat-sidebar/AgentCardContent";
import { AgentMachinePopover } from "./chat-sidebar/AgentMachinePopover";
import { ConversationSectionItem } from "./chat-sidebar/ConversationSectionItem";
import {
  CUSTOM_CHAT_KEY_PREFIX,
  CustomChatDragPreview,
  CustomChatSidebarRow,
  StarredUsersSection,
  customChatItemKey,
  type StarredUserItem,
} from "./chat-sidebar/CustomChatsSection";
import { PinnedChatDragPreview, PinnedChatSidebarRow } from "./chat-sidebar/PinnedChatRow";
import { SidebarEmptyState } from "./chat-sidebar/SidebarEmptyState";
import { SidebarFilterMenu } from "./chat-sidebar/SidebarFilterMenu";
import {
  sameSection,
  type AgentMachinePopoverHandle,
  type SidebarSectionActions,
} from "./chat-sidebar/sidebar-utils";
import { useAgentDrag } from "./chat-sidebar/useAgentDrag";

export function AppChatSidebar() {
  const {
    active,
    agent: selectedAgent,
    activeSource,
    sources,
    newChatAgents,
    agentsLoading,
    featuredAgents,
    featuredUsers,
    updateFeaturedAgents,
    toggleFeaturedUser,
    filter,
    includeHidden,
    group,
    openConversation,
    openAgent,
    newConversation,
    newConversationOn,
  } = useChatSelection();
  const {
    conversations,
    activeThreads: loadedActiveThreads,
    isLoading,
    indexFailing,
    sourceStates,
    loadMore,
    hideChat,
    starChat,
  } = useChatList();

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
  const [filterMenuOpen, setFilterMenuOpen] = useState(false);
  const [findAgentOpen, setFindAgentOpen] = useState(false);
  const [findDialogMode, setFindDialogMode] = useState<"browse" | "custom">("browse");
  const [findInitialSelected, setFindInitialSelected] = useState<CustomChatParticipant[]>([]);
  const [customActionError, setCustomActionError] = useState<string | null>(null);
  const [now, setNow] = useState(Date.now);
  const openingDirectUserRef = useRef(new Set<string>());
  const { pathname } = useLocation();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const activeCustomChatId = customChatRouteId(pathname);

  // Custom chats and paired fleet users always live on this machine so they stay visible across
  // all selected machine views and can combine agents from multiple machines.
  const customChatsQuery = useQuery({
    queryKey: chatQueryKeys.customChats(undefined),
    queryFn: ({ signal }) => listCustomChats(signal),
    refetchInterval: 5_000,
    retry: false,
    initialData: () => savedCustomChats()?.data,
    initialDataUpdatedAt: () => savedCustomChats()?.savedAt,
  });
  const fleetUsersQuery = useQuery({
    queryKey: usersKey(undefined),
    queryFn: loadUsers(undefined),
    staleTime: 30_000,
    retry: false,
  });

  const agentsByKey = useMemo(
    () => new Map(newChatAgents.map((a) => [agentRunningKey(a.name, a.source), a])),
    [newChatAgents],
  );

  const searchText = query.trim().toLocaleLowerCase();
  const visibleCustomChats = useMemo(() => {
    const rooms = (customChatsQuery.data ?? []).filter(
      (room) => includeHidden || !room.hidden || room.id === activeCustomChatId,
    );
    if (!searchText) return rooms;
    return rooms.filter((room) =>
      [
        room.title,
        ...room.participants.map((p) => `${p.label} ${p.id}`),
        room.last_message?.text ?? "",
      ]
        .join(" ")
        .toLocaleLowerCase()
        .includes(searchText),
    );
  }, [customChatsQuery.data, includeHidden, activeCustomChatId, searchText]);

  const starredUsers = useMemo<StarredUserItem[]>(() => {
    const nodesByPetname = new Map(
      (fleetUsersQuery.data?.nodes ?? []).map((node) => [node.petname, node]),
    );
    return featuredUsers
      .map((entry): StarredUserItem => {
        const sep = entry.indexOf(":");
        const source = sep === -1 ? undefined : entry.slice(0, sep);
        const petname = sep === -1 ? entry : entry.slice(sep + 1);
        const node = nodesByPetname.get(petname);
        return {
          petname,
          source,
          label: node?.nickname.trim() || petname,
          active: Boolean(node?.active),
          node,
        };
      })
      .filter((item) => {
        if (!searchText) return true;
        return `${item.label} ${item.petname}`.toLocaleLowerCase().includes(searchText);
      });
  }, [featuredUsers, fleetUsersQuery.data, searchText]);

  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 30_000);
    return () => window.clearInterval(timer);
  }, []);

  // Prune deleted custom:<id> keys from agentOrder once a live server list has loaded.
  useEffect(() => {
    if (!customChatsQuery.isFetchedAfterMount || !customChatsQuery.isSuccess) return;
    const validKeys = new Set(customChatsQuery.data.map((room) => customChatItemKey(room.id)));
    const pruned = agentOrder.filter(
      (key) => !key.startsWith(CUSTOM_CHAT_KEY_PREFIX) || validKeys.has(key),
    );
    if (pruned.length !== agentOrder.length) {
      setAgentOrder(pruned);
    }
  }, [
    customChatsQuery.isFetchedAfterMount,
    customChatsQuery.isSuccess,
    customChatsQuery.data,
    agentOrder,
    setAgentOrder,
  ]);

  const hoverPopoverRef = useRef<AgentMachinePopoverHandle>(null);
  const filterRef = useRef<HTMLButtonElement>(null);
  const findAgentRef = useRef<HTMLButtonElement>(null);
  const navigationId = useId();

  const effectiveAgentOrder = useMemo(() => {
    if (agentOrder.length > 0) return agentOrder;
    return featuredAgents.map((id) => {
      const sep = id.indexOf(":");
      return sep === -1
        ? JSON.stringify(["", id])
        : JSON.stringify([id.slice(0, sep), id.slice(sep + 1)]);
    });
  }, [agentOrder, featuredAgents]);

  const dismissMenus = () => {
    setFilterMenuOpen(false);
    setContextTarget(null);
    setAgentContextTarget(null);
    setCustomContextTarget(null);
  };

  const orderedKeysRef = useRef<string[]>([]);
  const { agentDrag, sectionRefs, suppressClickKeyRef, beginAgentDrag } = useAgentDrag({
    orderedKeysRef,
    query,
    effectiveAgentOrder,
    featuredAgents,
    setAgentOrder,
    updateFeaturedAgents,
    onDragStart: () => {
      dismissMenus();
      hoverPopoverRef.current?.hide();
    },
  });

  const noStarredAgents =
    group === "agent" &&
    filter === "starred" &&
    !agentsLoading &&
    !newChatAgents.some((item) => item.starred);

  const dragPreviewOrder = agentDrag?.previewOrder;
  const stableSectionsRef = useRef(new Map<string, ConversationSection>());
  const sections = useMemo(() => {
    const raw = noStarredAgents
      ? []
      : conversationSections(conversations, sourceStates, group, query, {
          agents: newChatAgents,
          filter,
          agentOrder: dragPreviewOrder ?? effectiveAgentOrder,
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
  ]);
  const activeOrder = dragPreviewOrder ?? effectiveAgentOrder;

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

  type UnifiedSidebarItem =
    | { kind: "section"; key: string; section: ConversationSection }
    | {
        kind: "room";
        key: string;
        room: (typeof visibleCustomChats)[number];
        updatedAt: number;
      }
    | { kind: "pinned"; key: string; conversation: Conversation };

  const unifiedItems = useMemo<UnifiedSidebarItem[]>(() => {
    const items: UnifiedSidebarItem[] = [];
    for (const room of visibleCustomChats) {
      items.push({
        kind: "room",
        key: customChatItemKey(room.id),
        room,
        updatedAt: room.updated_at,
      });
    }
    for (const conversation of pinnedChats) {
      items.push({
        kind: "pinned",
        key: pinnedChatItemKey(conversation),
        conversation,
      });
    }
    for (const section of sections) {
      items.push({ kind: "section", key: section.key, section });
    }
    return orderUnifiedSidebarItems(items, activeOrder, group);
  }, [activeOrder, group, visibleCustomChats, pinnedChats, sections]);

  const draggableKeys = useMemo(
    () =>
      unifiedItems
        .filter((item) => item.kind !== "section" || item.section.agent !== undefined)
        .map((item) => item.key),
    [unifiedItems],
  );
  orderedKeysRef.current = draggableKeys;

  const activeThreads = useMemo(
    () =>
      group === "agent" && !noStarredAgents
        ? activeThreadConversations(loadedActiveThreads, query, now)
        : [],
    [group, noStarredAgents, loadedActiveThreads, query, now],
  );

  const draggedSection = agentDrag
    ? sections.find((section) => section.key === agentDrag.key)
    : undefined;
  const draggedRoom = agentDrag
    ? visibleCustomChats.find((room) => customChatItemKey(room.id) === agentDrag.key)
    : undefined;
  const draggedPinned = agentDrag
    ? pinnedChats.find((conversation) => pinnedChatItemKey(conversation) === agentDrag.key)
    : undefined;
  const count = sections.reduce((total, section) => total + section.conversations.length, 0);
  const hasVisibleContent =
    visibleCustomChats.length > 0 ||
    pinnedChats.length > 0 ||
    starredUsers.length > 0 ||
    (group === "agent" ? sections.length > 0 || activeThreads.length > 0 : count > 0);
  const sourceCount = Number(sources.local) + sources.nodes.length;

  const filterLabel = conversationFilters.find((option) => option.value === filter)?.label;
  const currentFilter = includeHidden ? `${filterLabel}, including hidden` : filterLabel;
  const closeFilterMenu = (restoreFocus = true) => {
    if (restoreFocus) filterRef.current?.focus();
    setFilterMenuOpen(false);
  };
  const openFindAgent = (
    mode: "browse" | "custom" = "browse",
    initialSelected: CustomChatParticipant[] = [],
  ) => {
    dismissMenus();
    setFindDialogMode(mode);
    setFindInitialSelected(initialSelected);
    setFindAgentOpen(true);
  };

  async function renameCustomRoom(roomId: string, title: string) {
    setCustomActionError(null);
    try {
      const updated = await updateCustomChat({ id: roomId, title });
      queryClient.setQueryData(chatQueryKeys.customChat(roomId, undefined), updated);
      await queryClient.invalidateQueries({ queryKey: chatQueryKeys.customChats(undefined) });
    } catch (error) {
      setCustomActionError(errorText(error));
      throw error;
    }
  }

  async function hideCustomRoom(roomId: string, hidden: boolean) {
    setCustomActionError(null);
    const listKey = chatQueryKeys.customChats(undefined);
    const previous = queryClient.getQueryData<typeof customChatsQuery.data>(listKey);
    queryClient.setQueryData(listKey, (current: typeof customChatsQuery.data) =>
      current?.map((room) => (room.id === roomId ? { ...room, hidden } : room)),
    );
    try {
      const updated = await updateCustomChat({ id: roomId, hidden });
      queryClient.setQueryData(chatQueryKeys.customChat(roomId, undefined), updated);
      await queryClient.invalidateQueries({ queryKey: listKey });
      if (hidden && !includeHidden && activeCustomChatId === roomId) {
        navigate("/chats", { replace: true });
      }
    } catch (error) {
      queryClient.setQueryData(listKey, previous);
      setCustomActionError(errorText(error));
      throw error;
    }
  }

  async function deleteCustomRoom(roomId: string) {
    setCustomActionError(null);
    try {
      await deleteCustomChat(roomId);
      removeSavedCustomChat(roomId);
      queryClient.removeQueries({ queryKey: chatQueryKeys.customChat(roomId, undefined) });
      const key = customChatItemKey(roomId);
      if (agentOrder.includes(key)) {
        setAgentOrder(agentOrder.filter((entry) => entry !== key));
      }
      await queryClient.invalidateQueries({ queryKey: chatQueryKeys.customChats(undefined) });
      if (activeCustomChatId === roomId) {
        navigate("/chats", { replace: true });
      }
    } catch (error) {
      setCustomActionError(errorText(error));
      throw error;
    }
  }

  async function openDirectUserChat(user: StarredUserItem) {
    const guardKey = user.petname.trim().toLowerCase();
    if (!guardKey || openingDirectUserRef.current.has(guardKey)) return;
    openingDirectUserRef.current.add(guardKey);
    setCustomActionError(null);
    try {
      const existing = findDirectUserRoom(customChatsQuery.data ?? [], user.petname);
      if (existing) {
        if (existing.hidden) {
          const updated = await updateCustomChat({ id: existing.id, hidden: false });
          queryClient.setQueryData(chatQueryKeys.customChat(existing.id, undefined), updated);
          await queryClient.invalidateQueries({ queryKey: chatQueryKeys.customChats(undefined) });
        }
        navigate(customChatHref(existing.id));
        return;
      }
      const view = await createCustomChat({
        title: user.label,
        participants: [{ kind: "user", id: user.petname, label: user.label }],
      });
      await queryClient.invalidateQueries({ queryKey: chatQueryKeys.customChats(undefined) });
      navigate(customChatHref(view.room.id));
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

  const sectionActionsRef = useRef<SidebarSectionActions>({
    sectionRefs,
    suppressClickKeyRef,
    hoverPopoverRef,
    isDraggingAny: () => Boolean(agentDrag),
    beginAgentDrag,
    setFilterMenuOpen,
    setContextTarget: openChatContextTarget,
    setAgentContextTarget: openAgentContextTarget,
    openConversation,
    openAgent,
    newConversationOn,
    hideChat,
    loadMore,
  });
  sectionActionsRef.current = {
    sectionRefs,
    suppressClickKeyRef,
    hoverPopoverRef,
    isDraggingAny: () => Boolean(agentDrag),
    beginAgentDrag,
    setFilterMenuOpen,
    setContextTarget: openChatContextTarget,
    setAgentContextTarget: openAgentContextTarget,
    openConversation,
    openAgent,
    newConversationOn,
    hideChat,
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
    activeThreads.some((conversation) => sameConversation(conversation, active))
      ? activeConversationHref
      : null;

  return (
    <aside data-slot="app-chat-sidebar" className="flex h-full min-h-0 min-w-0 flex-col">
      <div id={navigationId} className="flex min-h-0 flex-1 flex-col">
        <div className="mb-2 flex shrink-0 items-center gap-1 px-1 pt-3 md:pt-0">
          <h2 className="mr-auto pl-1 text-sm font-semibold">Chats</h2>
          <NodeSelector mobileOnly />
          <Button
            ref={filterRef}
            variant="ghost"
            size="icon"
            className={cn(
              "size-7 shrink-0",
              filter === "all" && !includeHidden
                ? "text-muted-foreground"
                : "text-foreground bg-foreground/8",
            )}
            aria-label="Filter conversations"
            title={currentFilter}
            aria-haspopup="menu"
            aria-expanded={filterMenuOpen}
            onClick={() => setFilterMenuOpen((current) => !current)}
          >
            <Filter aria-hidden="true" className="size-3.5" />
          </Button>
          <Button
            variant="ghost"
            size="icon"
            className="text-muted-foreground size-7 shrink-0 hover:text-foreground"
            aria-label="New conversation"
            title="New conversation"
            onClick={() => newConversation()}
          >
            <Plus aria-hidden="true" className="size-4" />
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

        {(customActionError || customChatsQuery.isError) && (
          <div
            role="alert"
            className="border-destructive/30 bg-destructive/8 text-destructive mb-2 flex items-start gap-1.5 rounded-md border px-2 py-1.5 text-[11px]"
          >
            <span className="min-w-0 flex-1">
              {customActionError ?? `Custom chats: ${errorText(customChatsQuery.error)}`}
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
                onClick={() => void customChatsQuery.refetch()}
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
          className="min-h-0 flex-1 overflow-y-auto overscroll-contain"
        >
          {unifiedItems.map((item) => {
            if (item.kind === "room") {
              const isDragging = agentDrag?.key === item.key;
              const canDragRoom = !hasQuery && draggableKeys.length > 1;
              return (
                <CustomChatSidebarRow
                  key={item.key}
                  room={item.room}
                  agentsByKey={agentsByKey}
                  itemKey={item.key}
                  isActive={activeCustomChatId === item.room.id}
                  isDragging={isDragging}
                  dragHeight={isDragging ? agentDrag.rect.height : undefined}
                  canDrag={canDragRoom}
                  sectionRefs={sectionRefs}
                  suppressClickKeyRef={suppressClickKeyRef}
                  onBeginDrag={beginAgentDrag}
                  onOpenRoom={(roomId) => navigate(customChatHref(roomId))}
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
              const canDragPinned = !hasQuery && draggableKeys.length > 1;
              const isPinnedActive = Boolean(
                !activeCustomChatId && active && sameConversation(item.conversation, active),
              );
              return (
                <PinnedChatSidebarRow
                  key={item.key}
                  conversation={item.conversation}
                  agentsByKey={agentsByKey}
                  itemKey={item.key}
                  isActive={isPinnedActive}
                  isDragging={isDragging}
                  dragHeight={isDragging ? agentDrag.rect.height : undefined}
                  canDrag={canDragPinned}
                  sourceCount={sourceCount}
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
            const canDragAgent = agentMeta !== undefined && !hasQuery && draggableKeys.length > 1;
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
                actionsRef={sectionActionsRef}
              />
            );
          })}

          <StarredUsersSection
            starredUsers={starredUsers}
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
            activeThreads={activeThreads}
            activeHref={activeThreadHref}
            sourceCount={sourceCount}
            now={now}
            actionsRef={sectionActionsRef}
          />

          {!hasVisibleContent && (
            <SidebarEmptyState
              isLoading={isLoading}
              conversationCount={conversations.length}
              hasQuery={hasQuery}
              indexFailing={indexFailing}
              filter={filter}
              group={group}
              onOpenFindAgent={() => openFindAgent("browse")}
              onChangeFilter={() => filterRef.current?.click()}
            />
          )}
        </nav>

        <div className="border-border/60 mt-2 flex shrink-0 items-center gap-1 border-t pt-2">
          <button
            ref={findAgentRef}
            type="button"
            data-slot="app-find-agent"
            className={cn(
              "focus-visible:ring-ring flex min-w-0 flex-1 items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs font-medium outline-none transition-colors focus-visible:ring-2 focus-visible:ring-inset",
              noStarredAgents &&
                starredUsers.length === 0 &&
                visibleCustomChats.length === 0 &&
                pinnedChats.length === 0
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
        />
      )}
      {customContextTarget && (
        <CustomChatContextMenu
          key={
            customContextTarget.kind === "room"
              ? `room:${customContextTarget.room.id}`
              : `user:${customContextTarget.user.petname}`
          }
          target={customContextTarget}
          onClose={() => setCustomContextTarget(null)}
          onOpenRoom={(roomId) => navigate(customChatHref(roomId))}
          onRenameRoom={renameCustomRoom}
          onHideRoom={hideCustomRoom}
          onDeleteRoom={deleteCustomRoom}
          onOpenUser={(user) => void openDirectUserChat(user)}
          onCreateCustomChatWithUser={(user) =>
            openFindAgent("custom", [{ kind: "user", id: user.petname, label: user.label }])
          }
          onUnstarUser={(user) => toggleFeaturedUser(user.petname, user.source)}
        />
      )}
      {filterMenuOpen && <SidebarFilterMenu anchor={filterRef} onClose={closeFilterMenu} />}
      {findAgentOpen && (
        <FindAgentDialog
          anchor={findAgentRef}
          initialMode={findDialogMode}
          initialSelected={findInitialSelected}
          onClose={() => setFindAgentOpen(false)}
        />
      )}
      {agentDrag && draggedSection?.agent && (
        <AgentDragPreview drag={agentDrag} agent={draggedSection.agent} />
      )}
      {agentDrag && draggedRoom && (
        <CustomChatDragPreview drag={agentDrag} room={draggedRoom} agentsByKey={agentsByKey} />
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

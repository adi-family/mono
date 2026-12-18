import { useEffect, useId, useMemo, useRef, useState } from "react";
import { Filter, Plus, Search } from "lucide-react";

import { Button, cn, useLocalStorageState } from "@design-system/ui";

import { useChatList } from "../lib/app-chat-list";
import { useChatSelection } from "../lib/app-chat-selection";
import {
  activeThreadConversations,
  conversationFilters,
  conversationSections,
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
import { FindAgentDialog } from "./FindAgentDialog";
import { NodeSelector } from "./NodeSelector";
import { ActiveThreadsSection } from "./chat-sidebar/ActiveThreadsSection";
import { AgentDragPreview } from "./chat-sidebar/AgentCardContent";
import { AgentMachinePopover } from "./chat-sidebar/AgentMachinePopover";
import { ConversationSectionItem } from "./chat-sidebar/ConversationSectionItem";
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
    updateFeaturedAgents,
    filter,
    includeHidden,
    group,
    openConversation,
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
  } = useChatList();

  const [contextTarget, setContextTarget] = useState<ChatContextTarget | null>(null);
  const [agentContextTarget, setAgentContextTarget] = useState<AgentContextTarget | null>(null);
  const [query, setQuery] = useState("");
  const [agentOrder, setAgentOrder] = useLocalStorageState<string[]>(
    agentOrderPreferenceKey,
    [],
    agentOrderStorageCodec,
  );
  const [filterMenuOpen, setFilterMenuOpen] = useState(false);
  const [findAgentOpen, setFindAgentOpen] = useState(false);
  const [now, setNow] = useState(Date.now);

  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 30_000);
    return () => window.clearInterval(timer);
  }, []);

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
  };

  const sectionsRef = useRef<ConversationSection[]>([]);
  const { agentDrag, sectionRefs, suppressClickKeyRef, beginAgentDrag } = useAgentDrag({
    sectionsRef,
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
  sectionsRef.current = sections;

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
  const count = sections.reduce((total, section) => total + section.conversations.length, 0);
  const hasVisibleContent =
    group === "agent" ? sections.length > 0 || activeThreads.length > 0 : count > 0;
  const sourceCount = Number(sources.local) + sources.nodes.length;

  const filterLabel = conversationFilters.find((option) => option.value === filter)?.label;
  const currentFilter = includeHidden ? `${filterLabel}, including hidden` : filterLabel;
  const closeFilterMenu = (restoreFocus = true) => {
    if (restoreFocus) filterRef.current?.focus();
    setFilterMenuOpen(false);
  };
  const openFindAgent = () => {
    dismissMenus();
    setFindAgentOpen(true);
  };

  const sectionActionsRef = useRef<SidebarSectionActions>({
    sectionRefs,
    suppressClickKeyRef,
    hoverPopoverRef,
    isDraggingAny: () => Boolean(agentDrag),
    beginAgentDrag,
    setFilterMenuOpen,
    setContextTarget,
    setAgentContextTarget,
    openConversation,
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
    setContextTarget,
    setAgentContextTarget,
    openConversation,
    newConversationOn,
    hideChat,
    loadMore,
  };

  const hasQuery = Boolean(query.trim());
  const activeConversationHref = active ? conversationHref(active) : null;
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

        {/* A machine that stops answering is reported in the event log; the list keeps what it has. */}
        <nav
          aria-label="Conversations"
          aria-busy={isLoading}
          className="min-h-0 flex-1 overflow-y-auto overscroll-contain"
        >
          {sections.map((section) => {
            const sectionKey = `${group}:${filter}:${section.key}`;
            const agentMeta = section.agent;
            const isSelectedAgent =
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
            const canDragAgent = agentMeta !== undefined && !hasQuery && sections.length > 1;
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
              onOpenFindAgent={openFindAgent}
              onChangeFilter={() => filterRef.current?.click()}
            />
          )}
        </nav>

        <div className="border-border/60 mt-2 shrink-0 border-t pt-2">
          <button
            ref={findAgentRef}
            type="button"
            data-slot="app-find-agent"
            className={cn(
              "focus-visible:ring-ring flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs font-medium outline-none transition-colors focus-visible:ring-2 focus-visible:ring-inset",
              noStarredAgents
                ? "bg-amber-500/12 text-foreground ring-2 ring-amber-500/60 hover:bg-amber-500/18"
                : "text-muted-foreground hover:bg-foreground/5 hover:text-foreground",
            )}
            onClick={openFindAgent}
          >
            <Search aria-hidden="true" className="size-3.5 shrink-0" />
            <span>Find agent</span>
          </button>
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
      {filterMenuOpen && <SidebarFilterMenu anchor={filterRef} onClose={closeFilterMenu} />}
      {findAgentOpen && (
        <FindAgentDialog anchor={findAgentRef} onClose={() => setFindAgentOpen(false)} />
      )}
      {agentDrag && draggedSection?.agent && (
        <AgentDragPreview drag={agentDrag} agent={draggedSection.agent} />
      )}
      <AgentMachinePopover handleRef={hoverPopoverRef} hidden={Boolean(agentDrag)} />
    </aside>
  );
}

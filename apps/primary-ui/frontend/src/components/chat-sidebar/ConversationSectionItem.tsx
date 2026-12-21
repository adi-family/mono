import { memo, useState, type RefObject } from "react";
import { ChevronDown } from "lucide-react";

import { cn } from "@design-system/ui";

import type { ConversationGroup, ConversationSection } from "../../lib/app-chat-sidebar";
import { sourceName } from "../../lib/app-chat-sources";
import { conversationHref } from "../../lib/app-chat-transcript";
import { AgentCardContent } from "./AgentCardContent";
import { ConversationRow } from "./ConversationRow";
import { SidebarDragLines } from "./SidebarDragLines";
import { isContextMenuKey, type SidebarSectionActions } from "./sidebar-utils";

export const ConversationSectionItem = memo(function ConversationSectionItem({
  section,
  sectionKey,
  group,
  hasQuery,
  isSelectedAgent,
  activeHref,
  isDragging,
  dragHeight,
  canDragAgent,
  sourceCount,
  now,
  actionsRef,
}: {
  section: ConversationSection;
  sectionKey: string;
  group: ConversationGroup;
  hasQuery: boolean;
  isSelectedAgent: boolean;
  isComposingForAgent?: boolean;
  activeHref: string | null;
  isDragging: boolean;
  dragHeight: number | undefined;
  canDragAgent: boolean;
  sourceCount: number;
  now: number;
  actionsRef: RefObject<SidebarSectionActions>;
}) {
  const [collapsedMap, setCollapsedMap] = useState<Record<string, boolean>>({});
  const [visibleCountMap, setVisibleCountMap] = useState<Record<string, number>>({});

  const agentMeta = section.agent;
  const isCollapsed = !hasQuery && (collapsedMap[sectionKey] ?? false);
  const localLimit = group === "machine" ? (visibleCountMap[sectionKey] ?? 5) : undefined;

  const visibleConversations =
    agentMeta || hasQuery || localLimit === undefined
      ? section.conversations
      : section.conversations.slice(0, localLimit);

  const hiddenCount = Math.max(0, section.conversations.length - visibleConversations.length);
  const remaining =
    hiddenCount +
    section.pages.reduce((total, page) => total + Math.max(0, page.total - page.loaded), 0);

  const toggleCollapsed = () =>
    setCollapsedMap((current) => ({ ...current, [sectionKey]: !isCollapsed }));

  return (
    <section
      ref={(node) => {
        if (node) actionsRef.current.sectionRefs.current.set(section.key, node);
        else actionsRef.current.sectionRefs.current.delete(section.key);
      }}
      data-slot="app-conversation-group"
      data-agent={agentMeta?.name}
      data-source={agentMeta ? (agentMeta.source ?? "") : undefined}
      className={cn(
        "relative transition-transform duration-150 ease-out",
        agentMeta ? "mb-0" : "mb-2 last:mb-0",
      )}
      aria-label={section.label}
    >
      {section.label && agentMeta ? (
        <h3>
          {isDragging ? (
            <div
              data-slot="app-agent-drop-slot"
              aria-hidden="true"
              style={{ height: dragHeight }}
              className="border-ring/50 bg-muted/40 rounded-lg border-2 border-dashed transition-all duration-100"
            />
          ) : (
            <div
              data-slot="app-agent-card"
              className={cn(
                "group hover:bg-foreground/5 flex w-full min-w-0 cursor-pointer items-center gap-1.5 rounded-lg py-1.5 pr-2 pl-1.5 transition-colors",
                canDragAgent && "select-none",
                isSelectedAgent && "bg-foreground/6",
              )}
              onMouseEnter={(event) => {
                if (actionsRef.current.isDraggingAny()) return;
                const bounds = event.currentTarget.getBoundingClientRect();
                actionsRef.current.hoverPopoverRef.current?.show({
                  key: section.key,
                  machine: sourceName(agentMeta.source),
                  left: bounds.right + 8,
                  top: bounds.top + bounds.height / 2,
                });
              }}
              onMouseLeave={() => {
                actionsRef.current.hoverPopoverRef.current?.hide(section.key);
              }}
              onPointerDown={(event) => {
                if (canDragAgent) actionsRef.current.beginAgentDrag(event, section.key, true);
              }}
              onContextMenu={(event) => {
                if (!agentMeta.record) return;
                event.preventDefault();
                actionsRef.current.setFilterMenuOpen(false);
                actionsRef.current.setContextTarget(null);
                actionsRef.current.setAgentContextTarget({
                  agent: agentMeta.record,
                  x: event.clientX,
                  y: event.clientY,
                  trigger: event.currentTarget,
                });
              }}
            >
              {canDragAgent && <SidebarDragLines />}
              <button
                type="button"
                draggable={false}
                data-slot="app-agent-open"
                className="focus-visible:ring-ring flex min-w-0 flex-1 cursor-pointer items-center gap-2 rounded-md text-left outline-none focus-visible:ring-2"
                onClick={() => {
                  if (actionsRef.current.suppressClickKeyRef.current === section.key) return;
                  if (agentMeta.launchable)
                    actionsRef.current.newConversationOn(agentMeta.source, agentMeta.name);
                  else actionsRef.current.openAgent(agentMeta.source, agentMeta.name);
                }}
                onKeyDown={(event) => {
                  if (agentMeta.record && isContextMenuKey(event)) {
                    event.preventDefault();
                    actionsRef.current.setFilterMenuOpen(false);
                    actionsRef.current.setContextTarget(null);
                    const bounds = event.currentTarget.getBoundingClientRect();
                    actionsRef.current.setAgentContextTarget({
                      agent: agentMeta.record,
                      x: bounds.left,
                      y: bounds.bottom,
                      trigger: event.currentTarget,
                    });
                  }
                }}
              >
                <AgentCardContent agent={agentMeta} />
              </button>
            </div>
          )}
        </h3>
      ) : (
        section.label && (
          <h3 className="mb-1">
            <button
              type="button"
              data-slot="app-conversation-group-toggle"
              aria-expanded={!isCollapsed}
              className="text-foreground/80 hover:bg-foreground/5 focus-visible:ring-ring flex w-full min-w-0 items-center gap-1.5 rounded-md px-1 py-1.5 text-left text-[11px] font-semibold outline-none focus-visible:ring-2 focus-visible:ring-inset"
              onClick={toggleCollapsed}
            >
              <ChevronDown
                aria-hidden="true"
                className={cn("size-3.5 shrink-0", isCollapsed && "-rotate-90")}
              />
              <span className="min-w-0 truncate" title={section.label}>
                {section.label}
              </span>
            </button>
          </h3>
        )
      )}
      {!agentMeta && (
        <div
          hidden={isCollapsed || isDragging}
          className={cn(section.label && "border-border/60 ml-2 border-l pl-2")}
        >
          <ul className="space-y-0.5">
            {visibleConversations.map((conversation) => {
              const href = conversationHref(conversation);
              return (
                <ConversationRow
                  key={href}
                  conversation={conversation}
                  compact={false}
                  group={group}
                  isActive={activeHref !== null && href === activeHref}
                  sourceCount={sourceCount}
                  now={now}
                  actionsRef={actionsRef}
                />
              );
            })}
          </ul>
          {remaining > 0 && !hasQuery && (
            <button
              type="button"
              className="text-muted-foreground focus-visible:ring-ring hover:text-foreground mt-1 rounded px-2 py-1.5 text-left text-[11px] outline-none focus-visible:ring-2"
              data-slot="app-conversation-group-more"
              onClick={() => {
                if (localLimit !== undefined && hiddenCount > 0)
                  setVisibleCountMap((current) => ({
                    ...current,
                    [sectionKey]: localLimit + 5,
                  }));
                if (hiddenCount === 0)
                  section.pages.forEach((page) => {
                    if (page.total > page.loaded)
                      actionsRef.current.loadMore(page.source, page.agent ?? page.project);
                  });
              }}
            >
              Load more · {remaining} older
            </button>
          )}
        </div>
      )}
    </section>
  );
});

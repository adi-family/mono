import {
  memo,
  useEffect,
  useId,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
  type RefObject,
} from "react";
import { createPortal } from "react-dom";
import {
  Check,
  ChevronDown,
  Eye,
  EyeOff,
  Filter,
  MessageCircle,
  Plus,
  Search,
  Star,
} from "lucide-react";

import { Button, cn, useLocalStorageState } from "@design-system/ui";

import { agentFeatureId, type Conversation } from "../lib/app-chat";
import { useChatSelection } from "../lib/app-chat-selection";
import { useChatList } from "../lib/app-chat-list";
import { agentLoadMoreSize, agentPageSize } from "../lib/app-chat-queries";
import { useChatThread } from "../lib/app-chat-thread";
import {
  activeThreadConversations,
  conversationAge,
  conversationFilters,
  conversationGroups,
  conversationSections,
  reorderAgentKeys,
  type AgentSectionStatus,
  type ConversationGroup,
  type ConversationSection,
} from "../lib/app-chat-sidebar";
import {
  agentOrderPreferenceKey,
  agentOrderStorageCodec,
  sameConversation,
  sourceName,
} from "../lib/app-chat-sources";
import { conversationHref } from "../lib/app-chat-transcript";
import { setEventLogOpen } from "../lib/event-log";

import { AgentAvatar } from "./AgentAvatar";
import { AgentContextMenu, type AgentContextTarget } from "./AgentContextMenu";
import { ChatContextMenu, type ChatContextTarget } from "./ChatContextMenu";
import { FindAgentDialog } from "./FindAgentDialog";
import { NodeSelector } from "./NodeSelector";

const menuItemClass =
  "focus:bg-accent hover:bg-accent flex min-h-8 w-full items-center gap-2 rounded-sm px-2 py-1.5 text-left text-xs outline-none disabled:opacity-50 disabled:hover:bg-transparent";

function FilterMenu({
  anchor,
  onClose,
}: {
  anchor: RefObject<HTMLButtonElement | null>;
  onClose: (restoreFocus?: boolean) => void;
}) {
  const { filter, setFilter, includeHidden, setIncludeHidden, group, setGroup } =
    useChatSelection();
  const element = useRef<HTMLDivElement>(null);
  const [position, setPosition] = useState({ left: 0, top: 0 });

  useLayoutEffect(() => {
    const bounds = anchor.current?.getBoundingClientRect();
    if (bounds)
      setPosition({
        left: Math.max(8, Math.min(bounds.left, window.innerWidth - 248)),
        top: bounds.bottom + 5,
      });
    const selected =
      element.current?.querySelector<HTMLButtonElement>('[aria-checked="true"]:not(:disabled)') ??
      element.current?.querySelector<HTMLButtonElement>('[role^="menuitem"]:not(:disabled)');
    selected?.focus();
  }, [anchor]);

  useEffect(() => {
    const outside = (event: PointerEvent) => {
      if (
        event.target instanceof Node &&
        !element.current?.contains(event.target) &&
        !anchor.current?.contains(event.target)
      )
        onClose(false);
    };
    const reposition = () => onClose(false);
    document.addEventListener("pointerdown", outside);
    window.addEventListener("resize", reposition);
    return () => {
      document.removeEventListener("pointerdown", outside);
      window.removeEventListener("resize", reposition);
    };
  }, [anchor, onClose]);

  return createPortal(
    <div
      ref={element}
      data-slot="app-chat-menu"
      role="menu"
      aria-label="Conversation filters"
      className="bg-popover text-popover-foreground border-border fixed z-50 max-h-[70svh] w-60 overflow-y-auto rounded-md border p-1 shadow-md"
      style={position}
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          onClose();
        } else if (["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) {
          event.preventDefault();
          const items = [
            ...(element.current?.querySelectorAll<HTMLElement>(
              '[role^="menuitem"]:not(:disabled)',
            ) ?? []),
          ];
          const current = items.indexOf(document.activeElement as HTMLElement);
          const next =
            event.key === "Home"
              ? 0
              : event.key === "End"
                ? items.length - 1
                : (current + (event.key === "ArrowDown" ? 1 : -1) + items.length) % items.length;
          items[next]?.focus();
        } else if (event.key === "Tab") onClose();
      }}
    >
      <p className="text-muted-foreground px-2 py-1.5 text-[11px] font-medium">Show sessions</p>
      {conversationFilters.map((option) => (
        <button
          key={option.value}
          type="button"
          role="menuitemradio"
          aria-checked={filter === option.value}
          className={menuItemClass}
          onClick={() => {
            setFilter(option.value);
            onClose();
          }}
        >
          <Check
            aria-hidden="true"
            className={cn("size-3.5 shrink-0", filter !== option.value && "invisible")}
          />
          {option.label}
        </button>
      ))}
      {/* A box rather than a tick alone: it widens whichever choice above is selected, and is not one of them. */}
      <button
        type="button"
        role="menuitemcheckbox"
        aria-checked={includeHidden}
        data-slot="app-chat-include-hidden"
        className={menuItemClass}
        onClick={() => {
          setIncludeHidden(!includeHidden);
          onClose();
        }}
      >
        <span
          aria-hidden="true"
          className={cn(
            "flex size-3.5 shrink-0 items-center justify-center rounded-lg border",
            includeHidden ? "bg-primary border-primary text-primary-foreground" : "border-input",
          )}
        >
          {includeHidden && <Check className="size-3" strokeWidth={3} />}
        </span>
        Include hidden
      </button>
      <div role="separator" className="bg-border my-1 h-px" />
      <p className="text-muted-foreground px-2 py-1.5 text-[11px] font-medium">Group by</p>
      {conversationGroups.map((option) => (
        <button
          key={option.value}
          type="button"
          role="menuitemradio"
          aria-checked={group === option.value}
          className={menuItemClass}
          onClick={() => {
            setGroup(option.value);
            onClose();
          }}
        >
          <Check
            aria-hidden="true"
            className={cn("size-3.5 shrink-0", group !== option.value && "invisible")}
          />
          {option.label}
        </button>
      ))}
    </div>,
    document.body,
  );
}

interface HoveredAgentState {
  key: string;
  machine: string;
  left: number;
  top: number;
}

interface AgentMachinePopoverHandle {
  show: (next: HoveredAgentState) => void;
  hide: (key?: string) => void;
}

function AgentMachinePopover({
  handleRef,
  hidden,
}: {
  handleRef: RefObject<AgentMachinePopoverHandle | null>;
  hidden: boolean;
}) {
  const [hovered, setHovered] = useState<HoveredAgentState | null>(null);

  useImperativeHandle(
    handleRef,
    () => ({
      show: (next) => setHovered(next),
      hide: (key) =>
        setHovered((current) => {
          if (current === null) return null;
          if (key !== undefined && current.key !== key) return current;
          return null;
        }),
    }),
    [],
  );

  if (!hovered || hidden) return null;

  return createPortal(
    <div
      role="tooltip"
      data-slot="app-agent-machine-popover"
      style={{ left: hovered.left, top: hovered.top }}
      className="bg-popover text-popover-foreground border-border pointer-events-none fixed z-50 -translate-y-1/2 rounded-md border px-2.5 py-1 text-xs font-medium whitespace-nowrap shadow-md"
    >
      {hovered.machine}
    </div>,
    document.body,
  );
}

function agentStatusDotClass(status: AgentSectionStatus): string {
  switch (status) {
    case "needs-answer":
      return "bg-orange-500";
    case "running":
      return "bg-blue-500 motion-safe:animate-pulse";
    case "awaiting":
      return "bg-muted-foreground";
    case "active":
    case "read-only":
    case "unavailable":
      return "bg-muted-foreground/50";
  }
}

interface SidebarSectionActions {
  sectionRefs: RefObject<Map<string, HTMLElement>>;
  suppressClickKeyRef: RefObject<string | null>;
  hoverPopoverRef: RefObject<AgentMachinePopoverHandle | null>;
  isDraggingAny: () => boolean;
  beginAgentDrag: (
    event: ReactPointerEvent<HTMLElement>,
    sectionKey: string,
    isCollapsed: boolean,
  ) => void;
  setFilterMenuOpen: (open: boolean) => void;
  setContextTarget: (target: ChatContextTarget | null) => void;
  setAgentContextTarget: (target: AgentContextTarget | null) => void;
  openConversation: (conversation: Conversation) => void;
  newConversationOn: (source: string | undefined, agent: string) => void;
  hideChat: (conversation: Conversation, hidden?: boolean) => Promise<void>;
  loadMore: (source?: string, groupKey?: string) => void;
}

const ConversationSectionItem = memo(function ConversationSectionItem({
  section,
  sectionKey,
  group,
  hasQuery,
  isSelectedAgent,
  isComposingForAgent,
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
  isComposingForAgent: boolean;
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
  const defaultCollapsed = agentMeta !== undefined;
  const isCollapsed = !hasQuery && (collapsedMap[sectionKey] ?? defaultCollapsed);
  const isNativeAgentPaged = agentMeta !== undefined && section.pages.length > 0;
  const localLimit =
    group === "machine"
      ? (visibleCountMap[sectionKey] ?? 5)
      : group === "agent" && !isNativeAgentPaged
        ? (visibleCountMap[sectionKey] ?? agentPageSize)
        : undefined;
  const visibleConversations = (() => {
    if (hasQuery || localLimit === undefined) return section.conversations;
    if (group === "machine") return section.conversations.slice(0, localLimit);
    let regularShown = 0;
    return section.conversations.filter((conversation) => {
      const held =
        conversation.pendingQuestion ||
        conversation.running ||
        conversation.awaiting ||
        conversation.starred;
      if (held) return true;
      if (regularShown < localLimit) {
        regularShown += 1;
        return true;
      }
      return activeHref !== null && conversationHref(conversation) === activeHref;
    });
  })();
  const hiddenCount = Math.max(0, section.conversations.length - visibleConversations.length);
  const remaining =
    hiddenCount +
    section.pages.reduce((total, page) => total + Math.max(0, page.total - page.loaded), 0);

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
                "hover:bg-foreground/5 flex w-full min-w-0 items-center gap-1 rounded-lg px-1 py-1.5 transition-colors",
                canDragAgent && "cursor-grab select-none active:cursor-grabbing",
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
                if (canDragAgent)
                  actionsRef.current.beginAgentDrag(event, section.key, isCollapsed);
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
              <button
                type="button"
                draggable={false}
                data-slot="app-conversation-group-toggle"
                aria-expanded={!isCollapsed}
                aria-label={
                  isCollapsed
                    ? `Expand ${agentMeta.displayName}`
                    : `Collapse ${agentMeta.displayName}`
                }
                className="text-muted-foreground hover:bg-foreground/10 hover:text-foreground focus-visible:ring-ring flex size-6 shrink-0 items-center justify-center rounded-md outline-none transition-colors focus-visible:ring-2"
                onPointerDown={(event) => event.stopPropagation()}
                onClick={() =>
                  setCollapsedMap((current) => ({ ...current, [sectionKey]: !isCollapsed }))
                }
              >
                <ChevronDown
                  aria-hidden="true"
                  className={cn(
                    "size-3.5 shrink-0 transition-transform",
                    isCollapsed && "-rotate-90",
                  )}
                />
              </button>
              <button
                type="button"
                draggable={false}
                data-slot="app-agent-open"
                className={cn(
                  "focus-visible:ring-ring flex min-w-0 flex-1 items-center gap-2 rounded-md pr-1 text-left outline-none focus-visible:ring-2",
                  canDragAgent && "cursor-grab active:cursor-grabbing",
                  !agentMeta.launchable && "cursor-default",
                )}
                onClick={() => {
                  if (actionsRef.current.suppressClickKeyRef.current === section.key) return;
                  if (agentMeta.launchable)
                    actionsRef.current.newConversationOn(agentMeta.source, agentMeta.name);
                }}
                onKeyDown={(event) => {
                  if (
                    agentMeta.record &&
                    (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10"))
                  ) {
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
                <AgentAvatar
                  avatar={agentMeta.record?.avatar}
                  source={agentMeta.source}
                  size="xs"
                />
                <span className="min-w-0 flex-1">
                  <span className="flex min-w-0 items-center gap-1.5">
                    <span
                      className={cn(
                        "text-foreground min-w-0 flex-1 truncate text-[13px] leading-5",
                        agentMeta.attentionCount > 0 || agentMeta.activeCount > 0
                          ? "font-semibold"
                          : "font-normal",
                      )}
                      title={agentMeta.displayName}
                    >
                      {agentMeta.displayName}
                    </span>
                    {(agentMeta.attentionCount > 0 || agentMeta.activeCount > 0) && (
                      <span className="flex shrink-0 items-center gap-1">
                        {agentMeta.attentionCount > 0 && (
                          <span
                            data-slot="app-agent-attention-badge"
                            className="flex h-4.5 min-w-4.5 items-center justify-center rounded-full bg-orange-500 px-1 text-[10px] font-semibold text-white"
                            title={`${agentMeta.attentionCount} needing answer`}
                            aria-label={`${agentMeta.attentionCount} needing answer`}
                          >
                            {agentMeta.attentionCount}
                          </span>
                        )}
                        {agentMeta.activeCount > 0 && (
                          <span
                            data-slot="app-agent-active-badge"
                            className={cn(
                              "flex h-4.5 min-w-4.5 items-center justify-center rounded-full px-1 text-[10px] font-semibold text-white",
                              agentMeta.status === "awaiting" ? "bg-zinc-500" : "bg-blue-500",
                            )}
                            title={`${agentMeta.activeCount} running or waiting`}
                            aria-label={`${agentMeta.activeCount} running or waiting`}
                          >
                            {agentMeta.activeCount}
                          </span>
                        )}
                      </span>
                    )}
                  </span>
                  {agentMeta.statusLabel && (
                    <span
                      data-slot="app-agent-status"
                      className="text-muted-foreground mt-0.5 flex min-w-0 items-center gap-1.5 text-[11px] leading-4"
                    >
                      <span
                        aria-hidden="true"
                        className={cn(
                          "size-2 shrink-0 rounded-full",
                          agentStatusDotClass(agentMeta.status),
                        )}
                      />
                      <span className="truncate">{agentMeta.statusLabel}</span>
                    </span>
                  )}
                </span>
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
              onClick={() =>
                setCollapsedMap((current) => ({ ...current, [sectionKey]: !isCollapsed }))
              }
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
      <div
        hidden={isCollapsed || isDragging}
        className={cn(
          agentMeta
            ? "border-border/60 ml-3.5 border-l pl-2.5"
            : section.label && "border-border/60 ml-2 border-l pl-2",
        )}
      >
        <ul className="space-y-0.5">
          {visibleConversations.map((conversation) => {
            const href = conversationHref(conversation);
            const isActive = activeHref !== null && href === activeHref;
            const age = conversationAge(conversation.lastActivity, now);
            const status = conversation.pendingQuestion
              ? "Needs your answer"
              : conversation.running
                ? "Running"
                : conversation.awaiting
                  ? "Awaiting"
                  : null;
            return (
              <li key={href} className="group relative">
                <a
                  onContextMenu={(event) => {
                    event.preventDefault();
                    actionsRef.current.setFilterMenuOpen(false);
                    actionsRef.current.setAgentContextTarget(null);
                    actionsRef.current.setContextTarget({
                      conversation,
                      x: event.clientX,
                      y: event.clientY,
                      trigger: event.currentTarget,
                    });
                  }}
                  onKeyDown={(event) => {
                    if (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")) {
                      event.preventDefault();
                      actionsRef.current.setFilterMenuOpen(false);
                      actionsRef.current.setAgentContextTarget(null);
                      const bounds = event.currentTarget.getBoundingClientRect();
                      actionsRef.current.setContextTarget({
                        conversation,
                        x: bounds.left,
                        y: bounds.bottom,
                        trigger: event.currentTarget,
                      });
                    }
                  }}
                  href={href}
                  data-slot="app-conversation-link"
                  data-source={conversation.source ?? ""}
                  data-agent={conversation.agent}
                  data-run={conversation.runId}
                  data-hidden={conversation.hidden ? "" : undefined}
                  aria-current={isActive ? "page" : undefined}
                  title={conversation.title}
                  className={cn(
                    "focus-visible:ring-ring block rounded-md px-2 py-1.5 outline-none transition-colors focus-visible:ring-2 focus-visible:ring-inset group-hover:pr-8 group-focus-within:pr-8",
                    isActive
                      ? "bg-foreground/8 text-foreground"
                      : "text-muted-foreground group-hover:bg-foreground/5 group-hover:text-foreground",
                    conversation.hidden &&
                      !isActive &&
                      !conversation.pendingQuestion &&
                      "opacity-60 group-hover:opacity-100 focus-visible:opacity-100",
                  )}
                  onClick={(event) => {
                    if (
                      event.defaultPrevented ||
                      event.button !== 0 ||
                      event.metaKey ||
                      event.ctrlKey ||
                      event.shiftKey ||
                      event.altKey
                    )
                      return;
                    event.preventDefault();
                    actionsRef.current.openConversation(conversation);
                  }}
                  onAuxClick={(event) => {
                    // The middle button hides the chat. Prevented, it no longer opens the row in a new tab.
                    if (event.button !== 1) return;
                    event.preventDefault();
                    actionsRef.current.setContextTarget(null);
                    actionsRef.current.setAgentContextTarget(null);
                    actionsRef.current.setFilterMenuOpen(false);
                    void actionsRef.current.hideChat(conversation);
                  }}
                >
                  {agentMeta ? (
                    <span className="flex min-w-0 items-center gap-2">
                      <MessageCircle aria-hidden="true" className="size-3.5 shrink-0 opacity-75" />
                      <span className="min-w-0 flex-1 truncate text-xs font-medium leading-5">
                        {conversation.title}
                      </span>
                      {conversation.hidden && (
                        <EyeOff aria-label="Hidden chat" className="size-3 shrink-0" />
                      )}
                      {conversation.starred && (
                        <Star aria-label="Starred chat" className="size-3 shrink-0 fill-current" />
                      )}
                      {conversation.pendingQuestion ? (
                        <span
                          aria-hidden="true"
                          className="flex size-4.5 shrink-0 items-center justify-center rounded-full bg-orange-500 text-[10px] font-semibold text-white"
                        >
                          1
                        </span>
                      ) : status ? (
                        <span
                          className={cn(
                            "size-1.5 shrink-0 rounded-full",
                            conversation.running
                              ? "bg-blue-500 motion-safe:animate-pulse"
                              : conversation.awaiting
                                ? "bg-muted-foreground"
                                : "bg-muted-foreground/50",
                          )}
                          aria-hidden="true"
                        />
                      ) : (
                        age && (
                          <time
                            data-slot="app-conversation-time"
                            className="text-muted-foreground shrink-0 text-[10px] transition-opacity group-hover:opacity-0 group-focus-within:opacity-0"
                            dateTime={new Date(conversation.lastActivity).toISOString()}
                            title={`Last activity: ${new Date(conversation.lastActivity).toLocaleString()}`}
                            aria-label={`Last activity: ${age}`}
                          >
                            {age}
                          </time>
                        )
                      )}
                    </span>
                  ) : (
                    <>
                      <span className="flex min-w-0 items-center gap-2">
                        <span className="min-w-0 flex-1 truncate text-xs font-medium leading-5">
                          {conversation.title}
                        </span>
                        {conversation.hidden && (
                          <EyeOff aria-label="Hidden chat" className="size-3 shrink-0" />
                        )}
                        {conversation.starred && (
                          <Star
                            aria-label="Starred chat"
                            className="size-3 shrink-0 fill-current"
                          />
                        )}
                        {status && (
                          <span
                            className={cn(
                              "size-1.5 shrink-0 rounded-full",
                              conversation.pendingQuestion
                                ? "bg-orange-500"
                                : conversation.running
                                  ? "bg-blue-500 motion-safe:animate-pulse"
                                  : conversation.awaiting
                                    ? "bg-muted-foreground"
                                    : "bg-muted-foreground/50",
                            )}
                            aria-hidden="true"
                          />
                        )}
                      </span>
                      <span className="text-muted-foreground flex min-w-0 items-center gap-2 text-[11px] leading-4">
                        <span className="min-w-0 flex-1 truncate">
                          {conversation.agentDisplayName ?? conversation.agent}
                          {sourceCount > 1 && group !== "machine" && (
                            <span data-slot="app-conversation-machine">
                              {" "}
                              · {conversation.source ?? "This machine"}
                            </span>
                          )}
                        </span>
                        {age && (
                          <time
                            data-slot="app-conversation-time"
                            className="shrink-0"
                            dateTime={new Date(conversation.lastActivity).toISOString()}
                            title={`Last activity: ${new Date(conversation.lastActivity).toLocaleString()}`}
                            aria-label={`Last activity: ${age}`}
                          >
                            {age}
                          </time>
                        )}
                      </span>
                    </>
                  )}
                  {status && <span className="sr-only">{status}</span>}
                </a>
                <button
                  type="button"
                  data-slot="app-conversation-hide"
                  data-source={conversation.source ?? ""}
                  data-agent={conversation.agent}
                  data-run={conversation.runId}
                  aria-label={
                    conversation.hidden
                      ? `Unhide ${conversation.title}`
                      : `Hide ${conversation.title}`
                  }
                  title={conversation.hidden ? "Unhide chat" : "Hide chat"}
                  className="text-muted-foreground hover:bg-foreground/10 hover:text-foreground focus-visible:ring-ring pointer-events-none absolute top-1/2 right-1 flex size-6 -translate-y-1/2 items-center justify-center rounded-md opacity-0 outline-none transition-opacity group-focus-within:pointer-events-auto group-focus-within:opacity-100 group-hover:pointer-events-auto group-hover:opacity-100 focus-visible:pointer-events-auto focus-visible:opacity-100 focus-visible:ring-2"
                  onClick={(event) => {
                    event.stopPropagation();
                    actionsRef.current.setContextTarget(null);
                    actionsRef.current.setAgentContextTarget(null);
                    actionsRef.current.setFilterMenuOpen(false);
                    void actionsRef.current.hideChat(conversation, !conversation.hidden);
                  }}
                >
                  {conversation.hidden ? (
                    <Eye aria-hidden="true" className="size-3.5" />
                  ) : (
                    <EyeOff aria-hidden="true" className="size-3.5" />
                  )}
                </button>
              </li>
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
                  [sectionKey]: localLimit + (group === "agent" ? agentLoadMoreSize : 5),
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
        {agentMeta?.launchable && (
          <button
            type="button"
            data-slot="app-agent-new-chat"
            data-agent={agentMeta.name}
            data-source={agentMeta.source ?? ""}
            aria-current={isComposingForAgent ? "page" : undefined}
            className={cn(
              "focus-visible:ring-ring mt-0.5 flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs font-medium outline-none transition-colors focus-visible:ring-2 focus-visible:ring-inset",
              isComposingForAgent
                ? "bg-foreground/8 text-foreground"
                : "text-muted-foreground hover:bg-foreground/5 hover:text-foreground",
            )}
            onClick={() => actionsRef.current.newConversationOn(agentMeta.source, agentMeta.name)}
          >
            <Plus aria-hidden="true" className="size-3.5 shrink-0" />
            <span>New Chat</span>
          </button>
        )}
      </div>
    </section>
  );
});

function sameSection(prev: ConversationSection, next: ConversationSection): boolean {
  if (prev.key !== next.key || prev.label !== next.label) return false;
  if (prev.pages.length !== next.pages.length) return false;
  for (let i = 0; i < prev.pages.length; i += 1) {
    const a = prev.pages[i];
    const b = next.pages[i];
    if (
      a.source !== b.source ||
      a.agent !== b.agent ||
      a.project !== b.project ||
      a.total !== b.total ||
      a.loaded !== b.loaded
    )
      return false;
  }
  const pa = prev.agent;
  const na = next.agent;
  if (Boolean(pa) !== Boolean(na)) return false;
  if (pa && na) {
    if (
      pa.name !== na.name ||
      pa.displayName !== na.displayName ||
      pa.source !== na.source ||
      pa.starred !== na.starred ||
      pa.launchable !== na.launchable ||
      pa.status !== na.status ||
      pa.statusLabel !== na.statusLabel ||
      pa.attentionCount !== na.attentionCount ||
      pa.activeCount !== na.activeCount ||
      pa.record?.avatar !== na.record?.avatar
    )
      return false;
  }
  if (prev.conversations.length !== next.conversations.length) return false;
  for (let i = 0; i < prev.conversations.length; i += 1) {
    const a = prev.conversations[i];
    const b = next.conversations[i];
    if (
      a.agent !== b.agent ||
      a.runId !== b.runId ||
      a.source !== b.source ||
      a.title !== b.title ||
      a.lastActivity !== b.lastActivity ||
      a.running !== b.running ||
      a.awaiting !== b.awaiting ||
      a.pendingQuestion !== b.pendingQuestion ||
      a.hidden !== b.hidden ||
      a.starred !== b.starred ||
      a.agentDisplayName !== b.agentDisplayName
    )
      return false;
  }
  return true;
}

function SidebarRetryButton() {
  const { refresh } = useChatThread();
  return (
    <button
      type="button"
      className="focus-visible:ring-ring rounded underline underline-offset-4 outline-none focus-visible:ring-2"
      onClick={refresh}
    >
      Retry
    </button>
  );
}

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
  const [activeThreadsCollapsed, setActiveThreadsCollapsed] = useState(false);
  const [agentOrder, setAgentOrder] = useLocalStorageState<string[]>(
    agentOrderPreferenceKey,
    [],
    agentOrderStorageCodec,
  );
  const [agentDrag, setAgentDrag] = useState<{
    key: string;
    collapsed: boolean;
    rect: { left: number; top: number; width: number; height: number };
    dx: number;
    dy: number;
    previewOrder: string[];
  } | null>(null);
  const sectionRefs = useRef(new Map<string, HTMLElement>());
  const suppressClickKeyRef = useRef<string | null>(null);
  const hoverPopoverRef = useRef<AgentMachinePopoverHandle>(null);
  const [filterMenuOpen, setFilterMenuOpen] = useState(false);
  const [findAgentOpen, setFindAgentOpen] = useState(false);
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 30_000);
    return () => window.clearInterval(timer);
  }, []);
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

  function beginAgentDrag(
    event: ReactPointerEvent<HTMLElement>,
    sectionKey: string,
    isCollapsed: boolean,
  ) {
    if (event.button !== 0 || query.trim() || sections.length <= 1) return;
    setFilterMenuOpen(false);
    setContextTarget(null);
    setAgentContextTarget(null);
    hoverPopoverRef.current?.hide();
    const bounds = event.currentTarget.getBoundingClientRect();
    const startClientX = event.clientX;
    const startClientY = event.clientY;
    let moved = false;
    let currentOrder = sections.map((section) => section.key);

    const handleMove = (moveEvent: PointerEvent) => {
      const dx = moveEvent.clientX - startClientX;
      const dy = moveEvent.clientY - startClientY;
      if (!moved && Math.hypot(dx, dy) < 6) return;
      moved = true;

      // Reorder live whenever the pointer crosses another agent section's vertical midpoint.
      const pointerY = moveEvent.clientY;
      for (const candidateKey of currentOrder) {
        if (candidateKey === sectionKey) continue;
        const element = sectionRefs.current.get(candidateKey);
        if (!element) continue;
        const rect = element.getBoundingClientRect();
        const midY = rect.top + rect.height / 2;
        const draggedIndex = currentOrder.indexOf(sectionKey);
        const candidateIndex = currentOrder.indexOf(candidateKey);
        if (draggedIndex < candidateIndex && pointerY > midY) {
          currentOrder = reorderAgentKeys(currentOrder, sectionKey, candidateKey, "after");
          break;
        }
        if (draggedIndex > candidateIndex && pointerY < midY) {
          currentOrder = reorderAgentKeys(currentOrder, sectionKey, candidateKey, "before");
          break;
        }
      }

      setAgentDrag({
        key: sectionKey,
        collapsed: isCollapsed,
        rect: {
          left: bounds.left,
          top: bounds.top,
          width: bounds.width,
          height: bounds.height,
        },
        dx,
        dy,
        previewOrder: currentOrder,
      });
    };

    const finish = (commit: boolean) => {
      window.removeEventListener("pointermove", handleMove);
      window.removeEventListener("pointerup", handleUp);
      window.removeEventListener("pointercancel", handleCancel);
      setAgentDrag(null);
      if (moved) {
        suppressClickKeyRef.current = sectionKey;
        window.setTimeout(() => {
          if (suppressClickKeyRef.current === sectionKey) suppressClickKeyRef.current = null;
        }, 0);
        if (commit) {
          const hiddenOrder = effectiveAgentOrder.filter((key) => !currentOrder.includes(key));
          const nextOrder = [...currentOrder, ...hiddenOrder];
          setAgentOrder(nextOrder);
          const featuredSet = new Set(featuredAgents);
          const orderedFeaturedIds = nextOrder
            .map((key) => {
              const parsed = JSON.parse(key) as [string, string];
              return agentFeatureId(parsed[1], parsed[0] || undefined);
            })
            .filter((id) => featuredSet.has(id));
          if (orderedFeaturedIds.length > 0) {
            const remainingFeatured = featuredAgents.filter(
              (id) => !orderedFeaturedIds.includes(id),
            );
            updateFeaturedAgents([...orderedFeaturedIds, ...remainingFeatured]);
          }
        }
      }
    };

    const handleUp = () => finish(true);
    const handleCancel = () => finish(false);

    window.addEventListener("pointermove", handleMove);
    window.addEventListener("pointerup", handleUp);
    window.addEventListener("pointercancel", handleCancel);
  }
  const filterLabel = conversationFilters.find((option) => option.value === filter)?.label;
  const currentFilter = includeHidden ? `${filterLabel}, including hidden` : filterLabel;
  const closeFilterMenu = (restoreFocus = true) => {
    if (restoreFocus) filterRef.current?.focus();
    setFilterMenuOpen(false);
  };
  const openFindAgent = () => {
    setFilterMenuOpen(false);
    setContextTarget(null);
    setAgentContextTarget(null);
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
          {activeThreads.length > 0 && (
            <section
              data-slot="app-active-threads"
              aria-label="Active threads"
              className="border-border/60 mt-3 border-t pt-2.5"
            >
              <h3 className="mb-1">
                <button
                  type="button"
                  data-slot="app-active-threads-toggle"
                  aria-expanded={!activeThreadsCollapsed}
                  className="text-muted-foreground hover:text-foreground focus-visible:ring-ring flex w-full items-center gap-1.5 rounded px-2 py-1 text-left text-[11px] font-medium outline-none focus-visible:ring-2"
                  onClick={() => setActiveThreadsCollapsed((current) => !current)}
                >
                  <ChevronDown
                    aria-hidden="true"
                    className={cn(
                      "size-3 shrink-0 transition-transform",
                      activeThreadsCollapsed && "-rotate-90",
                    )}
                  />
                  <span className="min-w-0 flex-1 truncate">Active threads</span>
                  <span className="shrink-0 tabular-nums">{activeThreads.length}</span>
                </button>
              </h3>
              {!activeThreadsCollapsed && (
                <ul className="space-y-0.5">
                  {activeThreads.map((conversation) => {
                    const isActive = sameConversation(conversation, active);
                    const age = conversationAge(conversation.lastActivity, now);
                    const hideLabel = conversation.hidden ? "Unhide chat" : "Hide chat";
                    const statusLabel = conversation.pendingQuestion
                      ? "Waiting for answer"
                      : conversation.running
                        ? "Running"
                        : conversation.awaiting
                          ? "Waiting"
                          : null;
                    return (
                      <li
                        key={`active:${conversationHref(conversation)}`}
                        className="group relative"
                      >
                        <a
                          onContextMenu={(event) => {
                            event.preventDefault();
                            setFilterMenuOpen(false);
                            setAgentContextTarget(null);
                            setContextTarget({
                              conversation,
                              x: event.clientX,
                              y: event.clientY,
                              trigger: event.currentTarget,
                            });
                          }}
                          onKeyDown={(event) => {
                            if (
                              event.key === "ContextMenu" ||
                              (event.shiftKey && event.key === "F10")
                            ) {
                              event.preventDefault();
                              setFilterMenuOpen(false);
                              setAgentContextTarget(null);
                              const bounds = event.currentTarget.getBoundingClientRect();
                              setContextTarget({
                                conversation,
                                x: bounds.left,
                                y: bounds.bottom,
                                trigger: event.currentTarget,
                              });
                            }
                          }}
                          href={conversationHref(conversation)}
                          data-slot="app-active-thread-link"
                          data-source={conversation.source ?? ""}
                          data-agent={conversation.agent}
                          data-run={conversation.runId}
                          aria-current={isActive ? "page" : undefined}
                          title={conversation.title}
                          className={cn(
                            "focus-visible:ring-ring block rounded-md px-2 py-1.5 outline-none transition-colors focus-visible:ring-2 focus-visible:ring-inset group-hover:pr-8 group-focus-within:pr-8",
                            isActive
                              ? "bg-foreground/8 text-foreground"
                              : "text-muted-foreground group-hover:bg-foreground/5 group-hover:text-foreground",
                          )}
                          onClick={(event) => {
                            if (
                              event.defaultPrevented ||
                              event.button !== 0 ||
                              event.metaKey ||
                              event.ctrlKey ||
                              event.shiftKey ||
                              event.altKey
                            )
                              return;
                            event.preventDefault();
                            openConversation(conversation);
                          }}
                          onAuxClick={(event) => {
                            if (event.button !== 1) return;
                            event.preventDefault();
                            setContextTarget(null);
                            setAgentContextTarget(null);
                            setFilterMenuOpen(false);
                            void hideChat(conversation);
                          }}
                        >
                          <span className="flex min-w-0 items-center gap-2">
                            <span
                              aria-hidden="true"
                              className={cn(
                                "size-2 shrink-0 rounded-full",
                                conversation.pendingQuestion
                                  ? "bg-orange-500"
                                  : conversation.running
                                    ? "bg-blue-500 motion-safe:animate-pulse"
                                    : conversation.awaiting
                                      ? "bg-muted-foreground"
                                      : "bg-muted-foreground/50",
                              )}
                            />
                            <span className="min-w-0 flex-1 truncate text-xs font-medium leading-5">
                              {conversation.title}
                            </span>
                            {conversation.starred && (
                              <Star
                                aria-label="Starred chat"
                                className="size-3 shrink-0 fill-current"
                              />
                            )}
                            {conversation.pendingQuestion && (
                              <span
                                aria-hidden="true"
                                className="flex size-4.5 shrink-0 items-center justify-center rounded-full bg-orange-500 text-[10px] font-semibold text-white"
                              >
                                1
                              </span>
                            )}
                          </span>
                          <span className="text-muted-foreground mt-0.5 flex min-w-0 items-center gap-2 pl-4 text-[11px] leading-4">
                            <span className="min-w-0 flex-1 truncate">
                              {conversation.agentDisplayName ?? conversation.agent}
                              {sourceCount > 1 && (
                                <span data-slot="app-conversation-machine">
                                  {" "}
                                  · {conversation.source ?? "This machine"}
                                </span>
                              )}
                              {statusLabel && (
                                <>
                                  {" · "}
                                  {statusLabel}
                                </>
                              )}
                            </span>
                            {age && (
                              <time
                                data-slot="app-conversation-time"
                                className="shrink-0 text-[10px] transition-opacity group-hover:opacity-0 group-focus-within:opacity-0"
                                dateTime={new Date(conversation.lastActivity).toISOString()}
                                title={`Last activity: ${new Date(conversation.lastActivity).toLocaleString()}`}
                                aria-label={`Last activity: ${age}`}
                              >
                                {age}
                              </time>
                            )}
                          </span>
                        </a>
                        <button
                          type="button"
                          data-slot="app-conversation-hide"
                          aria-label={hideLabel}
                          title={hideLabel}
                          className="text-muted-foreground hover:bg-foreground/10 hover:text-foreground focus-visible:ring-ring absolute top-1/2 right-1.5 flex size-6 -translate-y-1/2 items-center justify-center rounded opacity-0 outline-none transition-opacity group-hover:opacity-100 focus-visible:opacity-100 focus-visible:ring-2"
                          onClick={(event) => {
                            event.preventDefault();
                            event.stopPropagation();
                            setContextTarget(null);
                            setAgentContextTarget(null);
                            setFilterMenuOpen(false);
                            void hideChat(conversation);
                          }}
                        >
                          {conversation.hidden ? (
                            <Eye aria-hidden="true" className="size-3.5" />
                          ) : (
                            <EyeOff aria-hidden="true" className="size-3.5" />
                          )}
                        </button>
                      </li>
                    );
                  })}
                </ul>
              )}
            </section>
          )}
          {!hasVisibleContent && (
            <p
              className="text-muted-foreground px-2 py-3 text-xs leading-relaxed"
              role={isLoading ? "status" : undefined}
            >
              {isLoading && conversations.length === 0 ? (
                "Loading conversations…"
              ) : query.trim() ? (
                "No conversations match your search."
              ) : indexFailing ? (
                "Conversations are unavailable."
              ) : filter === "starred" && group === "agent" ? (
                <>
                  No agents starred yet,{" "}
                  <button
                    type="button"
                    data-slot="app-empty-find-agent"
                    className="text-foreground focus-visible:ring-ring rounded underline underline-offset-4 outline-none focus-visible:ring-2"
                    onClick={openFindAgent}
                  >
                    find an agent
                  </button>
                  .
                </>
              ) : filter === "all" ? (
                "No conversations yet. Start a new chat."
              ) : (
                "No sessions match this filter."
              )}
              {!isLoading && !query.trim() && indexFailing && (
                <span className="mt-1 flex flex-wrap gap-x-3">
                  <SidebarRetryButton />
                  <button
                    type="button"
                    data-slot="app-chat-open-event-log"
                    className="focus-visible:ring-ring rounded underline underline-offset-4 outline-none focus-visible:ring-2"
                    onClick={() => setEventLogOpen(true)}
                  >
                    Open event log
                  </button>
                </span>
              )}
              {!isLoading && !query.trim() && !indexFailing && filter !== "all" && (
                <button
                  type="button"
                  className="focus-visible:ring-ring mt-1 block rounded underline underline-offset-4 outline-none focus-visible:ring-2"
                  onClick={() => filterRef.current?.click()}
                >
                  Change filter
                </button>
              )}
            </p>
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
      {filterMenuOpen && <FilterMenu anchor={filterRef} onClose={closeFilterMenu} />}
      {findAgentOpen && (
        <FindAgentDialog anchor={findAgentRef} onClose={() => setFindAgentOpen(false)} />
      )}
      {agentDrag &&
        draggedSection?.agent &&
        createPortal(
          <div
            aria-hidden="true"
            data-slot="app-agent-drag-preview"
            style={{
              left: 0,
              top: 0,
              width: agentDrag.rect.width,
              transform: `translate3d(${agentDrag.rect.left + agentDrag.dx}px, ${agentDrag.rect.top + agentDrag.dy}px, 0) scale(1.02)`,
            }}
            className="bg-background/95 border-border/80 ring-ring/30 pointer-events-none fixed z-50 flex cursor-grabbing items-center gap-2 rounded-lg border px-2 py-1.5 shadow-xl ring-1 backdrop-blur-sm select-none"
          >
            <ChevronDown
              className={cn(
                "text-muted-foreground size-3.5 shrink-0",
                agentDrag.collapsed && "-rotate-90",
              )}
            />
            <AgentAvatar
              avatar={draggedSection.agent.record?.avatar}
              source={draggedSection.agent.source}
              size="xs"
            />
            <span className="min-w-0 flex-1">
              <span className="flex min-w-0 items-center gap-1.5">
                <span
                  className={cn(
                    "text-foreground min-w-0 flex-1 truncate text-[13px] leading-5",
                    draggedSection.agent.attentionCount > 0 || draggedSection.agent.activeCount > 0
                      ? "font-semibold"
                      : "font-normal",
                  )}
                >
                  {draggedSection.agent.displayName}
                </span>
                {(draggedSection.agent.attentionCount > 0 ||
                  draggedSection.agent.activeCount > 0) && (
                  <span className="flex shrink-0 items-center gap-1">
                    {draggedSection.agent.attentionCount > 0 && (
                      <span className="flex h-4.5 min-w-4.5 items-center justify-center rounded-full bg-orange-500 px-1 text-[10px] font-semibold text-white">
                        {draggedSection.agent.attentionCount}
                      </span>
                    )}
                    {draggedSection.agent.activeCount > 0 && (
                      <span
                        className={cn(
                          "flex h-4.5 min-w-4.5 items-center justify-center rounded-full px-1 text-[10px] font-semibold text-white",
                          draggedSection.agent.status === "awaiting"
                            ? "bg-zinc-500"
                            : "bg-blue-500",
                        )}
                      >
                        {draggedSection.agent.activeCount}
                      </span>
                    )}
                  </span>
                )}
              </span>
              {draggedSection.agent.statusLabel && (
                <span className="text-muted-foreground mt-0.5 flex min-w-0 items-center gap-1.5 text-[11px] leading-4">
                  <span
                    className={cn(
                      "size-2 shrink-0 rounded-full",
                      agentStatusDotClass(draggedSection.agent.status),
                    )}
                  />
                  <span className="truncate">{draggedSection.agent.statusLabel}</span>
                </span>
              )}
            </span>
          </div>,
          document.body,
        )}
      <AgentMachinePopover handleRef={hoverPopoverRef} hidden={Boolean(agentDrag)} />
    </aside>
  );
}

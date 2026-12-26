import { memo, type PointerEvent as ReactPointerEvent, type RefObject } from "react";
import { createPortal } from "react-dom";
import { EyeOff, PhoneCall, Pin } from "lucide-react";

import { cn } from "@design-system/ui";

import type { Agent, Conversation } from "../../lib/app-chat";
import { conversationAge } from "../../lib/app-chat-sidebar";
import { conversationHref } from "../../lib/app-chat-transcript";
import { useCall } from "../../lib/call-context";
import { callRoomKeyForConversation } from "../../lib/call-protocol";
import { formatUnreadBadge, unreadMessagesAriaLabel } from "../../lib/chat-unread-model";
import { agentRunningKey } from "../../lib/custom-chats";
import { ChatThreadAvatar } from "./ChatThreadAvatar";
import { SidebarDragLines } from "./SidebarDragLines";
import {
  conversationStatusDotClass,
  isContextMenuKey,
  isPlainPrimaryClick,
  type AgentDragState,
} from "./sidebar-utils";

export interface PinnedChatContextEvent {
  x: number;
  y: number;
  trigger: HTMLElement;
}

function pinnedChatStatusLabel(conversation: Conversation): string | null {
  if (conversation.pendingQuestion) return "Waiting for answer";
  if (conversation.running) return "Running";
  if (conversation.awaiting) return "Waiting";
  return null;
}

export const PinnedChatSidebarRow = memo(function PinnedChatSidebarRow({
  conversation,
  unreadCount = 0,
  agentsByKey,
  itemKey,
  isActive,
  isDragging,
  dragHeight,
  canDrag,
  sourceCount: _sourceCount,
  now,
  sectionRefs,
  suppressClickKeyRef,
  onBeginDrag,
  onOpen,
  onUnstar,
  onContextMenu,
}: {
  conversation: Conversation;
  unreadCount?: number;
  agentsByKey: ReadonlyMap<string, Agent>;
  itemKey: string;
  isActive: boolean;
  isDragging: boolean;
  dragHeight: number | undefined;
  canDrag: boolean;
  sourceCount: number;
  now: number;
  sectionRefs: RefObject<Map<string, HTMLElement>>;
  suppressClickKeyRef: RefObject<string | null>;
  onBeginDrag: (event: ReactPointerEvent<HTMLElement>, key: string, isCollapsed: boolean) => void;
  onOpen: (conversation: Conversation) => void;
  onUnstar: (conversation: Conversation) => void;
  onContextMenu: (conversation: Conversation, event: PinnedChatContextEvent) => void;
}) {
  const { isCallActiveFor } = useCall();
  const inActiveCall = isCallActiveFor(
    callRoomKeyForConversation(conversation),
    conversation.source,
  );
  const href = conversationHref(conversation);
  const matchedAgent = agentsByKey.get(agentRunningKey(conversation.agent, conversation.source));
  const agentLabel = conversation.agentDisplayName ?? conversation.agent;
  const statusLabel = pinnedChatStatusLabel(conversation);
  const age = conversationAge(conversation.lastActivity, now);
  const lastActivityDate = age ? new Date(conversation.lastActivity) : null;
  const emphasized = Boolean(
    conversation.pendingQuestion || conversation.running || unreadCount > 0,
  );

  return (
    <section
      ref={(node) => {
        if (node) sectionRefs.current.set(itemKey, node);
        else sectionRefs.current.delete(itemKey);
      }}
      data-slot="sidebar-pinned-chat-item"
      data-source={conversation.source ?? ""}
      data-agent={conversation.agent}
      data-run={conversation.runId}
      className="relative mb-0 transition-transform duration-150 ease-out"
      aria-label={conversation.title}
    >
      {isDragging ? (
        <div
          data-slot="app-agent-drop-slot"
          aria-hidden="true"
          style={{ height: dragHeight }}
          className="border-ring/50 bg-muted/40 rounded-lg border-2 border-dashed transition-all duration-100"
        />
      ) : (
        <div
          data-slot="app-pinned-chat-card"
          className={cn(
            "group hover:bg-foreground/5 flex w-full min-w-0 cursor-pointer items-center gap-1.5 rounded-lg py-1.5 pr-1.5 pl-2 transition-colors",
            canDrag && "select-none",
            isActive && "bg-foreground/8",
            conversation.hidden && !isActive && "opacity-60",
          )}
          onPointerDown={(event) => {
            if (canDrag) onBeginDrag(event, itemKey, true);
          }}
          onContextMenu={(event) => {
            event.preventDefault();
            onContextMenu(conversation, {
              x: event.clientX,
              y: event.clientY,
              trigger: event.currentTarget,
            });
          }}
        >
          <a
            href={href}
            draggable={false}
            data-slot="app-pinned-chat-link"
            data-source={conversation.source ?? ""}
            data-agent={conversation.agent}
            data-run={conversation.runId}
            aria-current={isActive ? "page" : undefined}
            title={conversation.title}
            className="focus-visible:ring-ring flex min-w-0 flex-1 cursor-pointer items-center gap-2 rounded-md text-left outline-none focus-visible:ring-2"
            onDragStart={(event) => event.preventDefault()}
            onClick={(event) => {
              if (suppressClickKeyRef.current === itemKey) {
                event.preventDefault();
                return;
              }
              if (!isPlainPrimaryClick(event)) return;
              event.preventDefault();
              onOpen(conversation);
            }}
            onKeyDown={(event) => {
              if (isContextMenuKey(event)) {
                event.preventDefault();
                const bounds = event.currentTarget.getBoundingClientRect();
                onContextMenu(conversation, {
                  x: bounds.left,
                  y: bounds.bottom,
                  trigger: event.currentTarget,
                });
              }
            }}
          >
            <ChatThreadAvatar
              agentAvatar={matchedAgent?.avatar}
              source={conversation.source}
              active={isActive}
            />
            <span className="min-w-0 flex-1">
              <span className="flex min-w-0 items-center gap-1.5">
                <span
                  className={cn(
                    "text-foreground min-w-0 flex-1 truncate text-[13px] leading-5",
                    emphasized ? "font-semibold" : "font-normal",
                  )}
                >
                  {conversation.title}
                </span>
                {inActiveCall && (
                  <PhoneCall
                    aria-label="Call active"
                    className="size-3 shrink-0 animate-pulse text-emerald-500"
                  />
                )}
                {conversation.hidden && (
                  <EyeOff
                    aria-label="Hidden chat"
                    className="text-muted-foreground size-3 shrink-0"
                  />
                )}
                {unreadCount > 0 && (
                  <span
                    data-slot="app-pinned-chat-unread-badge"
                    title={unreadMessagesAriaLabel(unreadCount)}
                    aria-label={unreadMessagesAriaLabel(unreadCount)}
                    className="bg-brand text-brand-foreground flex h-4.5 min-w-4.5 shrink-0 items-center justify-center rounded-full px-1.5 text-[10px] font-semibold tabular-nums"
                  >
                    {formatUnreadBadge(unreadCount)}
                  </span>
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
              <span className="text-muted-foreground mt-0.5 flex min-w-0 items-center gap-1.5 text-[11px] leading-4">
                <span
                  aria-hidden="true"
                  className={cn(
                    "size-2 shrink-0 rounded-full",
                    conversationStatusDotClass(conversation),
                  )}
                />
                <span className="min-w-0 flex-1 truncate">
                  {agentLabel}
                  {statusLabel && <> · {statusLabel}</>}
                </span>
                {age && lastActivityDate && (
                  <time
                    data-slot="app-conversation-time"
                    className="text-muted-foreground/75 shrink-0 font-mono text-[10px] leading-4 whitespace-nowrap"
                    dateTime={lastActivityDate.toISOString()}
                    title={`Last activity: ${lastActivityDate.toLocaleString()}`}
                    aria-label={`Last activity: ${age}`}
                  >
                    {age}
                  </time>
                )}
              </span>
            </span>
          </a>
          <button
            type="button"
            draggable={false}
            data-slot="app-pinned-chat-unpin"
            aria-label={`Unpin ${conversation.title}`}
            title="Unpin chat"
            className="text-muted-foreground/75 hover:bg-foreground/10 hover:text-foreground focus-visible:ring-ring flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-md outline-none transition-colors focus-visible:ring-2"
            onPointerDown={(event) => event.stopPropagation()}
            onClick={(event) => {
              event.preventDefault();
              event.stopPropagation();
              onUnstar(conversation);
            }}
          >
            <Pin aria-hidden="true" className="size-3.5 rotate-45 fill-current" />
          </button>
          {canDrag && <SidebarDragLines />}
        </div>
      )}
    </section>
  );
});

export function PinnedChatDragPreview({
  drag,
  conversation,
  agentsByKey,
  sourceCount: _sourceCount,
}: {
  drag: AgentDragState;
  conversation: Conversation;
  agentsByKey: ReadonlyMap<string, Agent>;
  sourceCount: number;
}) {
  const matchedAgent = agentsByKey.get(agentRunningKey(conversation.agent, conversation.source));
  const agentLabel = conversation.agentDisplayName ?? conversation.agent;
  const statusLabel = pinnedChatStatusLabel(conversation);

  return createPortal(
    <div
      aria-hidden="true"
      data-slot="app-agent-drag-preview"
      style={{
        left: 0,
        top: 0,
        width: drag.rect.width,
        transform: `translate3d(${drag.rect.left + drag.dx}px, ${drag.rect.top + drag.dy}px, 0) scale(1.02)`,
      }}
      className="bg-background/95 border-border/80 ring-ring/30 pointer-events-none fixed z-50 flex cursor-pointer items-center gap-1.5 rounded-lg border py-1.5 pr-1.5 pl-2 shadow-xl ring-1 backdrop-blur-sm select-none"
    >
      <div className="flex min-w-0 flex-1 items-center gap-2">
        <ChatThreadAvatar agentAvatar={matchedAgent?.avatar} source={conversation.source} />
        <span className="min-w-0 flex-1">
          <span className="text-foreground block truncate text-[13px] leading-5 font-medium">
            {conversation.title}
          </span>
          <span className="text-muted-foreground mt-0.5 flex min-w-0 items-center gap-1.5 text-[11px] leading-4">
            <span
              className={cn(
                "size-2 shrink-0 rounded-full",
                conversationStatusDotClass(conversation),
              )}
            />
            <span className="min-w-0 flex-1 truncate">
              {agentLabel}
              {statusLabel && <> · {statusLabel}</>}
            </span>
          </span>
        </span>
      </div>
      <span className="flex size-6 shrink-0 items-center justify-center">
        <Pin className="text-muted-foreground/75 size-3.5 shrink-0 rotate-45 fill-current" />
      </span>
      <SidebarDragLines active />
    </div>,
    document.body,
  );
}

import { createPortal } from "react-dom";

import { cn } from "@design-system/ui";

import type { ConversationSection } from "../../lib/app-chat-sidebar";
import { formatUnreadBadge, unreadMessagesAriaLabel } from "../../lib/chat-unread-model";
import { AgentAvatar } from "../AgentAvatar";
import { SidebarDragLines } from "./SidebarDragLines";
import { agentStatusDotClass, type AgentDragState } from "./sidebar-utils";

type AgentSectionMeta = NonNullable<ConversationSection["agent"]>;

export function AgentCardContent({
  agent,
  interactive = true,
}: {
  agent: AgentSectionMeta;
  interactive?: boolean;
}) {
  const unreadCount = agent.unreadCount ?? 0;
  return (
    <>
      <AgentAvatar avatar={agent.record?.avatar} source={agent.source} size="xs" />
      <span className="min-w-0 flex-1">
        <span className="flex min-w-0 items-center gap-1.5">
          <span
            className={cn(
              "text-foreground min-w-0 flex-1 truncate text-[13px] leading-5",
              agent.attentionCount > 0 || agent.activeCount > 0 || unreadCount > 0
                ? "font-semibold"
                : "font-normal",
            )}
            title={interactive ? agent.displayName : undefined}
          >
            {agent.displayName}
          </span>
          {(agent.attentionCount > 0 || agent.activeCount > 0 || unreadCount > 0) && (
            <span className="flex shrink-0 items-center gap-1">
              {unreadCount > 0 && (
                <span
                  data-slot={interactive ? "app-agent-unread-badge" : undefined}
                  className="bg-brand text-brand-foreground flex h-4.5 min-w-4.5 items-center justify-center rounded-full px-1.5 text-[10px] font-semibold tabular-nums"
                  title={interactive ? unreadMessagesAriaLabel(unreadCount) : undefined}
                  aria-label={interactive ? unreadMessagesAriaLabel(unreadCount) : undefined}
                >
                  {formatUnreadBadge(unreadCount)}
                </span>
              )}
              {agent.attentionCount > 0 && (
                <span
                  data-slot={interactive ? "app-agent-attention-badge" : undefined}
                  className="flex h-4.5 min-w-4.5 items-center justify-center rounded-full bg-orange-500 px-1 text-[10px] font-semibold text-white"
                  title={interactive ? `${agent.attentionCount} needing answer` : undefined}
                  aria-label={interactive ? `${agent.attentionCount} needing answer` : undefined}
                >
                  {agent.attentionCount}
                </span>
              )}
              {agent.activeCount > 0 && (
                <span
                  data-slot={interactive ? "app-agent-active-badge" : undefined}
                  className={cn(
                    "flex h-4.5 min-w-4.5 items-center justify-center rounded-full px-1 text-[10px] font-semibold text-white",
                    agent.status === "awaiting" ? "bg-zinc-500" : "bg-blue-500",
                  )}
                  title={interactive ? `${agent.activeCount} running or waiting` : undefined}
                  aria-label={interactive ? `${agent.activeCount} running or waiting` : undefined}
                >
                  {agent.activeCount}
                </span>
              )}
            </span>
          )}
        </span>
        {agent.statusLabel && (
          <span
            data-slot={interactive ? "app-agent-status" : undefined}
            className="text-muted-foreground mt-0.5 flex min-w-0 items-center gap-1.5 text-[11px] leading-4"
          >
            <span
              aria-hidden={interactive ? "true" : undefined}
              className={cn("size-2 shrink-0 rounded-full", agentStatusDotClass(agent.status))}
            />
            <span className="truncate">{agent.statusLabel}</span>
          </span>
        )}
      </span>
    </>
  );
}

export function AgentDragPreview({
  drag,
  agent,
}: {
  drag: AgentDragState;
  agent: AgentSectionMeta;
}) {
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
      className="bg-background/95 border-border/80 ring-ring/30 pointer-events-none fixed z-50 flex cursor-pointer items-center gap-1.5 rounded-lg border py-1.5 pr-2 pl-1.5 shadow-xl ring-1 backdrop-blur-sm select-none"
    >
      <SidebarDragLines active />
      <div className="flex min-w-0 flex-1 items-center gap-2">
        <AgentCardContent agent={agent} interactive={false} />
      </div>
    </div>,
    document.body,
  );
}

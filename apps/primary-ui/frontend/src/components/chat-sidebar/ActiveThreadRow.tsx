import { memo } from "react";
import { Eye, EyeOff, Star } from "lucide-react";

import { cn } from "@design-system/ui";

import { formatUnreadBadge, unreadMessagesAriaLabel } from "../../lib/chat-unread-model";
import { isContextMenuKey, isPlainPrimaryClick } from "./sidebar-utils";

export interface ActiveThreadItem {
  key: string;
  href: string;
  title: string;
  agentLabel: string;
  machineLabel: string | null;
  statusLabel: string | null;
  statusDotClass: string;
  age: string | null;
  lastActivityIso: string;
  lastActivityTitle: string;
  isActive: boolean;
  starred: boolean;
  pendingQuestion: boolean;
  hidden: boolean;
  unreadCount: number;
  source: string;
  agent: string;
  runId: string;
}

export interface ActiveThreadRowProps {
  item: ActiveThreadItem;
  index: number;
  onOpen: (index: number) => void;
  onHide: (index: number) => void;
  onContextMenu: (index: number, coords: { x: number; y: number; trigger: HTMLElement }) => void;
}

export const ActiveThreadRow = memo(function ActiveThreadRow({
  item,
  index,
  onOpen,
  onHide,
  onContextMenu,
}: ActiveThreadRowProps) {
  const hideLabel = item.hidden ? "Unhide chat" : "Hide chat";

  return (
    <li className="group relative">
      <a
        onContextMenu={(event) => {
          event.preventDefault();
          onContextMenu(index, {
            x: event.clientX,
            y: event.clientY,
            trigger: event.currentTarget,
          });
        }}
        onKeyDown={(event) => {
          if (isContextMenuKey(event)) {
            event.preventDefault();
            const bounds = event.currentTarget.getBoundingClientRect();
            onContextMenu(index, {
              x: bounds.left,
              y: bounds.bottom,
              trigger: event.currentTarget,
            });
          }
        }}
        href={item.href}
        data-slot="app-active-thread-link"
        data-source={item.source}
        data-agent={item.agent}
        data-run={item.runId}
        aria-current={item.isActive ? "page" : undefined}
        title={item.title}
        className={cn(
          "focus-visible:ring-ring block rounded-md px-2 py-1.5 outline-none transition-colors focus-visible:ring-2 focus-visible:ring-inset group-hover:pr-8 group-focus-within:pr-8",
          item.isActive
            ? "bg-foreground/8 text-foreground"
            : "text-muted-foreground group-hover:bg-foreground/5 group-hover:text-foreground",
        )}
        onClick={(event) => {
          if (!isPlainPrimaryClick(event)) return;
          event.preventDefault();
          onOpen(index);
        }}
        onAuxClick={(event) => {
          if (event.button !== 1) return;
          event.preventDefault();
          onHide(index);
        }}
      >
        <span className="flex min-w-0 items-center gap-2">
          <span
            aria-hidden="true"
            className={cn("size-2 shrink-0 rounded-full", item.statusDotClass)}
          />
          <span
            className={cn(
              "min-w-0 flex-1 truncate text-xs leading-5",
              item.unreadCount > 0 ? "text-foreground font-semibold" : "font-medium",
            )}
          >
            {item.title}
          </span>
          {item.starred && (
            <Star aria-label="Starred chat" className="size-3 shrink-0 fill-current" />
          )}
          {item.unreadCount > 0 && (
            <span
              data-slot="app-active-thread-unread-badge"
              title={unreadMessagesAriaLabel(item.unreadCount)}
              aria-label={unreadMessagesAriaLabel(item.unreadCount)}
              className="bg-brand text-brand-foreground flex h-4.5 min-w-4.5 shrink-0 items-center justify-center rounded-full px-1.5 font-mono text-[10px] font-semibold tabular-nums"
            >
              {formatUnreadBadge(item.unreadCount)}
            </span>
          )}
          {item.pendingQuestion && (
            <span
              aria-hidden="true"
              className="flex size-4.5 shrink-0 items-center justify-center rounded-full bg-orange-500 font-mono text-[10px] font-semibold text-white"
            >
              1
            </span>
          )}
        </span>
        <span className="text-muted-foreground mt-0.5 flex min-w-0 items-center gap-2 pl-4 text-[11px] leading-4">
          <span className="min-w-0 flex-1 truncate">
            {item.agentLabel}
            {item.machineLabel && (
              <span data-slot="app-conversation-machine"> · {item.machineLabel}</span>
            )}
            {item.statusLabel && <> · {item.statusLabel}</>}
          </span>
          {item.age && (
            <time
              data-slot="app-conversation-time"
              className="shrink-0 font-mono text-[10px] transition-opacity group-hover:opacity-0 group-focus-within:opacity-0"
              dateTime={item.lastActivityIso}
              title={item.lastActivityTitle}
              aria-label={`Last activity: ${item.age}`}
            >
              {item.age}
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
          onHide(index);
        }}
      >
        {item.hidden ? (
          <Eye aria-hidden="true" className="size-3.5" />
        ) : (
          <EyeOff aria-hidden="true" className="size-3.5" />
        )}
      </button>
    </li>
  );
});

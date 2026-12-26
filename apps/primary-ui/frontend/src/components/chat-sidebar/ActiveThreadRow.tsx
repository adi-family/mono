import { memo } from "react";
import { Eye, EyeOff, PhoneCall, Pin } from "lucide-react";

import { cn } from "@design-system/ui";

import { useCall } from "../../lib/call-context";
import { callRoomKeyForConversation } from "../../lib/call-protocol";
import { formatUnreadBadge, unreadMessagesAriaLabel } from "../../lib/chat-unread-model";
import { ChatThreadAvatar } from "./ChatThreadAvatar";
import { isContextMenuKey, isPlainPrimaryClick } from "./sidebar-utils";

export interface ActiveThreadItem {
  key: string;
  href: string;
  title: string;
  agentLabel: string;
  agentAvatar?: string | null;
  statusLabel: string | null;
  statusDotClass: string;
  age: string | null;
  lastActivityIso: string;
  lastActivityTitle: string;
  isActive: boolean;
  starred: boolean;
  running: boolean;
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
  showDragSpacer?: boolean;
  onOpen: (index: number) => void;
  onHide: (index: number) => void;
  onContextMenu: (index: number, coords: { x: number; y: number; trigger: HTMLElement }) => void;
}

export const ActiveThreadRow = memo(function ActiveThreadRow({
  item,
  index,
  showDragSpacer = false,
  onOpen,
  onHide,
  onContextMenu,
}: ActiveThreadRowProps) {
  const { isCallActiveFor } = useCall();
  const inActiveCall = isCallActiveFor(
    callRoomKeyForConversation({
      agent: item.agent,
      runId: item.runId,
      ...(item.source ? { source: item.source } : {}),
    }),
    item.source || undefined,
  );
  const hideLabel = item.hidden ? "Unhide chat" : "Hide chat";
  const emphasized = Boolean(item.pendingQuestion || item.running || item.unreadCount > 0);

  return (
    <li className="relative mb-0">
      <div
        data-slot="app-active-thread-card"
        className={cn(
          "group hover:bg-foreground/5 flex w-full min-w-0 cursor-pointer items-center gap-1.5 rounded-lg py-1.5 pr-1 pl-1.5 transition-colors",
          item.isActive && "bg-foreground/8",
          item.hidden && !item.isActive && "opacity-60",
        )}
        onContextMenu={(event) => {
          event.preventDefault();
          onContextMenu(index, {
            x: event.clientX,
            y: event.clientY,
            trigger: event.currentTarget,
          });
        }}
      >
        {showDragSpacer && <span aria-hidden="true" className="w-3 shrink-0" />}
        <a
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
          draggable={false}
          data-slot="app-active-thread-link"
          data-source={item.source}
          data-agent={item.agent}
          data-run={item.runId}
          aria-current={item.isActive ? "page" : undefined}
          title={item.title}
          className="focus-visible:ring-ring flex min-w-0 flex-1 cursor-pointer items-center gap-2 rounded-md text-left outline-none focus-visible:ring-2"
          onDragStart={(event) => event.preventDefault()}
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
          <ChatThreadAvatar
            agentAvatar={item.agentAvatar}
            source={item.source || undefined}
            active={item.isActive}
          />
          <span className="min-w-0 flex-1">
            <span className="flex min-w-0 items-center gap-1.5">
              <span
                className={cn(
                  "text-foreground min-w-0 flex-1 truncate text-[13px] leading-5",
                  emphasized ? "font-semibold" : "font-normal",
                )}
              >
                {item.title}
              </span>
              {inActiveCall && (
                <PhoneCall
                  aria-label="Call active"
                  className="size-3 shrink-0 animate-pulse text-emerald-500"
                />
              )}
              {item.hidden && (
                <EyeOff
                  aria-label="Hidden chat"
                  className="text-muted-foreground size-3 shrink-0"
                />
              )}
              {item.starred && (
                <Pin
                  aria-label="Pinned chat"
                  className="text-muted-foreground/75 size-3 shrink-0 rotate-45 fill-current"
                />
              )}
              {item.unreadCount > 0 && (
                <span
                  data-slot="app-active-thread-unread-badge"
                  title={unreadMessagesAriaLabel(item.unreadCount)}
                  aria-label={unreadMessagesAriaLabel(item.unreadCount)}
                  className="bg-brand text-brand-foreground flex h-4.5 min-w-4.5 shrink-0 items-center justify-center rounded-full px-1.5 text-[10px] font-semibold tabular-nums"
                >
                  {formatUnreadBadge(item.unreadCount)}
                </span>
              )}
              {item.pendingQuestion && (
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
                className={cn("size-2 shrink-0 rounded-full", item.statusDotClass)}
              />
              <span className="min-w-0 flex-1 truncate">
                {item.agentLabel}
                {item.statusLabel && <> · {item.statusLabel}</>}
              </span>
              {item.age && (
                <time
                  data-slot="app-conversation-time"
                  className="text-muted-foreground/75 shrink-0 font-mono text-[10px] leading-4 whitespace-nowrap"
                  dateTime={item.lastActivityIso}
                  title={item.lastActivityTitle}
                  aria-label={`Last activity: ${item.age}`}
                >
                  {item.age}
                </time>
              )}
            </span>
          </span>
        </a>
        <button
          type="button"
          data-slot="app-conversation-hide"
          data-source={item.source}
          data-agent={item.agent}
          data-run={item.runId}
          aria-label={hideLabel}
          title={hideLabel}
          className="text-muted-foreground hover:bg-foreground/10 hover:text-foreground focus-visible:ring-ring flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-md opacity-0 outline-none transition-opacity group-hover:opacity-100 group-focus-within:opacity-100 focus-visible:opacity-100 focus-visible:ring-2 pointer-coarse:opacity-100"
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
      </div>
    </li>
  );
});

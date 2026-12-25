import type { RefObject } from "react";
import { Eye, EyeOff, MessageCircle, PhoneCall, Star } from "lucide-react";

import { cn } from "@design-system/ui";

import type { Conversation } from "../../lib/app-chat";
import { conversationAge, type ConversationGroup } from "../../lib/app-chat-sidebar";
import { conversationHref } from "../../lib/app-chat-transcript";
import { useCall } from "../../lib/call-context";
import { callRoomKeyForConversation } from "../../lib/call-protocol";
import { formatUnreadBadge, unreadMessagesAriaLabel } from "../../lib/chat-unread-model";
import {
  conversationStatusDotClass,
  isContextMenuKey,
  isPlainPrimaryClick,
  type SidebarSectionActions,
} from "./sidebar-utils";

export function ConversationRow({
  conversation,
  unreadCount = 0,
  compact,
  group: _group,
  isActive,
  sourceCount,
  now,
  actionsRef,
}: {
  conversation: Conversation;
  unreadCount?: number;
  compact: boolean;
  group: ConversationGroup;
  isActive: boolean;
  sourceCount: number;
  now: number;
  actionsRef: RefObject<SidebarSectionActions>;
}) {
  const { isCallActiveFor } = useCall();
  const inActiveCall = isCallActiveFor(
    callRoomKeyForConversation(conversation),
    conversation.source,
  );
  const href = conversationHref(conversation);
  const age = conversationAge(conversation.lastActivity, now);
  const status = conversation.pendingQuestion
    ? "Needs your answer"
    : conversation.running
      ? "Running"
      : conversation.awaiting
        ? "Awaiting"
        : null;

  return (
    <li className="group relative">
      <a
        onContextMenu={(event) => {
          event.preventDefault();
          actionsRef.current.setAgentContextTarget(null);
          actionsRef.current.setContextTarget({
            conversation,
            x: event.clientX,
            y: event.clientY,
            trigger: event.currentTarget,
          });
        }}
        onKeyDown={(event) => {
          if (isContextMenuKey(event)) {
            event.preventDefault();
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
          if (!isPlainPrimaryClick(event)) return;
          event.preventDefault();
          actionsRef.current.openConversation(conversation);
        }}
        onAuxClick={(event) => {
          // The middle button hides the chat. Prevented, it no longer opens the row in a new tab.
          if (event.button !== 1) return;
          event.preventDefault();
          actionsRef.current.setContextTarget(null);
          actionsRef.current.setAgentContextTarget(null);
          void actionsRef.current.hideChat(conversation);
        }}
      >
        {compact ? (
          <span className="flex min-w-0 items-center gap-2">
            <MessageCircle aria-hidden="true" className="size-3.5 shrink-0 opacity-75" />
            <span
              className={cn(
                "min-w-0 flex-1 truncate text-xs leading-5",
                unreadCount > 0 ? "text-foreground font-semibold" : "font-medium",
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
            {conversation.hidden && <EyeOff aria-label="Hidden chat" className="size-3 shrink-0" />}
            {conversation.starred && (
              <Star aria-label="Starred chat" className="size-3 shrink-0 fill-current" />
            )}
            {unreadCount > 0 && (
              <span
                data-slot="app-conversation-unread-badge"
                title={unreadMessagesAriaLabel(unreadCount)}
                aria-label={unreadMessagesAriaLabel(unreadCount)}
                className="bg-brand text-brand-foreground flex h-4.5 min-w-4.5 shrink-0 items-center justify-center rounded-full px-1.5 text-[10px] font-semibold tabular-nums"
              >
                {formatUnreadBadge(unreadCount)}
              </span>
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
                  conversationStatusDotClass(conversation, { includePendingQuestion: false }),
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
              <span
                className={cn(
                  "min-w-0 flex-1 truncate text-xs leading-5",
                  unreadCount > 0 ? "text-foreground font-semibold" : "font-medium",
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
                <EyeOff aria-label="Hidden chat" className="size-3 shrink-0" />
              )}
              {conversation.starred && (
                <Star aria-label="Starred chat" className="size-3 shrink-0 fill-current" />
              )}
              {unreadCount > 0 && (
                <span
                  data-slot="app-conversation-unread-badge"
                  title={unreadMessagesAriaLabel(unreadCount)}
                  aria-label={unreadMessagesAriaLabel(unreadCount)}
                  className="bg-brand text-brand-foreground flex h-4.5 min-w-4.5 shrink-0 items-center justify-center rounded-full px-1.5 text-[10px] font-semibold tabular-nums"
                >
                  {formatUnreadBadge(unreadCount)}
                </span>
              )}
              {status && (
                <span
                  className={cn(
                    "size-1.5 shrink-0 rounded-full",
                    conversationStatusDotClass(conversation),
                  )}
                  aria-hidden="true"
                />
              )}
            </span>
            <span className="text-muted-foreground flex min-w-0 items-center gap-2 text-[11px] leading-4">
              <span className="min-w-0 flex-1 truncate">
                {conversation.agentDisplayName ?? conversation.agent}
                {sourceCount > 1 && (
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
          conversation.hidden ? `Unhide ${conversation.title}` : `Hide ${conversation.title}`
        }
        title={conversation.hidden ? "Unhide chat" : "Hide chat"}
        className="text-muted-foreground hover:bg-foreground/10 hover:text-foreground focus-visible:ring-ring pointer-events-none absolute top-1/2 right-1 flex size-6 -translate-y-1/2 items-center justify-center rounded-md opacity-0 outline-none transition-opacity group-focus-within:pointer-events-auto group-focus-within:opacity-100 group-hover:pointer-events-auto group-hover:opacity-100 focus-visible:pointer-events-auto focus-visible:opacity-100 focus-visible:ring-2"
        onClick={(event) => {
          event.stopPropagation();
          actionsRef.current.setContextTarget(null);
          actionsRef.current.setAgentContextTarget(null);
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
}

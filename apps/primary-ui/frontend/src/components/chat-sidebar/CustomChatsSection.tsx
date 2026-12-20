import type { MouseEvent, PointerEvent as ReactPointerEvent, RefObject } from "react";
import { createPortal } from "react-dom";
import { Bot, EyeOff, PhoneCall, Star, User, Users } from "lucide-react";

import { cn } from "@design-system/ui";

import type { Agent } from "../../lib/app-chat";
import { useCall } from "../../lib/call-context";
import { callRoomKeyForCustomChat } from "../../lib/call-protocol";
import { agentRunningKey, type CustomChatSummary } from "../../lib/custom-chats";
import type { FleetNode } from "../../lib/users";
import { AgentAvatar } from "../AgentAvatar";
import type { AgentDragState } from "./sidebar-utils";

export interface StarredUserItem {
  petname: string;
  label: string;
  active: boolean;
  source?: string;
  node?: FleetNode;
}

export const CUSTOM_CHAT_KEY_PREFIX = "custom:";

export function customChatItemKey(roomId: string): string {
  return `${CUSTOM_CHAT_KEY_PREFIX}${roomId}`;
}

function initialsOf(label: string): string {
  const words = label
    .trim()
    .split(/[\s._-]+/)
    .filter(Boolean);
  if (words.length >= 2) return `${words[0][0]}${words[1][0]}`.toUpperCase();
  return label.trim().slice(0, 2).toUpperCase() || "U";
}

function roomSubtitle(room: CustomChatSummary): string {
  if (room.running_agents.length > 0) {
    return `${room.running_agents.map((a) => `@${a}`).join(", ")} thinking…`;
  }
  if (room.last_message) {
    const snippet = room.last_message.text.replace(/\s+/g, " ").trim();
    const who = room.last_message.sender_label;
    return snippet ? `${who}: ${snippet}` : who;
  }
  return room.participants.map((p) => p.label || p.id).join(", ");
}

function RoomIcon({
  room,
  agentsByKey,
}: {
  room: CustomChatSummary;
  agentsByKey?: ReadonlyMap<string, Agent>;
}) {
  const isRunning = room.running_agents.length > 0;
  const isSingleUser = room.participants.length === 1 && room.participants[0]?.kind === "user";
  const isSingleAgent = room.participants.length === 1 && room.participants[0]?.kind === "agent";
  const singleAgent = isSingleAgent ? room.participants[0] : undefined;
  const matchedAgent =
    singleAgent && agentsByKey
      ? agentsByKey.get(agentRunningKey(singleAgent.id, singleAgent.source))
      : undefined;

  return (
    <span className="relative flex size-8 shrink-0 items-center justify-center">
      {matchedAgent ? (
        <AgentAvatar avatar={matchedAgent.avatar} source={matchedAgent.source} size="xs" />
      ) : (
        <span
          aria-hidden="true"
          className="border-border/70 bg-foreground/8 flex size-8 items-center justify-center overflow-hidden rounded-full border text-sky-500 dark:text-sky-400"
        >
          {isSingleUser ? (
            <User className="size-4" />
          ) : isSingleAgent ? (
            <Bot className="size-4" />
          ) : (
            <Users className="size-4" />
          )}
        </span>
      )}
      {isRunning && (
        <span
          aria-label="Agent running"
          className="ring-background absolute -top-0.5 -right-0.5 size-2.5 animate-pulse rounded-full bg-amber-500 ring-2"
        />
      )}
    </span>
  );
}

export function CustomChatSidebarRow({
  room,
  agentsByKey,
  itemKey,
  isActive,
  isDragging,
  dragHeight,
  canDrag,
  sectionRefs,
  suppressClickKeyRef,
  onBeginDrag,
  onOpenRoom,
  onContextMenu,
}: {
  room: CustomChatSummary;
  agentsByKey?: ReadonlyMap<string, Agent>;
  itemKey: string;
  isActive: boolean;
  isDragging: boolean;
  dragHeight: number | undefined;
  canDrag: boolean;
  sectionRefs: RefObject<Map<string, HTMLElement>>;
  suppressClickKeyRef: RefObject<string | null>;
  onBeginDrag: (event: ReactPointerEvent<HTMLElement>, key: string, isCollapsed: boolean) => void;
  onOpenRoom: (roomId: string) => void;
  onContextMenu: (room: CustomChatSummary, event: MouseEvent<HTMLElement>) => void;
}) {
  const { activeCall, activeRoomsByKey } = useCall();
  const callKey = callRoomKeyForCustomChat(room.id);
  const inActiveCall =
    activeCall?.roomKey === callKey ||
    (activeRoomsByKey.get(callKey)?.participants.length ?? 0) > 0;
  const isRunning = room.running_agents.length > 0;
  const subtitle = roomSubtitle(room);

  return (
    <section
      ref={(node) => {
        if (node) sectionRefs.current.set(itemKey, node);
        else sectionRefs.current.delete(itemKey);
      }}
      data-slot="sidebar-custom-chat-item"
      data-room-id={room.id}
      className="relative mb-0 transition-transform duration-150 ease-out"
      aria-label={room.title}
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
          data-slot="app-custom-chat-card"
          className={cn(
            "hover:bg-foreground/5 flex w-full min-w-0 items-center gap-1 rounded-lg py-1.5 pr-1 pl-2 transition-colors",
            canDrag && "cursor-grab select-none active:cursor-grabbing",
            isActive && "bg-foreground/6",
            room.hidden && "opacity-60",
          )}
          onPointerDown={(event) => {
            if (canDrag) onBeginDrag(event, itemKey, true);
          }}
          onContextMenu={(event) => onContextMenu(room, event)}
        >
          <button
            type="button"
            draggable={false}
            aria-current={isActive ? "page" : undefined}
            className={cn(
              "focus-visible:ring-ring flex min-w-0 flex-1 items-center gap-2 rounded-md text-left outline-none focus-visible:ring-2",
              canDrag && "cursor-grab active:cursor-grabbing",
            )}
            onClick={() => {
              if (suppressClickKeyRef.current === itemKey) return;
              onOpenRoom(room.id);
            }}
          >
            <RoomIcon room={room} agentsByKey={agentsByKey} />
            <span className="min-w-0 flex-1">
              <span className="flex items-center gap-1">
                <span
                  className={cn(
                    "text-foreground min-w-0 flex-1 truncate text-[13px] leading-5",
                    isRunning ? "font-semibold" : "font-normal",
                  )}
                  title={room.title}
                >
                  {room.title}
                </span>
                {inActiveCall && (
                  <PhoneCall
                    aria-label="Call active"
                    className="size-3 shrink-0 animate-pulse text-emerald-500"
                  />
                )}
                {room.hidden && (
                  <EyeOff aria-label="Hidden" className="text-muted-foreground size-3 shrink-0" />
                )}
              </span>
              {subtitle && (
                <span className="text-muted-foreground mt-0.5 block truncate text-[11px] leading-4">
                  {subtitle}
                </span>
              )}
            </span>
          </button>
        </div>
      )}
    </section>
  );
}

export function CustomChatDragPreview({
  drag,
  room,
  agentsByKey,
}: {
  drag: AgentDragState;
  room: CustomChatSummary;
  agentsByKey?: ReadonlyMap<string, Agent>;
}) {
  const subtitle = roomSubtitle(room);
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
      className="bg-background/95 border-border/80 ring-ring/30 pointer-events-none fixed z-50 flex cursor-grabbing items-center gap-2 rounded-lg border px-2 py-1.5 shadow-xl ring-1 backdrop-blur-sm select-none"
    >
      <RoomIcon room={room} agentsByKey={agentsByKey} />
      <span className="min-w-0 flex-1">
        <span className="text-foreground block truncate text-[13px] leading-5 font-medium">
          {room.title}
        </span>
        {subtitle && (
          <span className="text-muted-foreground mt-0.5 block truncate text-[11px] leading-4">
            {subtitle}
          </span>
        )}
      </span>
    </div>,
    document.body,
  );
}

export function StarredUsersSection({
  starredUsers,
  onOpenUser,
  onUserContextMenu,
  onUnstarUser,
}: {
  starredUsers: StarredUserItem[];
  onOpenUser: (user: StarredUserItem) => void;
  onUserContextMenu: (user: StarredUserItem, event: MouseEvent<HTMLButtonElement>) => void;
  onUnstarUser: (user: StarredUserItem) => void;
}) {
  if (starredUsers.length === 0) return null;

  return (
    <section aria-label="Starred users" data-slot="sidebar-starred-users" className="mt-2">
      <div className="mb-0.5 flex items-center justify-between px-2 py-1">
        <span className="text-muted-foreground text-[10px] font-semibold tracking-wider uppercase">
          Users
        </span>
      </div>
      <ul className="space-y-0.5">
        {starredUsers.map((user) => (
          <li key={`${user.source ?? ""}:${user.petname}`} className="group flex items-center">
            <button
              type="button"
              data-slot="sidebar-starred-user-item"
              data-user={user.petname}
              className="focus-visible:ring-ring hover:bg-foreground/5 flex min-w-0 flex-1 items-center gap-2 rounded-md px-2 py-1.5 text-left outline-none transition-colors focus-visible:ring-2 focus-visible:ring-inset"
              onClick={() => onOpenUser(user)}
              onContextMenu={(event) => onUserContextMenu(user, event)}
            >
              <span className="relative flex size-6 shrink-0 items-center justify-center rounded-full bg-emerald-500/15 text-[10px] font-semibold text-emerald-700 dark:text-emerald-300">
                {initialsOf(user.label)}
                {user.active && (
                  <span
                    aria-label="Online"
                    className="ring-background absolute right-0 bottom-0 size-1.5 rounded-full bg-emerald-500 ring-1"
                  />
                )}
              </span>
              <span className="min-w-0 flex-1 truncate text-xs font-medium">{user.label}</span>
            </button>
            <button
              type="button"
              aria-label={`Unstar ${user.label}`}
              title="Remove from sidebar"
              className="text-amber-500 opacity-0 transition-opacity hover:opacity-100 focus-visible:opacity-100 group-hover:opacity-80 flex size-6 shrink-0 items-center justify-center rounded"
              onClick={() => onUnstarUser(user)}
            >
              <Star aria-hidden="true" className="size-3 fill-current" />
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}

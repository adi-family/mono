import type { PointerEvent as ReactPointerEvent, RefObject } from "react";
import { createPortal } from "react-dom";
import { Bot, EyeOff, MoreHorizontal, PhoneCall, Star, User, Users } from "lucide-react";

import { cn } from "@design-system/ui";

import { formatAdiRefsAsText } from "../../lib/adi-refs";
import type { Agent } from "../../lib/app-chat";
import { useCall } from "../../lib/call-context";
import { callRoomKeyForCustomChat } from "../../lib/call-protocol";
import { formatUnreadBadge, unreadMessagesAriaLabel } from "../../lib/chat-unread-model";
import {
  agentRunningKey,
  customChatDisplayTitle,
  formatAttachmentsPreview,
  resolveDirectUserChat,
  type CustomChatSummary,
} from "../../lib/custom-chats";
import { sourceKey } from "../../lib/app-chat-sources";
import { formatSidebarTimestamp } from "../../lib/messenger-format";
import { formatMessengerPreview } from "../../lib/messenger-stickers";
import { stripMarkdown } from "../../lib/strip-markdown";
import { resolveUserDisplay, type UserProfile } from "../../lib/user-profiles";
import type { FleetNode } from "../../lib/users";
import { AgentAvatar } from "../AgentAvatar";
import { UserAvatar } from "../UserAvatar";
import { SidebarDragLines } from "./SidebarDragLines";
import { isContextMenuKey, type AgentDragState } from "./sidebar-utils";

export interface ContextMenuTriggerEvent {
  x: number;
  y: number;
  trigger: HTMLElement;
}

export interface StarredUserItem {
  petname: string;
  label: string;
  active: boolean;
  source?: string;
  node?: FleetNode;
}

export const CUSTOM_CHAT_KEY_PREFIX = "custom:";

export function customChatItemKey(roomId: string, source?: string): string {
  return source
    ? `${CUSTOM_CHAT_KEY_PREFIX}${source}:${roomId}`
    : `${CUSTOM_CHAT_KEY_PREFIX}${roomId}`;
}

export function customChatKeySource(key: string): string | undefined {
  if (!key.startsWith(CUSTOM_CHAT_KEY_PREFIX)) return undefined;
  const rest = key.slice(CUSTOM_CHAT_KEY_PREFIX.length);
  const sep = rest.indexOf(":");
  return sep === -1 ? undefined : rest.slice(0, sep) || undefined;
}

export function customChatRoomSubtitle(
  room: CustomChatSummary,
  userProfiles?: ReadonlyMap<string, UserProfile>,
  viewerId?: string | null,
): string {
  if (room.running_agents.length > 0) {
    return `${room.running_agents.map((a) => `@${a}`).join(", ")} thinking…`;
  }
  const directUser = resolveDirectUserChat(room, userProfiles, viewerId);
  const singleAgent =
    !directUser && room.participants.length === 1 && room.participants[0]?.kind === "agent"
      ? room.participants[0]
      : undefined;

  if (room.last_message) {
    const msg = room.last_message;
    const snippet = stripMarkdown(formatAdiRefsAsText(formatMessengerPreview(msg.text)))
      .replace(/\s+/g, " ")
      .trim();
    const attachmentSnippet = formatAttachmentsPreview(msg.attachments);
    const preview = snippet || attachmentSnippet;
    const senderLower = msg.sender_id.trim().toLowerCase();
    const viewerLower = viewerId?.trim().toLowerCase() || "";

    if (directUser) {
      const partnerLower = directUser.participant.id.trim().toLowerCase();
      const isMe =
        msg.sender_kind === "user" &&
        senderLower !== "system" &&
        (viewerLower ? senderLower === viewerLower : senderLower !== partnerLower);
      if (isMe) {
        return preview ? `Me: ${preview}` : "Me";
      }
      if (msg.sender_kind === "user" && senderLower === partnerLower) {
        return preview;
      }
      return preview || msg.sender_label;
    }

    if (singleAgent) {
      if (msg.sender_kind === "user" && senderLower !== "system") {
        return preview ? `Me: ${preview}` : "Me";
      }
      if (msg.sender_kind === "agent" && senderLower === singleAgent.id.trim().toLowerCase()) {
        return preview;
      }
      return preview || msg.sender_label;
    }

    const who =
      msg.sender_kind === "user"
        ? viewerLower && senderLower === viewerLower
          ? "Me"
          : resolveUserDisplay(msg.sender_id, msg.sender_label, userProfiles?.get(senderLower))
              .displayName
        : msg.sender_label;
    return preview ? `${who}: ${preview}` : who;
  }
  if (directUser || singleAgent) {
    return "";
  }
  return room.participants
    .map((p) =>
      p.kind === "user"
        ? resolveUserDisplay(p.id, p.label, userProfiles?.get(p.id.toLowerCase())).displayName
        : p.label || p.id,
    )
    .join(", ");
}

function RoomIcon({
  room,
  agentsByKey,
  userProfiles,
  fleetUsers,
  viewerId,
}: {
  room: CustomChatSummary;
  agentsByKey?: ReadonlyMap<string, Agent>;
  userProfiles?: ReadonlyMap<string, UserProfile>;
  fleetUsers?: readonly FleetNode[];
  viewerId?: string | null;
}) {
  const isRunning = room.running_agents.length > 0;
  const directUser = resolveDirectUserChat(room, userProfiles, viewerId);
  const isSingleUser = Boolean(directUser);
  const isSingleAgent = room.participants.length === 1 && room.participants[0]?.kind === "agent";
  const singleUserOnline = directUser
    ? Boolean(
        fleetUsers?.find(
          (node) => node.petname.toLowerCase() === directUser.participant.id.toLowerCase(),
        )?.active,
      )
    : false;
  const singleAgent = isSingleAgent ? room.participants[0] : undefined;
  const singleAgentSource = singleAgent?.source ?? room.source;
  const matchedAgent =
    singleAgent && agentsByKey
      ? agentsByKey.get(agentRunningKey(singleAgent.id, singleAgentSource))
      : undefined;

  return (
    <span className="relative flex size-8 shrink-0 items-center justify-center">
      {matchedAgent ? (
        <AgentAvatar avatar={matchedAgent.avatar} source={matchedAgent.source} size="xs" />
      ) : directUser ? (
        <UserAvatar
          id={directUser.participant.id}
          label={directUser.displayName}
          avatar={directUser.avatar}
          source={room.source}
          senderSource={directUser.senderSource}
          size="sm"
          online={singleUserOnline}
        />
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
  unreadCount,
  agentsByKey,
  userProfiles,
  fleetUsers,
  viewerId,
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
  unreadCount?: number;
  agentsByKey?: ReadonlyMap<string, Agent>;
  userProfiles?: ReadonlyMap<string, UserProfile>;
  fleetUsers?: readonly FleetNode[];
  viewerId?: string | null;
  itemKey: string;
  isActive: boolean;
  isDragging: boolean;
  dragHeight: number | undefined;
  canDrag: boolean;
  sectionRefs: RefObject<Map<string, HTMLElement>>;
  suppressClickKeyRef: RefObject<string | null>;
  onBeginDrag: (event: ReactPointerEvent<HTMLElement>, key: string, isCollapsed: boolean) => void;
  onOpenRoom: (roomId: string, source?: string) => void;
  onContextMenu: (room: CustomChatSummary, event: ContextMenuTriggerEvent) => void;
}) {
  const { isCallActiveFor } = useCall();
  const callKey = callRoomKeyForCustomChat(room.id);
  const inActiveCall = isCallActiveFor(callKey, room.source);
  const isRunning = room.running_agents.length > 0;
  const unread = unreadCount ?? room.unread_count ?? 0;
  const displayTitle = customChatDisplayTitle(room, userProfiles, viewerId);
  const subtitle = customChatRoomSubtitle(room, userProfiles, viewerId);
  const lastAt = room.last_message?.at ?? room.updated_at;
  const timestamp = lastAt > 0 ? formatSidebarTimestamp(lastAt) : "";

  return (
    <section
      ref={(node) => {
        if (node) sectionRefs.current.set(itemKey, node);
        else sectionRefs.current.delete(itemKey);
      }}
      data-slot="sidebar-custom-chat-item"
      data-room-id={room.id}
      data-source={room.source ?? ""}
      className="relative mb-0 transition-transform duration-150 ease-out"
      aria-label={displayTitle}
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
            "group hover:bg-foreground/5 flex w-full min-w-0 cursor-pointer items-center gap-1.5 rounded-lg py-1.5 pr-1.5 pl-2 transition-colors",
            canDrag && "select-none",
            isActive && "bg-foreground/6",
            room.hidden && "opacity-60",
          )}
          onPointerDown={(event) => {
            if (canDrag) onBeginDrag(event, itemKey, true);
          }}
          onContextMenu={(event) => {
            event.preventDefault();
            onContextMenu(room, {
              x: event.clientX,
              y: event.clientY,
              trigger: event.currentTarget,
            });
          }}
        >
          <button
            type="button"
            draggable={false}
            aria-current={isActive ? "page" : undefined}
            className="focus-visible:ring-ring flex min-w-0 flex-1 cursor-pointer items-center gap-2 rounded-md text-left outline-none focus-visible:ring-2"
            onClick={() => {
              if (suppressClickKeyRef.current === itemKey) return;
              onOpenRoom(room.id, room.source);
            }}
            onKeyDown={(event) => {
              if (isContextMenuKey(event)) {
                event.preventDefault();
                const bounds = event.currentTarget.getBoundingClientRect();
                onContextMenu(room, {
                  x: bounds.left,
                  y: bounds.bottom,
                  trigger: event.currentTarget,
                });
              }
            }}
          >
            <RoomIcon
              room={room}
              agentsByKey={agentsByKey}
              userProfiles={userProfiles}
              fleetUsers={fleetUsers}
              viewerId={viewerId}
            />
            <span className="min-w-0 flex-1">
              <span className="flex items-center gap-1">
                <span
                  className={cn(
                    "text-foreground min-w-0 flex-1 truncate text-[13px] leading-5",
                    isRunning || unread > 0 ? "font-semibold" : "font-normal",
                  )}
                  title={displayTitle}
                >
                  {displayTitle}
                </span>
                {room.escalation_id && (
                  <span
                    data-slot="custom-chat-escalation-tag"
                    title={`Escalation ${room.escalation_id}`}
                    className="bg-muted text-muted-foreground inline-flex shrink-0 items-center gap-1 rounded-full px-1.5 py-0.5 text-[10px] font-medium"
                  >
                    <span
                      aria-hidden="true"
                      className="inline-block size-1.5 rounded-full bg-amber-500"
                    />
                    Escalation
                  </span>
                )}
                {inActiveCall && (
                  <PhoneCall
                    aria-label="Call active"
                    className="size-3 shrink-0 animate-pulse text-emerald-500"
                  />
                )}
                {room.hidden && (
                  <EyeOff aria-label="Hidden" className="text-muted-foreground size-3 shrink-0" />
                )}
                {timestamp && (
                  <span className="text-muted-foreground/75 shrink-0 font-mono text-[10px] leading-4 transition-opacity group-hover:opacity-0 group-focus-within:opacity-0">
                    {timestamp}
                  </span>
                )}
                {unread > 0 && !subtitle && (
                  <span
                    data-slot="app-custom-chat-unread-badge"
                    title={unreadMessagesAriaLabel(unread)}
                    aria-label={unreadMessagesAriaLabel(unread)}
                    className="bg-brand text-brand-foreground flex h-4.5 min-w-4.5 shrink-0 items-center justify-center rounded-full px-1.5 text-[10px] font-semibold tabular-nums"
                  >
                    {formatUnreadBadge(unread)}
                  </span>
                )}
              </span>
              {subtitle && (
                <span className="mt-0.5 flex items-center gap-1.5">
                  <span className="text-muted-foreground min-w-0 flex-1 truncate text-[11px] leading-4">
                    {subtitle}
                  </span>
                  {unread > 0 && (
                    <span
                      data-slot="app-custom-chat-unread-badge"
                      title={unreadMessagesAriaLabel(unread)}
                      aria-label={unreadMessagesAriaLabel(unread)}
                      className="bg-brand text-brand-foreground flex h-4.5 min-w-4.5 shrink-0 items-center justify-center rounded-full px-1.5 text-[10px] font-semibold tabular-nums"
                    >
                      {formatUnreadBadge(unread)}
                    </span>
                  )}
                </span>
              )}
            </span>
          </button>
          <button
            type="button"
            draggable={false}
            aria-label={`Actions for ${displayTitle}`}
            title="Chat actions"
            className="text-muted-foreground hover:bg-foreground/10 hover:text-foreground focus-visible:ring-ring flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-md opacity-0 outline-none transition-opacity group-hover:opacity-100 group-focus-within:opacity-100 focus-visible:opacity-100 focus-visible:ring-2 pointer-coarse:opacity-100"
            onPointerDown={(event) => event.stopPropagation()}
            onClick={(event) => {
              event.stopPropagation();
              const bounds = event.currentTarget.getBoundingClientRect();
              onContextMenu(room, {
                x: bounds.left,
                y: bounds.bottom + 4,
                trigger: event.currentTarget,
              });
            }}
          >
            <MoreHorizontal aria-hidden="true" className="size-3.5" />
          </button>
          {canDrag && <SidebarDragLines />}
        </div>
      )}
    </section>
  );
}

export function CustomChatDragPreview({
  drag,
  room,
  agentsByKey,
  userProfiles,
  fleetUsers,
  viewerId,
}: {
  drag: AgentDragState;
  room: CustomChatSummary;
  agentsByKey?: ReadonlyMap<string, Agent>;
  userProfiles?: ReadonlyMap<string, UserProfile>;
  fleetUsers?: readonly FleetNode[];
  viewerId?: string | null;
}) {
  const displayTitle = customChatDisplayTitle(room, userProfiles, viewerId);
  const subtitle = customChatRoomSubtitle(room, userProfiles, viewerId);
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
        <RoomIcon
          room={room}
          agentsByKey={agentsByKey}
          userProfiles={userProfiles}
          fleetUsers={fleetUsers}
          viewerId={viewerId}
        />
        <span className="min-w-0 flex-1">
          <span className="text-foreground block truncate text-[13px] leading-5 font-medium">
            {displayTitle}
          </span>
          {subtitle && (
            <span className="text-muted-foreground mt-0.5 block truncate text-[11px] leading-4">
              {subtitle}
            </span>
          )}
        </span>
      </div>
      <SidebarDragLines active />
    </div>,
    document.body,
  );
}

export function StarredUsersSection({
  starredUsers,
  userProfiles,
  userProfilesBySource,
  onOpenUser,
  onUserContextMenu,
  onUnstarUser,
}: {
  starredUsers: StarredUserItem[];
  userProfiles?: ReadonlyMap<string, UserProfile>;
  userProfilesBySource?: ReadonlyMap<string, ReadonlyMap<string, UserProfile>>;
  onOpenUser: (user: StarredUserItem) => void;
  onUserContextMenu: (user: StarredUserItem, event: ContextMenuTriggerEvent) => void;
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
        {starredUsers.map((user) => {
          const profilesForUser = userProfilesBySource?.get(sourceKey(user.source)) ?? userProfiles;
          const resolved = resolveUserDisplay(
            user.petname,
            user.label,
            profilesForUser?.get(user.petname.toLowerCase()),
          );
          return (
            <li key={`${user.source ?? ""}:${user.petname}`} className="group flex items-center">
              <button
                type="button"
                data-slot="sidebar-starred-user-item"
                data-user={user.petname}
                className="focus-visible:ring-ring hover:bg-foreground/5 flex min-w-0 flex-1 items-center gap-2 rounded-md px-2 py-1.5 text-left outline-none transition-colors focus-visible:ring-2 focus-visible:ring-inset"
                onClick={() => onOpenUser(user)}
                onContextMenu={(event) => {
                  event.preventDefault();
                  onUserContextMenu(user, {
                    x: event.clientX,
                    y: event.clientY,
                    trigger: event.currentTarget,
                  });
                }}
                onKeyDown={(event) => {
                  if (isContextMenuKey(event)) {
                    event.preventDefault();
                    const bounds = event.currentTarget.getBoundingClientRect();
                    onUserContextMenu(user, {
                      x: bounds.left,
                      y: bounds.bottom,
                      trigger: event.currentTarget,
                    });
                  }
                }}
              >
                <UserAvatar
                  id={user.petname}
                  label={resolved.displayName}
                  avatar={resolved.avatar}
                  source={user.source}
                  size="2xs"
                  online={user.active}
                />
                <span className="min-w-0 flex-1 truncate text-xs font-medium">
                  {resolved.displayName}
                </span>
              </button>
              <button
                type="button"
                aria-label={`Actions for ${resolved.displayName}`}
                title="User actions"
                className="text-muted-foreground hover:bg-foreground/10 hover:text-foreground focus-visible:ring-ring flex size-6 shrink-0 items-center justify-center rounded opacity-0 outline-none transition-opacity group-hover:opacity-100 group-focus-within:opacity-100 focus-visible:opacity-100 focus-visible:ring-2 pointer-coarse:opacity-100"
                onClick={(event) => {
                  event.stopPropagation();
                  const bounds = event.currentTarget.getBoundingClientRect();
                  onUserContextMenu(user, {
                    x: bounds.left,
                    y: bounds.bottom + 4,
                    trigger: event.currentTarget,
                  });
                }}
              >
                <MoreHorizontal aria-hidden="true" className="size-3.5" />
              </button>
              <button
                type="button"
                aria-label={`Unstar ${resolved.displayName}`}
                title="Remove from sidebar"
                className="text-amber-500 opacity-0 transition-opacity hover:opacity-100 focus-visible:opacity-100 group-hover:opacity-80 flex size-6 shrink-0 items-center justify-center rounded"
                onClick={() => onUnstarUser(user)}
              >
                <Star aria-hidden="true" className="size-3 fill-current" />
              </button>
            </li>
          );
        })}
      </ul>
    </section>
  );
}

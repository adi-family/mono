import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  Check,
  Copy,
  ExternalLink,
  Eye,
  EyeOff,
  MessageSquarePlus,
  Pencil,
  Star,
  Trash2,
} from "lucide-react";

import { Button } from "@design-system/ui";

import { errorText } from "../lib/app-chat-errors";
import { useChatSelection } from "../lib/app-chat-selection";
import { useChatUnread } from "../lib/chat-unread";
import { folderRoomItemKey, folderUserItemKey } from "../lib/chat-folders";
import { copyText } from "../lib/copy-text";
import {
  customChatDisplayTitle,
  customChatHref,
  resolveDirectUserChat,
  type CustomChatSummary,
} from "../lib/custom-chats";
import type { UserProfile } from "../lib/user-profiles";
import type { ChatFolderPickableItem } from "./chat-sidebar/ChatFoldersDialog";
import type { StarredUserItem } from "./chat-sidebar/CustomChatsSection";
import { FolderMembershipMenuSection } from "./chat-sidebar/FolderMembershipMenuSection";

export type CustomChatContextTarget =
  | {
      kind: "room";
      room: CustomChatSummary;
      x: number;
      y: number;
      trigger: HTMLElement;
    }
  | {
      kind: "user";
      user: StarredUserItem;
      x: number;
      y: number;
      trigger: HTMLElement;
    };

export function CustomChatContextMenu({
  target,
  userProfiles,
  onClose,
  onOpenRoom,
  onRenameRoom,
  onHideRoom,
  onDeleteRoom,
  onOpenUser,
  onCreateCustomChatWithUser,
  onUnstarUser,
  onCreateFolderWithItem,
}: {
  target: CustomChatContextTarget;
  userProfiles?: ReadonlyMap<string, UserProfile>;
  onClose: () => void;
  onOpenRoom: (roomId: string, source?: string) => void;
  onRenameRoom: (roomId: string, title: string, source?: string) => Promise<void>;
  onHideRoom: (roomId: string, hidden: boolean, source?: string) => Promise<void>;
  onDeleteRoom: (roomId: string, source?: string) => Promise<void>;
  onOpenUser: (user: StarredUserItem) => void;
  onCreateCustomChatWithUser: (user: StarredUserItem) => void;
  onUnstarUser: (user: StarredUserItem) => void;
  onCreateFolderWithItem?: (item: ChatFolderPickableItem) => void;
}) {
  const { chatFolders, saveChatFolder } = useChatSelection();
  const { roomUnread, markRoomRead } = useChatUnread();
  const isDirectUserRoom =
    target.kind === "room" && Boolean(resolveDirectUserChat(target.room, userProfiles));
  const roomDisplayTitle =
    target.kind === "room" ? customChatDisplayTitle(target.room, userProfiles) : target.user.label;
  const roomUnreadCount =
    target.kind === "room"
      ? roomUnread(target.room.id, target.room.source, target.room.unread_count)
      : 0;
  const element = useRef<HTMLDivElement>(null);
  const [editing, setEditing] = useState(false);
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [nameDraft, setNameDraft] = useState(roomDisplayTitle);
  const [position, setPosition] = useState({ left: target.x, top: target.y });

  function close(restore = true) {
    if (restore && target.trigger.isConnected) target.trigger.focus();
    onClose();
  }

  useLayoutEffect(() => {
    const bounds = element.current?.getBoundingClientRect();
    if (bounds) {
      setPosition({
        left: Math.max(8, Math.min(target.x, window.innerWidth - bounds.width - 8)),
        top: Math.max(8, Math.min(target.y, window.innerHeight - bounds.height - 8)),
      });
    }
    const input = element.current?.querySelector("input");
    if (input) {
      input.focus();
      input.select();
    } else {
      element.current?.querySelector("button")?.focus();
    }
  }, [target, editing, confirmingDelete]);

  useEffect(() => {
    function outside(event: PointerEvent) {
      if (event.target instanceof Node && !element.current?.contains(event.target)) close(false);
    }
    function dismiss() {
      close(false);
    }
    document.addEventListener("pointerdown", outside);
    window.addEventListener("resize", dismiss);
    document.addEventListener("scroll", dismiss, true);
    return () => {
      document.removeEventListener("pointerdown", outside);
      window.removeEventListener("resize", dismiss);
      document.removeEventListener("scroll", dismiss, true);
    };
  });

  const itemClass =
    "hover:bg-accent focus:bg-accent flex w-full items-center gap-2 rounded-sm px-2 py-1.5 text-left text-xs outline-none disabled:opacity-50";

  return createPortal(
    <div
      ref={element}
      data-slot="custom-chat-context-menu"
      role={editing || confirmingDelete ? "dialog" : "menu"}
      aria-label={
        target.kind === "room"
          ? editing
            ? "Rename custom chat"
            : confirmingDelete
              ? "Delete custom chat"
              : "Custom chat actions"
          : "User actions"
      }
      style={position}
      className="bg-popover text-popover-foreground border-border fixed z-50 w-60 rounded-md border p-1 shadow-md"
      onContextMenu={(event) => event.preventDefault()}
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          close();
          return;
        }
        if (["ArrowDown", "ArrowUp", "Home", "End", "Tab"].includes(event.key)) {
          if (editing && event.key !== "Tab") return;
          const items = [
            ...(element.current?.querySelectorAll<HTMLElement>(
              "button:not(:disabled), input:not(:disabled)",
            ) ?? []),
          ];
          if (!items.length) return;
          event.preventDefault();
          const current = items.indexOf(document.activeElement as HTMLElement);
          const next =
            event.key === "Home"
              ? 0
              : event.key === "End"
                ? items.length - 1
                : (current +
                    (event.key === "ArrowUp" || (event.key === "Tab" && event.shiftKey) ? -1 : 1) +
                    items.length) %
                  items.length;
          items[next]?.focus();
        }
      }}
    >
      {target.kind === "room" ? (
        editing ? (
          <form
            className="space-y-2 p-2"
            onSubmit={async (event) => {
              event.preventDefault();
              if (busy) return;
              setBusy(true);
              setActionError(null);
              try {
                await onRenameRoom(target.room.id, nameDraft, target.room.source);
                close();
              } catch (error) {
                setActionError(errorText(error));
              } finally {
                setBusy(false);
              }
            }}
          >
            <label className="block text-xs font-medium" htmlFor="context-custom-chat-name">
              Chat name
            </label>
            <input
              id="context-custom-chat-name"
              value={nameDraft}
              onChange={(event) => setNameDraft(event.target.value)}
              className="border-input bg-background focus-visible:ring-ring w-full rounded-md border px-2 py-1 text-sm outline-none focus-visible:ring-2"
            />
            <p className="text-muted-foreground text-[11px]">
              Leave empty to use participant names.
            </p>
            {actionError && (
              <p role="alert" className="text-destructive text-[11px]">
                {actionError}
              </p>
            )}
            <div className="flex justify-end gap-1">
              <Button type="button" size="sm" variant="ghost" onClick={() => close()}>
                Cancel
              </Button>
              <Button type="submit" size="sm" disabled={busy} disabledReason="Saving chat name.">
                Save
              </Button>
            </div>
          </form>
        ) : confirmingDelete ? (
          <div className="space-y-2 p-2">
            <p className="text-xs font-medium">Delete “{roomDisplayTitle}”?</p>
            <p className="text-muted-foreground text-[11px]">
              This removes the custom chat room and its saved messages.
            </p>
            {actionError && (
              <p role="alert" className="text-destructive text-[11px]">
                {actionError}
              </p>
            )}
            <div className="flex justify-end gap-1">
              <Button
                type="button"
                size="sm"
                variant="ghost"
                onClick={() => {
                  setActionError(null);
                  setConfirmingDelete(false);
                }}
              >
                Cancel
              </Button>
              <Button
                type="button"
                size="sm"
                variant="destructive"
                disabled={busy}
                disabledReason="Deleting custom chat."
                onClick={async () => {
                  if (busy) return;
                  setBusy(true);
                  setActionError(null);
                  try {
                    await onDeleteRoom(target.room.id, target.room.source);
                    close(false);
                  } catch (error) {
                    setActionError(errorText(error));
                  } finally {
                    setBusy(false);
                  }
                }}
              >
                Delete
              </Button>
            </div>
          </div>
        ) : (
          <>
            <button
              role="menuitem"
              type="button"
              className={itemClass}
              onClick={() => {
                onOpenRoom(target.room.id, target.room.source);
                close(false);
              }}
            >
              <ExternalLink aria-hidden="true" className="size-3.5" />
              Open chat
            </button>
            {roomUnreadCount > 0 && (
              <button
                role="menuitem"
                type="button"
                className={itemClass}
                onClick={() => {
                  void markRoomRead(target.room.id, target.room.source, {
                    ...(target.room.last_message?.id
                      ? { messageId: target.room.last_message.id }
                      : {}),
                    ...(target.room.last_message?.at
                      ? { readAt: target.room.last_message.at }
                      : {}),
                  });
                  close();
                }}
              >
                <Check aria-hidden="true" className="size-3.5" />
                Mark as read
              </button>
            )}
            <button
              role="menuitem"
              type="button"
              className={itemClass}
              onClick={() => {
                const href = `${window.location.origin}${customChatHref(target.room.id, target.room.source)}`;
                void copyText(href);
                close();
              }}
            >
              <Copy aria-hidden="true" className="size-3.5" />
              Copy chat link
            </button>
            <button
              role="menuitem"
              type="button"
              className={itemClass}
              onClick={() => {
                void copyText(target.room.id);
                close();
              }}
            >
              <Copy aria-hidden="true" className="size-3.5 opacity-60" />
              Copy chat ID
            </button>
            <div className="bg-border my-1 h-px" role="separator" />
            {!isDirectUserRoom && (
              <button
                role="menuitem"
                type="button"
                className={itemClass}
                onClick={() => {
                  setActionError(null);
                  setNameDraft(target.room.title);
                  setEditing(true);
                }}
              >
                <Pencil aria-hidden="true" className="size-3.5" />
                Rename
              </button>
            )}
            {target.room.hidden ? (
              <button
                role="menuitem"
                type="button"
                disabled={busy}
                className={itemClass}
                onClick={async () => {
                  if (busy) return;
                  setBusy(true);
                  setActionError(null);
                  try {
                    await onHideRoom(target.room.id, false, target.room.source);
                    close();
                  } catch (error) {
                    setActionError(errorText(error));
                  } finally {
                    setBusy(false);
                  }
                }}
              >
                <Eye aria-hidden="true" className="size-3.5" />
                Unhide
              </button>
            ) : (
              <button
                role="menuitem"
                type="button"
                disabled={busy}
                className={itemClass}
                onClick={async () => {
                  if (busy) return;
                  setBusy(true);
                  setActionError(null);
                  try {
                    await onHideRoom(target.room.id, true, target.room.source);
                    close();
                  } catch (error) {
                    setActionError(errorText(error));
                  } finally {
                    setBusy(false);
                  }
                }}
              >
                <EyeOff aria-hidden="true" className="size-3.5" />
                Hide
              </button>
            )}
            <FolderMembershipMenuSection
              folders={chatFolders}
              candidate={{
                folderKey: folderRoomItemKey(target.room.id, target.room.source),
                type: "rooms",
                source: target.room.source,
              }}
              onSaveFolder={saveChatFolder}
              onCreateFolderWithItem={
                onCreateFolderWithItem
                  ? () =>
                      onCreateFolderWithItem({
                        folderKey: folderRoomItemKey(target.room.id, target.room.source),
                        type: "rooms",
                        source: target.room.source,
                        label: roomDisplayTitle,
                        subtitle: target.room.source ?? "Custom chat",
                      })
                  : undefined
              }
              onClose={() => close(false)}
            />
            <div className="bg-border my-1 h-px" role="separator" />
            <button
              role="menuitem"
              type="button"
              className={`${itemClass} text-destructive hover:text-destructive focus:text-destructive`}
              onClick={() => {
                setActionError(null);
                setConfirmingDelete(true);
              }}
            >
              <Trash2 aria-hidden="true" className="size-3.5" />
              Delete chat
            </button>
            {actionError && (
              <p role="alert" className="text-destructive px-2 py-1 text-[11px]">
                {actionError}
              </p>
            )}
          </>
        )
      ) : (
        <>
          <button
            role="menuitem"
            type="button"
            className={itemClass}
            onClick={() => {
              onOpenUser(target.user);
              close(false);
            }}
          >
            <ExternalLink aria-hidden="true" className="size-3.5" />
            Open direct chat
          </button>
          <button
            role="menuitem"
            type="button"
            className={itemClass}
            onClick={() => {
              onCreateCustomChatWithUser(target.user);
              close(false);
            }}
          >
            <MessageSquarePlus aria-hidden="true" className="size-3.5" />
            New custom chat with {target.user.label}
          </button>
          <button
            role="menuitem"
            type="button"
            className={itemClass}
            onClick={() => {
              void copyText(`@${target.user.petname}`);
              close();
            }}
          >
            <Copy aria-hidden="true" className="size-3.5" />
            Copy @{target.user.petname}
          </button>
          <FolderMembershipMenuSection
            folders={chatFolders}
            candidate={{
              folderKey: folderUserItemKey(target.user.petname, target.user.source),
              type: "users",
              source: target.user.source,
            }}
            onSaveFolder={saveChatFolder}
            onCreateFolderWithItem={
              onCreateFolderWithItem
                ? () =>
                    onCreateFolderWithItem({
                      folderKey: folderUserItemKey(target.user.petname, target.user.source),
                      type: "users",
                      source: target.user.source,
                      label: target.user.label,
                      subtitle: `@${target.user.petname}`,
                    })
                : undefined
            }
            onClose={() => close(false)}
          />
          <div className="bg-border my-1 h-px" role="separator" />
          <button
            role="menuitem"
            type="button"
            className={itemClass}
            onClick={() => {
              onUnstarUser(target.user);
              close();
            }}
          >
            <Star aria-hidden="true" className="size-3.5 fill-current text-amber-500" />
            Remove from sidebar
          </button>
        </>
      )}
    </div>,
    document.body,
  );
}

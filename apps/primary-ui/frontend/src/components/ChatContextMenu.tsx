import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Check, Copy, Eye, EyeOff, Pencil, Pin, PinOff } from "lucide-react";
import { useForm } from "react-hook-form";
import { Button } from "@design-system/ui";
import { copyAdiRef } from "../lib/adi-refs";
import type { Conversation } from "../lib/app-chat";
import { copyText } from "../lib/copy-text";
import { useChatList } from "../lib/app-chat-list";
import { useChatSelection } from "../lib/app-chat-selection";
import { useChatUnread } from "../lib/chat-unread";
import { folderPinnedItemKey } from "../lib/chat-folders";
import type { ChatFolderPickableItem } from "./chat-sidebar/ChatFoldersDialog";
import { FolderMembershipMenuSection } from "./chat-sidebar/FolderMembershipMenuSection";

export type ChatContextTarget = {
  conversation: Conversation;
  x: number;
  y: number;
  trigger: HTMLElement;
};
export function ChatContextMenu({
  target,
  onClose,
  onCreateFolderWithItem,
}: {
  target: ChatContextTarget;
  onClose: () => void;
  onCreateFolderWithItem?: (item: ChatFolderPickableItem) => void;
}) {
  const { renameChat, starChat, hideChat } = useChatList();
  const { chatFolders, saveChatFolder } = useChatSelection();
  const { conversationUnread, markConversationRead } = useChatUnread();
  const unreadCount = conversationUnread(
    target.conversation.agent,
    target.conversation.runId,
    target.conversation.source,
  );
  const element = useRef<HTMLDivElement>(null);
  const [editing, setEditing] = useState(false);
  const { register, handleSubmit, reset } = useForm<{ name: string }>({
    defaultValues: { name: target.conversation.title },
  });
  const [position, setPosition] = useState({ left: target.x, top: target.y });
  function close(restore = true) {
    if (restore && target.trigger.isConnected) target.trigger.focus();
    onClose();
  }
  useLayoutEffect(() => {
    const bounds = element.current?.getBoundingClientRect();
    if (bounds)
      setPosition({
        left: Math.max(8, Math.min(target.x, window.innerWidth - bounds.width - 8)),
        top: Math.max(8, Math.min(target.y, window.innerHeight - bounds.height - 8)),
      });
    const input = element.current?.querySelector("input");
    if (input) {
      input.focus();
      input.select();
    } else element.current?.querySelector("button")?.focus();
  }, [target, editing]);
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
  function save(action: () => Promise<void>) {
    const result = action();
    close();
    void result;
  }
  const itemClass =
    "hover:bg-accent focus:bg-accent flex w-full items-center gap-2 rounded-sm px-2 py-1.5 text-left text-xs outline-none disabled:opacity-50";
  return createPortal(
    <div
      ref={element}
      data-slot="chat-context-menu"
      role={editing ? "dialog" : "menu"}
      aria-label={editing ? "Rename chat" : "Chat actions"}
      style={position}
      className="bg-popover text-popover-foreground border-border fixed z-50 w-64 rounded-md border p-1 shadow-md"
      onContextMenu={(event) => event.preventDefault()}
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          close();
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
      {editing ? (
        <form
          className="space-y-2 p-2"
          onSubmit={handleSubmit(({ name }) => {
            void save(() => renameChat(target.conversation, name));
          })}
        >
          <label className="block text-xs font-medium" htmlFor="context-chat-name">
            Chat name
          </label>
          <input
            id="context-chat-name"
            {...register("name")}
            className="border-input focus-visible:ring-ring w-full rounded-md border px-2 py-1 text-sm outline-none focus-visible:ring-2"
          />
          <p className="text-muted-foreground text-[11px]">
            Leave empty to restore the default title.
          </p>
          <div className="flex justify-end gap-1">
            <Button type="button" size="sm" variant="ghost" onClick={() => close()}>
              Cancel
            </Button>
            <Button type="submit" size="sm">
              Save
            </Button>
          </div>
        </form>
      ) : (
        <>
          {unreadCount > 0 && (
            <>
              <button
                role="menuitem"
                type="button"
                className={itemClass}
                onClick={() => {
                  void markConversationRead(
                    target.conversation.agent,
                    target.conversation.runId,
                    target.conversation.source,
                  );
                  close();
                }}
              >
                <Check aria-hidden="true" className="size-3.5" />
                Mark as read
              </button>
              <div className="bg-border my-1 h-px" role="separator" />
            </>
          )}
          <button
            role="menuitem"
            type="button"
            className={itemClass}
            onClick={() => {
              void copyAdiRef({
                kind: "chat",
                agent: target.conversation.agent,
                runId: target.conversation.runId,
                ...(target.conversation.source ? { source: target.conversation.source } : {}),
                ...(target.conversation.title ? { label: target.conversation.title } : {}),
              });
              close();
            }}
          >
            <Copy aria-hidden="true" className="size-3.5" />
            Copy chat reference
          </button>
          <button
            role="menuitem"
            type="button"
            className={itemClass}
            onClick={() => {
              void copyText(target.conversation.runId);
              close();
            }}
          >
            <Copy aria-hidden="true" className="size-3.5 opacity-60" />
            Copy raw chat ID
          </button>
          <div className="bg-border my-1 h-px" role="separator" />
          <button
            role="menuitem"
            type="button"
            className={itemClass}
            onClick={() => {
              reset({ name: target.conversation.title });
              setEditing(true);
            }}
          >
            <Pencil aria-hidden="true" className="size-3.5" />
            Rename
          </button>
          <button
            role="menuitem"
            type="button"
            className={itemClass}
            onClick={() =>
              void save(() => starChat(target.conversation, !target.conversation.starred))
            }
          >
            {target.conversation.starred ? (
              <PinOff aria-hidden="true" className="size-3.5" />
            ) : (
              <Pin aria-hidden="true" className="size-3.5 rotate-45" />
            )}
            {target.conversation.starred ? "Unpin" : "Pin"}
          </button>
          {target.conversation.hidden ? (
            <button
              role="menuitem"
              type="button"
              className={itemClass}
              onClick={() => void save(() => hideChat(target.conversation, false))}
            >
              <Eye aria-hidden="true" className="size-3.5" />
              Unhide
            </button>
          ) : (
            <button
              role="menuitem"
              type="button"
              className={itemClass}
              onClick={() => void save(() => hideChat(target.conversation))}
            >
              <EyeOff aria-hidden="true" className="size-3.5" />
              Hide
            </button>
          )}
          {target.conversation.starred && (
            <FolderMembershipMenuSection
              folders={chatFolders}
              candidate={{
                folderKey: folderPinnedItemKey(target.conversation),
                type: "pinned",
                source: target.conversation.source,
                project: target.conversation.project,
                projectName: target.conversation.projectName,
              }}
              onSaveFolder={saveChatFolder}
              onCreateFolderWithItem={
                onCreateFolderWithItem
                  ? () =>
                      onCreateFolderWithItem({
                        folderKey: folderPinnedItemKey(target.conversation),
                        type: "pinned",
                        source: target.conversation.source,
                        project: target.conversation.project,
                        projectName: target.conversation.projectName,
                        label: target.conversation.title || "Pinned chat",
                        subtitle: target.conversation.agentDisplayName ?? target.conversation.agent,
                      })
                  : undefined
              }
              onClose={() => close(false)}
            />
          )}
        </>
      )}
    </div>,
    document.body,
  );
}

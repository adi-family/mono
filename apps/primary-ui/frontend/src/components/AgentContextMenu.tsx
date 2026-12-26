import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Copy, ImageIcon, Pencil, Star } from "lucide-react";
import { useForm } from "react-hook-form";
import { copyAdiRef } from "../lib/adi-refs";
import type { Agent } from "../lib/app-chat";
import { useChatSelection } from "../lib/app-chat-selection";
import { folderAgentItemKey } from "../lib/chat-folders";
import { getFocusableElements } from "../lib/focus";
import { AgentAvatarDialog } from "./AgentAvatarPicker";
import type { ChatFolderPickableItem } from "./chat-sidebar/ChatFoldersDialog";
import { FolderMembershipMenuSection } from "./chat-sidebar/FolderMembershipMenuSection";

export type AgentContextTarget = { agent: Agent; x: number; y: number; trigger: HTMLElement };
export function AgentContextMenu({
  target,
  onClose,
  onCreateFolderWithItem,
}: {
  target: AgentContextTarget;
  onClose: () => void;
  onCreateFolderWithItem?: (item: ChatFolderPickableItem) => void;
}) {
  const { setAgentOverride, toggleFeaturedAgent, chatFolders, saveChatFolder } = useChatSelection();
  const element = useRef<HTMLDivElement>(null);
  const [position, setPosition] = useState({ left: target.x, top: target.y });
  const [renaming, setRenaming] = useState(false);
  const [pickingAvatar, setPickingAvatar] = useState(false);
  const { register, handleSubmit, reset } = useForm<{ name: string }>({
    defaultValues: { name: target.agent.displayName ?? target.agent.name },
  });
  const [error, setError] = useState("");
  function close(restore = true) {
    if (restore && target.trigger.isConnected) target.trigger.focus();
    onClose();
  }
  useLayoutEffect(() => {
    const bounds = element.current?.getBoundingClientRect();
    if (bounds)
      setPosition({
        left: Math.max(8, Math.min(target.x, innerWidth - bounds.width - 8)),
        top: Math.max(8, Math.min(target.y, innerHeight - bounds.height - 8)),
      });
    const input = element.current?.querySelector("input");
    if (input) {
      input.focus();
      input.select();
    } else element.current?.querySelector("button")?.focus();
  }, [target, renaming]);
  useEffect(() => {
    if (pickingAvatar) return;
    function outside(event: PointerEvent) {
      if (event.target instanceof Node && !element.current?.contains(event.target)) close(false);
    }
    function dismiss() {
      close(false);
    }
    document.addEventListener("pointerdown", outside);
    document.addEventListener("scroll", dismiss, true);
    window.addEventListener("resize", dismiss);
    return () => {
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("scroll", dismiss, true);
      window.removeEventListener("resize", dismiss);
    };
  });
  if (pickingAvatar) {
    return createPortal(
      <AgentAvatarDialog
        agentName={target.agent.name}
        displayName={target.agent.displayName ?? target.agent.name}
        initialAvatar={target.agent.avatar}
        source={target.agent.source}
        onClose={() => close()}
      />,
      document.body,
    );
  }
  return createPortal(
    <div
      ref={element}
      role={renaming ? "dialog" : "menu"}
      aria-label="Personal agent preferences"
      data-slot="agent-context-menu"
      style={position}
      className="bg-popover text-popover-foreground border-border fixed z-50 w-64 rounded-md border p-1 shadow-md"
      onContextMenu={(event) => event.preventDefault()}
      onKeyDown={(event) => {
        if (event.key === "Escape" || (!renaming && event.key === "Tab")) {
          event.preventDefault();
          event.stopPropagation();
          close();
          return;
        }
        if (renaming && event.key === "Tab") {
          const items = getFocusableElements(element.current);
          if (items.length > 0) {
            const current = items.indexOf(document.activeElement as HTMLElement);
            const next = (current + (event.shiftKey ? -1 : 1) + items.length) % items.length;
            event.preventDefault();
            items[next]?.focus({ preventScroll: true });
          }
          return;
        }
        if (!renaming && ["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) {
          event.preventDefault();
          const buttons = Array.from(
            element.current?.querySelectorAll<HTMLButtonElement>('button[role="menuitem"]') ?? [],
          );
          const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
          buttons[
            event.key === "Home"
              ? 0
              : event.key === "End"
                ? buttons.length - 1
                : (index + (event.key === "ArrowUp" ? -1 : 1) + buttons.length) % buttons.length
          ]?.focus();
        }
      }}
    >
      {renaming ? (
        <form
          className="space-y-2 p-2"
          onSubmit={handleSubmit(({ name }) => {
            try {
              setAgentOverride(
                target.agent,
                "displayName",
                name.trim() && name.trim() !== target.agent.name ? name.trim() : undefined,
              );
              close();
            } catch {
              setError("Could not save this preference. Check browser storage and try again.");
            }
          })}
        >
          <label className="block text-xs font-medium">
            Name for me
            <input
              aria-label="Name for me"
              className="bg-background border-input mt-1 w-full rounded border px-2 py-1.5 text-sm"
              {...register("name")}
            />
          </label>
          <p className="text-muted-foreground text-xs">
            Leave empty to restore {target.agent.name}.
          </p>
          <div className="flex gap-2">
            <button type="submit" className="hover:bg-accent rounded px-2 py-1 text-xs">
              Save
            </button>
            <button
              type="button"
              className="hover:bg-accent rounded px-2 py-1 text-xs"
              onClick={() => close()}
            >
              Cancel
            </button>
          </div>
        </form>
      ) : (
        <>
          <button
            role="menuitem"
            type="button"
            className="hover:bg-accent focus:bg-accent flex w-full items-center gap-2 rounded-sm px-2 py-1.5 text-left text-xs outline-none"
            onClick={() => {
              void copyAdiRef({
                kind: "agent",
                name: target.agent.name,
                ...(target.agent.source ? { source: target.agent.source } : {}),
                label: target.agent.displayName ?? target.agent.name,
              });
              close();
            }}
          >
            <Copy aria-hidden="true" className="size-3.5" />
            Copy agent reference
          </button>
          <div className="bg-border my-1 h-px" role="separator" />
          <button
            role="menuitem"
            type="button"
            className="hover:bg-accent focus:bg-accent flex w-full items-center gap-2 rounded-sm px-2 py-1.5 text-left text-xs outline-none"
            onClick={() => {
              toggleFeaturedAgent(target.agent);
              close();
            }}
          >
            <Star aria-hidden="true" className="size-3.5" />
            {target.agent.starred ? "Unstar for me" : "Star for me"}
          </button>
          <button
            role="menuitem"
            type="button"
            className="hover:bg-accent focus:bg-accent flex w-full items-center gap-2 rounded-sm px-2 py-1.5 text-left text-xs outline-none"
            onClick={() => {
              setError("");
              reset({ name: target.agent.displayName ?? target.agent.name });
              setRenaming(true);
            }}
          >
            <Pencil aria-hidden="true" className="size-3.5" />
            Rename for me
          </button>
          <div className="bg-border my-1 h-px" role="separator" />
          <button
            role="menuitem"
            type="button"
            className="hover:bg-accent focus:bg-accent flex w-full items-center gap-2 rounded-sm px-2 py-1.5 text-left text-xs outline-none"
            onClick={() => {
              setError("");
              setPickingAvatar(true);
            }}
          >
            <ImageIcon aria-hidden="true" className="size-3.5" />
            <span className="flex-1">Change avatar</span>
            <span className="text-muted-foreground text-[10px]">All users</span>
          </button>
          <FolderMembershipMenuSection
            folders={chatFolders}
            candidate={{
              folderKey: folderAgentItemKey(target.agent.name, target.agent.source),
              type: "agents",
              source: target.agent.source,
              project: target.agent.project,
            }}
            onSaveFolder={saveChatFolder}
            onCreateFolderWithItem={
              onCreateFolderWithItem
                ? () =>
                    onCreateFolderWithItem({
                      folderKey: folderAgentItemKey(target.agent.name, target.agent.source),
                      type: "agents",
                      source: target.agent.source,
                      project: target.agent.project,
                      label: target.agent.displayName ?? target.agent.name,
                      subtitle: target.agent.source ?? "This machine",
                    })
                : undefined
            }
            onClose={() => close(false)}
          />
        </>
      )}
      <p className="text-muted-foreground px-2 py-1 text-xs">
        Star and rename only affect you; avatar syncs to everyone.
      </p>
      {error && (
        <p role="alert" className="text-destructive px-2 py-1 text-xs">
          {error}
        </p>
      )}
    </div>,
    document.body,
  );
}

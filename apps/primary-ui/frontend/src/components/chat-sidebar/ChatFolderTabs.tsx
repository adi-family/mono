import {
  memo,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type RefObject,
  type WheelEvent as ReactWheelEvent,
} from "react";
import { createPortal } from "react-dom";
import { ArrowLeft, ArrowRight, Pencil, Trash2 } from "lucide-react";

import { cn } from "@design-system/ui";

import type { ChatFolder } from "../../lib/app-chat";
import { ALL_FOLDER_ID, type ChatFolderBadge } from "../../lib/chat-folders";
import { formatUnreadBadge, unreadMessagesAriaLabel } from "../../lib/chat-unread-model";
import { handleRovingFocusKeyDown } from "../../lib/focus";
import { ChatFolderIcon } from "./ChatFolderIcon";

interface TabContextTarget {
  folder: ChatFolder;
  index: number;
  x: number;
  y: number;
  trigger: HTMLElement;
}

export const ChatFolderTabs = memo(function ChatFolderTabs({
  folders,
  activeFolderId,
  badges,
  allBadge,
  dropTargetFolderId,
  folderTabRefs,
  onSelectFolder,
  onEditFolder,
  onMoveFolder,
  onDeleteFolder,
}: {
  folders: readonly ChatFolder[];
  activeFolderId: string;
  badges: ReadonlyMap<string, ChatFolderBadge>;
  allBadge?: ChatFolderBadge;
  dropTargetFolderId: string | null;
  folderTabRefs: RefObject<Map<string, HTMLElement>>;
  onSelectFolder: (folderId: string) => void;
  onEditFolder: (folderId: string) => void;
  onMoveFolder: (folderId: string, delta: -1 | 1) => void;
  onDeleteFolder: (folderId: string) => void;
}) {
  const scrollerRef = useRef<HTMLDivElement>(null);
  const [contextTarget, setContextTarget] = useState<TabContextTarget | null>(null);

  function handleWheel(event: ReactWheelEvent<HTMLDivElement>) {
    const el = scrollerRef.current;
    if (!el || el.scrollWidth <= el.clientWidth) return;
    if (Math.abs(event.deltaY) > Math.abs(event.deltaX)) {
      el.scrollLeft += event.deltaY;
    }
  }

  return (
    <>
      <div
        data-slot="chat-folder-tabs"
        className="border-border/60 mb-2 flex shrink-0 items-center gap-0.5 border-b pb-1"
      >
        <div
          ref={scrollerRef}
          role="tablist"
          aria-label="Chat folders"
          onWheel={handleWheel}
          onKeyDown={(event) => {
            const tabs = Array.from(
              scrollerRef.current?.querySelectorAll<HTMLElement>('[role="tab"]') ?? [],
            );
            handleRovingFocusKeyDown(event, tabs, {
              orientation: "horizontal",
              onSelectIndex: (idx) => {
                const nextId = tabs[idx]?.getAttribute("data-folder-id");
                if (nextId) onSelectFolder(nextId);
              },
            });
          }}
          className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
        >
          <button
            type="button"
            role="tab"
            tabIndex={activeFolderId === ALL_FOLDER_ID ? 0 : -1}
            aria-selected={activeFolderId === ALL_FOLDER_ID}
            data-folder-id={ALL_FOLDER_ID}
            onClick={() => onSelectFolder(ALL_FOLDER_ID)}
            className={cn(
              "focus-visible:ring-ring relative inline-flex h-7 shrink-0 items-center gap-1.5 rounded-md px-2 text-xs font-medium whitespace-nowrap transition-colors outline-none focus-visible:ring-2",
              activeFolderId === ALL_FOLDER_ID
                ? "bg-foreground/10 text-foreground after:bg-brand after:absolute after:right-1.5 after:-bottom-1 after:left-1.5 after:h-0.5 after:rounded-full"
                : "text-muted-foreground hover:bg-foreground/5 hover:text-foreground",
            )}
          >
            <span>All</span>
            {allBadge && allBadge.unreadCount > 0 && (
              <span
                data-slot="chat-folder-unread-badge"
                title={unreadMessagesAriaLabel(allBadge.unreadCount)}
                aria-label={unreadMessagesAriaLabel(allBadge.unreadCount)}
                className="bg-brand text-brand-foreground inline-flex h-4 min-w-4 shrink-0 items-center justify-center rounded-full px-1 text-[10px] font-semibold tabular-nums"
              >
                {formatUnreadBadge(allBadge.unreadCount)}
              </span>
            )}
            {allBadge && allBadge.attentionCount > 0 && (
              <span
                aria-label={`${allBadge.attentionCount} needing answer`}
                className="inline-flex h-4 min-w-4 items-center justify-center rounded-full bg-amber-500/20 px-1 text-[10px] font-semibold text-amber-700 dark:text-amber-300"
              >
                {allBadge.attentionCount}
              </span>
            )}
          </button>

          {folders.map((folder, index) => {
            const isActive = activeFolderId === folder.id;
            const isDropTarget = dropTargetFolderId === folder.id;
            const badge = badges.get(folder.id);
            return (
              <button
                key={folder.id}
                ref={(node) => {
                  if (node) folderTabRefs.current.set(folder.id, node);
                  else folderTabRefs.current.delete(folder.id);
                }}
                type="button"
                role="tab"
                tabIndex={isActive ? 0 : -1}
                aria-selected={isActive}
                data-folder-id={folder.id}
                title={folder.name}
                onClick={() => onSelectFolder(folder.id)}
                onContextMenu={(event) => {
                  event.preventDefault();
                  setContextTarget({
                    folder,
                    index,
                    x: event.clientX,
                    y: event.clientY,
                    trigger: event.currentTarget,
                  });
                }}
                className={cn(
                  "focus-visible:ring-ring relative inline-flex h-7 max-w-[140px] shrink-0 items-center gap-1.5 rounded-md px-2 text-xs font-medium whitespace-nowrap transition-colors outline-none focus-visible:ring-2",
                  isDropTarget
                    ? "bg-brand/15 text-foreground ring-brand ring-2"
                    : isActive
                      ? "bg-foreground/10 text-foreground after:bg-brand after:absolute after:right-1.5 after:-bottom-1 after:left-1.5 after:h-0.5 after:rounded-full"
                      : "text-muted-foreground hover:bg-foreground/5 hover:text-foreground",
                )}
              >
                {folder.icon && (
                  <ChatFolderIcon icon={folder.icon} className="size-3 shrink-0 opacity-80" />
                )}
                <span className="truncate">{folder.name}</span>
                {badge && badge.unreadCount > 0 && (
                  <span
                    data-slot="chat-folder-unread-badge"
                    title={unreadMessagesAriaLabel(badge.unreadCount)}
                    aria-label={unreadMessagesAriaLabel(badge.unreadCount)}
                    className="bg-brand text-brand-foreground inline-flex h-4 min-w-4 shrink-0 items-center justify-center rounded-full px-1 text-[10px] font-semibold tabular-nums"
                  >
                    {formatUnreadBadge(badge.unreadCount)}
                  </span>
                )}
                {badge && badge.attentionCount > 0 ? (
                  <span
                    aria-label={`${badge.attentionCount} needing answer`}
                    className="inline-flex h-4 min-w-4 shrink-0 items-center justify-center rounded-full bg-amber-500/20 px-1 text-[10px] font-semibold text-amber-700 dark:text-amber-300"
                  >
                    {badge.attentionCount}
                  </span>
                ) : badge && badge.runningCount > 0 ? (
                  <span
                    aria-label={`${badge.runningCount} running`}
                    className="inline-flex shrink-0 items-center gap-0.5 text-[10px] text-amber-600 dark:text-amber-400"
                  >
                    <span className="size-1.5 animate-pulse rounded-full bg-amber-500" />
                    {badge.runningCount}
                  </span>
                ) : null}
              </button>
            );
          })}
        </div>
      </div>

      {contextTarget && (
        <FolderTabContextMenu
          target={contextTarget}
          totalFolders={folders.length}
          onClose={() => setContextTarget(null)}
          onEdit={() => {
            onEditFolder(contextTarget.folder.id);
            setContextTarget(null);
          }}
          onMoveLeft={() => {
            onMoveFolder(contextTarget.folder.id, -1);
            setContextTarget(null);
          }}
          onMoveRight={() => {
            onMoveFolder(contextTarget.folder.id, 1);
            setContextTarget(null);
          }}
          onDelete={() => {
            onDeleteFolder(contextTarget.folder.id);
            setContextTarget(null);
          }}
        />
      )}
    </>
  );
});

function FolderTabContextMenu({
  target,
  totalFolders,
  onClose,
  onEdit,
  onMoveLeft,
  onMoveRight,
  onDelete,
}: {
  target: TabContextTarget;
  totalFolders: number;
  onClose: () => void;
  onEdit: () => void;
  onMoveLeft: () => void;
  onMoveRight: () => void;
  onDelete: () => void;
}) {
  const menuRef = useRef<HTMLDivElement>(null);
  const [position, setPosition] = useState({ left: target.x, top: target.y });

  useLayoutEffect(() => {
    const bounds = menuRef.current?.getBoundingClientRect();
    if (bounds) {
      setPosition({
        left: Math.max(8, Math.min(target.x, window.innerWidth - bounds.width - 8)),
        top: Math.max(8, Math.min(target.y, window.innerHeight - bounds.height - 8)),
      });
    }
    menuRef.current?.querySelector<HTMLButtonElement>("button")?.focus();
  }, [target]);

  useEffect(() => {
    const outside = (event: PointerEvent) => {
      if (event.target instanceof Node && !menuRef.current?.contains(event.target)) onClose();
    };
    const keydown = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    document.addEventListener("pointerdown", outside);
    window.addEventListener("keydown", keydown);
    window.addEventListener("resize", onClose);
    return () => {
      document.removeEventListener("pointerdown", outside);
      window.removeEventListener("keydown", keydown);
      window.removeEventListener("resize", onClose);
    };
  }, [onClose]);

  const itemClass =
    "hover:bg-accent focus:bg-accent flex w-full items-center gap-2 rounded-sm px-2 py-1.5 text-left text-xs outline-none disabled:opacity-40";

  return createPortal(
    <div
      ref={menuRef}
      role="menu"
      aria-label={`Folder ${target.folder.name} actions`}
      style={position}
      onContextMenu={(event) => event.preventDefault()}
      className="bg-popover text-popover-foreground border-border fixed z-50 w-44 rounded-md border p-1 shadow-md"
    >
      <button type="button" role="menuitem" className={itemClass} onClick={onEdit}>
        <Pencil aria-hidden="true" className="size-3.5" />
        Edit folder
      </button>
      {totalFolders > 1 && (
        <>
          <button
            type="button"
            role="menuitem"
            disabled={target.index === 0}
            className={itemClass}
            onClick={onMoveLeft}
          >
            <ArrowLeft aria-hidden="true" className="size-3.5" />
            Move left
          </button>
          <button
            type="button"
            role="menuitem"
            disabled={target.index >= totalFolders - 1}
            className={itemClass}
            onClick={onMoveRight}
          >
            <ArrowRight aria-hidden="true" className="size-3.5" />
            Move right
          </button>
        </>
      )}
      <div role="separator" className="bg-border my-1 h-px" />
      <button
        type="button"
        role="menuitem"
        className={cn(itemClass, "text-destructive focus:text-destructive")}
        onClick={onDelete}
      >
        <Trash2 aria-hidden="true" className="size-3.5" />
        Delete folder
      </button>
    </div>,
    document.body,
  );
}

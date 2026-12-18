import { useState, type DragEvent } from "react";
import {
  ArrowDown,
  ArrowUp,
  Check,
  Eye,
  EyeOff,
  GripVertical,
  Link2,
  Pencil,
  RotateCcw,
  Trash2,
  X,
} from "lucide-react";

import { Button, cn } from "@design-system/ui";

import type { HomeApp } from "../../../lib/home-apps";
import {
  folderIdFromKey,
  isFolderItemKey,
  shortcutIdFromKey,
  type CustomAppNames,
  type CustomShortcut,
  type HomeFolder,
} from "../../../lib/home-layout";
import { SmallItemIcon } from "./SmallItemIcon";

export interface DesktopOrderPanelProps {
  orderedKeys: string[];
  hiddenCount: number;
  hasCustomOrder: boolean;
  isLoading: boolean;
  appsByKey: Map<string, HomeApp>;
  foldersById: Map<string, HomeFolder>;
  shortcutsById: Map<string, CustomShortcut>;
  customNames: CustomAppNames;
  hiddenSet: Set<string>;
  editingKey: string | null;
  editingDraft: string;
  onStartEdit: (key: string, currentName: string) => void;
  onEditingDraftChange: (next: string) => void;
  onCancelEdit: () => void;
  onSaveName: (itemKey: string) => void;
  onResetAppName: (appKey: string, originalName: string) => void;
  onMoveItem: (fromIndex: number, toIndex: number) => void;
  onToggleHidden: (appKey: string) => void;
  onUnhideAll: () => void;
  onResetOrder: () => void;
  onEditShortcut: (shortcut: CustomShortcut) => void;
  onDeleteShortcut: (shortcutId: string) => void;
  onDeleteFolder: (folderId: string) => void;
}

export function DesktopOrderPanel({
  orderedKeys,
  hiddenCount,
  hasCustomOrder,
  isLoading,
  appsByKey,
  foldersById,
  shortcutsById,
  customNames,
  hiddenSet,
  editingKey,
  editingDraft,
  onStartEdit,
  onEditingDraftChange,
  onCancelEdit,
  onSaveName,
  onResetAppName,
  onMoveItem,
  onToggleHidden,
  onUnhideAll,
  onResetOrder,
  onEditShortcut,
  onDeleteShortcut,
  onDeleteFolder,
}: DesktopOrderPanelProps) {
  const [dragKey, setDragKey] = useState<string | null>(null);
  const [dragOverKey, setDragOverKey] = useState<string | null>(null);

  function handleDragStart(event: DragEvent<HTMLLIElement>, key: string) {
    setDragKey(key);
    event.dataTransfer.effectAllowed = "move";
    event.dataTransfer.setData("text/plain", key);
  }

  function handleDragOver(event: DragEvent<HTMLLIElement>, key: string) {
    if (!dragKey || dragKey === key) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "move";
    if (dragOverKey !== key) setDragOverKey(key);
  }

  function handleDrop(event: DragEvent<HTMLLIElement>, targetKey: string) {
    event.preventDefault();
    const sourceKey = dragKey ?? event.dataTransfer.getData("text/plain");
    setDragKey(null);
    setDragOverKey(null);
    if (!sourceKey || sourceKey === targetKey) return;
    const fromIndex = orderedKeys.indexOf(sourceKey);
    const toIndex = orderedKeys.indexOf(targetKey);
    if (fromIndex !== -1 && toIndex !== -1) {
      onMoveItem(fromIndex, toIndex);
    }
  }

  function handleDragEnd() {
    setDragKey(null);
    setDragOverKey(null);
  }

  return (
    <div data-slot="home-settings-order" className="overflow-hidden rounded-xl border">
      <div className="bg-muted/30 flex flex-wrap items-center justify-between gap-3 border-b px-4 py-3">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
            <h4 className="text-sm font-medium">Desktop element order</h4>
            <span className="text-muted-foreground text-xs tabular-nums">
              {orderedKeys.length} {orderedKeys.length === 1 ? "item" : "items"}
              {hiddenCount > 0 ? ` · ${hiddenCount} hidden` : ""}
            </span>
          </div>
          <p className="text-muted-foreground mt-0.5 text-xs">
            Drag rows or use the arrows to reorder, rename, or hide items. Order is browser-only and
            stored in local storage.
          </p>
        </div>
        <div className="flex items-center gap-1.5">
          {hiddenCount > 0 && (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              data-slot="home-settings-unhide-all"
              className="h-8 gap-1.5 text-xs"
              onClick={onUnhideAll}
            >
              <Eye className="size-3.5" aria-hidden="true" />
              Unhide all
            </Button>
          )}
          {hasCustomOrder && (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              data-slot="home-settings-reset-order"
              className="h-8 gap-1.5 text-xs"
              onClick={onResetOrder}
            >
              <RotateCcw className="size-3.5" aria-hidden="true" />
              Reset order
            </Button>
          )}
        </div>
      </div>

      {orderedKeys.length === 0 ? (
        <p className="text-muted-foreground px-4 py-8 text-center text-sm">
          {isLoading ? "Loading desktop items…" : "No apps or folders on this machine yet."}
        </p>
      ) : (
        <ul
          aria-label="Desktop element order"
          data-slot="home-settings-order-list"
          className="divide-y"
        >
          {orderedKeys.map((key, index) => {
            const isFolder = isFolderItemKey(key);
            const folder = isFolder ? foldersById.get(folderIdFromKey(key) ?? "") : undefined;
            const app = !isFolder ? appsByKey.get(key) : undefined;
            if (!folder && !app) return null;
            const shortcutId = !isFolder ? shortcutIdFromKey(key) : null;
            const shortcut = shortcutId ? shortcutsById.get(shortcutId) : undefined;

            const customName = !isFolder ? customNames[key] : undefined;
            const displayName = folder ? folder.name : (customName ?? app!.name);
            const isHidden = !isFolder && hiddenSet.has(key);
            const isEditing = editingKey === key;
            const isDragging = dragKey === key;
            const isDragOver = dragOverKey === key && dragKey !== key;

            return (
              <li
                key={key}
                data-slot="home-settings-item"
                data-item-key={key}
                data-hidden={isHidden ? "true" : undefined}
                draggable={!isEditing}
                onDragStart={(event) => handleDragStart(event, key)}
                onDragOver={(event) => handleDragOver(event, key)}
                onDragLeave={() => {
                  if (dragOverKey === key) setDragOverKey(null);
                }}
                onDrop={(event) => handleDrop(event, key)}
                onDragEnd={handleDragEnd}
                className={cn(
                  "flex items-center gap-3 px-3 py-2.5 transition-colors sm:px-4",
                  isDragging && "bg-muted/60 opacity-50",
                  isDragOver && "bg-accent/50 ring-ring ring-2 ring-inset",
                )}
              >
                <span
                  className={cn(
                    "text-muted-foreground flex shrink-0 items-center",
                    !isEditing && "cursor-grab active:cursor-grabbing",
                  )}
                  aria-hidden="true"
                  title="Drag to reorder"
                >
                  <GripVertical className="size-4" />
                </span>

                <div
                  className={cn("flex min-w-0 flex-1 items-center gap-3", isHidden && "opacity-55")}
                >
                  <SmallItemIcon app={app} folder={folder} />

                  {isEditing ? (
                    <form
                      className="flex min-w-0 flex-1 items-center gap-1.5"
                      onSubmit={(event) => {
                        event.preventDefault();
                        onSaveName(key);
                      }}
                    >
                      <input
                        type="text"
                        autoFocus
                        aria-label={`Custom name for ${displayName}`}
                        data-slot="home-settings-rename-input"
                        value={editingDraft}
                        onChange={(event) => onEditingDraftChange(event.target.value)}
                        onKeyDown={(event) => {
                          if (event.key === "Escape") {
                            onCancelEdit();
                          }
                        }}
                        placeholder={folder ? "Folder name" : app?.name}
                        className="border-input bg-background focus-visible:ring-ring h-8 min-w-0 flex-1 rounded-md border px-2 text-sm outline-none focus-visible:ring-2"
                      />
                      <Button
                        type="submit"
                        size="icon"
                        variant="ghost"
                        data-slot="home-settings-rename-save"
                        aria-label="Save name"
                        className="size-8 shrink-0"
                      >
                        <Check className="size-4" aria-hidden="true" />
                      </Button>
                      <Button
                        type="button"
                        size="icon"
                        variant="ghost"
                        aria-label="Cancel rename"
                        className="size-8 shrink-0"
                        onClick={onCancelEdit}
                      >
                        <X className="size-4" aria-hidden="true" />
                      </Button>
                    </form>
                  ) : (
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span
                          data-slot="home-settings-item-name"
                          className="truncate text-sm font-medium"
                        >
                          {displayName}
                        </span>
                        {folder && (
                          <span className="bg-muted text-muted-foreground rounded px-1.5 py-0.5 text-[10px] font-medium">
                            Folder · {folder.appKeys.length}
                          </span>
                        )}
                        {shortcut && (
                          <span className="bg-muted text-muted-foreground rounded px-1.5 py-0.5 text-[10px] font-medium">
                            URL
                          </span>
                        )}
                        {isHidden && (
                          <span className="bg-muted text-muted-foreground rounded px-1.5 py-0.5 text-[10px] font-medium">
                            Hidden
                          </span>
                        )}
                      </div>
                      {customName && app ? (
                        <p className="text-muted-foreground truncate text-xs">
                          Original: {app.name}
                        </p>
                      ) : (
                        shortcut && (
                          <p className="text-muted-foreground truncate text-xs">{shortcut.url}</p>
                        )
                      )}
                    </div>
                  )}
                </div>

                {!isEditing && (
                  <div className="flex shrink-0 items-center gap-0.5">
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon"
                      data-slot="home-settings-move-up"
                      aria-label={`Move ${displayName} up`}
                      title="Move up"
                      disabled={index === 0}
                      disabledReason="Already at the top."
                      className="size-8"
                      onClick={() => onMoveItem(index, index - 1)}
                    >
                      <ArrowUp className="size-3.5" aria-hidden="true" />
                    </Button>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon"
                      data-slot="home-settings-move-down"
                      aria-label={`Move ${displayName} down`}
                      title="Move down"
                      disabled={index === orderedKeys.length - 1}
                      disabledReason="Already at the bottom."
                      className="size-8"
                      onClick={() => onMoveItem(index, index + 1)}
                    >
                      <ArrowDown className="size-3.5" aria-hidden="true" />
                    </Button>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon"
                      data-slot="home-settings-rename"
                      aria-label={`Rename ${displayName}`}
                      title="Set custom name"
                      className="size-8"
                      onClick={() => onStartEdit(key, displayName)}
                    >
                      <Pencil className="size-3.5" aria-hidden="true" />
                    </Button>
                    {customName && app && (
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon"
                        data-slot="home-settings-reset-name"
                        aria-label={`Reset name for ${displayName}`}
                        title={`Restore “${app.name}”`}
                        className="size-8"
                        onClick={() => onResetAppName(key, app.name)}
                      >
                        <RotateCcw className="size-3.5" aria-hidden="true" />
                      </Button>
                    )}
                    {shortcut && (
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon"
                        data-slot="home-settings-edit-shortcut"
                        aria-label={`Edit URL icon ${displayName}`}
                        title="Edit URL & icon"
                        className="size-8"
                        onClick={() => onEditShortcut(shortcut)}
                      >
                        <Link2 className="size-3.5" aria-hidden="true" />
                      </Button>
                    )}
                    {!isFolder ? (
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon"
                        data-slot="home-settings-toggle-hide"
                        aria-label={isHidden ? `Unhide ${displayName}` : `Hide ${displayName}`}
                        title={isHidden ? "Unhide" : "Hide"}
                        className="size-8"
                        onClick={() => onToggleHidden(key)}
                      >
                        {isHidden ? (
                          <Eye className="size-3.5" aria-hidden="true" />
                        ) : (
                          <EyeOff className="size-3.5" aria-hidden="true" />
                        )}
                      </Button>
                    ) : (
                      folder && (
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon"
                          data-slot="home-settings-delete-folder"
                          aria-label={`Delete folder ${folder.name}`}
                          title="Delete folder (returns apps to desktop)"
                          className="text-muted-foreground hover:text-destructive size-8"
                          onClick={() => onDeleteFolder(folder.id)}
                        >
                          <Trash2 className="size-3.5" aria-hidden="true" />
                        </Button>
                      )
                    )}
                    {shortcut && (
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon"
                        data-slot="home-settings-delete-shortcut"
                        aria-label={`Delete custom icon ${displayName}`}
                        title="Delete custom icon"
                        className="text-muted-foreground hover:text-destructive size-8"
                        onClick={() => onDeleteShortcut(shortcut.id)}
                      >
                        <Trash2 className="size-3.5" aria-hidden="true" />
                      </Button>
                    )}
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}

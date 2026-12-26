import { useEffect, useRef, useState } from "react";
import { Folder, Trash2, X } from "lucide-react";

import { Button } from "@design-system/ui";

import type { HomeApp } from "../../lib/home-apps";
import type { HomeFolder } from "../../lib/home-layout";
import { useFocusTrap } from "../../lib/focus";
import { AppTile } from "./AppTile";

export function HomeFolderModal({
  folder,
  apps,
  hiddenSet,
  hasContextMenu,
  autoFocusName,
  onClearAutoFocus,
  onClose,
  onRename,
  onDelete,
  onRemoveApp,
  onAppContextMenu,
}: {
  folder: HomeFolder;
  apps: HomeApp[];
  hiddenSet: Set<string>;
  hasContextMenu: boolean;
  autoFocusName: boolean;
  onClearAutoFocus: () => void;
  onClose: () => void;
  onRename: (folderId: string, name: string) => void;
  onDelete: (folderId: string) => void;
  onRemoveApp: (folderId: string, appKey: string) => void;
  onAppContextMenu: (event: React.MouseEvent, app: HomeApp, folderId: string) => void;
}) {
  const dialogRef = useRef<HTMLDivElement>(null);
  const folderNameRef = useRef<HTMLInputElement>(null);
  // A stored name is never blank and has no spaces around it, so until the field is left it shows
  // its own text. `before` is the name that an emptied field goes back to.
  const [edit, setEdit] = useState<{ text: string; before: string } | null>(null);

  useFocusTrap(dialogRef, !hasContextMenu, {
    initialFocusRef: autoFocusName ? folderNameRef : undefined,
  });

  // Close the folder modal on Escape (unless a context menu is open on top of it).
  useEffect(() => {
    if (hasContextMenu) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [hasContextMenu, onClose]);

  // Focus & select the folder name input right after creating a new folder.
  useEffect(() => {
    if (autoFocusName) {
      folderNameRef.current?.focus();
      folderNameRef.current?.select();
      onClearAutoFocus();
    }
  }, [autoFocusName, onClearAutoFocus]);

  return (
    <div
      data-slot="home-folder-backdrop"
      className="bg-background/60 fixed inset-0 z-50 flex items-center justify-center p-4 backdrop-blur-sm"
      onContextMenu={(event) => event.stopPropagation()}
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-label={`${folder.name} folder`}
        data-slot="home-folder-modal"
        className="bg-background border-border flex max-h-[80vh] w-full max-w-lg flex-col rounded-2xl border p-5 shadow-2xl"
      >
        <div className="mb-4 flex items-center gap-2">
          <Folder className="text-muted-foreground size-5 shrink-0" aria-hidden="true" />
          <input
            ref={folderNameRef}
            type="text"
            aria-label="Folder name"
            data-slot="home-folder-name"
            value={edit?.text ?? folder.name}
            onChange={(event) => {
              const text = event.target.value;
              const before = edit?.before ?? folder.name;
              setEdit({ text, before });
              // With every key: leaving Home, by the Back button say, ends the edit without a blur.
              onRename(folder.id, text.trim() || before);
            }}
            onKeyDown={(event) => {
              // Enter also picks a word in an input method, which does not end the edit.
              const composing = event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229;
              if (event.key === "Enter" && !composing) setEdit(null);
            }}
            onBlur={() => setEdit(null)}
            className="focus-visible:ring-ring min-w-0 flex-1 rounded-md bg-transparent px-1.5 py-1 text-base font-semibold outline-none focus-visible:ring-2"
          />
          <Button
            type="button"
            variant="ghost"
            size="icon"
            data-slot="home-folder-delete"
            aria-label="Delete folder"
            title="Delete folder (returns apps to desktop)"
            className="text-muted-foreground hover:text-destructive size-8"
            onClick={() => onDelete(folder.id)}
          >
            <Trash2 className="size-4" aria-hidden="true" />
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            data-slot="home-folder-close"
            aria-label="Close folder"
            className="size-8"
            onClick={onClose}
          >
            <X className="size-4" aria-hidden="true" />
          </Button>
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto">
          {apps.length > 0 ? (
            <ul
              aria-label={`${folder.name} apps`}
              className="grid grid-cols-3 gap-2 sm:grid-cols-4"
            >
              {apps.map((app) => (
                <li key={app.key} className="group/item relative min-w-0">
                  <AppTile
                    app={app}
                    hidden={hiddenSet.has(app.key)}
                    onContextMenu={(event) => onAppContextMenu(event, app, folder.id)}
                  />
                  <button
                    type="button"
                    data-slot="home-folder-remove-app"
                    aria-label={`Remove ${app.name} from folder`}
                    title="Move back to desktop"
                    onClick={() => onRemoveApp(folder.id, app.key)}
                    className="bg-background/90 border-border text-muted-foreground hover:text-foreground focus-visible:ring-ring absolute top-1 right-1 flex size-6 items-center justify-center rounded-full border opacity-0 shadow-xs transition-opacity group-hover/item:opacity-100 focus-visible:opacity-100 focus-visible:ring-2"
                  >
                    <X className="size-3" aria-hidden="true" />
                  </button>
                </li>
              ))}
            </ul>
          ) : (
            <p className="text-muted-foreground py-6 text-center text-sm">
              This folder is empty. Drag apps onto it to add them.
            </p>
          )}
        </div>
      </div>
    </div>
  );
}

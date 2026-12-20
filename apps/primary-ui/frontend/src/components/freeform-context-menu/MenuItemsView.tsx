import {
  Copy,
  Eye,
  EyeOff,
  FolderOpen,
  FolderPlus,
  Image,
  ImageOff,
  LayoutGrid,
  Link2,
  Pencil,
  RotateCcw,
  Trash2,
  X,
} from "lucide-react";
import { useNavigate } from "react-router-dom";

import { copyAdiRef } from "../../lib/adi-refs";
import { appContextHref } from "../../lib/app-context";
import type { GridCell } from "../../lib/home-layout";
import { MENU_ITEM_CLASS, type FreeformContextTarget } from "./types";

export interface MenuItemsViewProps {
  target: FreeformContextTarget;
  backgroundImage: string | null;
  hiddenCount: number;
  showHidden: boolean;
  hasCustomLayout: boolean;
  onClose: () => void;
  onStartRenameApp: (initialName: string) => void;
  onResetAppName: (appKey: string, originalName: string) => void;
  onToggleHidden: (appKey: string, hide: boolean) => void;
  onRemoveFromFolder: (folderId: string, appKey: string) => void;
  onStartEditShortcut: () => void;
  onDeleteShortcut: (shortcutId: string) => void;
  onOpenFolder: (folderId: string) => void;
  onStartRenameFolder: (initialName: string) => void;
  onDeleteFolder: (folderId: string) => void;
  onStartSetBackground: () => void;
  onRemoveBackground: () => void;
  onStartCreateShortcut: () => void;
  onCreateFolderAt: (cell: GridCell) => void;
  onToggleShowHidden: () => void;
  onUnhideAll: () => void;
  onResetLayout: () => void;
}

export function MenuItemsView({
  target,
  backgroundImage,
  hiddenCount,
  showHidden,
  hasCustomLayout,
  onClose,
  onStartRenameApp,
  onResetAppName,
  onToggleHidden,
  onRemoveFromFolder,
  onStartEditShortcut,
  onDeleteShortcut,
  onOpenFolder,
  onStartRenameFolder,
  onDeleteFolder,
  onStartSetBackground,
  onRemoveBackground,
  onStartCreateShortcut,
  onCreateFolderAt,
  onToggleShowHidden,
  onUnhideAll,
  onResetLayout,
}: MenuItemsViewProps) {
  const navigate = useNavigate();

  if (target.kind === "app") {
    return (
      <>
        {!target.shortcut && (
          <>
            <button
              role="menuitem"
              type="button"
              data-slot="freeform-menu-app-context"
              className={MENU_ITEM_CLASS}
              onClick={() => {
                onClose();
                navigate(appContextHref(target.app.id, target.app.source || undefined));
              }}
            >
              <LayoutGrid aria-hidden="true" className="size-3.5" />
              Open in App Center
            </button>
            <button
              role="menuitem"
              type="button"
              data-slot="freeform-menu-copy-app-ref"
              className={MENU_ITEM_CLASS}
              onClick={() => {
                void copyAdiRef({
                  kind: "app",
                  id: target.app.id,
                  ...(target.app.source ? { source: target.app.source } : {}),
                  label: target.app.name,
                });
                onClose();
              }}
            >
              <Copy aria-hidden="true" className="size-3.5" />
              Copy app reference
            </button>
            <div role="separator" className="bg-border my-1 h-px" />
          </>
        )}
        <button
          role="menuitem"
          type="button"
          data-slot="freeform-menu-rename"
          className={MENU_ITEM_CLASS}
          onClick={() => onStartRenameApp(target.customName ?? target.app.name)}
        >
          <Pencil aria-hidden="true" className="size-3.5" />
          Set custom name
        </button>
        {target.customName && (
          <button
            role="menuitem"
            type="button"
            data-slot="freeform-menu-reset-name"
            className={MENU_ITEM_CLASS}
            onClick={() => {
              onResetAppName(target.app.key, target.originalName);
              onClose();
            }}
          >
            <RotateCcw aria-hidden="true" className="size-3.5" />
            Reset name
          </button>
        )}
        <button
          role="menuitem"
          type="button"
          data-slot="freeform-menu-toggle-hide"
          className={MENU_ITEM_CLASS}
          onClick={() => {
            onToggleHidden(target.app.key, !target.hidden);
            onClose();
          }}
        >
          {target.hidden ? (
            <>
              <Eye aria-hidden="true" className="size-3.5" />
              Unhide
            </>
          ) : (
            <>
              <EyeOff aria-hidden="true" className="size-3.5" />
              Hide
            </>
          )}
        </button>
        {target.folderId && (
          <>
            <div role="separator" className="bg-border my-1 h-px" />
            <button
              role="menuitem"
              type="button"
              data-slot="freeform-menu-remove-from-folder"
              className={MENU_ITEM_CLASS}
              onClick={() => {
                onRemoveFromFolder(target.folderId!, target.app.key);
                onClose();
              }}
            >
              <X aria-hidden="true" className="size-3.5" />
              Remove from folder
            </button>
          </>
        )}
        {target.shortcut && (
          <>
            <div role="separator" className="bg-border my-1 h-px" />
            <button
              role="menuitem"
              type="button"
              data-slot="freeform-menu-edit-shortcut"
              className={MENU_ITEM_CLASS}
              onClick={onStartEditShortcut}
            >
              <Link2 aria-hidden="true" className="size-3.5" />
              Edit custom icon
            </button>
            <button
              role="menuitem"
              type="button"
              data-slot="freeform-menu-delete-shortcut"
              className={`${MENU_ITEM_CLASS} text-destructive hover:text-destructive`}
              onClick={() => {
                onDeleteShortcut(target.shortcut!.id);
                onClose();
              }}
            >
              <Trash2 aria-hidden="true" className="size-3.5" />
              Delete custom icon
            </button>
          </>
        )}
      </>
    );
  }

  if (target.kind === "folder") {
    return (
      <>
        <button
          role="menuitem"
          type="button"
          data-slot="freeform-menu-open-folder"
          className={MENU_ITEM_CLASS}
          onClick={() => {
            onOpenFolder(target.folder.id);
            onClose();
          }}
        >
          <FolderOpen aria-hidden="true" className="size-3.5" />
          Open folder
        </button>
        <button
          role="menuitem"
          type="button"
          data-slot="freeform-menu-rename"
          className={MENU_ITEM_CLASS}
          onClick={() => onStartRenameFolder(target.folder.name)}
        >
          <Pencil aria-hidden="true" className="size-3.5" />
          Set custom name
        </button>
        <div role="separator" className="bg-border my-1 h-px" />
        <button
          role="menuitem"
          type="button"
          data-slot="freeform-menu-delete-folder"
          className={`${MENU_ITEM_CLASS} text-destructive hover:text-destructive`}
          onClick={() => {
            onDeleteFolder(target.folder.id);
            onClose();
          }}
        >
          <Trash2 aria-hidden="true" className="size-3.5" />
          Delete folder
        </button>
      </>
    );
  }

  return (
    <>
      <button
        role="menuitem"
        type="button"
        data-slot="freeform-menu-set-bg"
        className={MENU_ITEM_CLASS}
        onClick={onStartSetBackground}
      >
        <Image aria-hidden="true" className="size-3.5" />
        Set background image
      </button>
      {backgroundImage && (
        <button
          role="menuitem"
          type="button"
          data-slot="freeform-menu-remove-bg"
          className={MENU_ITEM_CLASS}
          onClick={() => {
            onRemoveBackground();
            onClose();
          }}
        >
          <ImageOff aria-hidden="true" className="size-3.5" />
          Remove background image
        </button>
      )}
      <div role="separator" className="bg-border my-1 h-px" />
      <button
        role="menuitem"
        type="button"
        data-slot="freeform-menu-add-shortcut"
        className={MENU_ITEM_CLASS}
        onClick={onStartCreateShortcut}
      >
        <Link2 aria-hidden="true" className="size-3.5" />
        Add custom icon
      </button>
      <button
        role="menuitem"
        type="button"
        data-slot="freeform-menu-new-folder"
        className={MENU_ITEM_CLASS}
        onClick={() => {
          onCreateFolderAt(target.cell);
          onClose();
        }}
      >
        <FolderPlus aria-hidden="true" className="size-3.5" />
        New folder
      </button>
      {hiddenCount > 0 && (
        <>
          <div role="separator" className="bg-border my-1 h-px" />
          <button
            role="menuitem"
            type="button"
            data-slot="freeform-menu-toggle-show-hidden"
            className={MENU_ITEM_CLASS}
            onClick={() => {
              onToggleShowHidden();
              onClose();
            }}
          >
            {showHidden ? (
              <>
                <EyeOff aria-hidden="true" className="size-3.5" />
                Hide hidden apps
              </>
            ) : (
              <>
                <Eye aria-hidden="true" className="size-3.5" />
                Show hidden apps ({hiddenCount})
              </>
            )}
          </button>
          <button
            role="menuitem"
            type="button"
            data-slot="freeform-menu-unhide-all"
            className={MENU_ITEM_CLASS}
            onClick={() => {
              onUnhideAll();
              onClose();
            }}
          >
            <RotateCcw aria-hidden="true" className="size-3.5" />
            Unhide all ({hiddenCount})
          </button>
        </>
      )}
      {hasCustomLayout && (
        <>
          <div role="separator" className="bg-border my-1 h-px" />
          <button
            role="menuitem"
            type="button"
            data-slot="freeform-menu-reset-layout"
            className={MENU_ITEM_CLASS}
            onClick={() => {
              onResetLayout();
              onClose();
            }}
          >
            <RotateCcw aria-hidden="true" className="size-3.5" />
            Reset layout
          </button>
        </>
      )}
    </>
  );
}

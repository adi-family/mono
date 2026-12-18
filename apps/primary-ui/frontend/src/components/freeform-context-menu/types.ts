import type { HomeApp } from "../../lib/home-apps";
import type {
  CustomShortcut,
  CustomShortcutIconMode,
  GridCell,
  HomeFolder,
} from "../../lib/home-layout";

export type FreeformContextTarget =
  | {
      kind: "app";
      app: HomeApp;
      originalName: string;
      customName?: string;
      hidden: boolean;
      folderId?: string;
      shortcut?: CustomShortcut;
      x: number;
      y: number;
    }
  | {
      kind: "folder";
      folder: HomeFolder;
      x: number;
      y: number;
    }
  | {
      kind: "background";
      cell: GridCell;
      x: number;
      y: number;
    };

export type SubView =
  "menu" | "rename-app" | "rename-folder" | "set-bg" | "create-shortcut" | "edit-shortcut";

export interface ShortcutInput {
  url: string;
  name: string;
  iconMode: CustomShortcutIconMode;
  customIconUrl: string | null;
}

export interface FreeformContextMenuProps {
  target: FreeformContextTarget;
  backgroundImage: string | null;
  hiddenCount: number;
  showHidden: boolean;
  hasCustomLayout: boolean;
  onClose: () => void;
  onSetCustomName: (appKey: string, customName: string, originalName: string) => void;
  onToggleHidden: (appKey: string, hide: boolean) => void;
  onRemoveFromFolder: (folderId: string, appKey: string) => void;
  onOpenFolder: (folderId: string) => void;
  onRenameFolder: (folderId: string, name: string) => void;
  onDeleteFolder: (folderId: string) => void;
  onSetBackgroundImage: (imageUrl: string | null) => { ok: boolean; error?: string };
  onCreateFolderAt: (cell: GridCell) => void;
  onCreateShortcutAt: (cell: GridCell, input: ShortcutInput) => { ok: boolean; error?: string };
  onUpdateShortcut: (shortcutId: string, input: ShortcutInput) => { ok: boolean; error?: string };
  onDeleteShortcut: (shortcutId: string) => void;
  onToggleShowHidden: () => void;
  onUnhideAll: () => void;
  onResetLayout: () => void;
}

export const MENU_ITEM_CLASS =
  "hover:bg-accent focus:bg-accent flex w-full items-center gap-2 rounded-sm px-2 py-1.5 text-left text-xs outline-none disabled:opacity-50";

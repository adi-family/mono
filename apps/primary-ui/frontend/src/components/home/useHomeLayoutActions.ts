import { useEffect, useState } from "react";

import {
  addAppToFolder,
  createCustomShortcut,
  createFolder,
  deleteCustomShortcut,
  deleteFolder,
  folderItemKey,
  forgetItem,
  hideAppKey,
  HOME_BG_IMAGE_KEY,
  HOME_CUSTOM_NAMES_KEY,
  HOME_CUSTOM_SHORTCUTS_KEY,
  HOME_FOLDERS_KEY,
  HOME_HIDDEN_APPS_KEY,
  HOME_LAYOUT_KEY,
  HOME_ORDER_KEY,
  moveAppToCell,
  placeItems,
  readBackgroundImage,
  readCustomNames,
  readCustomShortcuts,
  readFreeformFolders,
  readFreeformOrder,
  readFreeformPositions,
  readHiddenApps,
  removeAppFromFolder,
  renameFolder,
  setCustomAppName,
  shortcutItemKey,
  unhideAppKey,
  updateCustomShortcut,
  writeBackgroundImage,
  writeCustomNames,
  writeCustomShortcuts,
  writeFreeformFolders,
  writeFreeformOrder,
  writeFreeformPositions,
  writeHiddenApps,
  type CustomAppNames,
  type CustomShortcut,
  type CustomShortcutIconMode,
  type FreeformPositions,
  type GridCell,
  type HomeFolder,
} from "../../lib/home-layout";

export type ShortcutInput = {
  url: string;
  name: string;
  iconMode: CustomShortcutIconMode;
  customIconUrl: string | null;
};

export function useHomeLayoutActions() {
  const [savedPositions, setSavedPositions] = useState<FreeformPositions>(() =>
    readFreeformPositions(),
  );
  const [savedOrder, setSavedOrder] = useState<string[]>(() => readFreeformOrder());
  const [folders, setFolders] = useState<HomeFolder[]>(() => readFreeformFolders());
  const [customShortcuts, setCustomShortcuts] = useState<CustomShortcut[]>(() =>
    readCustomShortcuts(),
  );
  const [customNames, setCustomNames] = useState<CustomAppNames>(() => readCustomNames());
  const [hiddenApps, setHiddenApps] = useState<string[]>(() => readHiddenApps());
  const [backgroundImage, setBackgroundImage] = useState<string | null>(() =>
    readBackgroundImage(),
  );
  const [showHidden, setShowHidden] = useState(false);
  const [openFolderId, setOpenFolderId] = useState<string | null>(null);
  const [justCreatedFolderId, setJustCreatedFolderId] = useState<string | null>(null);

  // The actions below store whole lists computed from this state, so a list that missed another
  // tab's change would erase it. Computing them from storage instead would undo, on screen, any
  // earlier change whose write failed (quota, private mode).
  useEffect(() => {
    const follow = (event: StorageEvent) => {
      const changed = (key: string) => event.key === key || event.key === null;
      if (changed(HOME_LAYOUT_KEY)) setSavedPositions(readFreeformPositions());
      if (changed(HOME_ORDER_KEY)) setSavedOrder(readFreeformOrder());
      if (changed(HOME_FOLDERS_KEY)) setFolders(readFreeformFolders());
      if (changed(HOME_CUSTOM_SHORTCUTS_KEY)) setCustomShortcuts(readCustomShortcuts());
      if (changed(HOME_CUSTOM_NAMES_KEY)) setCustomNames(readCustomNames());
      if (changed(HOME_HIDDEN_APPS_KEY)) {
        const hidden = readHiddenApps();
        setHiddenApps(hidden);
        if (hidden.length === 0) setShowHidden(false);
      }
      if (changed(HOME_BG_IMAGE_KEY)) setBackgroundImage(readBackgroundImage());
    };
    window.addEventListener("storage", follow);
    return () => window.removeEventListener("storage", follow);
  }, []);

  const hasCustomLayout = Object.keys(savedPositions).length > 0 || savedOrder.length > 0;

  function resetLayout() {
    setSavedPositions({});
    writeFreeformPositions({});
    setSavedOrder([]);
    writeFreeformOrder([]);
  }

  function handleSetCustomName(appKey: string, customName: string, originalName: string) {
    setCustomNames((current) => {
      const next = setCustomAppName(current, appKey, customName, originalName);
      writeCustomNames(next);
      return next;
    });
  }

  function handleToggleHidden(appKey: string, hide: boolean) {
    setHiddenApps((current) => {
      const next = hide ? hideAppKey(current, appKey) : unhideAppKey(current, appKey);
      writeHiddenApps(next);
      if (next.length === 0) setShowHidden(false);
      return next;
    });
  }

  function handleUnhideAll() {
    setHiddenApps([]);
    writeHiddenApps([]);
    setShowHidden(false);
  }

  function handleSetBackgroundImage(imageUrl: string | null) {
    const result = writeBackgroundImage(imageUrl);
    if (result.ok) {
      setBackgroundImage(imageUrl ? readBackgroundImage() : null);
    }
    return result;
  }

  function handleCreateFolderAt(cell: GridCell, resolvedPositions: FreeformPositions) {
    const { folders: next, folder } = createFolder(folders);
    setFolders(next);
    writeFreeformFolders(next);
    const key = folderItemKey(folder.id);
    setSavedPositions((current) => {
      const occupied = Object.values(resolvedPositions).some(
        (pos) => pos.col === cell.col && pos.row === cell.row,
      );
      const updated = occupied
        ? { ...current }
        : placeItems(resolvedPositions, current, { [key]: cell });
      writeFreeformPositions(updated);
      return updated;
    });
    setJustCreatedFolderId(folder.id);
    setOpenFolderId(folder.id);
  }

  function handleCreateShortcutAt(
    cell: GridCell,
    input: ShortcutInput,
    resolvedPositions: FreeformPositions,
  ): { ok: boolean; error?: string } {
    const created = createCustomShortcut(customShortcuts, input);
    if ("error" in created) return { ok: false, error: created.error };
    const persisted = writeCustomShortcuts(created.shortcuts);
    if (!persisted.ok) return persisted;
    setCustomShortcuts(created.shortcuts);
    const key = shortcutItemKey(created.shortcut.id);
    setSavedPositions((current) => {
      const occupied = Object.values(resolvedPositions).some(
        (pos) => pos.col === cell.col && pos.row === cell.row,
      );
      if (occupied) return current;
      const updated = placeItems(resolvedPositions, current, { [key]: cell });
      writeFreeformPositions(updated);
      return updated;
    });
    return { ok: true };
  }

  function handleUpdateShortcut(
    shortcutId: string,
    input: ShortcutInput,
  ): { ok: boolean; error?: string } {
    const updated = updateCustomShortcut(customShortcuts, shortcutId, input);
    if ("error" in updated) return { ok: false, error: updated.error };
    const persisted = writeCustomShortcuts(updated.shortcuts);
    if (!persisted.ok) return persisted;
    setCustomShortcuts(updated.shortcuts);
    return { ok: true };
  }

  function handleDeleteShortcut(shortcutId: string) {
    const next = deleteCustomShortcut(customShortcuts, shortcutId);
    writeCustomShortcuts(next);
    setCustomShortcuts(next);
    const key = shortcutItemKey(shortcutId);
    setFolders((current) => {
      const cleaned = current.map((folder) =>
        folder.appKeys.includes(key)
          ? { ...folder, appKeys: folder.appKeys.filter((k) => k !== key) }
          : folder,
      );
      writeFreeformFolders(cleaned);
      return cleaned;
    });
    setSavedPositions((current) => {
      const next = forgetItem(current, key);
      if (next !== current) writeFreeformPositions(next);
      return next;
    });
    setSavedOrder((current) => {
      if (!current.includes(key)) return current;
      const filtered = current.filter((k) => k !== key);
      writeFreeformOrder(filtered);
      return filtered;
    });
    setCustomNames((current) => {
      if (!Object.hasOwn(current, key)) return current;
      const copy = { ...current };
      delete copy[key];
      writeCustomNames(copy);
      return copy;
    });
    setHiddenApps((current) => {
      if (!current.includes(key)) return current;
      const filtered = current.filter((k) => k !== key);
      writeHiddenApps(filtered);
      return filtered;
    });
  }

  function handleRenameFolder(folderId: string, name: string) {
    setFolders((current) => {
      const next = renameFolder(current, folderId, name);
      writeFreeformFolders(next);
      return next;
    });
  }

  function handleDeleteFolder(folderId: string) {
    setFolders((current) => {
      const next = deleteFolder(current, folderId);
      writeFreeformFolders(next);
      return next;
    });
    setSavedPositions((current) => {
      const next = forgetItem(current, folderItemKey(folderId));
      if (next !== current) writeFreeformPositions(next);
      return next;
    });
    if (openFolderId === folderId) setOpenFolderId(null);
  }

  function handleAddAppToFolder(folderId: string, appKey: string) {
    setFolders((current) => {
      const next = addAppToFolder(current, folderId, appKey);
      writeFreeformFolders(next);
      return next;
    });
  }

  function handleRemoveAppFromFolder(folderId: string, appKey: string) {
    setFolders((current) => {
      const next = removeAppFromFolder(current, folderId, appKey);
      writeFreeformFolders(next);
      return next;
    });
  }

  function handleCreateFolderFromApps(
    targetAppKey: string,
    draggedAppKey: string,
    cell: GridCell,
    resolvedPositions: FreeformPositions,
  ) {
    const { folders: nextFolders, folder } = createFolder(folders, "New folder", undefined, [
      targetAppKey,
      draggedAppKey,
    ]);
    setFolders(nextFolders);
    writeFreeformFolders(nextFolders);
    setSavedPositions((current) => {
      const key = folderItemKey(folder.id);
      const shown = { ...resolvedPositions, [key]: cell };
      const placed = placeItems(resolvedPositions, current, shown);
      // In windows of other widths the folder takes the place of the app that was dropped on.
      const next = forgetItem(forgetItem(placed, draggedAppKey), targetAppKey, key);
      writeFreeformPositions(next);
      return next;
    });
    setJustCreatedFolderId(folder.id);
    setOpenFolderId(folder.id);
  }

  function handleMoveItemToCell(
    itemKey: string,
    col: number,
    row: number,
    resolvedPositions: FreeformPositions,
    columns: number,
  ) {
    setSavedPositions((current) => {
      const next = moveAppToCell(resolvedPositions, current, itemKey, col, row, columns);
      writeFreeformPositions(next);
      return next;
    });
  }

  return {
    savedPositions,
    savedOrder,
    folders,
    customShortcuts,
    customNames,
    hiddenApps,
    backgroundImage,
    showHidden,
    setShowHidden,
    openFolderId,
    setOpenFolderId,
    justCreatedFolderId,
    setJustCreatedFolderId,
    hasCustomLayout,
    resetLayout,
    handleSetCustomName,
    handleToggleHidden,
    handleUnhideAll,
    handleSetBackgroundImage,
    handleCreateFolderAt,
    handleCreateShortcutAt,
    handleUpdateShortcut,
    handleDeleteShortcut,
    handleRenameFolder,
    handleDeleteFolder,
    handleAddAppToFolder,
    handleRemoveAppFromFolder,
    handleCreateFolderFromApps,
    handleMoveItemToCell,
  };
}

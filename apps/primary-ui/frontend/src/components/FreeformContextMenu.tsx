import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

import type { CustomShortcutIconMode } from "../lib/home-layout";
import { BackgroundImageForm } from "./freeform-context-menu/BackgroundImageForm";
import { MenuItemsView } from "./freeform-context-menu/MenuItemsView";
import { RenameAppForm, RenameFolderForm } from "./freeform-context-menu/RenameForm";
import { ShortcutForm } from "./freeform-context-menu/ShortcutForm";
import type { FreeformContextMenuProps, SubView } from "./freeform-context-menu/types";
import { useContextMenuNavigation } from "./freeform-context-menu/useContextMenuNavigation";

export type { FreeformContextTarget } from "./freeform-context-menu/types";

export function FreeformContextMenu({
  target,
  backgroundImage,
  hiddenCount,
  showHidden,
  hasCustomLayout,
  onClose,
  onSetCustomName,
  onToggleHidden,
  onRemoveFromFolder,
  onOpenFolder,
  onRenameFolder,
  onDeleteFolder,
  onSetBackgroundImage,
  onCreateFolderAt,
  onCreateShortcutAt,
  onUpdateShortcut,
  onDeleteShortcut,
  onToggleShowHidden,
  onUnhideAll,
  onResetLayout,
}: FreeformContextMenuProps) {
  const element = useRef<HTMLDivElement>(null);
  const [view, setView] = useState<SubView>("menu");
  const [draftName, setDraftName] = useState("");
  const [draftBgUrl, setDraftBgUrl] = useState("");
  const [shortcutUrl, setShortcutUrl] = useState("");
  const [shortcutName, setShortcutName] = useState("");
  const [shortcutIconMode, setShortcutIconMode] = useState<CustomShortcutIconMode>("auto");
  const [shortcutCustomIcon, setShortcutCustomIcon] = useState("");
  const [previewFailed, setPreviewFailed] = useState(false);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    setView("menu");
    setError("");
    setBusy(false);
  }, [target]);

  const isDialog = view !== "menu";
  const { position, handleKeyDown } = useContextMenuNavigation({
    element,
    target,
    view,
    isDialog,
    onClose,
  });

  const viewLabels: Partial<Record<SubView, string>> = {
    "rename-app": "Set custom app name",
    "rename-folder": "Rename folder",
    "set-bg": "Set background image",
    "create-shortcut": "Add custom icon",
    "edit-shortcut": "Edit custom icon",
  };
  const menuLabel =
    viewLabels[view] ??
    (target.kind === "app"
      ? `${target.app.name} actions`
      : target.kind === "folder"
        ? `${target.folder.name} folder actions`
        : "Desktop actions");

  return createPortal(
    <div
      ref={element}
      data-slot="freeform-context-menu"
      data-context-kind={target.kind}
      role={isDialog ? "dialog" : "menu"}
      aria-label={menuLabel}
      style={position}
      className={
        view === "create-shortcut" || view === "edit-shortcut"
          ? "bg-popover text-popover-foreground border-border fixed z-50 w-72 rounded-md border p-1 shadow-md"
          : "bg-popover text-popover-foreground border-border fixed z-50 w-64 rounded-md border p-1 shadow-md"
      }
      onContextMenu={(event) => event.preventDefault()}
      onKeyDown={handleKeyDown}
    >
      {view === "menu" && (
        <MenuItemsView
          target={target}
          backgroundImage={backgroundImage}
          hiddenCount={hiddenCount}
          showHidden={showHidden}
          hasCustomLayout={hasCustomLayout}
          onClose={onClose}
          onStartRenameApp={(initialName) => {
            setDraftName(initialName);
            setView("rename-app");
          }}
          onResetAppName={(appKey, originalName) => onSetCustomName(appKey, "", originalName)}
          onToggleHidden={onToggleHidden}
          onRemoveFromFolder={onRemoveFromFolder}
          onStartEditShortcut={() => {
            if (target.kind !== "app" || !target.shortcut) return;
            const s = target.shortcut;
            setShortcutUrl(s.url);
            setShortcutName(s.name);
            setShortcutIconMode(s.iconMode);
            setShortcutCustomIcon(s.customIconUrl ?? "");
            setPreviewFailed(false);
            setError("");
            setView("edit-shortcut");
          }}
          onDeleteShortcut={onDeleteShortcut}
          onOpenFolder={onOpenFolder}
          onStartRenameFolder={(initialName) => {
            setDraftName(initialName);
            setView("rename-folder");
          }}
          onDeleteFolder={onDeleteFolder}
          onStartSetBackground={() => {
            setDraftBgUrl(
              backgroundImage && !backgroundImage.startsWith("data:") ? backgroundImage : "",
            );
            setError("");
            setView("set-bg");
          }}
          onRemoveBackground={() => onSetBackgroundImage(null)}
          onStartCreateShortcut={() => {
            setShortcutUrl("");
            setShortcutName("");
            setShortcutIconMode("auto");
            setShortcutCustomIcon("");
            setPreviewFailed(false);
            setError("");
            setView("create-shortcut");
          }}
          onCreateFolderAt={onCreateFolderAt}
          onToggleShowHidden={onToggleShowHidden}
          onUnhideAll={onUnhideAll}
          onResetLayout={onResetLayout}
        />
      )}

      {target.kind === "app" && view === "rename-app" && (
        <RenameAppForm
          originalName={target.originalName}
          draftName={draftName}
          onDraftNameChange={setDraftName}
          onSave={() => {
            onSetCustomName(target.app.key, draftName, target.originalName);
            onClose();
          }}
          onClose={onClose}
        />
      )}

      {((target.kind === "background" && view === "create-shortcut") ||
        (target.kind === "app" && target.shortcut && view === "edit-shortcut")) && (
        <ShortcutForm
          mode={view}
          shortcutUrl={shortcutUrl}
          onShortcutUrlChange={setShortcutUrl}
          shortcutName={shortcutName}
          onShortcutNameChange={setShortcutName}
          shortcutIconMode={shortcutIconMode}
          onShortcutIconModeChange={setShortcutIconMode}
          shortcutCustomIcon={shortcutCustomIcon}
          onShortcutCustomIconChange={setShortcutCustomIcon}
          previewFailed={previewFailed}
          onPreviewFailedChange={setPreviewFailed}
          error={error}
          onErrorChange={setError}
          busy={busy}
          onBusyChange={setBusy}
          onSubmitShortcut={(payload) =>
            view === "create-shortcut" && target.kind === "background"
              ? onCreateShortcutAt(target.cell, payload)
              : target.kind === "app" && target.shortcut
                ? onUpdateShortcut(target.shortcut.id, payload)
                : { ok: false, error: "Invalid target." }
          }
          onClose={onClose}
        />
      )}

      {target.kind === "folder" && view === "rename-folder" && (
        <RenameFolderForm
          draftName={draftName}
          onDraftNameChange={setDraftName}
          onSave={() => {
            onRenameFolder(target.folder.id, draftName);
            onClose();
          }}
          onClose={onClose}
        />
      )}

      {target.kind === "background" && view === "set-bg" && (
        <BackgroundImageForm
          backgroundImage={backgroundImage}
          draftBgUrl={draftBgUrl}
          onDraftBgUrlChange={setDraftBgUrl}
          error={error}
          onErrorChange={setError}
          busy={busy}
          onBusyChange={setBusy}
          onSetBackgroundImage={onSetBackgroundImage}
          onClose={onClose}
        />
      )}
    </div>,
    document.body,
  );
}

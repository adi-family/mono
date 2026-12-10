import { useEffect, useLayoutEffect, useRef, useState, type ChangeEvent } from "react";
import { createPortal } from "react-dom";
import {
  Eye,
  EyeOff,
  FolderOpen,
  FolderPlus,
  Globe,
  Image,
  ImageOff,
  Link2,
  Pencil,
  RotateCcw,
  Trash2,
  Upload,
  X,
} from "lucide-react";

import { Button } from "@design-system/ui";

import type { HomeApp } from "../lib/home-apps";
import {
  autoShortcutIconUrls,
  defaultShortcutName,
  normalizeShortcutUrl,
  prepareBackgroundImageFile,
  prepareShortcutIconFile,
  validateBackgroundImage,
  type CustomShortcut,
  type CustomShortcutIconMode,
  type GridCell,
  type HomeFolder,
} from "../lib/home-layout";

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

type SubView =
  "menu" | "rename-app" | "rename-folder" | "set-bg" | "create-shortcut" | "edit-shortcut";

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
}: {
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
  onCreateShortcutAt: (
    cell: GridCell,
    input: {
      url: string;
      name: string;
      iconMode: CustomShortcutIconMode;
      customIconUrl: string | null;
    },
  ) => { ok: boolean; error?: string };
  onUpdateShortcut: (
    shortcutId: string,
    input: {
      url: string;
      name: string;
      iconMode: CustomShortcutIconMode;
      customIconUrl: string | null;
    },
  ) => { ok: boolean; error?: string };
  onDeleteShortcut: (shortcutId: string) => void;
  onToggleShowHidden: () => void;
  onUnhideAll: () => void;
  onResetLayout: () => void;
}) {
  const element = useRef<HTMLDivElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const iconFileInputRef = useRef<HTMLInputElement>(null);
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
  const [position, setPosition] = useState({ left: target.x, top: target.y });

  useEffect(() => {
    setView("menu");
    setError("");
    setBusy(false);
    setPosition({ left: target.x, top: target.y });
  }, [target]);

  useLayoutEffect(() => {
    const bounds = element.current?.getBoundingClientRect();
    if (bounds) {
      setPosition({
        left: Math.max(8, Math.min(target.x, window.innerWidth - bounds.width - 8)),
        top: Math.max(8, Math.min(target.y, window.innerHeight - bounds.height - 8)),
      });
    }
    const input = element.current?.querySelector<HTMLInputElement>(
      'input:not([type="file"]):not(:disabled)',
    );
    if (input) {
      input.focus();
      input.select();
    } else {
      element.current?.querySelector<HTMLButtonElement>("button:not(:disabled)")?.focus();
    }
  }, [target, view]);

  useEffect(() => {
    function outside(event: PointerEvent) {
      if (event.target instanceof Node && !element.current?.contains(event.target)) {
        onClose();
      }
    }
    function dismiss() {
      onClose();
    }
    function dismissScroll(event: Event) {
      if (event.target instanceof Node && element.current?.contains(event.target)) return;
      onClose();
    }
    document.addEventListener("pointerdown", outside);
    window.addEventListener("resize", dismiss);
    document.addEventListener("scroll", dismissScroll, true);
    return () => {
      document.removeEventListener("pointerdown", outside);
      window.removeEventListener("resize", dismiss);
      document.removeEventListener("scroll", dismissScroll, true);
    };
  }, [onClose]);

  const itemClass =
    "hover:bg-accent focus:bg-accent flex w-full items-center gap-2 rounded-sm px-2 py-1.5 text-left text-xs outline-none disabled:opacity-50";

  async function handleFileChange(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    if (!file.type.startsWith("image/")) {
      setError("Please select an image file.");
      return;
    }
    setBusy(true);
    setError("");
    try {
      const dataUrl = await prepareBackgroundImageFile(file);
      const result = onSetBackgroundImage(dataUrl);
      if (result.ok) {
        onClose();
      } else {
        setError(result.error ?? "Could not save background image.");
      }
    } catch {
      setError("Could not read this image file.");
    } finally {
      setBusy(false);
    }
  }

  async function handleIconFileChange(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    if (!file.type.startsWith("image/")) {
      setError("Please select an image file.");
      return;
    }
    setBusy(true);
    setError("");
    try {
      const dataUrl = await prepareShortcutIconFile(file);
      setShortcutIconMode("custom");
      setShortcutCustomIcon(dataUrl);
      setPreviewFailed(false);
    } catch {
      setError("Could not read this image file.");
    } finally {
      setBusy(false);
    }
  }

  const normalizedDraftUrl = normalizeShortcutUrl(shortcutUrl);
  const autoDraftIcons = normalizedDraftUrl ? autoShortcutIconUrls(normalizedDraftUrl) : null;
  const shortcutPreviewUrl =
    shortcutIconMode === "custom"
      ? validateBackgroundImage(shortcutCustomIcon)
      : (autoDraftIcons?.primary ?? null);
  const shortcutPlaceholderName = normalizedDraftUrl
    ? defaultShortcutName(normalizedDraftUrl)
    : "My link";

  const isDialog = view !== "menu";

  return createPortal(
    <div
      ref={element}
      data-slot="freeform-context-menu"
      data-context-kind={target.kind}
      role={isDialog ? "dialog" : "menu"}
      aria-label={
        view === "rename-app"
          ? "Set custom app name"
          : view === "rename-folder"
            ? "Rename folder"
            : view === "set-bg"
              ? "Set background image"
              : view === "create-shortcut"
                ? "Add custom icon"
                : view === "edit-shortcut"
                  ? "Edit custom icon"
                  : target.kind === "app"
                    ? `${target.app.name} actions`
                    : target.kind === "folder"
                      ? `${target.folder.name} folder actions`
                      : "Desktop actions"
      }
      style={position}
      className={
        view === "create-shortcut" || view === "edit-shortcut"
          ? "bg-popover text-popover-foreground border-border fixed z-50 w-72 rounded-md border p-1 shadow-md"
          : "bg-popover text-popover-foreground border-border fixed z-50 w-64 rounded-md border p-1 shadow-md"
      }
      onContextMenu={(event) => event.preventDefault()}
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          onClose();
          return;
        }
        if (["ArrowDown", "ArrowUp", "Home", "End", "Tab"].includes(event.key)) {
          if (isDialog && event.key !== "Tab") return;
          const items = [
            ...(element.current?.querySelectorAll<HTMLElement>(
              'button:not(:disabled), input:not([type="file"]):not(:disabled)',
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
      {target.kind === "app" && view === "rename-app" && (
        <form
          className="space-y-2 p-2"
          onSubmit={(event) => {
            event.preventDefault();
            onSetCustomName(target.app.key, draftName, target.originalName);
            onClose();
          }}
        >
          <label className="block text-xs font-medium" htmlFor="freeform-custom-name">
            Custom name
          </label>
          <input
            id="freeform-custom-name"
            data-slot="freeform-rename-input"
            type="text"
            value={draftName}
            onChange={(event) => setDraftName(event.target.value)}
            placeholder={target.originalName}
            className="border-input bg-background focus-visible:ring-ring w-full rounded-md border px-2 py-1 text-sm outline-none focus-visible:ring-2"
          />
          <p className="text-muted-foreground text-[11px]">
            Leave empty to restore “{target.originalName}”.
          </p>
          <div className="flex justify-end gap-1">
            <Button type="button" size="sm" variant="ghost" onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" size="sm" data-slot="freeform-rename-save">
              Save
            </Button>
          </div>
        </form>
      )}

      {target.kind === "app" && view === "menu" && (
        <>
          <button
            role="menuitem"
            type="button"
            data-slot="freeform-menu-rename"
            className={itemClass}
            onClick={() => {
              setDraftName(target.customName ?? target.app.name);
              setView("rename-app");
            }}
          >
            <Pencil aria-hidden="true" className="size-3.5" />
            Set custom name
          </button>
          {target.customName && (
            <button
              role="menuitem"
              type="button"
              data-slot="freeform-menu-reset-name"
              className={itemClass}
              onClick={() => {
                onSetCustomName(target.app.key, "", target.originalName);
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
            className={itemClass}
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
                className={itemClass}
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
                className={itemClass}
                onClick={() => {
                  const s = target.shortcut!;
                  setShortcutUrl(s.url);
                  setShortcutName(s.name);
                  setShortcutIconMode(s.iconMode);
                  setShortcutCustomIcon(s.customIconUrl ?? "");
                  setPreviewFailed(false);
                  setError("");
                  setView("edit-shortcut");
                }}
              >
                <Link2 aria-hidden="true" className="size-3.5" />
                Edit custom icon
              </button>
              <button
                role="menuitem"
                type="button"
                data-slot="freeform-menu-delete-shortcut"
                className={`${itemClass} text-destructive hover:text-destructive`}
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
      )}

      {((target.kind === "background" && view === "create-shortcut") ||
        (target.kind === "app" && target.shortcut && view === "edit-shortcut")) && (
        <form
          className="space-y-2.5 p-2"
          onSubmit={(event) => {
            event.preventDefault();
            const payload = {
              url: shortcutUrl,
              name: shortcutName,
              iconMode: shortcutIconMode,
              customIconUrl: shortcutIconMode === "custom" ? shortcutCustomIcon : null,
            };
            const result =
              view === "create-shortcut" && target.kind === "background"
                ? onCreateShortcutAt(target.cell, payload)
                : target.kind === "app" && target.shortcut
                  ? onUpdateShortcut(target.shortcut.id, payload)
                  : { ok: false, error: "Invalid target." };
            if (result.ok) {
              onClose();
            } else {
              setError(result.error ?? "Could not save custom icon.");
            }
          }}
        >
          <div className="flex items-center gap-2.5">
            <span className="icon-glass icon-glass-sm bg-muted border-border/60 flex size-10 shrink-0 items-center justify-center overflow-hidden rounded-xl border">
              {shortcutPreviewUrl && !previewFailed ? (
                <img
                  src={shortcutPreviewUrl}
                  alt=""
                  className="size-full object-contain"
                  referrerPolicy="no-referrer"
                  onError={() => setPreviewFailed(true)}
                />
              ) : (
                <Globe className="text-muted-foreground size-5" aria-hidden="true" />
              )}
            </span>
            <div className="min-w-0 flex-1">
              <div className="text-xs font-medium">
                {view === "create-shortcut" ? "Add custom icon" : "Edit custom icon"}
              </div>
              <p className="text-muted-foreground truncate text-[11px]">
                {shortcutIconMode === "auto" ? "Auto icon from URL" : "Custom icon image"}
              </p>
            </div>
          </div>

          <div className="space-y-1">
            <label className="block text-[11px] font-medium" htmlFor="freeform-shortcut-url">
              URL
            </label>
            <input
              id="freeform-shortcut-url"
              data-slot="freeform-shortcut-url-input"
              type="text"
              value={shortcutUrl}
              onChange={(event) => {
                setShortcutUrl(event.target.value);
                setPreviewFailed(false);
                if (error) setError("");
              }}
              placeholder="https://github.com"
              className="border-input bg-background focus-visible:ring-ring w-full rounded-md border px-2 py-1 text-xs outline-none focus-visible:ring-2"
            />
          </div>

          <div className="space-y-1">
            <label className="block text-[11px] font-medium" htmlFor="freeform-shortcut-name">
              Name <span className="text-muted-foreground font-normal">(optional)</span>
            </label>
            <input
              id="freeform-shortcut-name"
              data-slot="freeform-shortcut-name-input"
              type="text"
              value={shortcutName}
              onChange={(event) => setShortcutName(event.target.value)}
              placeholder={shortcutPlaceholderName}
              className="border-input bg-background focus-visible:ring-ring w-full rounded-md border px-2 py-1 text-xs outline-none focus-visible:ring-2"
            />
          </div>

          <div className="space-y-1.5">
            <span className="block text-[11px] font-medium">Icon</span>
            <div className="bg-muted inline-flex w-full rounded-md p-0.5 text-[11px]">
              <button
                type="button"
                data-slot="freeform-shortcut-icon-auto"
                aria-pressed={shortcutIconMode === "auto"}
                onClick={() => {
                  setShortcutIconMode("auto");
                  setPreviewFailed(false);
                  if (error) setError("");
                }}
                className={`flex-1 rounded py-1 font-medium transition-colors ${
                  shortcutIconMode === "auto"
                    ? "bg-background text-foreground shadow-xs"
                    : "text-muted-foreground hover:text-foreground"
                }`}
              >
                Auto
              </button>
              <button
                type="button"
                data-slot="freeform-shortcut-icon-custom"
                aria-pressed={shortcutIconMode === "custom"}
                onClick={() => {
                  setShortcutIconMode("custom");
                  setPreviewFailed(false);
                  if (error) setError("");
                }}
                className={`flex-1 rounded py-1 font-medium transition-colors ${
                  shortcutIconMode === "custom"
                    ? "bg-background text-foreground shadow-xs"
                    : "text-muted-foreground hover:text-foreground"
                }`}
              >
                Custom
              </button>
            </div>

            {shortcutIconMode === "custom" && (
              <div className="space-y-1.5 pt-0.5">
                <input
                  ref={iconFileInputRef}
                  type="file"
                  accept="image/*"
                  data-slot="freeform-shortcut-icon-file"
                  className="hidden"
                  onChange={handleIconFileChange}
                />
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={busy}
                  disabledReason="Loading image…"
                  data-slot="freeform-shortcut-icon-upload"
                  className="h-7 w-full gap-1.5 text-xs"
                  onClick={() => iconFileInputRef.current?.click()}
                >
                  <Upload aria-hidden="true" className="size-3" />
                  {busy ? "Loading…" : "Upload icon…"}
                </Button>
                <input
                  type="text"
                  aria-label="Custom icon URL"
                  data-slot="freeform-shortcut-icon-url-input"
                  value={shortcutCustomIcon.startsWith("data:") ? "" : shortcutCustomIcon}
                  onChange={(event) => {
                    setShortcutCustomIcon(event.target.value);
                    setPreviewFailed(false);
                    if (error) setError("");
                  }}
                  placeholder={
                    shortcutCustomIcon.startsWith("data:")
                      ? "Uploaded image selected (or paste URL)"
                      : "https://example.com/icon.png"
                  }
                  className="border-input bg-background focus-visible:ring-ring w-full rounded-md border px-2 py-1 text-xs outline-none focus-visible:ring-2"
                />
              </div>
            )}
          </div>

          {error && (
            <p role="alert" className="text-destructive text-[11px]">
              {error}
            </p>
          )}
          <div className="flex justify-end gap-1">
            <Button type="button" size="sm" variant="ghost" onClick={onClose}>
              Cancel
            </Button>
            <Button
              type="submit"
              size="sm"
              disabled={busy}
              disabledReason="Loading image…"
              data-slot="freeform-shortcut-save"
            >
              {view === "create-shortcut" ? "Add" : "Save"}
            </Button>
          </div>
        </form>
      )}

      {target.kind === "folder" && view === "rename-folder" && (
        <form
          className="space-y-2 p-2"
          onSubmit={(event) => {
            event.preventDefault();
            onRenameFolder(target.folder.id, draftName);
            onClose();
          }}
        >
          <label className="block text-xs font-medium" htmlFor="freeform-folder-rename">
            Folder name
          </label>
          <input
            id="freeform-folder-rename"
            data-slot="freeform-rename-input"
            type="text"
            value={draftName}
            onChange={(event) => setDraftName(event.target.value)}
            placeholder="New folder"
            className="border-input bg-background focus-visible:ring-ring w-full rounded-md border px-2 py-1 text-sm outline-none focus-visible:ring-2"
          />
          <div className="flex justify-end gap-1">
            <Button type="button" size="sm" variant="ghost" onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" size="sm" data-slot="freeform-rename-save">
              Save
            </Button>
          </div>
        </form>
      )}

      {target.kind === "folder" && view === "menu" && (
        <>
          <button
            role="menuitem"
            type="button"
            data-slot="freeform-menu-open-folder"
            className={itemClass}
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
            className={itemClass}
            onClick={() => {
              setDraftName(target.folder.name);
              setView("rename-folder");
            }}
          >
            <Pencil aria-hidden="true" className="size-3.5" />
            Set custom name
          </button>
          <div role="separator" className="bg-border my-1 h-px" />
          <button
            role="menuitem"
            type="button"
            data-slot="freeform-menu-delete-folder"
            className={`${itemClass} text-destructive hover:text-destructive`}
            onClick={() => {
              onDeleteFolder(target.folder.id);
              onClose();
            }}
          >
            <Trash2 aria-hidden="true" className="size-3.5" />
            Delete folder
          </button>
        </>
      )}

      {target.kind === "background" && view === "set-bg" && (
        <form
          className="space-y-2.5 p-2"
          onSubmit={(event) => {
            event.preventDefault();
            const valid = validateBackgroundImage(draftBgUrl);
            if (!valid) {
              setError("Enter a valid http(s) image URL or upload an image.");
              return;
            }
            const result = onSetBackgroundImage(valid);
            if (result.ok) {
              onClose();
            } else {
              setError(result.error ?? "Could not save background image.");
            }
          }}
        >
          <div className="flex items-center justify-between">
            <span className="text-xs font-medium">Background image</span>
            {backgroundImage && (
              <button
                type="button"
                data-slot="freeform-bg-clear-inline"
                className="text-muted-foreground hover:text-destructive text-[11px] underline underline-offset-2"
                onClick={() => {
                  onSetBackgroundImage(null);
                  onClose();
                }}
              >
                Remove
              </button>
            )}
          </div>
          <input
            ref={fileInputRef}
            type="file"
            accept="image/*"
            data-slot="freeform-bg-file-input"
            className="hidden"
            onChange={handleFileChange}
          />
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={busy}
            disabledReason="Loading image…"
            data-slot="freeform-bg-upload"
            className="w-full gap-1.5 text-xs"
            onClick={() => fileInputRef.current?.click()}
          >
            <Upload aria-hidden="true" className="size-3.5" />
            {busy ? "Loading image…" : "Upload image…"}
          </Button>
          <div className="space-y-1">
            <label className="text-muted-foreground block text-[11px]" htmlFor="freeform-bg-url">
              Or paste image URL
            </label>
            <input
              id="freeform-bg-url"
              data-slot="freeform-bg-url-input"
              type="text"
              value={draftBgUrl}
              onChange={(event) => {
                setDraftBgUrl(event.target.value);
                if (error) setError("");
              }}
              placeholder="https://example.com/wallpaper.jpg"
              className="border-input bg-background focus-visible:ring-ring w-full rounded-md border px-2 py-1 text-xs outline-none focus-visible:ring-2"
            />
          </div>
          {error && (
            <p role="alert" className="text-destructive text-[11px]">
              {error}
            </p>
          )}
          <div className="flex justify-end gap-1">
            <Button type="button" size="sm" variant="ghost" onClick={onClose}>
              Cancel
            </Button>
            <Button
              type="submit"
              size="sm"
              disabled={busy}
              disabledReason="Loading image…"
              data-slot="freeform-bg-save"
            >
              Apply
            </Button>
          </div>
        </form>
      )}

      {target.kind === "background" && view === "menu" && (
        <>
          <button
            role="menuitem"
            type="button"
            data-slot="freeform-menu-set-bg"
            className={itemClass}
            onClick={() => {
              setDraftBgUrl(
                backgroundImage && !backgroundImage.startsWith("data:") ? backgroundImage : "",
              );
              setError("");
              setView("set-bg");
            }}
          >
            <Image aria-hidden="true" className="size-3.5" />
            Set background image
          </button>
          {backgroundImage && (
            <button
              role="menuitem"
              type="button"
              data-slot="freeform-menu-remove-bg"
              className={itemClass}
              onClick={() => {
                onSetBackgroundImage(null);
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
            className={itemClass}
            onClick={() => {
              setShortcutUrl("");
              setShortcutName("");
              setShortcutIconMode("auto");
              setShortcutCustomIcon("");
              setPreviewFailed(false);
              setError("");
              setView("create-shortcut");
            }}
          >
            <Link2 aria-hidden="true" className="size-3.5" />
            Add custom icon
          </button>
          <button
            role="menuitem"
            type="button"
            data-slot="freeform-menu-new-folder"
            className={itemClass}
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
                className={itemClass}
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
                className={itemClass}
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
                className={itemClass}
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
      )}
    </div>,
    document.body,
  );
}

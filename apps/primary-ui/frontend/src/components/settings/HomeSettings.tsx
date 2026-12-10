import { useMemo, useRef, useState, type ChangeEvent, type DragEvent } from "react";
import { useQuery } from "@tanstack/react-query";
import {
  ArrowDown,
  ArrowUp,
  Check,
  Eye,
  EyeOff,
  Folder,
  Globe,
  GripVertical,
  Image,
  ImageOff,
  LayoutDashboard,
  LayoutGrid,
  Link2,
  Pencil,
  Plus,
  RotateCcw,
  Trash2,
  Upload,
  X,
} from "lucide-react";

import { Button, cn, SettingsSection } from "@design-system/ui";

import { useChatSelection } from "../../lib/app-chat-selection";
import { hasSource } from "../../lib/app-chat-sources";
import {
  getFleetMachines,
  getLocalApps,
  savedFleetMachines,
  savedLocalApps,
  type HomeApp,
  type HomeMachine,
} from "../../lib/home-apps";
import {
  autoShortcutIconUrls,
  createCustomShortcut,
  defaultShortcutName,
  deleteCustomShortcut,
  deleteFolder,
  folderIdFromKey,
  folderItemKey,
  hideAppKey,
  isFolderItemKey,
  normalizeShortcutUrl,
  prepareBackgroundImageFile,
  prepareShortcutIconFile,
  readBackgroundImage,
  readCustomNames,
  readCustomShortcuts,
  readFreeformFolders,
  readFreeformOrder,
  readFreeformPositions,
  readHiddenApps,
  readHomeMode,
  renameFolder,
  reorderItemKeys,
  resolveShortcutIconUrls,
  setCustomAppName,
  shortcutIdFromKey,
  shortcutItemKey,
  unhideAppKey,
  updateCustomShortcut,
  validateBackgroundImage,
  visualItemOrder,
  writeBackgroundImage,
  writeCustomNames,
  writeCustomShortcuts,
  writeFreeformFolders,
  writeFreeformOrder,
  writeFreeformPositions,
  writeHiddenApps,
  writeHomeMode,
  type CustomAppNames,
  type CustomShortcut,
  type CustomShortcutIconMode,
  type FreeformPositions,
  type HomeFolder,
  type HomeMode,
} from "../../lib/home-layout";

function appInitials(name: string) {
  const words = name.trim().split(/\s+/);
  return (
    words.length > 1 ? `${words[0][0]}${words[words.length - 1][0]}` : name.slice(0, 2)
  ).toUpperCase();
}

function SmallItemIcon({ app, folder }: { app?: HomeApp; folder?: HomeFolder }) {
  const [stage, setStage] = useState<0 | 1 | 2>(0);
  if (folder) {
    return (
      <span className="icon-glass icon-glass-sm bg-muted border-border/60 flex size-8 shrink-0 items-center justify-center rounded-lg border">
        <Folder className="text-muted-foreground size-4" aria-hidden="true" />
      </span>
    );
  }
  if (!app) return null;
  const Icon = app.icon;
  const activeUrl = stage === 0 ? app.iconUrl : stage === 1 ? (app.fallbackIconUrl ?? null) : null;
  return (
    <span className="icon-glass icon-glass-sm bg-muted flex size-8 shrink-0 items-center justify-center overflow-hidden rounded-lg">
      {activeUrl ? (
        <img
          src={activeUrl}
          alt=""
          draggable={false}
          className="size-full object-contain"
          decoding="async"
          referrerPolicy="no-referrer"
          onError={() => setStage((current) => (current === 0 && app.fallbackIconUrl ? 1 : 2))}
        />
      ) : Icon ? (
        <Icon className="size-4" aria-hidden="true" />
      ) : (
        <span className="text-[10px] font-semibold tracking-tight" aria-hidden="true">
          {appInitials(app.name)}
        </span>
      )}
    </span>
  );
}

export function HomeSettings() {
  const { sources } = useChatSelection();
  const [saved] = useState(() => ({ local: savedLocalApps(), fleet: savedFleetMachines() }));
  const local = useQuery({
    queryKey: ["home-apps", "local"],
    queryFn: ({ signal }) => getLocalApps(signal),
    refetchInterval: 30000,
    retry: false,
    initialData: saved.local?.data,
    initialDataUpdatedAt: saved.local?.savedAt,
  });
  const fleet = useQuery({
    queryKey: ["home-apps", "fleet"],
    queryFn: ({ signal }) => getFleetMachines(signal),
    refetchInterval: 30000,
    retry: false,
    initialData: saved.fleet?.data,
    initialDataUpdatedAt: saved.fleet?.savedAt,
  });

  const [homeMode, setHomeMode] = useState<HomeMode>(() => readHomeMode());
  const [backgroundImage, setBackgroundImage] = useState<string | null>(() =>
    readBackgroundImage(),
  );
  const [bgUrlDraft, setBgUrlDraft] = useState(() => {
    const existing = readBackgroundImage();
    return existing && !existing.startsWith("data:") ? existing : "";
  });
  const [bgError, setBgError] = useState("");
  const [bgBusy, setBgBusy] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const [savedOrder, setSavedOrder] = useState<string[]>(() => readFreeformOrder());
  const [savedPositions, setSavedPositions] = useState<FreeformPositions>(() =>
    readFreeformPositions(),
  );
  const [folders, setFolders] = useState<HomeFolder[]>(() => readFreeformFolders());
  const [customShortcuts, setCustomShortcuts] = useState<CustomShortcut[]>(() =>
    readCustomShortcuts(),
  );
  const [customNames, setCustomNames] = useState<CustomAppNames>(() => readCustomNames());
  const [hiddenApps, setHiddenApps] = useState<string[]>(() => readHiddenApps());

  const [editingShortcutId, setEditingShortcutId] = useState<string | null>(null);
  const [shortcutUrl, setShortcutUrl] = useState("");
  const [shortcutName, setShortcutName] = useState("");
  const [shortcutIconMode, setShortcutIconMode] = useState<CustomShortcutIconMode>("auto");
  const [shortcutCustomIcon, setShortcutCustomIcon] = useState("");
  const [shortcutPreviewFailed, setShortcutPreviewFailed] = useState(false);
  const [shortcutError, setShortcutError] = useState("");
  const [shortcutBusy, setShortcutBusy] = useState(false);
  const iconFileInputRef = useRef<HTMLInputElement>(null);

  const [editingKey, setEditingKey] = useState<string | null>(null);
  const [editingDraft, setEditingDraft] = useState("");
  const [dragKey, setDragKey] = useState<string | null>(null);
  const [dragOverKey, setDragOverKey] = useState<string | null>(null);

  const machines: HomeMachine[] = [
    { id: "", label: "This machine", locked: false, apps: local.data ?? [] },
    ...(fleet.data ?? []),
  ];
  const shown = machines.filter((item) => hasSource(sources, item.id));
  const shortcutApps = useMemo<HomeApp[]>(
    () =>
      customShortcuts.map((shortcut) => {
        const icons = resolveShortcutIconUrls(shortcut);
        return {
          id: shortcut.id,
          key: shortcutItemKey(shortcut.id),
          name: shortcut.name,
          description: shortcut.url,
          source: "",
          href: shortcut.url,
          icon: Globe,
          iconUrl: icons.primary,
          fallbackIconUrl: icons.fallback,
        };
      }),
    [customShortcuts],
  );
  const shortcutsById = useMemo(
    () => new Map(customShortcuts.map((item) => [item.id, item])),
    [customShortcuts],
  );
  const shownApps = [...shown.flatMap((item) => item.apps), ...shortcutApps];
  const appsByKey = useMemo(() => new Map(shownApps.map((item) => [item.key, item])), [shownApps]);
  const foldersById = useMemo(
    () => new Map(folders.map((folder) => [folder.id, folder])),
    [folders],
  );
  const folderedAppKeys = useMemo(
    () => new Set(folders.flatMap((folder) => folder.appKeys)),
    [folders],
  );
  const desktopApps = useMemo(
    () => shownApps.filter((item) => !folderedAppKeys.has(item.key)),
    [shownApps, folderedAppKeys],
  );
  const rawItemKeys = useMemo(
    () => [
      ...folders.map((folder) => folderItemKey(folder.id)),
      ...desktopApps.map((item) => item.key),
    ],
    [folders, desktopApps],
  );
  const orderedKeys = useMemo(
    () => visualItemOrder(rawItemKeys, savedOrder, savedPositions),
    [rawItemKeys, savedOrder, savedPositions],
  );

  const hiddenSet = useMemo(() => new Set(hiddenApps), [hiddenApps]);
  const hiddenCount = useMemo(
    () => shownApps.filter((item) => hiddenSet.has(item.key)).length,
    [shownApps, hiddenSet],
  );

  const hasCustomOrder = savedOrder.length > 0 || Object.keys(savedPositions).length > 0;
  const hasCustomizations =
    homeMode !== "freeform" ||
    Boolean(backgroundImage) ||
    hasCustomOrder ||
    Object.keys(customNames).length > 0 ||
    hiddenApps.length > 0 ||
    customShortcuts.length > 0;

  function handleChangeMode(next: HomeMode) {
    setHomeMode(next);
    writeHomeMode(next);
  }

  const normalizedDraftUrl = normalizeShortcutUrl(shortcutUrl);
  const autoDraftIcons = normalizedDraftUrl ? autoShortcutIconUrls(normalizedDraftUrl) : null;
  const shortcutPreviewUrl =
    shortcutIconMode === "custom"
      ? validateBackgroundImage(shortcutCustomIcon)
      : (autoDraftIcons?.primary ?? null);
  const shortcutPlaceholderName = normalizedDraftUrl
    ? defaultShortcutName(normalizedDraftUrl)
    : "GitHub";

  function resetShortcutForm() {
    setEditingShortcutId(null);
    setShortcutUrl("");
    setShortcutName("");
    setShortcutIconMode("auto");
    setShortcutCustomIcon("");
    setShortcutPreviewFailed(false);
    setShortcutError("");
  }

  async function handleShortcutIconUpload(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    if (!file.type.startsWith("image/")) {
      setShortcutError("Please choose an image file.");
      return;
    }
    setShortcutBusy(true);
    setShortcutError("");
    try {
      const dataUrl = await prepareShortcutIconFile(file);
      setShortcutIconMode("custom");
      setShortcutCustomIcon(dataUrl);
      setShortcutPreviewFailed(false);
    } catch {
      setShortcutError("Could not read this image file.");
    } finally {
      setShortcutBusy(false);
    }
  }

  function handleSaveShortcut() {
    const payload = {
      url: shortcutUrl,
      name: shortcutName,
      iconMode: shortcutIconMode,
      customIconUrl: shortcutIconMode === "custom" ? shortcutCustomIcon : null,
    };
    if (editingShortcutId) {
      const updated = updateCustomShortcut(customShortcuts, editingShortcutId, payload);
      if ("error" in updated) {
        setShortcutError(updated.error);
        return;
      }
      const savedResult = writeCustomShortcuts(updated.shortcuts);
      if (!savedResult.ok) {
        setShortcutError(savedResult.error ?? "Could not save custom icon.");
        return;
      }
      setCustomShortcuts(updated.shortcuts);
      resetShortcutForm();
      return;
    }
    const created = createCustomShortcut(customShortcuts, payload);
    if ("error" in created) {
      setShortcutError(created.error);
      return;
    }
    const savedResult = writeCustomShortcuts(created.shortcuts);
    if (!savedResult.ok) {
      setShortcutError(savedResult.error ?? "Could not save custom icon.");
      return;
    }
    setCustomShortcuts(created.shortcuts);
    resetShortcutForm();
  }

  function handleEditShortcut(shortcut: CustomShortcut) {
    setEditingShortcutId(shortcut.id);
    setShortcutUrl(shortcut.url);
    setShortcutName(shortcut.name);
    setShortcutIconMode(shortcut.iconMode);
    setShortcutCustomIcon(shortcut.customIconUrl ?? "");
    setShortcutPreviewFailed(false);
    setShortcutError("");
  }

  function handleDeleteShortcut(shortcutId: string) {
    const next = deleteCustomShortcut(customShortcuts, shortcutId);
    writeCustomShortcuts(next);
    setCustomShortcuts(next);
    if (editingShortcutId === shortcutId) resetShortcutForm();
    const key = shortcutItemKey(shortcutId);
    if (savedOrder.includes(key)) {
      const nextOrder = savedOrder.filter((k) => k !== key);
      setSavedOrder(nextOrder);
      writeFreeformOrder(nextOrder);
    }
    if (Object.hasOwn(customNames, key)) {
      const nextNames = { ...customNames };
      delete nextNames[key];
      setCustomNames(nextNames);
      writeCustomNames(nextNames);
    }
    if (hiddenApps.includes(key)) {
      const nextHidden = hiddenApps.filter((k) => k !== key);
      setHiddenApps(nextHidden);
      writeHiddenApps(nextHidden);
    }
  }

  function applyBackground(nextUrl: string | null) {
    const result = writeBackgroundImage(nextUrl);
    if (result.ok) {
      const stored = nextUrl ? readBackgroundImage() : null;
      setBackgroundImage(stored);
      setBgUrlDraft(stored && !stored.startsWith("data:") ? stored : "");
      setBgError("");
    } else {
      setBgError(result.error ?? "Could not save background image.");
    }
  }

  async function handleFileUpload(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    if (!file.type.startsWith("image/")) {
      setBgError("Please choose an image file.");
      return;
    }
    setBgBusy(true);
    setBgError("");
    try {
      const dataUrl = await prepareBackgroundImageFile(file);
      applyBackground(dataUrl);
    } catch {
      setBgError("Could not read this image file.");
    } finally {
      setBgBusy(false);
    }
  }

  function commitOrder(nextOrder: string[]) {
    setSavedOrder(nextOrder);
    writeFreeformOrder(nextOrder);
    if (Object.keys(savedPositions).length > 0) {
      setSavedPositions({});
      writeFreeformPositions({});
    }
  }

  function moveItem(fromIndex: number, toIndex: number) {
    const next = reorderItemKeys(orderedKeys, fromIndex, toIndex);
    commitOrder(next);
  }

  function handleResetOrder() {
    setSavedOrder([]);
    writeFreeformOrder([]);
    setSavedPositions({});
    writeFreeformPositions({});
  }

  function handleToggleHidden(appKey: string) {
    setHiddenApps((current) => {
      const next = current.includes(appKey)
        ? unhideAppKey(current, appKey)
        : hideAppKey(current, appKey);
      writeHiddenApps(next);
      return next;
    });
  }

  function handleUnhideAll() {
    setHiddenApps([]);
    writeHiddenApps([]);
  }

  function handleSaveName(itemKey: string) {
    if (isFolderItemKey(itemKey)) {
      const id = folderIdFromKey(itemKey);
      if (id) {
        setFolders((current) => {
          const next = renameFolder(current, id, editingDraft);
          writeFreeformFolders(next);
          return next;
        });
      }
    } else {
      const app = appsByKey.get(itemKey);
      setCustomNames((current) => {
        const next = setCustomAppName(current, itemKey, editingDraft, app?.name);
        writeCustomNames(next);
        return next;
      });
    }
    setEditingKey(null);
    setEditingDraft("");
  }

  function handleResetAppName(appKey: string, originalName: string) {
    setCustomNames((current) => {
      const next = setCustomAppName(current, appKey, "", originalName);
      writeCustomNames(next);
      return next;
    });
  }

  function handleDeleteFolder(folderId: string) {
    setFolders((current) => {
      const next = deleteFolder(current, folderId);
      writeFreeformFolders(next);
      return next;
    });
    const key = folderItemKey(folderId);
    if (savedOrder.includes(key)) {
      const nextOrder = savedOrder.filter((k) => k !== key);
      setSavedOrder(nextOrder);
      writeFreeformOrder(nextOrder);
    }
  }

  function handleResetAll() {
    handleChangeMode("freeform");
    applyBackground(null);
    handleResetOrder();
    setCustomNames({});
    writeCustomNames({});
    setHiddenApps([]);
    writeHiddenApps([]);
    setCustomShortcuts([]);
    writeCustomShortcuts([]);
    resetShortcutForm();
    setEditingKey(null);
  }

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
      moveItem(fromIndex, toIndex);
    }
  }

  function handleDragEnd() {
    setDragKey(null);
    setDragOverKey(null);
  }

  return (
    <SettingsSection
      title="Home desktop"
      description="Customize the Freeform Home background, element order, custom names, and visibility. Saved in this browser's local storage only."
      actions={
        <Button
          type="button"
          variant="outline"
          size="sm"
          data-slot="home-settings-reset-all"
          disabled={!hasCustomizations}
          disabledReason="All Home desktop settings are already at their defaults."
          onClick={handleResetAll}
        >
          <RotateCcw className="size-3.5" aria-hidden="true" />
          Reset defaults
        </Button>
      }
    >
      <div className="space-y-6">
        <div
          data-slot="home-settings-mode"
          className="flex flex-wrap items-center justify-between gap-4 rounded-xl border px-4 py-3.5"
        >
          <div className="min-w-0">
            <h4 className="text-sm font-medium">Layout mode</h4>
            <p className="text-muted-foreground mt-0.5 text-xs leading-relaxed">
              Choose Freeform for a draggable desktop with folders and wallpaper, or Strict for a
              searchable grid.
            </p>
          </div>
          <div
            role="group"
            aria-label="Home layout mode"
            data-slot="home-mode-switch"
            className="bg-muted/70 border-border/60 inline-flex shrink-0 items-center rounded-lg border p-0.5"
          >
            <button
              type="button"
              data-slot="home-mode-freeform"
              aria-pressed={homeMode === "freeform"}
              onClick={() => handleChangeMode("freeform")}
              className={cn(
                "focus-visible:ring-ring inline-flex h-8 items-center gap-1.5 rounded-md px-3 text-xs font-medium transition-colors outline-none focus-visible:ring-2",
                homeMode === "freeform"
                  ? "bg-background text-foreground shadow-xs"
                  : "text-muted-foreground hover:text-foreground",
              )}
            >
              <LayoutDashboard className="size-3.5" aria-hidden="true" />
              Freeform
            </button>
            <button
              type="button"
              data-slot="home-mode-strict"
              aria-pressed={homeMode === "strict"}
              onClick={() => handleChangeMode("strict")}
              className={cn(
                "focus-visible:ring-ring inline-flex h-8 items-center gap-1.5 rounded-md px-3 text-xs font-medium transition-colors outline-none focus-visible:ring-2",
                homeMode === "strict"
                  ? "bg-background text-foreground shadow-xs"
                  : "text-muted-foreground hover:text-foreground",
              )}
            >
              <LayoutGrid className="size-3.5" aria-hidden="true" />
              Strict
            </button>
          </div>
        </div>

        <div data-slot="home-settings-background" className="overflow-hidden rounded-xl border">
          <div className="bg-muted/30 flex flex-wrap items-center justify-between gap-3 border-b px-4 py-3">
            <div>
              <h4 className="text-sm font-medium">Background image</h4>
              <p className="text-muted-foreground mt-0.5 text-xs">
                Shown behind icons in Freeform mode on this browser.
              </p>
            </div>
            {backgroundImage && (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                data-slot="home-settings-bg-remove"
                className="text-muted-foreground hover:text-destructive h-8 gap-1.5 text-xs"
                onClick={() => applyBackground(null)}
              >
                <ImageOff className="size-3.5" aria-hidden="true" />
                Remove background
              </Button>
            )}
          </div>

          <div className="space-y-4 p-4">
            <div className="flex flex-col gap-4 sm:flex-row sm:items-center">
              <div
                data-slot="home-settings-bg-preview"
                data-has-image={backgroundImage ? "true" : "false"}
                className="bg-muted/50 border-border/80 relative flex h-24 w-full shrink-0 items-center justify-center overflow-hidden rounded-lg border bg-cover bg-center sm:w-44"
                style={
                  backgroundImage
                    ? { backgroundImage: `url(${JSON.stringify(backgroundImage)})` }
                    : undefined
                }
              >
                {!backgroundImage && (
                  <div className="text-muted-foreground flex flex-col items-center gap-1 text-xs">
                    <Image className="size-4" aria-hidden="true" />
                    <span>No background</span>
                  </div>
                )}
              </div>

              <div className="min-w-0 flex-1 space-y-3">
                <div className="flex flex-wrap items-center gap-2">
                  <input
                    ref={fileInputRef}
                    type="file"
                    accept="image/*"
                    data-slot="home-settings-bg-file"
                    className="hidden"
                    onChange={handleFileUpload}
                  />
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={bgBusy}
                    disabledReason="Loading image…"
                    data-slot="home-settings-bg-upload"
                    className="gap-1.5"
                    onClick={() => fileInputRef.current?.click()}
                  >
                    <Upload className="size-3.5" aria-hidden="true" />
                    {bgBusy ? "Loading image…" : "Upload image…"}
                  </Button>
                </div>

                <form
                  className="flex flex-col gap-2 sm:flex-row"
                  onSubmit={(event) => {
                    event.preventDefault();
                    const valid = validateBackgroundImage(bgUrlDraft);
                    if (!valid) {
                      setBgError("Enter a valid http(s) image URL or upload an image file.");
                      return;
                    }
                    applyBackground(valid);
                  }}
                >
                  <input
                    type="text"
                    aria-label="Background image URL"
                    data-slot="home-settings-bg-url"
                    value={bgUrlDraft}
                    onChange={(event) => {
                      setBgUrlDraft(event.target.value);
                      if (bgError) setBgError("");
                    }}
                    placeholder="https://example.com/wallpaper.jpg"
                    className="border-input bg-background focus-visible:ring-ring h-9 min-w-0 flex-1 rounded-md border px-2.5 text-sm outline-none focus-visible:ring-2"
                  />
                  <Button
                    type="submit"
                    size="sm"
                    disabled={bgBusy}
                    disabledReason="Loading image…"
                    data-slot="home-settings-bg-apply"
                    className="h-9 shrink-0"
                  >
                    Apply URL
                  </Button>
                </form>

                {bgError && (
                  <p role="alert" className="text-destructive text-xs">
                    {bgError}
                  </p>
                )}
              </div>
            </div>
          </div>
        </div>

        <div data-slot="home-settings-shortcuts" className="overflow-hidden rounded-xl border">
          <div className="bg-muted/30 flex flex-wrap items-center justify-between gap-3 border-b px-4 py-3">
            <div>
              <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                <h4 className="text-sm font-medium">Custom URL icons</h4>
                {customShortcuts.length > 0 && (
                  <span className="text-muted-foreground text-xs tabular-nums">
                    {customShortcuts.length} {customShortcuts.length === 1 ? "icon" : "icons"}
                  </span>
                )}
              </div>
              <p className="text-muted-foreground mt-0.5 text-xs">
                Add any URL to your desktop with automatic favicon loading or a custom icon image.
              </p>
            </div>
            {editingShortcutId && (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="h-8 text-xs"
                onClick={resetShortcutForm}
              >
                Cancel edit
              </Button>
            )}
          </div>

          <form
            className="space-y-4 p-4"
            onSubmit={(event) => {
              event.preventDefault();
              handleSaveShortcut();
            }}
          >
            <div className="flex flex-col gap-4 sm:flex-row sm:items-start">
              <div className="icon-glass bg-muted/60 border-border/80 flex size-16 shrink-0 items-center justify-center overflow-hidden rounded-2xl border">
                {shortcutPreviewUrl && !shortcutPreviewFailed ? (
                  <img
                    src={shortcutPreviewUrl}
                    alt=""
                    data-slot="home-settings-shortcut-preview"
                    className="size-full object-contain"
                    referrerPolicy="no-referrer"
                    onError={() => setShortcutPreviewFailed(true)}
                  />
                ) : (
                  <Globe className="text-muted-foreground size-7" aria-hidden="true" />
                )}
              </div>

              <div className="min-w-0 flex-1 space-y-3">
                <div className="grid gap-3 sm:grid-cols-2">
                  <div className="space-y-1">
                    <label
                      className="block text-xs font-medium"
                      htmlFor="home-settings-shortcut-url"
                    >
                      URL
                    </label>
                    <input
                      id="home-settings-shortcut-url"
                      data-slot="home-settings-shortcut-url"
                      type="text"
                      value={shortcutUrl}
                      onChange={(event) => {
                        setShortcutUrl(event.target.value);
                        setShortcutPreviewFailed(false);
                        if (shortcutError) setShortcutError("");
                      }}
                      placeholder="https://github.com"
                      className="border-input bg-background focus-visible:ring-ring h-9 w-full rounded-md border px-2.5 text-sm outline-none focus-visible:ring-2"
                    />
                  </div>

                  <div className="space-y-1">
                    <label
                      className="block text-xs font-medium"
                      htmlFor="home-settings-shortcut-name"
                    >
                      Name <span className="text-muted-foreground font-normal">(optional)</span>
                    </label>
                    <input
                      id="home-settings-shortcut-name"
                      data-slot="home-settings-shortcut-name"
                      type="text"
                      value={shortcutName}
                      onChange={(event) => setShortcutName(event.target.value)}
                      placeholder={shortcutPlaceholderName}
                      className="border-input bg-background focus-visible:ring-ring h-9 w-full rounded-md border px-2.5 text-sm outline-none focus-visible:ring-2"
                    />
                  </div>
                </div>

                <div className="flex flex-wrap items-center gap-3">
                  <div
                    role="group"
                    aria-label="Icon source"
                    className="bg-muted inline-flex items-center rounded-lg p-0.5 text-xs"
                  >
                    <button
                      type="button"
                      data-slot="home-settings-shortcut-mode-auto"
                      aria-pressed={shortcutIconMode === "auto"}
                      onClick={() => {
                        setShortcutIconMode("auto");
                        setShortcutPreviewFailed(false);
                        if (shortcutError) setShortcutError("");
                      }}
                      className={cn(
                        "rounded-md px-2.5 py-1 font-medium transition-colors",
                        shortcutIconMode === "auto"
                          ? "bg-background text-foreground shadow-xs"
                          : "text-muted-foreground hover:text-foreground",
                      )}
                    >
                      Auto icon
                    </button>
                    <button
                      type="button"
                      data-slot="home-settings-shortcut-mode-custom"
                      aria-pressed={shortcutIconMode === "custom"}
                      onClick={() => {
                        setShortcutIconMode("custom");
                        setShortcutPreviewFailed(false);
                        if (shortcutError) setShortcutError("");
                      }}
                      className={cn(
                        "rounded-md px-2.5 py-1 font-medium transition-colors",
                        shortcutIconMode === "custom"
                          ? "bg-background text-foreground shadow-xs"
                          : "text-muted-foreground hover:text-foreground",
                      )}
                    >
                      Custom icon
                    </button>
                  </div>

                  {shortcutIconMode === "custom" && (
                    <>
                      <input
                        ref={iconFileInputRef}
                        type="file"
                        accept="image/*"
                        data-slot="home-settings-shortcut-file"
                        className="hidden"
                        onChange={handleShortcutIconUpload}
                      />
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        disabled={shortcutBusy}
                        disabledReason="Loading image…"
                        data-slot="home-settings-shortcut-upload"
                        className="h-8 gap-1.5 text-xs"
                        onClick={() => iconFileInputRef.current?.click()}
                      >
                        <Upload className="size-3.5" aria-hidden="true" />
                        {shortcutBusy ? "Loading…" : "Upload icon…"}
                      </Button>
                    </>
                  )}
                </div>

                {shortcutIconMode === "custom" && (
                  <input
                    type="text"
                    aria-label="Custom icon image URL"
                    data-slot="home-settings-shortcut-icon-url"
                    value={shortcutCustomIcon.startsWith("data:") ? "" : shortcutCustomIcon}
                    onChange={(event) => {
                      setShortcutCustomIcon(event.target.value);
                      setShortcutPreviewFailed(false);
                      if (shortcutError) setShortcutError("");
                    }}
                    placeholder={
                      shortcutCustomIcon.startsWith("data:")
                        ? "Uploaded image selected (or paste a different image URL)"
                        : "https://example.com/icon.png"
                    }
                    className="border-input bg-background focus-visible:ring-ring h-9 w-full rounded-md border px-2.5 text-sm outline-none focus-visible:ring-2"
                  />
                )}

                {shortcutError && (
                  <p role="alert" className="text-destructive text-xs">
                    {shortcutError}
                  </p>
                )}

                <div className="flex items-center gap-2">
                  <Button
                    type="submit"
                    size="sm"
                    disabled={shortcutBusy}
                    disabledReason="Loading image…"
                    data-slot="home-settings-shortcut-submit"
                    className="gap-1.5"
                  >
                    <Plus className="size-3.5" aria-hidden="true" />
                    {editingShortcutId ? "Save icon" : "Add icon"}
                  </Button>
                </div>
              </div>
            </div>
          </form>
        </div>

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
                Drag rows or use the arrows to reorder, rename, or hide items. Order is browser-only
                and stored in local storage.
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
                  onClick={handleUnhideAll}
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
                  onClick={handleResetOrder}
                >
                  <RotateCcw className="size-3.5" aria-hidden="true" />
                  Reset order
                </Button>
              )}
            </div>
          </div>

          {orderedKeys.length === 0 ? (
            <p className="text-muted-foreground px-4 py-8 text-center text-sm">
              {local.isPending
                ? "Loading desktop items…"
                : "No apps or folders on this machine yet."}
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
                      className={cn(
                        "flex min-w-0 flex-1 items-center gap-3",
                        isHidden && "opacity-55",
                      )}
                    >
                      <SmallItemIcon app={app} folder={folder} />

                      {isEditing ? (
                        <form
                          className="flex min-w-0 flex-1 items-center gap-1.5"
                          onSubmit={(event) => {
                            event.preventDefault();
                            handleSaveName(key);
                          }}
                        >
                          <input
                            type="text"
                            autoFocus
                            aria-label={`Custom name for ${displayName}`}
                            data-slot="home-settings-rename-input"
                            value={editingDraft}
                            onChange={(event) => setEditingDraft(event.target.value)}
                            onKeyDown={(event) => {
                              if (event.key === "Escape") {
                                setEditingKey(null);
                                setEditingDraft("");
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
                            onClick={() => {
                              setEditingKey(null);
                              setEditingDraft("");
                            }}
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
                              <p className="text-muted-foreground truncate text-xs">
                                {shortcut.url}
                              </p>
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
                          onClick={() => moveItem(index, index - 1)}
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
                          onClick={() => moveItem(index, index + 1)}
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
                          onClick={() => {
                            setEditingKey(key);
                            setEditingDraft(displayName);
                          }}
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
                            onClick={() => handleResetAppName(key, app.name)}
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
                            onClick={() => handleEditShortcut(shortcut)}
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
                            onClick={() => handleToggleHidden(key)}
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
                              onClick={() => handleDeleteFolder(folder.id)}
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
                            onClick={() => handleDeleteShortcut(shortcut.id)}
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
      </div>
    </SettingsSection>
  );
}

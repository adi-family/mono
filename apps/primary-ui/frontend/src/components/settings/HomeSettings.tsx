import { useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Globe, RotateCcw } from "lucide-react";

import { Button, SettingsSection } from "@design-system/ui";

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
  createCustomShortcut,
  deleteCustomShortcut,
  deleteFolder,
  folderIdFromKey,
  folderItemKey,
  hideAppKey,
  isFolderItemKey,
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
  shortcutItemKey,
  unhideAppKey,
  updateCustomShortcut,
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
import { BackgroundAppearancePanel } from "./home-settings/BackgroundAppearancePanel";
import { CustomShortcutsPanel } from "./home-settings/CustomShortcutsPanel";
import { DesktopOrderPanel } from "./home-settings/DesktopOrderPanel";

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

  const [editingKey, setEditingKey] = useState<string | null>(null);
  const [editingDraft, setEditingDraft] = useState("");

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

  function resetShortcutForm() {
    setEditingShortcutId(null);
    setShortcutUrl("");
    setShortcutName("");
    setShortcutIconMode("auto");
    setShortcutCustomIcon("");
    setShortcutPreviewFailed(false);
    setShortcutError("");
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
        <BackgroundAppearancePanel
          homeMode={homeMode}
          onChangeMode={handleChangeMode}
          backgroundImage={backgroundImage}
          bgUrlDraft={bgUrlDraft}
          bgError={bgError}
          onBgUrlDraftChange={setBgUrlDraft}
          onBgErrorChange={setBgError}
          onApplyBackground={applyBackground}
        />

        <CustomShortcutsPanel
          shortcutCount={customShortcuts.length}
          editingShortcutId={editingShortcutId}
          shortcutUrl={shortcutUrl}
          shortcutName={shortcutName}
          shortcutIconMode={shortcutIconMode}
          shortcutCustomIcon={shortcutCustomIcon}
          shortcutPreviewFailed={shortcutPreviewFailed}
          shortcutError={shortcutError}
          onShortcutUrlChange={setShortcutUrl}
          onShortcutNameChange={setShortcutName}
          onShortcutIconModeChange={setShortcutIconMode}
          onShortcutCustomIconChange={setShortcutCustomIcon}
          onShortcutPreviewFailedChange={setShortcutPreviewFailed}
          onShortcutErrorChange={setShortcutError}
          onSaveShortcut={handleSaveShortcut}
          onResetShortcutForm={resetShortcutForm}
        />

        <DesktopOrderPanel
          orderedKeys={orderedKeys}
          hiddenCount={hiddenCount}
          hasCustomOrder={hasCustomOrder}
          isLoading={local.isPending}
          appsByKey={appsByKey}
          foldersById={foldersById}
          shortcutsById={shortcutsById}
          customNames={customNames}
          hiddenSet={hiddenSet}
          editingKey={editingKey}
          editingDraft={editingDraft}
          onStartEdit={(key, currentName) => {
            setEditingKey(key);
            setEditingDraft(currentName);
          }}
          onEditingDraftChange={setEditingDraft}
          onCancelEdit={() => {
            setEditingKey(null);
            setEditingDraft("");
          }}
          onSaveName={handleSaveName}
          onResetAppName={handleResetAppName}
          onMoveItem={moveItem}
          onToggleHidden={handleToggleHidden}
          onUnhideAll={handleUnhideAll}
          onResetOrder={handleResetOrder}
          onEditShortcut={handleEditShortcut}
          onDeleteShortcut={handleDeleteShortcut}
          onDeleteFolder={handleDeleteFolder}
        />
      </div>
    </SettingsSection>
  );
}

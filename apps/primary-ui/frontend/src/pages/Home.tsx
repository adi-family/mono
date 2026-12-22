import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { useNavigate } from "react-router-dom";
import { Globe } from "lucide-react";

import { cn } from "@design-system/ui";

import { FreeformContextMenu, type FreeformContextTarget } from "../components/FreeformContextMenu";
import { QuickActionsPanel } from "../components/QuickActionsPanel";
import {
  buildAppContextTarget,
  buildBackgroundContextTarget,
  buildFolderContextTarget,
} from "../components/home/home-context-menu";
import { HomeFloatingDock } from "../components/home/HomeFloatingDock";
import { HomeFolderModal } from "../components/home/HomeFolderModal";
import { HomeFreeformCanvas } from "../components/home/HomeFreeformCanvas";
import { HomeStrictGrid } from "../components/home/HomeStrictGrid";
import { useHomeGridDrag } from "../components/home/useHomeGridDrag";
import { useHomeLayoutActions } from "../components/home/useHomeLayoutActions";
import { useChatSelection } from "../lib/app-chat-selection";
import { hasSource } from "../lib/app-chat-sources";
import { reportEvent } from "../lib/event-log";
import {
  getFleetMachines,
  getLocalApps,
  savedFleetMachines,
  savedLocalApps,
  type HomeApp,
  type HomeMachine,
} from "../lib/home-apps";
import {
  applyFreeformOrder,
  canvasHeightFor,
  columnsForWidth,
  folderItemKey,
  gridOffsetX,
  readHomeMode,
  resolvePositions,
  resolveShortcutIconUrls,
  shortcutItemKey,
  type HomeFolder,
  type HomeMode,
} from "../lib/home-layout";
import { loadMeta, metaKey, readCachedMeta } from "../lib/onboarding";
import { primaryAgentDraftHref } from "../lib/quick-actions";

export function Home() {
  const { newConversation, sources } = useChatSelection();
  const navigate = useNavigate();
  const [mode] = useState<HomeMode>(() => readHomeMode());
  const layout = useHomeLayoutActions();
  const [contextMenu, setContextMenu] = useState<FreeformContextTarget | null>(null);
  const [query, setQuery] = useState("");
  const canvasRef = useRef<HTMLUListElement>(null);
  const [canvasWidth, setCanvasWidth] = useState(() =>
    typeof window !== "undefined" ? Math.min(1280, Math.max(320, window.innerWidth - 96)) : 960,
  );

  // Home opens with the catalogs this browser last read and refreshes them in the background:
  // the first frame already has the apps, and a refresh only changes what really changed.
  const [saved] = useState(() => ({
    local: savedLocalApps(),
    fleet: savedFleetMachines(),
    meta: readCachedMeta(),
  }));
  const metaQuery = useQuery({
    queryKey: metaKey(),
    queryFn: loadMeta(),
    staleTime: 30_000,
    retry: false,
    initialData: saved.meta?.data,
    initialDataUpdatedAt: saved.meta?.savedAt,
  });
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
  const machines: HomeMachine[] = [
    { id: "", label: "This machine", locked: false, apps: local.data ?? [] },
    ...(fleet.data ?? []),
  ];
  // The topbar machine selector decides whose apps are listed, exactly as it does for the chats.
  const remote = sources.nodes.length > 0;
  const shown = machines.filter((item) => hasSource(sources, item.id));
  const shortcutApps = useMemo<HomeApp[]>(
    () =>
      layout.customShortcuts.map((shortcut) => {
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
    [layout.customShortcuts],
  );
  const shortcutsById = useMemo(
    () => new Map(layout.customShortcuts.map((item) => [item.id, item])),
    [layout.customShortcuts],
  );
  const rawShownApps = [...shown.flatMap((item) => item.apps), ...shortcutApps];
  const originalNamesByKey = useMemo(
    () => new Map(rawShownApps.map((item) => [item.key, item.name])),
    [rawShownApps],
  );
  const shownApps = useMemo(
    () =>
      rawShownApps.map((item) =>
        layout.customNames[item.key] ? { ...item, name: layout.customNames[item.key] } : item,
      ),
    [rawShownApps, layout.customNames],
  );
  const search = mode === "strict" ? query.trim().toLowerCase() : "";
  const apps = search
    ? shownApps.filter((app) =>
        `${app.name} ${originalNamesByKey.get(app.key) ?? ""} ${app.description} ${app.source || "This machine"}`
          .toLowerCase()
          .includes(search),
      )
    : shownApps;
  const loading = (sources.local && local.isPending) || (remote && fleet.isPending);
  const localError = sources.local && local.isError ? local.error.message : null;
  const fleetError = remote && fleet.isError ? fleet.error.message : null;
  // A machine's trouble in a saved catalog is old news: it is logged once this visit has read it.
  const issues = shown.filter((item) => item.issue && !item.saved);
  const issueKey = JSON.stringify(issues.map((item) => [item.id, item.issue]));

  // Record catalog and machine issues in the event log instead of showing error texts on Home.
  useEffect(() => {
    for (const item of issues)
      reportEvent({
        level: item.locked ? "info" : "error",
        source: item.id,
        area: "Apps",
        message: item.issue ?? "",
      });
  }, [issueKey]);

  useEffect(() => {
    if (localError) {
      reportEvent({
        level: "error",
        source: "",
        area: "Apps",
        message: localError,
      });
    }
  }, [localError]);

  useEffect(() => {
    if (fleetError) {
      reportEvent({
        level: "error",
        source: "fleet",
        area: "Apps",
        message: fleetError,
      });
    }
  }, [fleetError]);

  useEffect(() => {
    document.title = "Home — ADI";
  }, []);

  // Measure the freeform desktop canvas synchronously before first paint so icons never shift on refresh.
  useLayoutEffect(() => {
    if (mode !== "freeform") return;
    const node = canvasRef.current;
    if (!node) return;
    const update = () => {
      const width = node.clientWidth;
      if (width > 0) setCanvasWidth(width);
    };
    update();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(update);
    observer.observe(node);
    return () => observer.disconnect();
  }, [mode]);

  const appsByKey = useMemo(() => new Map(shownApps.map((item) => [item.key, item])), [shownApps]);
  const hiddenSet = useMemo(() => new Set(layout.hiddenApps), [layout.hiddenApps]);
  const hiddenCount = useMemo(
    () => shownApps.filter((item) => hiddenSet.has(item.key)).length,
    [shownApps, hiddenSet],
  );
  const folderedAppKeys = useMemo(
    () => new Set(layout.folders.flatMap((folder) => folder.appKeys)),
    [layout.folders],
  );
  const desktopApps = useMemo(
    () =>
      shownApps.filter(
        (item) => !folderedAppKeys.has(item.key) && (layout.showHidden || !hiddenSet.has(item.key)),
      ),
    [shownApps, folderedAppKeys, layout.showHidden, hiddenSet],
  );
  const freeformItemKeys = useMemo(
    () =>
      applyFreeformOrder(
        [
          ...layout.folders.map((folder) => folderItemKey(folder.id)),
          ...desktopApps.map((item) => item.key),
        ],
        layout.savedOrder,
      ),
    [layout.folders, desktopApps, layout.savedOrder],
  );

  const columns = useMemo(() => columnsForWidth(canvasWidth), [canvasWidth]);
  const offsetX = useMemo(() => gridOffsetX(canvasWidth, columns), [canvasWidth, columns]);
  const resolvedPositions = useMemo(
    () => resolvePositions(freeformItemKeys, layout.savedPositions, columns),
    [freeformItemKeys, layout.savedPositions, columns],
  );

  const gridDrag = useHomeGridDrag({
    mode,
    resolvedPositions,
    columns,
    offsetX,
    onClearContextMenu: () => setContextMenu(null),
    onAddAppToFolder: layout.handleAddAppToFolder,
    onCreateFolderFromApps: (targetAppKey, draggedAppKey, cell) =>
      layout.handleCreateFolderFromApps(targetAppKey, draggedAppKey, cell, resolvedPositions),
    onMoveItemToCell: (itemKey, col, row) =>
      layout.handleMoveItemToCell(itemKey, col, row, resolvedPositions, columns),
  });

  const displayPositions = gridDrag.drag?.moved
    ? gridDrag.drag.previewPositions
    : resolvedPositions;
  const freeformHeight = useMemo(() => canvasHeightFor(displayPositions, 1), [displayPositions]);
  const hasBackgroundImage = mode === "freeform" && Boolean(layout.backgroundImage);
  const openFolder = layout.openFolderId
    ? (layout.folders.find((f) => f.id === layout.openFolderId) ?? null)
    : null;
  const openFolderApps = openFolder
    ? openFolder.appKeys.flatMap((key) => {
        if (!layout.showHidden && hiddenSet.has(key)) return [];
        const match = appsByKey.get(key);
        return match ? [match] : [];
      })
    : [];

  function openBackgroundContextMenu(event: React.MouseEvent) {
    if (mode !== "freeform") return;
    event.preventDefault();
    setContextMenu(buildBackgroundContextTarget(event, canvasRef.current, columns, offsetX));
  }

  function openAppContextMenu(event: React.MouseEvent, app: HomeApp, folderId?: string) {
    if (mode !== "freeform") return;
    event.preventDefault();
    event.stopPropagation();
    setContextMenu(
      buildAppContextTarget(event, app, {
        originalNamesByKey,
        customNames: layout.customNames,
        hiddenSet,
        shortcutsById,
        folderId,
      }),
    );
  }

  function openFolderContextMenu(event: React.MouseEvent, folder: HomeFolder) {
    if (mode !== "freeform") return;
    event.preventDefault();
    event.stopPropagation();
    setContextMenu(buildFolderContextTarget(event, folder));
  }

  const appsStatusMessage = (() => {
    if (loading) return "Loading apps…";
    if (search) {
      return apps.length
        ? `${apps.length} ${apps.length === 1 ? "app" : "apps"} found.`
        : `No apps found for “${query.trim()}”.`;
    }
    if (apps.length) return `${apps.length} apps.`;
    return remote ? "No apps on the selected machines yet." : "No apps on this machine yet.";
  })();

  const showEmptyQuickActions =
    !loading && !search && shownApps.length === 0 && layout.folders.length === 0;

  const statusNotice = (
    <p
      role="status"
      className={cn(
        "text-muted-foreground mt-4 text-sm",
        ((!loading && !search && apps.length > 0) || showEmptyQuickActions) && "sr-only",
      )}
    >
      {appsStatusMessage}
    </p>
  );

  return (
    <main
      aria-label="Home"
      data-home-mode={mode}
      onContextMenu={mode === "freeform" ? openBackgroundContextMenu : undefined}
      className={cn(
        "relative mx-auto flex w-full min-w-0 max-w-7xl flex-1 flex-col py-3 sm:px-4 sm:py-6 lg:px-6 lg:py-8",
        hasBackgroundImage && "overflow-hidden rounded-2xl px-3",
      )}
    >
      {hasBackgroundImage && layout.backgroundImage && (
        <div
          aria-hidden="true"
          data-slot="home-freeform-background"
          className="pointer-events-none absolute inset-0 z-0 bg-cover bg-center bg-no-repeat"
          style={{ backgroundImage: `url(${JSON.stringify(layout.backgroundImage)})` }}
        >
          <div className="bg-background/30 dark:bg-background/45 absolute inset-0" />
        </div>
      )}
      {showEmptyQuickActions ? (
        <section
          aria-label="Get started"
          className="relative z-10 mx-auto my-auto flex w-full max-w-2xl flex-1 flex-col items-center justify-center px-2 py-8"
        >
          <QuickActionsPanel
            variant="home"
            migrationSources={metaQuery.data?.detected_migration_sources}
            primaryAgentReady={metaQuery.data ? Boolean(metaQuery.data.agent) : true}
            onSelectChatAction={(action) => {
              if (!action.prompt) return;
              navigate(primaryAgentDraftHref(action.prompt));
            }}
            onNavigateRoute={(to) => navigate(to)}
          />
          {statusNotice}
        </section>
      ) : mode === "strict" ? (
        <HomeStrictGrid
          apps={apps}
          totalCount={shownApps.length}
          query={query}
          loading={loading}
          onQueryChange={setQuery}
          statusNotice={statusNotice}
        />
      ) : (
        <HomeFreeformCanvas
          canvasRef={canvasRef}
          loading={loading}
          folders={layout.folders}
          desktopApps={desktopApps}
          appsByKey={appsByKey}
          hiddenSet={hiddenSet}
          hiddenCount={hiddenCount}
          showHidden={layout.showHidden}
          onHideHidden={() => layout.setShowHidden(false)}
          hasBackgroundImage={hasBackgroundImage}
          displayPositions={displayPositions}
          offsetX={offsetX}
          freeformHeight={freeformHeight}
          drag={gridDrag.drag}
          shouldAnimateTile={gridDrag.shouldAnimateTile}
          dropPreview={gridDrag.dropPreview}
          suppressClickKeyRef={gridDrag.suppressClickKeyRef}
          onBeginDrag={gridDrag.beginDrag}
          onOpenFolder={(folderId) => layout.setOpenFolderId(folderId)}
          onFolderContextMenu={openFolderContextMenu}
          onAppContextMenu={openAppContextMenu}
          statusNotice={statusNotice}
        />
      )}

      {openFolder && (
        <HomeFolderModal
          folder={openFolder}
          apps={openFolderApps}
          hiddenSet={hiddenSet}
          hasContextMenu={Boolean(contextMenu)}
          autoFocusName={openFolder.id === layout.justCreatedFolderId}
          onClearAutoFocus={() => layout.setJustCreatedFolderId(null)}
          onClose={() => layout.setOpenFolderId(null)}
          onRename={layout.handleRenameFolder}
          onDelete={layout.handleDeleteFolder}
          onRemoveApp={layout.handleRemoveAppFromFolder}
          onAppContextMenu={openAppContextMenu}
        />
      )}

      {contextMenu && (
        <FreeformContextMenu
          target={contextMenu}
          backgroundImage={layout.backgroundImage}
          hiddenCount={hiddenCount}
          showHidden={layout.showHidden}
          hasCustomLayout={layout.hasCustomLayout}
          onClose={() => setContextMenu(null)}
          onSetCustomName={layout.handleSetCustomName}
          onToggleHidden={layout.handleToggleHidden}
          onRemoveFromFolder={layout.handleRemoveAppFromFolder}
          onOpenFolder={(folderId) => layout.setOpenFolderId(folderId)}
          onRenameFolder={layout.handleRenameFolder}
          onDeleteFolder={layout.handleDeleteFolder}
          onSetBackgroundImage={layout.handleSetBackgroundImage}
          onCreateFolderAt={(cell) => layout.handleCreateFolderAt(cell, resolvedPositions)}
          onCreateShortcutAt={(cell, input) =>
            layout.handleCreateShortcutAt(cell, input, resolvedPositions)
          }
          onUpdateShortcut={layout.handleUpdateShortcut}
          onDeleteShortcut={layout.handleDeleteShortcut}
          onToggleShowHidden={() => layout.setShowHidden((current) => !current)}
          onUnhideAll={layout.handleUnhideAll}
          onResetLayout={layout.resetLayout}
        />
      )}

      <HomeFloatingDock onNewChat={() => newConversation()} />
    </main>
  );
}

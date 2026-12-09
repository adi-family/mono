import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { useQuery } from "@tanstack/react-query";
import {
  ArrowUpRight,
  EyeOff,
  Folder,
  Globe,
  MessageSquare,
  Plus,
  Search,
  Sparkles,
  Trash2,
  X,
  type LucideIcon,
} from "lucide-react";
import { Link } from "react-router-dom";

import { Button, Card, cn } from "@design-system/ui";

import { FreeformContextMenu, type FreeformContextTarget } from "../components/FreeformContextMenu";
import { useChatComposer } from "../lib/app-chat-composer";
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
  addAppToFolder,
  applyFreeformOrder,
  canvasHeightFor,
  CELL_HEIGHT,
  CELL_WIDTH,
  cellToPixel,
  columnsForWidth,
  createCustomShortcut,
  createFolder,
  deleteCustomShortcut,
  deleteFolder,
  folderIdFromKey,
  folderItemKey,
  gridOffsetX,
  hideAppKey,
  isFolderItemKey,
  moveAppToCell,
  pixelToCell,
  readBackgroundImage,
  readCustomNames,
  readCustomShortcuts,
  readFreeformFolders,
  readFreeformOrder,
  readFreeformPositions,
  readHiddenApps,
  readHomeMode,
  removeAppFromFolder,
  renameFolder,
  resolvePositions,
  resolveShortcutIconUrls,
  setCustomAppName,
  shiftItemsForTarget,
  shortcutIdFromKey,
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
  type HomeMode,
} from "../lib/home-layout";

function appInitials(name: string) {
  const words = name.trim().split(/\s+/);
  return (
    words.length > 1 ? `${words[0][0]}${words[words.length - 1][0]}` : name.slice(0, 2)
  ).toUpperCase();
}

function AppTileIcon({
  name,
  icon: Icon,
  iconUrl,
  fallbackIconUrl,
  compact,
}: {
  name: string;
  icon: LucideIcon | null;
  iconUrl: string | null;
  fallbackIconUrl?: string | null;
  compact?: boolean;
}) {
  const [stage, setStage] = useState<0 | 1 | 2>(0);
  useEffect(() => {
    setStage(0);
  }, [iconUrl, fallbackIconUrl]);

  const activeUrl = stage === 0 ? iconUrl : stage === 1 ? (fallbackIconUrl ?? null) : null;

  if (activeUrl) {
    return (
      <img
        src={activeUrl}
        alt=""
        draggable={false}
        data-slot="home-app-icon"
        className={cn("size-full object-contain", compact ? "rounded-md" : "rounded-2xl")}
        decoding="async"
        referrerPolicy="no-referrer"
        onError={() => setStage((current) => (current === 0 && fallbackIconUrl ? 1 : 2))}
      />
    );
  }
  if (Icon) {
    return <Icon className={compact ? "size-3.5" : "size-7"} aria-hidden="true" />;
  }
  return (
    <span
      className={cn(
        "font-semibold tracking-tight",
        compact ? "text-[9px] leading-none" : "text-lg",
      )}
      aria-hidden="true"
    >
      {appInitials(name)}
    </span>
  );
}

function AppTile({
  app,
  freeform,
  dragging,
  folderPreparing,
  folderMergeTarget,
  hidden,
  overBackground,
  onClickCapture,
  onContextMenu,
}: {
  app: HomeApp;
  freeform?: boolean;
  dragging?: boolean;
  folderPreparing?: boolean;
  folderMergeTarget?: boolean;
  hidden?: boolean;
  overBackground?: boolean;
  onClickCapture?: (event: React.MouseEvent) => void;
  onContextMenu?: (event: React.MouseEvent) => void;
}) {
  const { name, description, source, href, notice, icon, iconUrl, fallbackIconUrl } = app;
  const label = `${name} · ${source || "This machine"}${notice ? ` · ${notice}` : ""}`;
  const content = (
    <Card
      className={cn(
        "group-hover:bg-muted/50 group-focus-visible:bg-muted/50 relative h-full items-center justify-center gap-1.5 rounded-xl border-transparent bg-transparent px-2 py-2 text-center shadow-none transition-all",
        freeform && "select-none",
        hidden && "opacity-50",
        overBackground && "group-hover:bg-background/45 group-focus-visible:bg-background/45",
        dragging &&
          "bg-background/95 border-border/80 shadow-xl ring-1 ring-ring/30 backdrop-blur-sm",
        folderPreparing && !folderMergeTarget && "bg-muted/50 ring-ring/40 ring-1",
        folderMergeTarget && "bg-muted/80 ring-ring scale-105 ring-2 shadow-md",
      )}
    >
      {folderMergeTarget && (
        <span
          data-slot="home-folder-create-badge"
          className="bg-foreground text-background pointer-events-none absolute -top-2.5 left-1/2 z-20 -translate-x-1/2 rounded-full px-2 py-0.5 text-[10px] font-medium whitespace-nowrap shadow-sm"
        >
          New folder
        </span>
      )}
      {hidden && (
        <span
          data-slot="home-app-hidden-badge"
          className="bg-muted text-muted-foreground border-border pointer-events-none absolute top-1 right-1 z-20 rounded-full border px-1.5 py-0.2 text-[9px] font-medium"
        >
          Hidden
        </span>
      )}
      <span
        className={cn(
          "bg-muted relative flex size-14 shrink-0 items-center justify-center rounded-2xl transition-transform",
          overBackground && "bg-background/85 shadow-sm backdrop-blur-xs",
          folderMergeTarget && "ring-ring/60 scale-95 ring-2 ring-offset-2 ring-offset-background",
        )}
      >
        <AppTileIcon name={name} icon={icon} iconUrl={iconUrl} fallbackIconUrl={fallbackIconUrl} />
        {href && (
          <ArrowUpRight
            className="text-muted-foreground absolute -top-1 -right-1 size-3.5 opacity-0 transition-opacity group-hover:opacity-100 group-focus-visible:opacity-100"
            aria-hidden="true"
          />
        )}
      </span>
      <div className="w-full min-w-0">
        <h4
          className={cn(
            "truncate text-xs leading-4 font-normal",
            overBackground &&
              "bg-background/75 mx-auto w-fit max-w-full rounded px-1.5 py-0.5 backdrop-blur-xs",
          )}
        >
          {name}
        </h4>
        {notice && (
          <p className="text-muted-foreground mt-0.5 truncate text-[11px] leading-4">{notice}</p>
        )}
      </div>
    </Card>
  );
  const className = cn(
    "group focus-visible:ring-ring block h-full rounded-xl outline-none focus-visible:ring-2 focus-visible:ring-offset-2 focus-visible:ring-offset-background",
    freeform && (dragging ? "cursor-grabbing" : "cursor-grab"),
  );
  const props = {
    "aria-label": label,
    title: [name, description, source || "This machine", notice].filter(Boolean).join("\n"),
    className,
    draggable: freeform ? false : undefined,
    onClickCapture,
    onContextMenu,
  };

  if (!href) {
    return (
      <div {...props} data-slot="home-app-unavailable">
        {content}
      </div>
    );
  }
  if (href.startsWith("/")) {
    return (
      <Link {...props} data-slot="home-app-link" to={href}>
        {content}
      </Link>
    );
  }
  return (
    <a {...props} data-slot="home-app-link" href={href}>
      {content}
    </a>
  );
}

function FolderTile({
  folder,
  apps,
  dragging,
  dropTarget,
  overBackground,
  onOpen,
  onClickCapture,
  onContextMenu,
}: {
  folder: HomeFolder;
  apps: HomeApp[];
  dragging?: boolean;
  dropTarget?: boolean;
  overBackground?: boolean;
  onOpen: () => void;
  onClickCapture?: (event: React.MouseEvent) => void;
  onContextMenu?: (event: React.MouseEvent) => void;
}) {
  const previewApps = apps.slice(0, 4);
  const countLabel =
    apps.length === 0 ? "Empty" : `${apps.length} ${apps.length === 1 ? "app" : "apps"}`;

  return (
    <button
      type="button"
      data-slot="home-folder-tile"
      data-folder-id={folder.id}
      aria-label={`${folder.name} folder · ${countLabel}`}
      title={`${folder.name}\n${countLabel}`}
      draggable={false}
      onClick={onOpen}
      onClickCapture={onClickCapture}
      onContextMenu={onContextMenu}
      className={cn(
        "group focus-visible:ring-ring block h-full w-full rounded-xl text-left outline-none focus-visible:ring-2 focus-visible:ring-offset-2 focus-visible:ring-offset-background",
        dragging ? "cursor-grabbing" : "cursor-grab",
      )}
    >
      <Card
        className={cn(
          "group-hover:bg-muted/50 group-focus-visible:bg-muted/50 h-full items-center justify-center gap-1.5 rounded-xl border-transparent bg-transparent px-2 py-2 text-center shadow-none transition-all select-none",
          overBackground && "group-hover:bg-background/45 group-focus-visible:bg-background/45",
          dragging &&
            "bg-background/95 border-border/80 shadow-xl ring-1 ring-ring/30 backdrop-blur-sm",
          dropTarget && "bg-muted/70 ring-ring scale-105 ring-2",
        )}
      >
        <span
          className={cn(
            "bg-muted/80 border-border/60 relative flex size-14 shrink-0 items-center justify-center rounded-2xl border p-1.5",
            overBackground && "bg-background/85 shadow-sm backdrop-blur-xs",
          )}
        >
          {previewApps.length > 0 ? (
            <span className="grid size-full grid-cols-2 grid-rows-2 gap-1">
              {previewApps.map((app) => (
                <span
                  key={app.key}
                  className="bg-background/90 flex items-center justify-center overflow-hidden rounded-md"
                >
                  <AppTileIcon
                    name={app.name}
                    icon={app.icon}
                    iconUrl={app.iconUrl}
                    fallbackIconUrl={app.fallbackIconUrl}
                    compact
                  />
                </span>
              ))}
            </span>
          ) : (
            <Folder className="text-muted-foreground size-7" aria-hidden="true" />
          )}
        </span>
        <div className="w-full min-w-0">
          <h4
            className={cn(
              "truncate text-xs leading-4 font-normal",
              overBackground &&
                "bg-background/75 mx-auto w-fit max-w-full rounded px-1.5 py-0.5 backdrop-blur-xs",
            )}
          >
            {folder.name}
          </h4>
        </div>
      </Card>
    </button>
  );
}

type DragState = {
  key: string;
  startClientX: number;
  startClientY: number;
  originX: number;
  originY: number;
  dx: number;
  dy: number;
  moved: boolean;
  targetCell: GridCell;
  hoverFolderId: string | null;
  dwellAppKey: string | null;
  mergeAppKey: string | null;
  previewPositions: FreeformPositions;
};

const DRAG_THRESHOLD_PX = 6;
const LONG_HOVER_FOLDER_MS = 450;
const CENTER_ZONE_RATIO = 0.58;

export function Home() {
  const { newConversation, sources } = useChatSelection();
  const { setPendingDraft } = useChatComposer();
  const [mode] = useState<HomeMode>(() => readHomeMode());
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
  const [contextMenu, setContextMenu] = useState<FreeformContextTarget | null>(null);
  const [openFolderId, setOpenFolderId] = useState<string | null>(null);
  const [justCreatedFolderId, setJustCreatedFolderId] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const searchRef = useRef<HTMLInputElement>(null);
  const folderNameRef = useRef<HTMLInputElement>(null);
  const canvasRef = useRef<HTMLUListElement>(null);
  const [canvasWidth, setCanvasWidth] = useState(() =>
    typeof window !== "undefined" ? Math.min(1280, Math.max(320, window.innerWidth - 96)) : 960,
  );
  const [animateDrop, setAnimateDrop] = useState(false);
  const [drag, setDrag] = useState<DragState | null>(null);
  const suppressClickKeyRef = useRef<string | null>(null);

  // Home opens with the catalogs this browser last read and refreshes them in the background:
  // the first frame already has the apps, and a refresh only changes what really changed.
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
  const machines: HomeMachine[] = [
    { id: "", label: "This machine", locked: false, apps: local.data ?? [] },
    ...(fleet.data ?? []),
  ];
  // The topbar machine selector decides whose apps are listed, exactly as it does for the chats.
  const remote = sources.nodes.length > 0;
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
  const rawShownApps = [...shown.flatMap((item) => item.apps), ...shortcutApps];
  const originalNamesByKey = useMemo(
    () => new Map(rawShownApps.map((item) => [item.key, item.name])),
    [rawShownApps],
  );
  const shownApps = useMemo(
    () =>
      rawShownApps.map((item) =>
        customNames[item.key] ? { ...item, name: customNames[item.key] } : item,
      ),
    [rawShownApps, customNames],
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

  // A chosen machine that is locked or unreachable is a background condition: it is recorded in
  // the event log once per change instead of taking space above the apps.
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

  // Close the folder modal on Escape (unless a context menu is open on top of it).
  useEffect(() => {
    if (!openFolderId || contextMenu) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setOpenFolderId(null);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [openFolderId, contextMenu]);

  // Focus & select the folder name input right after creating a new folder.
  useEffect(() => {
    if (openFolderId && openFolderId === justCreatedFolderId) {
      folderNameRef.current?.focus();
      folderNameRef.current?.select();
      setJustCreatedFolderId(null);
    }
  }, [openFolderId, justCreatedFolderId]);

  const appsByKey = useMemo(() => new Map(shownApps.map((item) => [item.key, item])), [shownApps]);
  const hiddenSet = useMemo(() => new Set(hiddenApps), [hiddenApps]);
  const hiddenCount = useMemo(
    () => shownApps.filter((item) => hiddenSet.has(item.key)).length,
    [shownApps, hiddenSet],
  );
  const folderedAppKeys = useMemo(
    () => new Set(folders.flatMap((folder) => folder.appKeys)),
    [folders],
  );
  const desktopApps = useMemo(
    () =>
      shownApps.filter(
        (item) => !folderedAppKeys.has(item.key) && (showHidden || !hiddenSet.has(item.key)),
      ),
    [shownApps, folderedAppKeys, showHidden, hiddenSet],
  );
  const freeformItemKeys = useMemo(
    () =>
      applyFreeformOrder(
        [
          ...folders.map((folder) => folderItemKey(folder.id)),
          ...desktopApps.map((item) => item.key),
        ],
        savedOrder,
      ),
    [folders, desktopApps, savedOrder],
  );

  const columns = useMemo(() => columnsForWidth(canvasWidth), [canvasWidth]);
  const offsetX = useMemo(() => gridOffsetX(canvasWidth, columns), [canvasWidth, columns]);
  const resolvedPositions = useMemo(
    () => resolvePositions(freeformItemKeys, savedPositions, columns),
    [freeformItemKeys, savedPositions, columns],
  );
  const displayPositions = drag?.moved ? drag.previewPositions : resolvedPositions;
  const freeformHeight = useMemo(() => canvasHeightFor(displayPositions, 1), [displayPositions]);
  const hasCustomLayout = Object.keys(savedPositions).length > 0 || savedOrder.length > 0;
  const hasBackgroundImage = mode === "freeform" && Boolean(backgroundImage);
  const openFolder = openFolderId ? (folders.find((f) => f.id === openFolderId) ?? null) : null;
  const openFolderApps = openFolder
    ? openFolder.appKeys.flatMap((key) => {
        if (!showHidden && hiddenSet.has(key)) return [];
        const match = appsByKey.get(key);
        return match ? [match] : [];
      })
    : [];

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

  function handleCreateFolderAt(cell: GridCell) {
    const { folders: next, folder } = createFolder(folders);
    setFolders(next);
    writeFreeformFolders(next);
    const key = folderItemKey(folder.id);
    setSavedPositions((current) => {
      const occupied = Object.values(resolvedPositions).some(
        (pos) => pos.col === cell.col && pos.row === cell.row,
      );
      const updated = occupied ? { ...current } : { ...current, [key]: cell };
      writeFreeformPositions(updated);
      return updated;
    });
    setJustCreatedFolderId(folder.id);
    setOpenFolderId(folder.id);
  }

  function openBackgroundContextMenu(event: React.MouseEvent) {
    if (mode !== "freeform") return;
    event.preventDefault();
    let cell: GridCell = { col: 0, row: 0 };
    const rect = canvasRef.current?.getBoundingClientRect();
    if (rect) {
      cell = pixelToCell(
        event.clientX - rect.left - CELL_WIDTH / 2,
        event.clientY - rect.top - CELL_HEIGHT / 2,
        columns,
        offsetX,
      );
    }
    setContextMenu({
      kind: "background",
      cell,
      x: event.clientX,
      y: event.clientY,
    });
  }

  function handleCreateShortcutAt(
    cell: GridCell,
    input: {
      url: string;
      name: string;
      iconMode: CustomShortcutIconMode;
      customIconUrl: string | null;
    },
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
      const updated = { ...current, [key]: cell };
      writeFreeformPositions(updated);
      return updated;
    });
    return { ok: true };
  }

  function handleUpdateShortcut(
    shortcutId: string,
    input: {
      url: string;
      name: string;
      iconMode: CustomShortcutIconMode;
      customIconUrl: string | null;
    },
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
      if (!Object.hasOwn(current, key)) return current;
      const copy = { ...current };
      delete copy[key];
      writeFreeformPositions(copy);
      return copy;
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

  function openAppContextMenu(event: React.MouseEvent, app: HomeApp, folderId?: string) {
    if (mode !== "freeform") return;
    event.preventDefault();
    event.stopPropagation();
    const shortcutId = shortcutIdFromKey(app.key);
    setContextMenu({
      kind: "app",
      app,
      originalName: originalNamesByKey.get(app.key) ?? app.name,
      customName: customNames[app.key],
      hidden: hiddenSet.has(app.key),
      folderId,
      shortcut: shortcutId ? shortcutsById.get(shortcutId) : undefined,
      x: event.clientX,
      y: event.clientY,
    });
  }

  function openFolderContextMenu(event: React.MouseEvent, folder: HomeFolder) {
    if (mode !== "freeform") return;
    event.preventDefault();
    event.stopPropagation();
    setContextMenu({
      kind: "folder",
      folder,
      x: event.clientX,
      y: event.clientY,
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
      const key = folderItemKey(folderId);
      if (!Object.hasOwn(current, key)) return current;
      const next = { ...current };
      delete next[key];
      writeFreeformPositions(next);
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

  function handleCreateFolderFromApps(targetAppKey: string, draggedAppKey: string, cell: GridCell) {
    const { folders: nextFolders, folder } = createFolder(folders, "New folder", undefined, [
      targetAppKey,
      draggedAppKey,
    ]);
    setFolders(nextFolders);
    writeFreeformFolders(nextFolders);
    setSavedPositions((current) => {
      const next = { ...current, ...resolvedPositions };
      delete next[targetAppKey];
      delete next[draggedAppKey];
      next[folderItemKey(folder.id)] = cell;
      writeFreeformPositions(next);
      return next;
    });
    setJustCreatedFolderId(folder.id);
    setOpenFolderId(folder.id);
  }

  function startCreateAppChat() {
    setPendingDraft("Create a new app: ");
    newConversation("adi-agent");
  }

  function findItemAtCell(cell: GridCell, excludeKey: string): string | null {
    for (const [itemKey, pos] of Object.entries(resolvedPositions)) {
      if (itemKey === excludeKey) continue;
      if (pos.col === cell.col && pos.row === cell.row) {
        return itemKey;
      }
    }
    return null;
  }

  function beginDrag(event: ReactPointerEvent<HTMLLIElement>, itemKey: string) {
    if (mode !== "freeform" || event.button !== 0) return;
    setContextMenu(null);
    const cell = resolvedPositions[itemKey];
    if (!cell) return;
    const { x, y } = cellToPixel(cell, offsetX);
    const startClientX = event.clientX;
    const startClientY = event.clientY;
    const draggingFolder = isFolderItemKey(itemKey);
    let moved = false;
    let latestTarget = cell;
    let latestHoverFolderId: string | null = null;
    let currentDwellKey: string | null = null;
    let currentMergeKey: string | null = null;
    let dwellTimer: number | null = null;

    const clearDwell = () => {
      if (dwellTimer !== null) {
        window.clearTimeout(dwellTimer);
        dwellTimer = null;
      }
      currentDwellKey = null;
      currentMergeKey = null;
    };

    const handleMove = (moveEvent: PointerEvent) => {
      const dx = moveEvent.clientX - startClientX;
      const dy = moveEvent.clientY - startClientY;
      if (!moved && Math.hypot(dx, dy) < DRAG_THRESHOLD_PX) return;
      moved = true;

      const dragX = x + dx;
      const dragY = y + dy;
      latestTarget = pixelToCell(dragX, dragY, columns, offsetX);
      const targetPixel = cellToPixel(latestTarget, offsetX);
      const relX = Math.abs(dragX - targetPixel.x) / (CELL_WIDTH / 2);
      const relY = Math.abs(dragY - targetPixel.y) / (CELL_HEIGHT / 2);
      const inCenterZone = relX <= CENTER_ZONE_RATIO && relY <= CENTER_ZONE_RATIO;
      const occupantKey = findItemAtCell(latestTarget, itemKey);

      let previewPositions: FreeformPositions = resolvedPositions;

      if (!draggingFolder && occupantKey && isFolderItemKey(occupantKey) && inCenterZone) {
        clearDwell();
        latestHoverFolderId = folderIdFromKey(occupantKey);
      } else if (!draggingFolder && occupantKey && !isFolderItemKey(occupantKey) && inCenterZone) {
        latestHoverFolderId = null;
        if (currentDwellKey !== occupantKey) {
          clearDwell();
          currentDwellKey = occupantKey;
          const hoveredApp = occupantKey;
          dwellTimer = window.setTimeout(() => {
            dwellTimer = null;
            if (currentDwellKey !== hoveredApp) return;
            currentMergeKey = hoveredApp;
            setDrag((prev) =>
              prev && prev.key === itemKey && prev.dwellAppKey === hoveredApp
                ? { ...prev, mergeAppKey: hoveredApp }
                : prev,
            );
          }, LONG_HOVER_FOLDER_MS);
        }
      } else {
        clearDwell();
        latestHoverFolderId = null;
        previewPositions = shiftItemsForTarget(
          resolvedPositions,
          itemKey,
          latestTarget.col,
          latestTarget.row,
          columns,
        );
      }

      setDrag({
        key: itemKey,
        startClientX,
        startClientY,
        originX: x,
        originY: y,
        dx,
        dy,
        moved: true,
        targetCell: latestTarget,
        hoverFolderId: latestHoverFolderId,
        dwellAppKey: currentDwellKey,
        mergeAppKey: currentMergeKey,
        previewPositions,
      });
    };

    const finish = (commit: boolean) => {
      window.removeEventListener("pointermove", handleMove);
      window.removeEventListener("pointerup", handleUp);
      window.removeEventListener("pointercancel", handleCancel);
      const mergeTarget = currentMergeKey;
      clearDwell();
      setDrag(null);
      if (moved) {
        suppressClickKeyRef.current = itemKey;
        window.setTimeout(() => {
          if (suppressClickKeyRef.current === itemKey) suppressClickKeyRef.current = null;
        }, 0);
        if (commit) {
          setAnimateDrop(true);
          window.setTimeout(() => setAnimateDrop(false), 180);
          if (latestHoverFolderId && !draggingFolder) {
            handleAddAppToFolder(latestHoverFolderId, itemKey);
          } else if (mergeTarget && !draggingFolder) {
            handleCreateFolderFromApps(mergeTarget, itemKey, latestTarget);
          } else {
            setSavedPositions((current) => {
              const next = moveAppToCell(
                resolvedPositions,
                current,
                itemKey,
                latestTarget.col,
                latestTarget.row,
                columns,
              );
              writeFreeformPositions(next);
              return next;
            });
          }
        }
      }
    };

    const handleUp = () => finish(true);
    const handleCancel = () => finish(false);

    window.addEventListener("pointermove", handleMove);
    window.addEventListener("pointerup", handleUp);
    window.addEventListener("pointercancel", handleCancel);
  }

  const errorNotices = (localError || fleetError) && (
    <div className="mb-3 space-y-2 text-xs leading-5">
      {localError && (
        <p role="alert" className="text-muted-foreground">
          This machine: {localError}{" "}
          <button
            type="button"
            className="focus-visible:ring-ring rounded underline underline-offset-4 outline-none focus-visible:ring-2"
            onClick={() => {
              void local.refetch();
            }}
          >
            Retry
          </button>
        </p>
      )}
      {fleetError && (
        <p role="alert" className="text-muted-foreground">
          Other machines: {fleetError}{" "}
          <button
            type="button"
            className="focus-visible:ring-ring rounded underline underline-offset-4 outline-none focus-visible:ring-2"
            onClick={() => {
              void fleet.refetch();
            }}
          >
            Retry
          </button>
        </p>
      )}
    </div>
  );

  const statusNotice = (
    <p
      role="status"
      className={cn(
        "text-muted-foreground mt-4 text-sm",
        !loading && !search && apps.length > 0 && "sr-only",
      )}
    >
      {loading
        ? "Loading apps…"
        : search
          ? apps.length
            ? `${apps.length} ${apps.length === 1 ? "app" : "apps"} found.`
            : `No apps found for “${query.trim()}”.`
          : apps.length
            ? `${apps.length} apps.`
            : localError || fleetError || issues.length
              ? "Some apps could not be loaded."
              : remote
                ? "No apps on the selected machines yet."
                : "No apps on this machine yet."}
    </p>
  );

  const shouldAnimateTile = Boolean(drag?.moved || animateDrop);
  const dropPreview =
    drag?.moved && !drag.hoverFolderId && !drag.dwellAppKey
      ? cellToPixel(drag.targetCell, offsetX)
      : null;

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
      {hasBackgroundImage && backgroundImage && (
        <div
          aria-hidden="true"
          data-slot="home-freeform-background"
          className="pointer-events-none absolute inset-0 z-0 bg-cover bg-center bg-no-repeat"
          style={{ backgroundImage: `url(${JSON.stringify(backgroundImage)})` }}
        >
          <div className="bg-background/30 dark:bg-background/45 absolute inset-0" />
        </div>
      )}
      {mode === "strict" ? (
        <section aria-labelledby="home-apps-title" className="flex-1">
          <div className="mb-5 flex flex-wrap items-center justify-between gap-4">
            <div className="flex items-center gap-2.5">
              <h3 id="home-apps-title" className="text-sm font-semibold">
                All apps
              </h3>
              <span
                data-slot="home-app-count"
                className="bg-muted text-muted-foreground rounded-md px-1.5 py-0.5 text-[11px] tabular-nums"
              >
                {shownApps.length}
              </span>
            </div>
            <div className="relative w-full sm:w-60">
              <Search
                className="text-muted-foreground pointer-events-none absolute top-2.5 left-3 size-4"
                aria-hidden="true"
              />
              <input
                ref={searchRef}
                type="search"
                aria-label="Search apps"
                placeholder="Search apps…"
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                className="border-input placeholder:text-muted-foreground focus-visible:ring-ring h-9 w-full rounded-lg border bg-transparent pr-9 pl-9 text-sm outline-none focus-visible:ring-2 [&::-webkit-search-cancel-button]:appearance-none"
              />
              {query && (
                <Button
                  variant="ghost"
                  size="icon"
                  className="absolute top-1 right-1 size-7"
                  aria-label="Clear app search"
                  onClick={() => {
                    setQuery("");
                    searchRef.current?.focus();
                  }}
                >
                  <X className="size-3.5" aria-hidden="true" />
                </Button>
              )}
            </div>
          </div>

          {errorNotices}

          <ul
            aria-label="Applications"
            aria-busy={loading}
            className="grid grid-cols-[repeat(auto-fill,minmax(min(100%,8rem),1fr))] gap-2 sm:gap-3"
          >
            {apps.map((app) => (
              <li key={app.key} data-source={app.source} className="min-w-0">
                <AppTile app={app} />
              </li>
            ))}
          </ul>
          {statusNotice}
        </section>
      ) : (
        <section aria-label="Desktop workspace" className="relative z-10 flex flex-1 flex-col">
          {showHidden && hiddenCount > 0 && (
            <div
              className="mb-2 flex items-center justify-end"
              onContextMenu={(event) => event.stopPropagation()}
            >
              <Button
                type="button"
                variant="ghost"
                size="sm"
                data-slot="home-showing-hidden"
                className={cn(
                  "text-muted-foreground hover:text-foreground h-8 gap-1.5 px-2.5 text-xs",
                  hasBackgroundImage && "bg-background/75 rounded-lg shadow-xs backdrop-blur-md",
                )}
                onClick={() => setShowHidden(false)}
                title="Hide hidden apps again"
              >
                <EyeOff className="size-3.5" aria-hidden="true" />
                <span>Showing {hiddenCount} hidden</span>
              </Button>
            </div>
          )}
          {errorNotices}
          <div className="relative flex-1">
            {dropPreview && (
              <div
                aria-hidden="true"
                data-slot="home-drop-preview"
                className="border-ring/50 bg-muted/40 pointer-events-none absolute rounded-xl border-2 border-dashed transition-all duration-100"
                style={{
                  left: dropPreview.x,
                  top: dropPreview.y,
                  width: CELL_WIDTH,
                  height: CELL_HEIGHT,
                }}
              />
            )}
            <ul
              ref={canvasRef}
              aria-label="Applications"
              aria-busy={loading}
              data-slot="home-freeform-canvas"
              className="relative w-full"
              style={{ minHeight: freeformHeight }}
            >
              {folders.map((folder) => {
                const itemKey = folderItemKey(folder.id);
                const cell = displayPositions[itemKey] ?? { col: 0, row: 0 };
                const { x, y } = cellToPixel(cell, offsetX);
                const isDragging = drag?.key === itemKey && drag.moved;
                const left = isDragging ? drag.originX + drag.dx : x;
                const top = isDragging ? drag.originY + drag.dy : y;
                const folderApps = folder.appKeys.flatMap((key) => {
                  if (!showHidden && hiddenSet.has(key)) return [];
                  const match = appsByKey.get(key);
                  return match ? [match] : [];
                });
                return (
                  <li
                    key={itemKey}
                    data-col={cell.col}
                    data-row={cell.row}
                    data-slot="home-freeform-folder"
                    onPointerDown={(event) => beginDrag(event, itemKey)}
                    className={cn(
                      "absolute",
                      isDragging
                        ? "z-30 scale-[1.03]"
                        : shouldAnimateTile
                          ? "z-10 transition-[left,top] duration-150 ease-out"
                          : "z-10",
                    )}
                    style={{
                      left,
                      top,
                      width: CELL_WIDTH,
                      height: CELL_HEIGHT,
                    }}
                  >
                    <FolderTile
                      folder={folder}
                      apps={folderApps}
                      dragging={isDragging}
                      dropTarget={drag?.hoverFolderId === folder.id}
                      overBackground={hasBackgroundImage}
                      onOpen={() => setOpenFolderId(folder.id)}
                      onContextMenu={(event) => openFolderContextMenu(event, folder)}
                      onClickCapture={(event) => {
                        if (suppressClickKeyRef.current === itemKey) {
                          event.preventDefault();
                          event.stopPropagation();
                        }
                      }}
                    />
                  </li>
                );
              })}
              {desktopApps.map((app) => {
                const cell = displayPositions[app.key] ?? { col: 0, row: 0 };
                const { x, y } = cellToPixel(cell, offsetX);
                const isDragging = drag?.key === app.key && drag.moved;
                const left = isDragging ? drag.originX + drag.dx : x;
                const top = isDragging ? drag.originY + drag.dy : y;
                const isHidden = hiddenSet.has(app.key);
                return (
                  <li
                    key={app.key}
                    data-source={app.source}
                    data-col={cell.col}
                    data-row={cell.row}
                    data-hidden={isHidden ? "true" : undefined}
                    data-slot="home-freeform-item"
                    onPointerDown={(event) => beginDrag(event, app.key)}
                    className={cn(
                      "absolute",
                      isDragging
                        ? "z-30 scale-[1.03]"
                        : shouldAnimateTile
                          ? "z-10 transition-[left,top] duration-150 ease-out"
                          : "z-10",
                    )}
                    style={{
                      left,
                      top,
                      width: CELL_WIDTH,
                      height: CELL_HEIGHT,
                    }}
                  >
                    <AppTile
                      app={app}
                      freeform
                      dragging={isDragging}
                      hidden={isHidden}
                      overBackground={hasBackgroundImage}
                      folderPreparing={drag?.dwellAppKey === app.key}
                      folderMergeTarget={drag?.mergeAppKey === app.key}
                      onContextMenu={(event) => openAppContextMenu(event, app)}
                      onClickCapture={(event) => {
                        if (suppressClickKeyRef.current === app.key) {
                          event.preventDefault();
                          event.stopPropagation();
                        }
                      }}
                    />
                  </li>
                );
              })}
            </ul>
          </div>
          {statusNotice}
        </section>
      )}

      {openFolder && (
        <div
          data-slot="home-folder-backdrop"
          className="bg-background/60 fixed inset-0 z-50 flex items-center justify-center p-4 backdrop-blur-sm"
          onContextMenu={(event) => event.stopPropagation()}
          onClick={(event) => {
            if (event.target === event.currentTarget) setOpenFolderId(null);
          }}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-label={`${openFolder.name} folder`}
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
                value={openFolder.name}
                onChange={(event) => handleRenameFolder(openFolder.id, event.target.value)}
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
                onClick={() => handleDeleteFolder(openFolder.id)}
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
                onClick={() => setOpenFolderId(null)}
              >
                <X className="size-4" aria-hidden="true" />
              </Button>
            </div>

            <div className="min-h-0 flex-1 overflow-y-auto">
              {openFolderApps.length > 0 ? (
                <ul
                  aria-label={`${openFolder.name} apps`}
                  className="grid grid-cols-3 gap-2 sm:grid-cols-4"
                >
                  {openFolderApps.map((app) => (
                    <li key={app.key} className="group/item relative min-w-0">
                      <AppTile
                        app={app}
                        hidden={hiddenSet.has(app.key)}
                        onContextMenu={(event) => openAppContextMenu(event, app, openFolder.id)}
                      />
                      <button
                        type="button"
                        data-slot="home-folder-remove-app"
                        aria-label={`Remove ${app.name} from folder`}
                        title="Move back to desktop"
                        onClick={() => handleRemoveAppFromFolder(openFolder.id, app.key)}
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
      )}

      {contextMenu && (
        <FreeformContextMenu
          target={contextMenu}
          backgroundImage={backgroundImage}
          hiddenCount={hiddenCount}
          showHidden={showHidden}
          hasCustomLayout={hasCustomLayout}
          onClose={() => setContextMenu(null)}
          onSetCustomName={handleSetCustomName}
          onToggleHidden={handleToggleHidden}
          onRemoveFromFolder={handleRemoveAppFromFolder}
          onOpenFolder={(folderId) => setOpenFolderId(folderId)}
          onRenameFolder={handleRenameFolder}
          onDeleteFolder={handleDeleteFolder}
          onSetBackgroundImage={handleSetBackgroundImage}
          onCreateFolderAt={handleCreateFolderAt}
          onCreateShortcutAt={handleCreateShortcutAt}
          onUpdateShortcut={handleUpdateShortcut}
          onDeleteShortcut={handleDeleteShortcut}
          onToggleShowHidden={() => setShowHidden((current) => !current)}
          onUnhideAll={handleUnhideAll}
          onResetLayout={resetLayout}
        />
      )}

      <div
        data-slot="home-floating-dock"
        onContextMenu={(event) => event.stopPropagation()}
        className="pointer-events-none sticky bottom-4 z-30 mx-auto mt-auto flex w-fit justify-center pt-6"
      >
        <div className="bg-background/90 border-border/80 pointer-events-auto flex flex-wrap items-center justify-center gap-1.5 rounded-full border p-1.5 shadow-lg backdrop-blur-md">
          <Button
            data-slot="home-new-chat"
            aria-label="New chat"
            size="sm"
            className="h-9 gap-1.5 rounded-full px-4"
            onClick={() => newConversation()}
          >
            <Plus className="size-4" aria-hidden="true" />
            New chat
          </Button>
          <Link
            to="/interface"
            data-slot="home-list-chats"
            aria-label="List chats"
            className="text-foreground hover:bg-muted focus-visible:ring-ring inline-flex h-9 items-center gap-1.5 rounded-full px-3.5 text-sm font-medium transition-colors outline-none focus-visible:ring-2"
          >
            <MessageSquare className="size-4" aria-hidden="true" />
            List chats
          </Link>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            data-slot="home-create-app-chat"
            aria-label="Create app"
            className="h-9 gap-1.5 rounded-full px-3.5"
            onClick={startCreateAppChat}
          >
            <Sparkles className="size-4" aria-hidden="true" />
            Create app
          </Button>
        </div>
      </div>
    </main>
  );
}

import { useEffect, useState, type FormEvent } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  ChevronDown,
  ChevronRight,
  CornerDownLeft,
  Database,
  FileCode,
  FileSpreadsheet,
  FileText,
  Folder,
  FolderOpen,
  LoaderCircle,
  Presentation,
  RefreshCw,
} from "lucide-react";
import { useLocation, useNavigate, useSearchParams } from "react-router-dom";

import { Button, cn } from "@design-system/ui";

import {
  ancestorDirs,
  fileKindForPath,
  filesHref,
  fsListKey,
  joinFilePath,
  languageForPath,
  listStoreDir,
  normalizeFilePath,
  type FsEntry,
} from "../lib/files";
import { useFilesSource } from "../lib/files-source";
// For the Files page, which is loaded too late to listen before the router does.
import "./files/popstate-guard";
import { NodeSelector } from "./NodeSelector";

function useActiveFilePath(): string {
  const [searchParams] = useSearchParams();
  const { pathname } = useLocation();
  const fromQuery = searchParams.get("path");
  if (fromQuery !== null) {
    return normalizeFilePath(fromQuery) ?? "";
  }
  if (pathname.startsWith("/files/")) {
    try {
      return normalizeFilePath(decodeURIComponent(pathname.slice("/files/".length))) ?? "";
    } catch {
      return "";
    }
  }
  return "";
}

function FileIcon({ path }: { path: string }) {
  const kind = fileKindForPath(path);
  if (kind === "xlsx" || kind === "csv" || kind === "tsv") {
    return (
      <FileSpreadsheet aria-hidden="true" className="text-muted-foreground size-3.5 shrink-0" />
    );
  }
  if (kind === "pptx") {
    return <Presentation aria-hidden="true" className="text-muted-foreground size-3.5 shrink-0" />;
  }
  if (kind === "sqlite") {
    return <Database aria-hidden="true" className="text-muted-foreground size-3.5 shrink-0" />;
  }
  const lang = languageForPath(path);
  const Icon = lang === "plain" ? FileText : FileCode;
  return <Icon aria-hidden="true" className="text-muted-foreground size-3.5 shrink-0" />;
}

/**
 * Fetches and renders ONLY the immediate children of `dir`.
 * Mounted only for the store root and folders the user explicitly expanded — never deeper.
 */
function DirectoryChildren({
  source,
  dir,
  depth,
  expanded,
  activePath,
  onToggleDir,
  onOpenFile,
}: {
  source: string | undefined;
  dir: string;
  depth: number;
  expanded: ReadonlySet<string>;
  activePath: string;
  onToggleDir: (dirPath: string) => void;
  onOpenFile: (filePath: string) => void;
}) {
  const query = useQuery({
    queryKey: fsListKey(source, dir),
    queryFn: ({ signal }) => listStoreDir(source, dir, signal),
    staleTime: 30_000,
    retry: false,
  });

  const indentPx = 8 + depth * 14;

  if (query.isPending) {
    return (
      <div
        className="text-muted-foreground flex items-center gap-1.5 py-1 text-xs"
        style={{ paddingLeft: `${indentPx + 16}px` }}
        role="status"
      >
        <LoaderCircle aria-hidden="true" className="size-3 shrink-0 motion-safe:animate-spin" />
        <span>Loading…</span>
      </div>
    );
  }

  if (query.isError) {
    return (
      <div
        className="text-destructive flex items-center gap-2 py-1 pr-2 text-xs"
        style={{ paddingLeft: `${indentPx + 16}px` }}
        role="alert"
      >
        <span className="min-w-0 flex-1 truncate">{query.error.message}</span>
        <button
          type="button"
          className="text-foreground shrink-0 underline underline-offset-2"
          onClick={() => void query.refetch()}
        >
          Retry
        </button>
      </div>
    );
  }

  const entries = query.data.entries;
  if (entries.length === 0) {
    return (
      <p
        className="text-muted-foreground/70 py-1 text-xs italic"
        style={{ paddingLeft: `${indentPx + 16}px` }}
      >
        Empty
      </p>
    );
  }

  return (
    <ul role={depth === 0 ? "tree" : "group"} aria-label={depth === 0 ? "Store files" : undefined}>
      {entries.map((entry) => (
        <TreeRow
          key={entry.name}
          source={source}
          dir={dir}
          entry={entry}
          depth={depth}
          expanded={expanded}
          activePath={activePath}
          onToggleDir={onToggleDir}
          onOpenFile={onOpenFile}
        />
      ))}
    </ul>
  );
}

function TreeRow({
  source,
  dir,
  entry,
  depth,
  expanded,
  activePath,
  onToggleDir,
  onOpenFile,
}: {
  source: string | undefined;
  dir: string;
  entry: FsEntry;
  depth: number;
  expanded: ReadonlySet<string>;
  activePath: string;
  onToggleDir: (dirPath: string) => void;
  onOpenFile: (filePath: string) => void;
}) {
  const fullPath = joinFilePath(dir, entry.name);
  const isExpanded = entry.is_dir && expanded.has(fullPath);
  const isActive = activePath === fullPath;
  const indentPx = 8 + depth * 14;

  return (
    <li
      role="treeitem"
      aria-expanded={entry.is_dir ? isExpanded : undefined}
      aria-selected={isActive}
    >
      <button
        type="button"
        data-slot={entry.is_dir ? "files-tree-dir" : "files-tree-file"}
        data-path={fullPath}
        title={fullPath}
        className={cn(
          "focus-visible:ring-ring flex w-full min-w-0 items-center gap-1.5 rounded-md py-1 pr-2 text-left text-xs transition-colors outline-none focus-visible:ring-2",
          isActive
            ? "bg-accent text-accent-foreground font-medium"
            : "text-foreground/85 hover:bg-accent/60 hover:text-foreground",
        )}
        style={{ paddingLeft: `${indentPx}px` }}
        onClick={() => {
          if (entry.is_dir) onToggleDir(fullPath);
          else onOpenFile(fullPath);
        }}
      >
        {entry.is_dir ? (
          <>
            {isExpanded ? (
              <ChevronDown aria-hidden="true" className="text-muted-foreground size-3.5 shrink-0" />
            ) : (
              <ChevronRight
                aria-hidden="true"
                className="text-muted-foreground size-3.5 shrink-0"
              />
            )}
            {isExpanded ? (
              <FolderOpen aria-hidden="true" className="text-muted-foreground size-3.5 shrink-0" />
            ) : (
              <Folder aria-hidden="true" className="text-muted-foreground size-3.5 shrink-0" />
            )}
          </>
        ) : (
          <>
            <span aria-hidden="true" className="size-3.5 shrink-0" />
            <FileIcon path={fullPath} />
          </>
        )}
        <span className="min-w-0 flex-1 truncate">{entry.name}</span>
      </button>
      {isExpanded && (
        <DirectoryChildren
          source={source}
          dir={fullPath}
          depth={depth + 1}
          expanded={expanded}
          activePath={activePath}
          onToggleDir={onToggleDir}
          onOpenFile={onOpenFile}
        />
      )}
    </li>
  );
}

export function FilesSidebar() {
  const [source] = useFilesSource();
  const activePath = useActiveFilePath();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [expanded, setExpanded] = useState<Set<string>>(() => {
    const initial = new Set<string>();
    for (const dir of ancestorDirs(activePath)) {
      if (dir) initial.add(dir);
    }
    return initial;
  });
  const [pathInput, setPathInput] = useState(activePath);
  const [pathError, setPathError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);

  // Keep the path input synced when navigating to a file from the tree or breadcrumbs,
  // and expand only the direct ancestor chain of the active file (never siblings or deeper levels).
  useEffect(() => {
    setPathInput(activePath);
    setPathError(null);
    if (!activePath) return;
    const needed = ancestorDirs(activePath).filter(Boolean);
    if (needed.length === 0) return;
    setExpanded((current) => {
      if (needed.every((dir) => current.has(dir))) return current;
      const next = new Set(current);
      for (const dir of needed) next.add(dir);
      return next;
    });
  }, [activePath]);

  // Collapse expanded folders when switching machines so we only load the new machine's root.
  useEffect(() => {
    setExpanded(() => {
      const next = new Set<string>();
      for (const dir of ancestorDirs(activePath)) {
        if (dir) next.add(dir);
      }
      return next;
    });
  }, [source]);

  function toggleDir(dirPath: string) {
    setExpanded((current) => {
      const next = new Set(current);
      if (next.has(dirPath)) next.delete(dirPath);
      else next.add(dirPath);
      return next;
    });
  }

  function openFile(filePath: string) {
    navigate(filesHref(filePath));
  }

  function submitPath(event: FormEvent) {
    event.preventDefault();
    const normalized = normalizeFilePath(pathInput);
    if (normalized === null) {
      setPathError("Path must stay inside the ADI store.");
      return;
    }
    setPathError(null);
    if (!normalized) {
      navigate("/files");
      return;
    }
    navigate(filesHref(normalized));
  }

  async function refreshTree() {
    setRefreshing(true);
    try {
      await queryClient.invalidateQueries({ queryKey: ["files", "list", source ?? ""] });
    } finally {
      setRefreshing(false);
    }
  }

  return (
    <aside
      data-slot="files-sidebar"
      aria-label="Files explorer"
      className="flex h-full min-h-0 flex-col gap-2"
    >
      <div className="flex shrink-0 items-center justify-between gap-1 pt-2 md:pt-0">
        <span className="truncate px-1 text-xs font-semibold tracking-tight">Files</span>
        <div className="flex shrink-0 items-center gap-0.5">
          <NodeSelector pathname="/files" mobileOnly owner="files-sidebar" />
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className="size-7"
            aria-label="Refresh files"
            title="Refresh files"
            disabled={refreshing}
            disabledReason="Refreshing files."
            onClick={() => void refreshTree()}
          >
            <RefreshCw
              aria-hidden="true"
              className={cn("size-3.5", refreshing && "motion-safe:animate-spin")}
            />
          </Button>
        </div>
      </div>

      <form onSubmit={submitPath} className="shrink-0 space-y-1">
        <div className="border-input bg-background focus-within:border-ring focus-within:ring-ring/50 flex items-center gap-1 rounded-md border px-2 py-1 focus-within:ring-2">
          <input
            type="text"
            data-slot="files-path-input"
            aria-label="Open file by path"
            placeholder="Open path…"
            value={pathInput}
            onChange={(event) => {
              setPathInput(event.target.value);
              if (pathError) setPathError(null);
            }}
            spellCheck={false}
            autoCapitalize="off"
            autoCorrect="off"
            autoComplete="off"
            className="placeholder:text-muted-foreground min-w-0 flex-1 bg-transparent font-mono text-xs outline-none"
          />
          <button
            type="submit"
            aria-label="Open path"
            title="Open path"
            className="text-muted-foreground hover:text-foreground shrink-0 rounded p-0.5 outline-none"
          >
            <CornerDownLeft aria-hidden="true" className="size-3" />
          </button>
        </div>
        {pathError && (
          <p role="alert" className="text-destructive px-1 text-[11px]">
            {pathError}
          </p>
        )}
      </form>

      <div className="min-h-0 flex-1 overflow-y-auto pr-0.5 pb-4">
        <DirectoryChildren
          source={source}
          dir=""
          depth={0}
          expanded={expanded}
          activePath={activePath}
          onToggleDir={toggleDir}
          onOpenFile={openFile}
        />
      </div>
    </aside>
  );
}

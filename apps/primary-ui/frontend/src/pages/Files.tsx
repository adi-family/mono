import { Fragment, useEffect, useRef, useState, type FormEvent } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  ArrowLeft,
  Check,
  ChevronRight,
  Copy,
  CornerDownLeft,
  FileCode,
  FileText,
  Folder,
  FolderOpen,
  LoaderCircle,
  RefreshCw,
  Save,
} from "lucide-react";
import { Link, useLocation, useNavigate, useSearchParams } from "react-router-dom";

import { Button, CodeEditor, cn } from "@design-system/ui";

import { copyText } from "../lib/copy-text";
import {
  fileNameOf,
  filesHref,
  formatFileSize,
  fsFileKey,
  fsListKey,
  FsRequestError,
  joinFilePath,
  languageForPath,
  listStoreDir,
  normalizeFilePath,
  parseLineHash,
  pathBreadcrumbs,
  readStoreFile,
  writeStoreFile,
  type FsContent,
} from "../lib/files";
import { useFilesSource } from "../lib/files-source";

function useRequestedPath(): { path: string; invalid: boolean } {
  const [searchParams] = useSearchParams();
  const { pathname } = useLocation();
  const fromQuery = searchParams.get("path");
  if (fromQuery !== null) {
    const normalized = normalizeFilePath(fromQuery);
    return normalized === null ? { path: "", invalid: true } : { path: normalized, invalid: false };
  }
  if (pathname.startsWith("/files/")) {
    try {
      const raw = decodeURIComponent(pathname.slice("/files/".length));
      const normalized = normalizeFilePath(raw);
      return normalized === null
        ? { path: "", invalid: true }
        : { path: normalized, invalid: false };
    } catch {
      return { path: "", invalid: true };
    }
  }
  return { path: "", invalid: false };
}

function isNotAFileError(error: unknown): boolean {
  return (
    error instanceof FsRequestError &&
    error.status === 400 &&
    error.message.toLowerCase().startsWith("not a file:")
  );
}

/** Single-level directory view shown when the user navigates directly to a directory path. */
function DirectoryView({
  source,
  dir,
  onOpenPath,
}: {
  source: string | undefined;
  dir: string;
  onOpenPath: (next: string) => void;
}) {
  const listing = useQuery({
    queryKey: fsListKey(source, dir),
    queryFn: ({ signal }) => listStoreDir(source, dir, signal),
    staleTime: 30_000,
    retry: false,
  });

  if (listing.isPending) {
    return (
      <div className="flex flex-1 items-center justify-center p-6">
        <p role="status" className="text-muted-foreground flex items-center gap-2 text-sm">
          <LoaderCircle aria-hidden="true" className="size-4 motion-safe:animate-spin" />
          Loading folder…
        </p>
      </div>
    );
  }

  if (listing.isError) {
    return (
      <div className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
        <p role="alert" className="text-destructive max-w-md text-sm">
          {listing.error.message}
        </p>
        <Button type="button" size="sm" variant="outline" onClick={() => void listing.refetch()}>
          Retry
        </Button>
      </div>
    );
  }

  const entries = listing.data.entries;
  if (entries.length === 0) {
    return (
      <div className="flex flex-1 items-center justify-center p-6">
        <p className="text-muted-foreground text-sm">This folder is empty.</p>
      </div>
    );
  }

  return (
    <div className="min-h-0 flex-1 overflow-y-auto p-3 sm:p-4">
      <ul className="divide-border/60 mx-auto max-w-3xl divide-y rounded-lg border">
        {entries.map((entry) => {
          const target = joinFilePath(dir, entry.name);
          const lang = entry.is_dir ? "plain" : languageForPath(target);
          return (
            <li key={entry.name}>
              <button
                type="button"
                className="hover:bg-accent/60 focus-visible:ring-ring flex w-full items-center gap-2.5 px-3 py-2 text-left text-sm transition-colors outline-none focus-visible:ring-2 focus-visible:ring-inset"
                onClick={() => onOpenPath(target)}
              >
                {entry.is_dir ? (
                  <Folder aria-hidden="true" className="text-muted-foreground size-4 shrink-0" />
                ) : lang === "plain" ? (
                  <FileText aria-hidden="true" className="text-muted-foreground size-4 shrink-0" />
                ) : (
                  <FileCode aria-hidden="true" className="text-muted-foreground size-4 shrink-0" />
                )}
                <span className="min-w-0 flex-1 truncate font-mono text-xs">{entry.name}</span>
                {!entry.is_dir && (
                  <span className="text-muted-foreground shrink-0 text-xs tabular-nums">
                    {formatFileSize(entry.size)}
                  </span>
                )}
              </button>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

export function Files() {
  const [source] = useFilesSource();
  const { path: activePath, invalid } = useRequestedPath();
  const { hash } = useLocation();
  const targetLine = parseLineHash(hash);
  const editorContainerRef = useRef<HTMLDivElement>(null);
  const navigate = useNavigate();
  const queryClient = useQueryClient();

  const [buffer, setBuffer] = useState("");
  const [baseline, setBaseline] = useState<{ key: string; content: string } | null>(null);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [copiedPath, setCopiedPath] = useState(false);
  const [quickPath, setQuickPath] = useState("");
  const [quickError, setQuickError] = useState<string | null>(null);

  const fileIdentity = `${source ?? ""}::${activePath}`;

  const fileQuery = useQuery({
    queryKey: fsFileKey(source, activePath),
    queryFn: ({ signal }) => readStoreFile(source, activePath, signal),
    enabled: Boolean(activePath) && !invalid,
    retry: false,
  });

  const isDirectory = Boolean(activePath) && fileQuery.isError && isNotAFileError(fileQuery.error);

  // Sync loaded content into the editor buffer whenever a new file loads or is explicitly reloaded.
  useEffect(() => {
    if (!fileQuery.data) return;
    setBaseline((current) => {
      // Preserve unsaved user edits if React Query background-refetches the same file.
      if (current && current.key === fileIdentity && buffer !== current.content) {
        return current;
      }
      setBuffer(fileQuery.data.content);
      return { key: fileIdentity, content: fileQuery.data.content };
    });
    setSaveError(null);
  }, [fileIdentity, fileQuery.data, fileQuery.dataUpdatedAt]);

  // Clear local state when navigating away from a file.
  useEffect(() => {
    if (!activePath) {
      setBaseline(null);
      setBuffer("");
      setSaveError(null);
    }
  }, [activePath]);

  useEffect(() => {
    document.title = activePath ? `${fileNameOf(activePath)} — Files — ADI` : "Files — ADI";
  }, [activePath]);

  useEffect(() => {
    if (!copiedPath) return;
    const timer = window.setTimeout(() => setCopiedPath(false), 1800);
    return () => window.clearTimeout(timer);
  }, [copiedPath]);

  const loaded = baseline?.key === fileIdentity ? fileQuery.data : undefined;
  const dirty = Boolean(loaded) && buffer !== baseline?.content;

  // Scroll CodeEditor to `#L<line>` when navigating to a specific line number.
  useEffect(() => {
    if (!loaded || !targetLine) return;
    const area = editorContainerRef.current?.querySelector<HTMLTextAreaElement>(
      '[data-slot="code-editor-input"]',
    );
    if (!area) return;
    let offset = 0;
    let currentLine = 1;
    while (currentLine < targetLine && offset < area.value.length) {
      const nl = area.value.indexOf("\n", offset);
      if (nl < 0) {
        offset = area.value.length;
        break;
      }
      offset = nl + 1;
      currentLine += 1;
    }
    area.setSelectionRange(offset, offset);
    area.scrollTop = Math.max(0, (currentLine - 4) * 20);
    area.dispatchEvent(new Event("scroll"));
    area.dispatchEvent(new Event("select"));
  }, [fileIdentity, loaded, targetLine]);

  async function handleSave() {
    if (!activePath || !loaded || !dirty || saving) return;
    setSaving(true);
    setSaveError(null);
    try {
      const saved: FsContent = await writeStoreFile(source, activePath, buffer);
      queryClient.setQueryData(fsFileKey(source, activePath), saved);
      setBaseline({ key: fileIdentity, content: saved.content });
      setBuffer(saved.content);
    } catch (cause) {
      setSaveError(cause instanceof Error ? cause.message : "Could not save file. Try again.");
    } finally {
      setSaving(false);
    }
  }

  async function handleReload() {
    if (!activePath || saving) return;
    setSaveError(null);
    const result = await fileQuery.refetch();
    if (result.data) {
      setBaseline({ key: fileIdentity, content: result.data.content });
      setBuffer(result.data.content);
    }
  }

  // Cmd+S / Ctrl+S saves the active file when dirty.
  useEffect(() => {
    if (!activePath || !loaded) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "s") {
        event.preventDefault();
        if (dirty && !saving) void handleSave();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [activePath, loaded, dirty, saving, buffer, source]);

  function openQuickPath(event: FormEvent) {
    event.preventDefault();
    const normalized = normalizeFilePath(quickPath);
    if (normalized === null) {
      setQuickError("Path must stay inside the ADI store.");
      return;
    }
    if (!normalized) {
      setQuickError("Enter a relative file path.");
      return;
    }
    setQuickError(null);
    navigate(filesHref(normalized));
  }

  const crumbs = pathBreadcrumbs(activePath);

  if (invalid) {
    return (
      <main
        data-slot="files-page"
        aria-label="Files"
        className="flex h-full min-h-0 min-w-0 flex-1 flex-col items-center justify-center gap-3 p-6 text-center"
      >
        <p role="alert" className="text-destructive text-sm">
          Invalid file path. Paths must stay inside the ADI store.
        </p>
        <Button asChild size="sm" variant="outline">
          <Link to="/files">Back to Files</Link>
        </Button>
      </main>
    );
  }

  if (!activePath) {
    return (
      <main
        data-slot="files-page"
        aria-label="Files"
        className="flex h-full min-h-0 min-w-0 flex-1 flex-col items-center justify-center gap-4 p-6 text-center"
      >
        <div className="bg-muted flex size-12 items-center justify-center rounded-xl">
          <FolderOpen aria-hidden="true" className="text-muted-foreground size-6" />
        </div>
        <div className="space-y-1">
          <h2 className="text-sm font-medium">No file open</h2>
          <p className="text-muted-foreground max-w-sm text-xs leading-relaxed">
            Pick a file from the sidebar or enter a store path below. Folders load one level at a
            time.
          </p>
        </div>
        <form onSubmit={openQuickPath} className="w-full max-w-sm space-y-1.5">
          <div className="border-input bg-background focus-within:border-ring focus-within:ring-ring/50 flex items-center gap-1.5 rounded-md border px-2.5 py-1.5 focus-within:ring-2">
            <input
              type="text"
              data-slot="files-empty-path-input"
              aria-label="File path"
              placeholder="e.g. projects/my-app/config.toml"
              value={quickPath}
              onChange={(event) => {
                setQuickPath(event.target.value);
                if (quickError) setQuickError(null);
              }}
              spellCheck={false}
              autoCapitalize="off"
              autoCorrect="off"
              autoComplete="off"
              className="placeholder:text-muted-foreground min-w-0 flex-1 bg-transparent font-mono text-xs outline-none"
            />
            <Button type="submit" size="sm" variant="secondary" className="h-6 px-2 text-xs">
              Open
              <CornerDownLeft aria-hidden="true" className="size-3" />
            </Button>
          </div>
          {quickError && (
            <p role="alert" className="text-destructive text-left text-xs">
              {quickError}
            </p>
          )}
        </form>
      </main>
    );
  }

  return (
    <main
      data-slot="files-page"
      aria-label="Files"
      className="flex h-full min-h-0 min-w-0 flex-1 flex-col"
    >
      <header className="flex min-w-0 shrink-0 items-center justify-between gap-2 border-b px-3 py-2 sm:px-4">
        <div className="flex min-w-0 flex-1 items-center gap-1.5">
          <Button asChild variant="ghost" size="icon" className="size-7 shrink-0 md:hidden">
            <Link to="/files" aria-label="Back to files">
              <ArrowLeft aria-hidden="true" className="size-4" />
            </Link>
          </Button>
          <nav
            aria-label="File path"
            data-slot="files-breadcrumbs"
            className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto font-mono text-xs"
          >
            <Link
              to="/files"
              className="text-muted-foreground hover:text-foreground shrink-0 rounded px-1 py-0.5 transition-colors"
            >
              store
            </Link>
            {crumbs.map((crumb, index) => {
              const isLast = index === crumbs.length - 1;
              return (
                <Fragment key={crumb.path}>
                  <ChevronRight
                    aria-hidden="true"
                    className="text-muted-foreground/60 size-3 shrink-0"
                  />
                  {isLast ? (
                    <span className="text-foreground truncate font-medium">{crumb.label}</span>
                  ) : (
                    <Link
                      to={filesHref(crumb.path)}
                      className="text-muted-foreground hover:text-foreground shrink-0 rounded px-1 py-0.5 transition-colors"
                    >
                      {crumb.label}
                    </Link>
                  )}
                </Fragment>
              );
            })}
          </nav>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className="size-7 shrink-0"
            aria-label="Copy file path"
            title={copiedPath ? "Copied path" : "Copy file path"}
            onClick={() => {
              void copyText(activePath).then((ok) => {
                if (ok) setCopiedPath(true);
              });
            }}
          >
            {copiedPath ? (
              <Check aria-hidden="true" className="size-3.5" />
            ) : (
              <Copy aria-hidden="true" className="size-3.5" />
            )}
          </Button>
        </div>

        {!isDirectory && (
          <div className="flex shrink-0 items-center gap-1.5">
            {loaded && (
              <span
                data-slot="files-status"
                className={cn(
                  "hidden text-xs sm:inline",
                  dirty ? "text-warning font-medium" : "text-muted-foreground",
                )}
              >
                {dirty ? "Unsaved" : formatFileSize(loaded.size)}
              </span>
            )}
            <Button
              type="button"
              size="sm"
              variant="ghost"
              className="h-7 px-2 text-xs"
              disabled={fileQuery.isFetching || saving}
              disabledReason="The file is busy."
              onClick={() => void handleReload()}
              title="Reload from disk"
            >
              <RefreshCw
                aria-hidden="true"
                className={cn("size-3.5", fileQuery.isFetching && "motion-safe:animate-spin")}
              />
              <span className="hidden sm:inline">Reload</span>
            </Button>
            <Button
              type="button"
              size="sm"
              className="h-7 px-2.5 text-xs"
              data-slot="files-save"
              disabled={!loaded || !dirty || saving}
              disabledReason={saving ? "Saving file…" : "No unsaved changes."}
              onClick={() => void handleSave()}
            >
              {saving ? (
                <LoaderCircle aria-hidden="true" className="size-3.5 motion-safe:animate-spin" />
              ) : (
                <Save aria-hidden="true" className="size-3.5" />
              )}
              Save
            </Button>
          </div>
        )}
      </header>

      {saveError && (
        <p role="alert" className="text-destructive shrink-0 border-b px-4 py-2 text-xs">
          {saveError}
        </p>
      )}

      {isDirectory ? (
        <DirectoryView
          source={source}
          dir={activePath}
          onOpenPath={(next) => navigate(filesHref(next))}
        />
      ) : fileQuery.isPending ? (
        <div className="flex flex-1 items-center justify-center p-6">
          <p role="status" className="text-muted-foreground flex items-center gap-2 text-sm">
            <LoaderCircle aria-hidden="true" className="size-4 motion-safe:animate-spin" />
            Loading file…
          </p>
        </div>
      ) : fileQuery.isError ? (
        <div className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
          <p role="alert" className="text-destructive max-w-md text-sm">
            {fileQuery.error.message}
          </p>
          <Button type="button" size="sm" variant="outline" onClick={() => void handleReload()}>
            Retry
          </Button>
        </div>
      ) : (
        <div ref={editorContainerRef} className="flex min-h-0 flex-1 flex-col">
          <CodeEditor
            key={fileIdentity}
            value={buffer}
            onValueChange={setBuffer}
            language={languageForPath(activePath)}
            label={activePath}
            aria-label={`Editor for ${activePath}`}
            className="h-full max-h-none flex-1 resize-none rounded-none border-0 focus-within:ring-0"
            style={{ height: undefined }}
          />
        </div>
      )}
    </main>
  );
}

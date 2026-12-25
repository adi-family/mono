import { Fragment, useEffect, useState } from "react";
import {
  ArrowLeft,
  Check,
  ChevronRight,
  Copy,
  LoaderCircle,
  Redo2,
  RefreshCw,
  Save,
  TriangleAlert,
  Undo2,
  X,
} from "lucide-react";
import { Link } from "react-router-dom";

import { Button, cn } from "@design-system/ui";

import { copyAdiRef, formatAdiRef, type FileAdiRef } from "../../lib/adi-refs";
import {
  fileNameOf,
  filesHref,
  formatFileSize,
  pathBreadcrumbs,
  type FileKind,
  type FileViewMode,
} from "../../lib/files";
import { ModeSwitcher } from "./ModeSwitcher";
import type { FileConflict } from "./useFileBuffers";

/** What the office editors do not read of a file, for the most part: a save leaves it out. */
const DROPPED_BY_SAVE: Partial<Record<FileKind, string>> = {
  xlsx: "formulas, number formats, merged cells, styles, charts, and macros",
  docx: "headers, footers, comments, page setup, equations, fonts, colors, charts, and some pictures",
  pptx: "charts, diagrams, layouts, animations, media, and links",
};

export function FilesHeader({
  source,
  activePath,
  isDirectory,
  isBinaryKind,
  isSqliteKind,
  fileKind,
  activeMode,
  returnFromDiffMode,
  canShowDiff,
  supportsDiff,
  dirty,
  hasGitChanges,
  loadedSize,
  isEditableMode,
  canUndo,
  canRedo,
  isFetching,
  saving,
  conflict,
  readError,
  saveError,
  keptAs,
  onModeChange,
  onUndo,
  onRedo,
  onReload,
  onRetry,
  onSave,
  onSaveAnyway,
  onLoadFromDisk,
  onDismissKept,
}: {
  source?: string;
  activePath: string;
  isDirectory: boolean;
  isBinaryKind: boolean;
  isSqliteKind: boolean;
  fileKind: FileKind;
  activeMode: FileViewMode;
  returnFromDiffMode: FileViewMode;
  canShowDiff: boolean;
  supportsDiff: boolean;
  dirty: boolean;
  hasGitChanges: boolean;
  loadedSize: number | null;
  isEditableMode: boolean;
  canUndo: boolean;
  canRedo: boolean;
  isFetching: boolean;
  saving: boolean;
  /** Set while Save would undo a change on disk. The reader then has to choose what to keep. */
  conflict: FileConflict | null;
  /** Why the file could not be read again, while the page shows what was read before. */
  readError: string | null;
  saveError: string | null;
  /** The copy of the version that the last save replaced, if it made one. */
  keptAs: string | null;
  onModeChange: (next: FileViewMode) => void;
  onUndo: () => void;
  onRedo: () => void;
  onReload: () => void;
  onRetry: () => void;
  onSave: () => void;
  onSaveAnyway: () => void;
  onLoadFromDisk: () => void;
  onDismissKept: () => void;
}) {
  const [copiedPath, setCopiedPath] = useState(false);

  useEffect(() => {
    if (!copiedPath) return;
    const timer = window.setTimeout(() => setCopiedPath(false), 1800);
    return () => window.clearTimeout(timer);
  }, [copiedPath]);

  const crumbs = pathBreadcrumbs(activePath);
  const fileRef: FileAdiRef = {
    kind: "file",
    path: activePath,
    ...(source ? { source } : {}),
    label: fileNameOf(activePath),
  };

  return (
    <>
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
            aria-label="Copy file reference"
            title={
              copiedPath ? "Copied file reference" : `Copy file reference: ${formatAdiRef(fileRef)}`
            }
            onClick={() => {
              void copyAdiRef(fileRef).then((ok) => {
                if (ok) setCopiedPath(true);
              });
            }}
          >
            {copiedPath ? (
              <Check aria-hidden="true" className="size-3.5 text-emerald-500" />
            ) : (
              <Copy aria-hidden="true" className="size-3.5" />
            )}
          </Button>
        </div>

        {!isDirectory && (
          <div className="flex shrink-0 items-center gap-2">
            <ModeSwitcher
              kind={fileKind}
              mode={activeMode}
              showDiff={canShowDiff}
              dirty={dirty || hasGitChanges}
              onChange={onModeChange}
            />

            {loadedSize !== null &&
              (dirty && supportsDiff ? (
                <button
                  type="button"
                  data-slot="files-status"
                  onClick={() => onModeChange(activeMode === "diff" ? returnFromDiffMode : "diff")}
                  title={
                    activeMode === "diff"
                      ? "Return to editor"
                      : "Click to view unsaved changes diff"
                  }
                  className="text-warning hidden text-xs font-medium hover:underline md:inline"
                >
                  Unsaved
                </button>
              ) : (
                <span
                  data-slot="files-status"
                  className={cn(
                    "hidden text-xs md:inline",
                    dirty ? "text-warning font-medium" : "text-muted-foreground",
                  )}
                >
                  {dirty ? "Unsaved" : formatFileSize(loadedSize)}
                </span>
              ))}
            {!isSqliteKind && (
              <div className="flex items-center gap-0.5">
                <Button
                  type="button"
                  size="icon"
                  variant="ghost"
                  className="size-7"
                  data-slot="files-undo"
                  disabled={!isEditableMode || !canUndo}
                  disabledReason={
                    isEditableMode ? "Nothing to undo." : "Switch to an editable mode to undo."
                  }
                  onClick={onUndo}
                  title="Undo (⌘Z)"
                  aria-label="Undo"
                >
                  <Undo2 aria-hidden="true" className="size-3.5" />
                </Button>
                <Button
                  type="button"
                  size="icon"
                  variant="ghost"
                  className="size-7"
                  data-slot="files-redo"
                  disabled={!isEditableMode || !canRedo}
                  disabledReason={
                    isEditableMode ? "Nothing to redo." : "Switch to an editable mode to redo."
                  }
                  onClick={onRedo}
                  title="Redo (⇧⌘Z)"
                  aria-label="Redo"
                >
                  <Redo2 aria-hidden="true" className="size-3.5" />
                </Button>
              </div>
            )}
            <Button
              type="button"
              size="sm"
              variant="ghost"
              className="h-7 px-2 text-xs"
              disabled={isFetching || saving}
              disabledReason="The file is busy."
              onClick={onReload}
              title="Reload from disk"
            >
              <RefreshCw
                aria-hidden="true"
                className={cn("size-3.5", isFetching && "motion-safe:animate-spin")}
              />
              <span className="hidden lg:inline">Reload</span>
            </Button>
            {!isSqliteKind && (
              <Button
                type="button"
                size="sm"
                className="h-7 px-2.5 text-xs"
                data-slot="files-save"
                disabled={!dirty || saving || conflict !== null}
                disabledReason={
                  saving
                    ? "Saving file…"
                    : conflict
                      ? "Choose below what to do about the change on disk."
                      : "No unsaved changes."
                }
                onClick={onSave}
              >
                {saving ? (
                  <LoaderCircle aria-hidden="true" className="size-3.5 motion-safe:animate-spin" />
                ) : (
                  <Save aria-hidden="true" className="size-3.5" />
                )}
                Save
              </Button>
            )}
          </div>
        )}
      </header>

      {!isDirectory && isBinaryKind && (
        <div
          role="note"
          data-slot="files-beta-warning"
          className="flex shrink-0 items-center gap-2 border-b border-amber-500/25 bg-amber-500/10 px-3 py-1.5 text-xs text-amber-800 sm:px-4 dark:text-amber-200"
        >
          <TriangleAlert
            aria-hidden="true"
            className="size-3.5 shrink-0 text-amber-600 dark:text-amber-400"
          />
          <span className="rounded bg-amber-500/20 px-1.5 py-0.5 text-[10px] font-semibold tracking-wide uppercase">
            Beta
          </span>
          <span className="min-w-0 flex-1">
            {fileKind.toUpperCase()} interactive view &amp; saving is in beta — a save drops what
            this editor cannot read, such as {DROPPED_BY_SAVE[fileKind]}. The original is kept
            beside the file.
          </span>
        </div>
      )}

      {keptAs && (
        <div
          role="status"
          data-slot="files-kept-copy"
          className="text-muted-foreground flex shrink-0 items-center gap-2 border-b px-3 py-1 text-[13px] sm:px-4"
        >
          <p className="min-w-0 flex-1 truncate">
            <span className="text-foreground/85 font-semibold">Previous version</span> kept as{" "}
            <span title={keptAs} className="font-mono text-xs">
              {fileNameOf(keptAs)}
            </span>
          </p>
          <Link
            to={filesHref(keptAs)}
            aria-label={`Open ${fileNameOf(keptAs)}`}
            className="hover:text-foreground shrink-0 underline underline-offset-2"
          >
            Open
          </Link>
          <Button
            type="button"
            size="icon"
            variant="ghost"
            className="size-6 shrink-0"
            aria-label="Dismiss notice"
            onClick={onDismissKept}
          >
            <X aria-hidden="true" className="size-3.5" />
          </Button>
        </div>
      )}

      {conflict && (
        <div
          data-slot="files-conflict"
          className="flex shrink-0 flex-wrap items-center gap-2 border-b px-3 py-1 text-[13px] sm:px-4"
        >
          <p role="alert" className="text-muted-foreground min-w-0 grow basis-80">
            <span className="text-foreground/85 font-semibold">
              This file {conflict === "gone" ? "was moved or deleted" : "changed on disk"}
            </span>{" "}
            since it was opened, so your changes were not saved.
          </p>
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="text-xs"
            onClick={onSaveAnyway}
          >
            Save anyway
          </Button>
          {conflict === "changed" && (
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="text-xs"
              onClick={onLoadFromDisk}
            >
              Load the version on disk
            </Button>
          )}
        </div>
      )}

      {readError && (
        <div
          role="alert"
          data-slot="files-read-error"
          className="text-destructive flex shrink-0 items-start gap-3 border-b px-4 py-2 text-xs"
        >
          <p className="min-w-0 flex-1 wrap-anywhere">Could not refresh this file: {readError}</p>
          <button
            type="button"
            className="text-foreground shrink-0 underline underline-offset-2"
            onClick={onRetry}
          >
            Retry
          </button>
        </div>
      )}

      {saveError && (
        <p role="alert" className="text-destructive shrink-0 border-b px-4 py-2 text-xs">
          {saveError}
        </p>
      )}
    </>
  );
}

import { Fragment, useMemo, useState } from "react";
import { Check, Columns2, FileDiff, Rows3, RotateCcw } from "lucide-react";

import { Button, cn } from "@design-system/ui";

import {
  buildSplitRows,
  computeLineDiff,
  type DiffLine,
  type DiffSegment,
} from "../../lib/file-diff";

interface DiffViewerProps {
  path: string;
  original: string;
  modified: string;
  /** Optional note shown in the diff bar (e.g. for git diff or formatted binary diffs). */
  note?: string;
  /** Label for the left pane in Split view (default: "Saved (disk)"). */
  originalLabel?: string;
  /** Label for the right pane in Split view (default: "Modified (unsaved)"). */
  modifiedLabel?: string;
  /** Optional bar rendered at the very top of the diff viewer (e.g. From/To selector), visible even when there are no changes. */
  headerBar?: React.ReactNode;
  /** Optional extra controls rendered in the diff toolbar (e.g. Git vs. Unsaved source switch). */
  toolbarExtra?: React.ReactNode;
  emptyTitle?: string;
  emptyDescription?: string;
  onRevert?: () => void;
  onBackToEditor?: () => void;
}

type DiffLayout = "unified" | "split";
type DiffScope = "hunks" | "full";

function LineContent({ line }: { line: DiffLine }) {
  if (!line.segments || line.segments.length === 0) {
    return <code className="block pr-3">{line.content || " "}</code>;
  }
  const highlightClass =
    line.type === "addition"
      ? "rounded-[2px] bg-emerald-500/25"
      : line.type === "deletion"
        ? "rounded-[2px] bg-destructive/25"
        : "";

  return (
    <code className="block pr-3">
      {line.segments.map((seg: DiffSegment, idx: number) =>
        seg.changed ? (
          <span key={idx} className={highlightClass}>
            {seg.text}
          </span>
        ) : (
          <Fragment key={idx}>{seg.text}</Fragment>
        ),
      )}
    </code>
  );
}

function UnifiedLines({
  lines,
  lineNumberWidth,
}: {
  lines: readonly DiffLine[];
  lineNumberWidth: number;
}) {
  return (
    <>
      {lines.map((line, index) => (
        <div
          key={`${line.type}-${line.oldLineNumber ?? "x"}-${line.newLineNumber ?? "x"}-${index}`}
          data-slot="file-diff-line"
          data-type={line.type}
          className={cn(
            "flex whitespace-pre",
            line.type === "addition" && "bg-emerald-500/10 text-emerald-800 dark:text-emerald-300",
            line.type === "deletion" && "bg-destructive/10 text-destructive",
          )}
        >
          <span
            aria-hidden="true"
            style={{ width: `${lineNumberWidth + 2}ch` }}
            className="text-muted-foreground/80 shrink-0 select-none pr-2 text-right tabular-nums"
          >
            {line.oldLineNumber ?? ""}
          </span>
          <span
            aria-hidden="true"
            style={{ width: `${lineNumberWidth + 2}ch` }}
            className="text-muted-foreground/80 border-border/50 shrink-0 select-none border-r pr-2 text-right tabular-nums"
          >
            {line.newLineNumber ?? ""}
          </span>
          <span className="w-5 shrink-0 select-none text-center">
            {line.type === "addition" ? "+" : line.type === "deletion" ? "−" : " "}
          </span>
          <LineContent line={line} />
        </div>
      ))}
    </>
  );
}

function SplitLines({
  lines,
  lineNumberWidth,
}: {
  lines: readonly DiffLine[];
  lineNumberWidth: number;
}) {
  const rows = useMemo(() => buildSplitRows(lines), [lines]);
  return (
    <>
      {rows.map((row, index) => {
        const left = row.left;
        const right = row.right;
        return (
          <div
            key={index}
            data-slot="file-diff-split-row"
            className="divide-border/50 grid min-w-full grid-cols-2 divide-x"
          >
            <div
              data-type={left?.type ?? "empty"}
              className={cn(
                "flex min-w-0 overflow-hidden whitespace-pre",
                left?.type === "deletion" && "bg-destructive/10 text-destructive",
                !left && "bg-muted/25",
              )}
            >
              <span
                aria-hidden="true"
                style={{ width: `${lineNumberWidth + 2}ch` }}
                className="text-muted-foreground/80 border-border/50 shrink-0 select-none border-r pr-2 text-right tabular-nums"
              >
                {left?.oldLineNumber ?? ""}
              </span>
              <span className="w-5 shrink-0 select-none text-center">
                {left?.type === "deletion" ? "−" : " "}
              </span>
              {left ? (
                <div className="min-w-0 flex-1 overflow-x-auto">
                  <LineContent line={left} />
                </div>
              ) : (
                <code className="block pr-3"> </code>
              )}
            </div>
            <div
              data-type={right?.type ?? "empty"}
              className={cn(
                "flex min-w-0 overflow-hidden whitespace-pre",
                right?.type === "addition" &&
                  "bg-emerald-500/10 text-emerald-800 dark:text-emerald-300",
                !right && "bg-muted/25",
              )}
            >
              <span
                aria-hidden="true"
                style={{ width: `${lineNumberWidth + 2}ch` }}
                className="text-muted-foreground/80 border-border/50 shrink-0 select-none border-r pr-2 text-right tabular-nums"
              >
                {right?.newLineNumber ?? ""}
              </span>
              <span className="w-5 shrink-0 select-none text-center">
                {right?.type === "addition" ? "+" : " "}
              </span>
              {right ? (
                <div className="min-w-0 flex-1 overflow-x-auto">
                  <LineContent line={right} />
                </div>
              ) : (
                <code className="block pr-3"> </code>
              )}
            </div>
          </div>
        );
      })}
    </>
  );
}

export function DiffViewer({
  path,
  original,
  modified,
  note,
  originalLabel = "Saved (disk)",
  modifiedLabel = "Modified (unsaved)",
  headerBar,
  toolbarExtra,
  emptyTitle = "No unsaved changes",
  emptyDescription,
  onRevert,
  onBackToEditor,
}: DiffViewerProps) {
  const [layout, setLayout] = useState<DiffLayout>("unified");
  const [scope, setScope] = useState<DiffScope>("hunks");

  const diff = useMemo(() => computeLineDiff(original, modified), [original, modified]);

  const lineNumberWidth = useMemo(() => {
    let max = 3;
    for (const line of diff.lines) {
      if (line.oldLineNumber !== undefined) {
        max = Math.max(max, String(line.oldLineNumber).length);
      }
      if (line.newLineNumber !== undefined) {
        max = Math.max(max, String(line.newLineNumber).length);
      }
    }
    return max;
  }, [diff.lines]);

  if (!diff.hasChanges) {
    return (
      <div data-slot="file-diff-viewer" className="flex min-h-0 flex-1 flex-col">
        {headerBar}
        <div
          data-slot="file-diff-empty"
          className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 p-6 text-center"
        >
          <div className="bg-muted flex size-10 items-center justify-center rounded-xl">
            <Check aria-hidden="true" className="text-muted-foreground size-5" />
          </div>
          <div className="space-y-1">
            <h2 className="text-sm font-medium">{emptyTitle}</h2>
            <p className="text-muted-foreground max-w-sm text-xs leading-relaxed">
              {emptyDescription ?? (
                <>
                  The current buffer for <span className="text-foreground font-mono">{path}</span>{" "}
                  matches the saved file on disk.
                </>
              )}
            </p>
          </div>
          {onBackToEditor && (
            <Button type="button" size="sm" variant="outline" onClick={onBackToEditor}>
              Back to editor
            </Button>
          )}
        </div>
      </div>
    );
  }

  return (
    <div data-slot="file-diff-viewer" className="flex min-h-0 flex-1 flex-col">
      {headerBar}
      <div
        data-slot="file-diff-toolbar"
        className="bg-muted/30 flex shrink-0 flex-wrap items-center justify-between gap-2 border-b px-3 py-1.5 text-xs sm:px-4"
      >
        <div className="flex min-w-0 items-center gap-2.5">
          <span className="text-muted-foreground flex items-center gap-1.5">
            <FileDiff aria-hidden="true" className="size-3.5 shrink-0" />
            <span className="truncate">{note ?? "Unsaved changes vs. saved file on disk"}</span>
          </span>
          <span
            data-slot="file-diff-stats"
            className="flex shrink-0 items-center gap-1.5 font-mono font-medium"
            aria-label={`${diff.additions} additions, ${diff.deletions} deletions`}
          >
            <span className="text-emerald-700 dark:text-emerald-400">+{diff.additions}</span>
            <span className="text-destructive">−{diff.deletions}</span>
          </span>
        </div>

        <div className="flex shrink-0 items-center gap-2">
          {toolbarExtra}
          <div
            role="group"
            aria-label="Diff context"
            className="bg-muted flex items-center rounded-md p-0.5"
          >
            <button
              type="button"
              data-diff-scope="hunks"
              aria-pressed={scope === "hunks"}
              onClick={() => setScope("hunks")}
              className={cn(
                "rounded px-2 py-0.5 text-xs transition-colors",
                scope === "hunks"
                  ? "bg-background text-foreground font-medium shadow-xs"
                  : "text-muted-foreground hover:text-foreground",
              )}
            >
              Changes
            </button>
            <button
              type="button"
              data-diff-scope="full"
              aria-pressed={scope === "full"}
              onClick={() => setScope("full")}
              className={cn(
                "rounded px-2 py-0.5 text-xs transition-colors",
                scope === "full"
                  ? "bg-background text-foreground font-medium shadow-xs"
                  : "text-muted-foreground hover:text-foreground",
              )}
            >
              Full file
            </button>
          </div>

          <div
            role="group"
            aria-label="Diff layout"
            className="bg-muted flex items-center rounded-md p-0.5"
          >
            <button
              type="button"
              data-diff-layout="unified"
              aria-pressed={layout === "unified"}
              onClick={() => setLayout("unified")}
              title="Unified diff"
              className={cn(
                "inline-flex items-center gap-1 rounded px-2 py-0.5 text-xs transition-colors",
                layout === "unified"
                  ? "bg-background text-foreground font-medium shadow-xs"
                  : "text-muted-foreground hover:text-foreground",
              )}
            >
              <Rows3 aria-hidden="true" className="size-3" />
              <span className="hidden sm:inline">Unified</span>
            </button>
            <button
              type="button"
              data-diff-layout="split"
              aria-pressed={layout === "split"}
              onClick={() => setLayout("split")}
              title="Side-by-side diff"
              className={cn(
                "inline-flex items-center gap-1 rounded px-2 py-0.5 text-xs transition-colors",
                layout === "split"
                  ? "bg-background text-foreground font-medium shadow-xs"
                  : "text-muted-foreground hover:text-foreground",
              )}
            >
              <Columns2 aria-hidden="true" className="size-3" />
              <span className="hidden sm:inline">Split</span>
            </button>
          </div>

          {onRevert && (
            <Button
              type="button"
              size="sm"
              variant="ghost"
              className="text-muted-foreground hover:text-destructive h-6 px-2 text-xs"
              data-slot="file-diff-revert"
              onClick={onRevert}
              title="Revert unsaved edits to the saved file on disk"
            >
              <RotateCcw aria-hidden="true" className="size-3" />
              Revert
            </Button>
          )}
        </div>
      </div>

      {layout === "split" && (
        <div className="bg-muted/20 text-muted-foreground divide-border/60 grid shrink-0 grid-cols-2 divide-x border-b text-[11px] font-medium">
          <div className="px-3 py-1">{originalLabel}</div>
          <div className="px-3 py-1">{modifiedLabel}</div>
        </div>
      )}

      <div
        data-slot="file-diff-viewport"
        role="region"
        aria-label={`Diff for ${path}`}
        tabIndex={0}
        className="focus-visible:ring-ring/50 min-h-0 flex-1 overflow-auto font-mono text-[13px] leading-5 outline-none focus-visible:ring-2 focus-visible:ring-inset"
      >
        <div className={cn(layout === "unified" ? "w-max min-w-full py-1" : "min-w-full py-1")}>
          {scope === "full" ? (
            layout === "unified" ? (
              <UnifiedLines lines={diff.lines} lineNumberWidth={lineNumberWidth} />
            ) : (
              <SplitLines lines={diff.lines} lineNumberWidth={lineNumberWidth} />
            )
          ) : (
            diff.hunks.map((hunk, hunkIdx) => (
              <Fragment key={`${hunk.oldStart}-${hunk.newStart}-${hunkIdx}`}>
                <div
                  data-slot="file-diff-hunk-header"
                  className={cn(
                    "bg-muted/40 text-muted-foreground border-border/60 flex items-center gap-3 border-y px-3 py-1 text-xs select-none",
                    hunkIdx > 0 && "mt-2",
                  )}
                >
                  <span>
                    @@ −{hunk.oldStart},{hunk.oldCount} +{hunk.newStart},{hunk.newCount} @@
                  </span>
                  {hunk.collapsedBefore > 0 && (
                    <span className="text-muted-foreground/70">
                      ({hunk.collapsedBefore} unchanged{" "}
                      {hunk.collapsedBefore === 1 ? "line" : "lines"} hidden)
                    </span>
                  )}
                </div>
                {layout === "unified" ? (
                  <UnifiedLines lines={hunk.lines} lineNumberWidth={lineNumberWidth} />
                ) : (
                  <SplitLines lines={hunk.lines} lineNumberWidth={lineNumberWidth} />
                )}
              </Fragment>
            ))
          )}
        </div>
      </div>
    </div>
  );
}

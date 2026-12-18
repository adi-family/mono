import { LoaderCircle } from "lucide-react";

import { Button } from "@design-system/ui";

import { DiffViewer } from "../file-viewers/DiffViewer";
import {
  formatHtmlForDiff,
  formatPresentationForDiff,
  formatWorkbookForDiff,
} from "../../lib/file-diff";
import type { FileKind, FsContent, FsGitBaseContent, FsGitCommit } from "../../lib/files";
import type { PresentationData } from "../../lib/pptx-codec";
import type { WorkbookData } from "../../lib/tabular";
import { buildDiffSelectOptions, formatDiffTargetLabel } from "./files-git-utils";
import { CompareDiffToolbar, GitDiffToolbar } from "./GitDiffToolbar";

export function FileDiffPane({
  activePath,
  fileKind,
  dirty,
  buffer,
  baselineContent,
  parsedXlsxBaseline,
  xlsxWorkbook,
  onRevertXlsx,
  docxBaseline,
  docxHtml,
  onRevertDocx,
  parsedPptxBaseline,
  pptxDeck,
  onRevertPptx,
  comparePath,
  compareTextQuery,
  onSwapCompare,
  onClearCompare,
  fromGitRef,
  toGitRef,
  fromGitQuery,
  toGitQuery,
  gitBase,
  commits,
  branch,
  activeFromTarget,
  activeToTarget,
  onChangeTargets,
  onResetToHead,
  onRevertBuffer,
  onBackToEditor,
}: {
  activePath: string;
  fileKind: FileKind;
  dirty: boolean;
  buffer: string;
  baselineContent: string | undefined;
  parsedXlsxBaseline: WorkbookData | null;
  xlsxWorkbook: WorkbookData | null;
  onRevertXlsx: (baseline: WorkbookData) => void;
  docxBaseline: string | null;
  docxHtml: string;
  onRevertDocx: (baseline: string) => void;
  parsedPptxBaseline: PresentationData | null;
  pptxDeck: PresentationData | null;
  onRevertPptx: (baseline: PresentationData) => void;
  comparePath: string | null;
  compareTextQuery: {
    isPending: boolean;
    isError: boolean;
    error: Error | null;
    data: FsContent | undefined;
    refetch: () => unknown;
  };
  onSwapCompare: () => void;
  onClearCompare: () => void;
  fromGitRef: string | null;
  toGitRef: string | null;
  fromGitQuery: {
    isPending: boolean;
    isError: boolean;
    error: Error | null;
    data: FsGitBaseContent | undefined;
  };
  toGitQuery: {
    isPending: boolean;
    isError: boolean;
    error: Error | null;
    data: FsGitBaseContent | undefined;
  };
  gitBase: FsGitBaseContent | null;
  commits: readonly FsGitCommit[];
  branch: string | null;
  activeFromTarget: string;
  activeToTarget: string;
  onChangeTargets: (from: string, to: string) => void;
  onResetToHead: () => void;
  onRevertBuffer: (original: string) => void;
  onBackToEditor: () => void;
}) {
  if (fileKind === "xlsx") {
    return (
      <DiffViewer
        path={activePath}
        original={formatWorkbookForDiff(parsedXlsxBaseline)}
        modified={formatWorkbookForDiff(xlsxWorkbook)}
        note="Workbook sheet & row diff vs. saved XLSX on disk"
        onRevert={dirty && parsedXlsxBaseline ? () => onRevertXlsx(parsedXlsxBaseline) : undefined}
        onBackToEditor={onBackToEditor}
      />
    );
  }

  if (fileKind === "docx") {
    return (
      <DiffViewer
        path={activePath}
        original={formatHtmlForDiff(docxBaseline ?? "")}
        modified={formatHtmlForDiff(docxHtml)}
        note="Document HTML diff vs. saved DOCX on disk"
        onRevert={dirty && docxBaseline !== null ? () => onRevertDocx(docxBaseline) : undefined}
        onBackToEditor={onBackToEditor}
      />
    );
  }

  if (fileKind === "pptx") {
    return (
      <DiffViewer
        path={activePath}
        original={formatPresentationForDiff(parsedPptxBaseline)}
        modified={formatPresentationForDiff(pptxDeck)}
        note="Presentation slide diff vs. saved PPTX on disk"
        onRevert={dirty && parsedPptxBaseline ? () => onRevertPptx(parsedPptxBaseline) : undefined}
        onBackToEditor={onBackToEditor}
      />
    );
  }

  if (comparePath) {
    if (compareTextQuery.isPending) {
      return (
        <div className="flex flex-1 items-center justify-center p-6">
          <p role="status" className="text-muted-foreground flex items-center gap-2 text-sm">
            <LoaderCircle aria-hidden="true" className="size-4 motion-safe:animate-spin" />
            Loading comparison file…
          </p>
        </div>
      );
    }
    if (compareTextQuery.isError || !compareTextQuery.data) {
      return (
        <div className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
          <p role="alert" className="text-destructive max-w-md text-sm">
            Could not load comparison file <span className="font-mono">{comparePath}</span>:{" "}
            {compareTextQuery.error?.message}
          </p>
          <Button
            type="button"
            size="sm"
            variant="outline"
            onClick={() => void compareTextQuery.refetch()}
          >
            Retry
          </Button>
        </div>
      );
    }
    return (
      <DiffViewer
        path={activePath}
        original={compareTextQuery.data.content}
        modified={buffer}
        note={`Comparing ${comparePath} → ${activePath}`}
        originalLabel={comparePath}
        modifiedLabel={dirty ? `${activePath} (unsaved)` : activePath}
        headerBar={
          <CompareDiffToolbar
            comparePath={comparePath}
            activePath={activePath}
            onSwap={onSwapCompare}
            onClear={onClearCompare}
          />
        }
        onBackToEditor={onBackToEditor}
      />
    );
  }

  if ((fromGitRef && fromGitQuery.isPending) || (toGitRef && toGitQuery.isPending)) {
    return (
      <div className="flex flex-1 items-center justify-center p-6">
        <p role="status" className="text-muted-foreground flex items-center gap-2 text-sm">
          <LoaderCircle aria-hidden="true" className="size-4 motion-safe:animate-spin" />
          Loading git revision…
        </p>
      </div>
    );
  }

  if ((fromGitRef && fromGitQuery.isError) || (toGitRef && toGitQuery.isError)) {
    return (
      <div className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
        <p role="alert" className="text-destructive max-w-md text-sm">
          Could not load git revision:{" "}
          {fromGitQuery.error?.message ?? toGitQuery.error?.message ?? "Unknown git error"}
        </p>
        <Button type="button" size="sm" variant="outline" onClick={onResetToHead}>
          Reset to HEAD → Working
        </Button>
      </div>
    );
  }

  const selectOptions = buildDiffSelectOptions({
    dirty,
    hasGitBase: Boolean(gitBase),
    commits,
    activeFromTarget,
    activeToTarget,
  });

  const resolveTargetText = (target: string, gitData: FsGitBaseContent | undefined): string => {
    if (target === "working") return buffer;
    if (target === "disk") return baselineContent ?? "";
    return gitData?.content ?? "";
  };

  const originalText = resolveTargetText(activeFromTarget, fromGitQuery.data);
  const modifiedText = resolveTargetText(activeToTarget, toGitQuery.data);
  const fromLabel = formatDiffTargetLabel(activeFromTarget, dirty, commits);
  const toLabel = formatDiffTargetLabel(activeToTarget, dirty, commits);
  const showRangeBar = Boolean(gitBase) || dirty;

  return (
    <DiffViewer
      path={activePath}
      original={originalText}
      modified={modifiedText}
      note={`${fromLabel} → ${toLabel}`}
      originalLabel={fromLabel}
      modifiedLabel={toLabel}
      emptyTitle="No differences"
      emptyDescription={`"${fromLabel}" and "${toLabel}" have identical contents for ${activePath}.`}
      headerBar={
        showRangeBar ? (
          <GitDiffToolbar
            branch={branch}
            fromTarget={activeFromTarget}
            toTarget={activeToTarget}
            options={selectOptions}
            onChangeFrom={(val) => onChangeTargets(val, activeToTarget)}
            onChangeTo={(val) => onChangeTargets(activeFromTarget, val)}
            onSwap={() => onChangeTargets(activeToTarget, activeFromTarget)}
          />
        ) : undefined
      }
      onRevert={
        activeToTarget === "working" && originalText !== modifiedText
          ? () => onRevertBuffer(originalText)
          : undefined
      }
      onBackToEditor={onBackToEditor}
    />
  );
}

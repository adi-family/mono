import { useEffect, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { LoaderCircle } from "lucide-react";
import { useLocation, useNavigate, useSearchParams } from "react-router-dom";

import { Button } from "@design-system/ui";

import { SqliteViewer } from "../components/file-viewers/SqliteViewer";
import { DirectoryView } from "../components/files/DirectoryView";
import { FileContentPane } from "../components/files/FileContentPane";
import { FileDiffPane } from "../components/files/FileDiffPane";
import { FilesEmptyState, InvalidFilePathView } from "../components/files/FilesEmptyState";
import { FilesHeader } from "../components/files/FilesHeader";
import { parseGitTargetRef } from "../components/files/files-git-utils";
import { useFileBuffers } from "../components/files/useFileBuffers";
import { useFileShortcuts } from "../components/files/useFileShortcuts";
import { useRequestedPath } from "../components/files/useRequestedPath";
import {
  defaultModeForKind,
  fileKindForPath,
  fileNameOf,
  filesHref,
  fsBinaryKey,
  fsFileKey,
  fsGitBaseKey,
  fsGitLogKey,
  isNotAFileError,
  parseLineHash,
  readStoreFile,
  readStoreFileBinary,
  readStoreFileGitBase,
  readStoreFileGitLog,
  supportedModesForKind,
  type FileKind,
  type FileViewMode,
} from "../lib/files";
import { useFilesSource } from "../lib/files-source";

export function Files() {
  const [storedSource, setStoredSource] = useFilesSource();
  const [searchParams] = useSearchParams();
  const urlNode = searchParams.get("node")?.trim() || undefined;
  useEffect(() => {
    if (urlNode && urlNode !== storedSource) {
      setStoredSource(urlNode);
    }
  }, [urlNode, storedSource, setStoredSource]);
  const source = urlNode ?? storedSource;
  const { path: activePath, comparePath, gitRef, invalid, requestedMode } = useRequestedPath();
  const [diffTargets, setDiffTargets] = useState<{
    key: string;
    from: string;
    to: string;
  } | null>(null);
  const { hash } = useLocation();
  const targetLine = parseLineHash(hash);
  const editorContainerRef = useRef<HTMLDivElement>(null);
  const navigate = useNavigate();

  const fileKind: FileKind = activePath ? fileKindForPath(activePath) : "text";
  const isBinaryKind = fileKind === "xlsx" || fileKind === "docx" || fileKind === "pptx";
  const isSqliteKind = fileKind === "sqlite";
  const isTextKind = !isBinaryKind && !isSqliteKind;

  const [modeState, setModeState] = useState<{ key: string; mode: FileViewMode }>({
    key: "",
    mode: "raw",
  });
  const [lastNonDiffMode, setLastNonDiffMode] = useState<{ key: string; mode: FileViewMode }>({
    key: "",
    mode: "raw",
  });

  const fileIdentity = `${source ?? ""}::${activePath}`;

  // Resolve active mode for this file: user choice for this file -> URL ?mode -> smart default.
  const support = supportedModesForKind(fileKind);
  const rawActiveMode: FileViewMode =
    modeState.key === fileIdentity
      ? modeState.mode
      : requestedMode && support[requestedMode]
        ? requestedMode
        : defaultModeForKind(fileKind);
  const activeMode: FileViewMode = support[rawActiveMode]
    ? rawActiveMode
    : defaultModeForKind(fileKind);

  const returnFromDiffMode: FileViewMode =
    lastNonDiffMode.key === fileIdentity &&
    lastNonDiffMode.mode !== "diff" &&
    support[lastNonDiffMode.mode]
      ? lastNonDiffMode.mode
      : defaultModeForKind(fileKind);

  const isEditableMode =
    !isSqliteKind &&
    activeMode !== "view" &&
    activeMode !== "diff" &&
    !(activeMode === "raw" && support.rawReadOnly);

  const fileQuery = useQuery({
    queryKey: fsFileKey(source, activePath),
    queryFn: ({ signal }) => readStoreFile(source, activePath, signal),
    enabled: Boolean(activePath) && !invalid && isTextKind,
    retry: false,
  });

  const binaryQuery = useQuery({
    queryKey: fsBinaryKey(source, activePath),
    queryFn: ({ signal }) => readStoreFileBinary(source, activePath, signal),
    enabled: Boolean(activePath) && !invalid && isBinaryKind,
    retry: false,
  });

  const isDirectory =
    Boolean(activePath) &&
    ((isTextKind && fileQuery.isError && isNotAFileError(fileQuery.error)) ||
      (isBinaryKind && binaryQuery.isError && isNotAFileError(binaryQuery.error)));

  const compareTextQuery = useQuery({
    queryKey: fsFileKey(source, comparePath ?? ""),
    queryFn: ({ signal }) => readStoreFile(source, comparePath ?? "", signal),
    enabled: Boolean(comparePath) && !invalid && isTextKind && activeMode === "diff",
    retry: false,
  });

  const gitBaseQuery = useQuery({
    queryKey: fsGitBaseKey(source, activePath, gitRef),
    queryFn: ({ signal }) => readStoreFileGitBase(source, activePath, gitRef, signal),
    enabled: Boolean(activePath) && !invalid && isTextKind && !isDirectory && !comparePath,
    staleTime: 10_000,
    retry: false,
  });

  const gitBase = gitBaseQuery.data?.in_git ? gitBaseQuery.data : null;

  const gitLogQuery = useQuery({
    queryKey: fsGitLogKey(source, activePath),
    queryFn: ({ signal }) => readStoreFileGitLog(source, activePath, 30, signal),
    enabled:
      Boolean(activePath) &&
      !invalid &&
      isTextKind &&
      !isDirectory &&
      !comparePath &&
      Boolean(gitBase),
    staleTime: 15_000,
    retry: false,
  });

  const buffers = useFileBuffers({
    source,
    activePath,
    fileIdentity,
    fileKind,
    activeMode,
    isTextKind,
    isBinaryKind,
    isSqliteKind,
    isEditableMode,
    fileQueryData: fileQuery.data,
    fileQueryDataUpdatedAt: fileQuery.dataUpdatedAt,
    binaryQueryData: binaryQuery.data,
    binaryQueryDataUpdatedAt: binaryQuery.dataUpdatedAt,
    refetchText: () => fileQuery.refetch(),
    refetchBinary: () => binaryQuery.refetch(),
    refetchGit: async () => {
      if (!comparePath) {
        await gitBaseQuery.refetch();
        if (gitBase) await gitLogQuery.refetch();
      }
    },
  });

  function handleModeChange(next: FileViewMode) {
    if (!support[next]) return;
    if (next === "diff" && activeMode !== "diff") {
      setLastNonDiffMode({ key: fileIdentity, mode: activeMode });
    }
    setModeState({ key: fileIdentity, mode: next });
    if (fileKind === "docs" || fileKind === "docx") {
      buffers.bumpDocReset();
    }
  }

  const hasGitChanges = Boolean(
    gitBase && typeof gitBase.content === "string" && buffers.buffer !== gitBase.content,
  );

  const diffTargetKey = `${fileIdentity}::${gitRef ?? ""}`;
  const defaultFromTarget = gitBase ? `git:${gitRef ?? "HEAD"}` : "disk";
  const defaultToTarget = "working";
  const activeFromTarget =
    diffTargets?.key === diffTargetKey ? diffTargets.from : defaultFromTarget;
  const activeToTarget = diffTargets?.key === diffTargetKey ? diffTargets.to : defaultToTarget;

  const fromGitRef = parseGitTargetRef(activeFromTarget);
  const toGitRef = parseGitTargetRef(activeToTarget);

  const fromGitQuery = useQuery({
    queryKey: fsGitBaseKey(source, activePath, fromGitRef),
    queryFn: ({ signal }) => readStoreFileGitBase(source, activePath, fromGitRef, signal),
    enabled:
      Boolean(activePath) &&
      !invalid &&
      isTextKind &&
      !isDirectory &&
      !comparePath &&
      activeMode === "diff" &&
      Boolean(fromGitRef),
    staleTime: 10_000,
    retry: false,
  });

  const toGitQuery = useQuery({
    queryKey: fsGitBaseKey(source, activePath, toGitRef),
    queryFn: ({ signal }) => readStoreFileGitBase(source, activePath, toGitRef, signal),
    enabled:
      Boolean(activePath) &&
      !invalid &&
      isTextKind &&
      !isDirectory &&
      !comparePath &&
      activeMode === "diff" &&
      Boolean(toGitRef),
    staleTime: 10_000,
    retry: false,
  });

  useEffect(() => {
    document.title = activePath ? `${fileNameOf(activePath)} — Files — ADI` : "Files — ADI";
  }, [activePath]);

  const hasGitHistoryDiff = (gitLogQuery.data?.commits.length ?? 0) >= 2;
  const canShowDiff =
    support.diff &&
    (buffers.dirty ||
      Boolean(comparePath) ||
      Boolean(gitRef) ||
      hasGitChanges ||
      hasGitHistoryDiff);
  const diffPending = isTextKind && !comparePath && (fileQuery.isPending || gitBaseQuery.isPending);

  useEffect(() => {
    if (activeMode === "diff" && !diffPending && !canShowDiff) {
      setModeState({ key: fileIdentity, mode: returnFromDiffMode });
    }
  }, [activeMode, diffPending, canShowDiff, fileIdentity, returnFromDiffMode]);

  // Scroll CodeEditor to `#L<line>` when navigating to a specific line number.
  useEffect(() => {
    if (!buffers.textLoaded || !targetLine || activeMode !== "raw") return;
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
  }, [fileIdentity, buffers.textLoaded, targetLine, activeMode]);

  useFileShortcuts({
    enabled: Boolean(activePath) && !isSqliteKind,
    isEditableMode,
    dirty: buffers.dirty,
    saving: buffers.saving,
    canUndo: buffers.canUndo,
    canRedo: buffers.canRedo,
    onSave: buffers.handleSave,
    onUndo: buffers.handleUndo,
    onRedo: buffers.handleRedo,
  });

  const isFetching = isTextKind
    ? fileQuery.isFetching
    : isBinaryKind
      ? binaryQuery.isFetching
      : false;

  if (invalid) return <InvalidFilePathView />;
  if (!activePath) {
    return <FilesEmptyState onOpenPath={(normalized) => navigate(filesHref(normalized))} />;
  }

  return (
    <main
      data-slot="files-page"
      aria-label="Files"
      className="flex h-full min-h-0 min-w-0 flex-1 flex-col"
    >
      <FilesHeader
        source={source}
        activePath={activePath}
        isDirectory={isDirectory}
        isBinaryKind={isBinaryKind}
        isSqliteKind={isSqliteKind}
        fileKind={fileKind}
        activeMode={activeMode}
        returnFromDiffMode={returnFromDiffMode}
        canShowDiff={canShowDiff}
        supportsDiff={support.diff}
        dirty={buffers.dirty}
        hasGitChanges={hasGitChanges}
        loadedSize={buffers.loadedSize}
        isEditableMode={isEditableMode}
        canUndo={buffers.canUndo}
        canRedo={buffers.canRedo}
        isFetching={isFetching}
        saving={buffers.saving}
        saveError={buffers.saveError}
        onModeChange={handleModeChange}
        onUndo={buffers.handleUndo}
        onRedo={buffers.handleRedo}
        onReload={() => void buffers.handleReload()}
        onSave={() => void buffers.handleSave()}
      />

      {isDirectory ? (
        <DirectoryView
          source={source}
          dir={activePath}
          onOpenPath={(next) => navigate(filesHref(next))}
        />
      ) : isSqliteKind ? (
        <SqliteViewer source={source} path={activePath} mode={activeMode} />
      ) : (isTextKind && fileQuery.isPending) ||
        (isBinaryKind && binaryQuery.isPending) ||
        buffers.docxDecoding ||
        buffers.pptxDecoding ? (
        <div className="flex flex-1 items-center justify-center p-6">
          <p role="status" className="text-muted-foreground flex items-center gap-2 text-sm">
            <LoaderCircle aria-hidden="true" className="size-4 motion-safe:animate-spin" />
            Loading file…
          </p>
        </div>
      ) : (isTextKind && fileQuery.isError) ||
        (isBinaryKind && binaryQuery.isError) ||
        buffers.docxDecodeError ||
        buffers.pptxDecodeError ? (
        <div className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
          <p role="alert" className="text-destructive max-w-md text-sm">
            {buffers.docxDecodeError ??
              buffers.pptxDecodeError ??
              (isTextKind ? fileQuery.error?.message : binaryQuery.error?.message) ??
              "Could not open file."}
          </p>
          <Button
            type="button"
            size="sm"
            variant="outline"
            onClick={() => void buffers.handleReload()}
          >
            Retry
          </Button>
        </div>
      ) : activeMode === "diff" && support.diff ? (
        <FileDiffPane
          activePath={activePath}
          fileKind={fileKind}
          dirty={buffers.dirty}
          buffer={buffers.buffer}
          baselineContent={buffers.baseline?.content}
          parsedXlsxBaseline={buffers.parsedXlsxBaseline}
          xlsxWorkbook={buffers.xlsxWorkbook}
          onRevertXlsx={buffers.setXlsxWorkbook}
          docxBaseline={buffers.docxBaseline}
          docxHtml={buffers.docxHtml}
          onRevertDocx={(base) => {
            buffers.setDocxHtml(base);
            buffers.bumpDocReset();
          }}
          parsedPptxBaseline={buffers.parsedPptxBaseline}
          pptxDeck={buffers.pptxDeck}
          onRevertPptx={buffers.setPptxDeck}
          comparePath={comparePath}
          compareTextQuery={compareTextQuery}
          onSwapCompare={() =>
            comparePath &&
            navigate(filesHref(comparePath, null, { compare: activePath, mode: "diff" }))
          }
          onClearCompare={() => navigate(filesHref(activePath, null, { mode: "diff" }))}
          fromGitRef={fromGitRef}
          toGitRef={toGitRef}
          fromGitQuery={fromGitQuery}
          toGitQuery={toGitQuery}
          gitBase={gitBase}
          commits={gitLogQuery.data?.commits ?? []}
          branch={gitLogQuery.data?.branch ?? null}
          activeFromTarget={activeFromTarget}
          activeToTarget={activeToTarget}
          onChangeTargets={(from, to) => setDiffTargets({ key: diffTargetKey, from, to })}
          onResetToHead={() =>
            setDiffTargets({ key: diffTargetKey, from: "git:HEAD", to: "working" })
          }
          onRevertBuffer={(original) => {
            buffers.setBuffer(original);
            if (fileKind === "docs") buffers.bumpDocReset();
          }}
          onBackToEditor={() => handleModeChange(returnFromDiffMode)}
        />
      ) : (
        <FileContentPane
          activePath={activePath}
          fileIdentity={fileIdentity}
          fileKind={fileKind}
          activeMode={activeMode}
          buffer={buffers.buffer}
          onChangeBuffer={buffers.setBuffer}
          textRevision={buffers.textRevision}
          xlsxWorkbook={buffers.xlsxWorkbook}
          onChangeXlsx={buffers.setXlsxWorkbook}
          docxHtml={buffers.docxHtml}
          onChangeDocx={buffers.setDocxHtml}
          docxRevision={buffers.docxRevision}
          docResetCounter={buffers.docResetCounter}
          pptxDeck={buffers.pptxDeck}
          onChangePptx={buffers.setPptxDeck}
          delimitedWorkbook={buffers.delimitedWorkbook}
          editorContainerRef={editorContainerRef}
        />
      )}
    </main>
  );
}

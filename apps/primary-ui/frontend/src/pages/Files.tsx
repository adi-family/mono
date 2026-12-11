import { Fragment, useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  ArrowLeft,
  ArrowLeftRight,
  Check,
  ChevronRight,
  Code2,
  Columns2,
  Copy,
  CornerDownLeft,
  Database,
  Eye,
  FileCode,
  FileDiff,
  FileSpreadsheet,
  FileText,
  Folder,
  FolderOpen,
  GitBranch,
  LoaderCircle,
  Presentation,
  Redo2,
  RefreshCw,
  Save,
  SlidersHorizontal,
  TriangleAlert,
  Undo2,
  X,
} from "lucide-react";
import { Link, useLocation, useNavigate, useSearchParams } from "react-router-dom";

import { Button, CodeEditor, cn } from "@design-system/ui";

import { DiffViewer } from "../components/file-viewers/DiffViewer";
import { DocumentViewer } from "../components/file-viewers/DocumentViewer";
import { MarkdownViewer } from "../components/file-viewers/MarkdownViewer";
import { PresentationViewer } from "../components/file-viewers/PresentationViewer";
import { SpreadsheetViewer } from "../components/file-viewers/SpreadsheetViewer";
import { SqliteViewer } from "../components/file-viewers/SqliteViewer";
import { copyText } from "../lib/copy-text";
import { decodeDocxBase64ToHtml, encodeHtmlToDocxBase64 } from "../lib/docx-codec";
import {
  formatHtmlForDiff,
  formatPresentationForDiff,
  formatWorkbookForDiff,
} from "../lib/file-diff";
import {
  defaultModeForKind,
  fileKindForPath,
  fileNameOf,
  filesHref,
  formatFileSize,
  fsBinaryKey,
  fsFileKey,
  fsGitBaseKey,
  fsGitLogKey,
  fsListKey,
  fsSqliteTablesKey,
  FsRequestError,
  joinFilePath,
  languageForPath,
  listStoreDir,
  normalizeFilePath,
  parseLineHash,
  pathBreadcrumbs,
  readStoreFile,
  readStoreFileBinary,
  readStoreFileGitBase,
  readStoreFileGitLog,
  supportedModesForKind,
  writeStoreFile,
  writeStoreFileBinary,
  type FileKind,
  type FileViewMode,
  type FsBinaryContent,
  type FsContent,
  type FsGitCommit,
} from "../lib/files";
import { useFilesSource } from "../lib/files-source";
import {
  createBlankPresentation,
  decodePptxBase64,
  encodePresentationToPptxBase64,
  type PresentationData,
} from "../lib/pptx-codec";
import {
  parseDelimited,
  parseXlsxBase64,
  serializeDelimited,
  serializeXlsxBase64,
  type WorkbookData,
} from "../lib/tabular";
import { useUndoState } from "../lib/undo-history";

function useRequestedPath(): {
  path: string;
  comparePath: string | null;
  gitRef: string | null;
  invalid: boolean;
  requestedMode: FileViewMode | null;
} {
  const [searchParams] = useSearchParams();
  const { pathname } = useLocation();
  const rawCompare = searchParams.get("compare");
  const normalizedCompare = rawCompare ? normalizeFilePath(rawCompare) : "";
  const comparePath = normalizedCompare || null;
  const rawRef = searchParams.get("ref")?.trim();
  const gitRef = rawRef || null;
  const rawMode = searchParams.get("mode");
  const requestedMode: FileViewMode | null =
    rawMode === "interactive" ||
    rawMode === "split" ||
    rawMode === "view" ||
    rawMode === "raw" ||
    rawMode === "diff"
      ? rawMode
      : comparePath || gitRef
        ? "diff"
        : null;

  const fromQuery = searchParams.get("path");
  if (fromQuery !== null) {
    const normalized = normalizeFilePath(fromQuery);
    return normalized === null
      ? { path: "", comparePath: null, gitRef: null, invalid: true, requestedMode }
      : { path: normalized, comparePath, gitRef, invalid: false, requestedMode };
  }
  if (pathname.startsWith("/files/")) {
    try {
      const raw = decodeURIComponent(pathname.slice("/files/".length));
      const normalized = normalizeFilePath(raw);
      return normalized === null
        ? { path: "", comparePath: null, gitRef: null, invalid: true, requestedMode }
        : { path: normalized, comparePath, gitRef, invalid: false, requestedMode };
    } catch {
      return { path: "", comparePath: null, gitRef: null, invalid: true, requestedMode };
    }
  }
  return { path: "", comparePath: null, gitRef: null, invalid: false, requestedMode };
}

function isNotAFileError(error: unknown): boolean {
  return (
    error instanceof FsRequestError &&
    error.status === 400 &&
    error.message.toLowerCase().startsWith("not a file:")
  );
}

function EntryIcon({ path, isDir }: { path: string; isDir: boolean }) {
  if (isDir) {
    return <Folder aria-hidden="true" className="text-muted-foreground size-4 shrink-0" />;
  }
  const kind = fileKindForPath(path);
  if (kind === "xlsx" || kind === "csv" || kind === "tsv") {
    return <FileSpreadsheet aria-hidden="true" className="text-muted-foreground size-4 shrink-0" />;
  }
  if (kind === "pptx") {
    return <Presentation aria-hidden="true" className="text-muted-foreground size-4 shrink-0" />;
  }
  if (kind === "sqlite") {
    return <Database aria-hidden="true" className="text-muted-foreground size-4 shrink-0" />;
  }
  const lang = languageForPath(path);
  return lang === "plain" ? (
    <FileText aria-hidden="true" className="text-muted-foreground size-4 shrink-0" />
  ) : (
    <FileCode aria-hidden="true" className="text-muted-foreground size-4 shrink-0" />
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
          return (
            <li key={entry.name}>
              <button
                type="button"
                className="hover:bg-accent/60 focus-visible:ring-ring flex w-full items-center gap-2.5 px-3 py-2 text-left text-sm transition-colors outline-none focus-visible:ring-2 focus-visible:ring-inset"
                onClick={() => onOpenPath(target)}
              >
                <EntryIcon path={target} isDir={entry.is_dir} />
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

function ModeSwitcher({
  kind,
  mode,
  showDiff = false,
  dirty = false,
  onChange,
}: {
  kind: FileKind;
  mode: FileViewMode;
  showDiff?: boolean;
  dirty?: boolean;
  onChange: (next: FileViewMode) => void;
}) {
  const support = supportedModesForKind(kind);
  const items: {
    id: FileViewMode;
    label: string;
    enabled: boolean;
    icon: typeof Eye;
    title: string;
    indicator?: boolean;
  }[] = [
    ...(support.interactive
      ? [
          {
            id: "interactive" as const,
            label: "Interactive",
            enabled: true,
            icon: SlidersHorizontal,
            title: "Interactive editor",
          },
        ]
      : []),
    ...(support.split
      ? [
          {
            id: "split" as const,
            label: "Split",
            enabled: true,
            icon: Columns2,
            title: "Side-by-side editor and live preview",
          },
        ]
      : []),
    {
      id: "view",
      label: "View",
      enabled: support.view,
      icon: Eye,
      title: "Read-only preview",
    },
    {
      id: "raw",
      label: "Raw",
      enabled: support.raw,
      icon: Code2,
      title: support.rawReadOnly ? "Raw structure (read-only)" : "Raw text editor",
    },
    ...(support.diff && showDiff
      ? [
          {
            id: "diff" as const,
            label: "Diff",
            enabled: true,
            icon: FileDiff,
            title: dirty ? "Compare changes" : "Compare git history",
            indicator: dirty,
          },
        ]
      : []),
  ];

  return (
    <div
      role="tablist"
      aria-label="File viewer mode"
      data-slot="files-mode-switcher"
      className="bg-muted flex shrink-0 items-center rounded-md p-0.5 text-xs"
    >
      {items.map((item) => {
        const Icon = item.icon;
        const active = mode === item.id;
        return (
          <button
            key={item.id}
            type="button"
            role="tab"
            aria-selected={active}
            disabled={!item.enabled}
            title={item.title}
            data-mode={item.id}
            onClick={() => onChange(item.id)}
            className={cn(
              "inline-flex items-center gap-1 rounded px-2 py-1 text-xs transition-colors",
              active
                ? "bg-background text-foreground font-medium shadow-xs"
                : "text-muted-foreground hover:text-foreground",
              !item.enabled && "cursor-not-allowed opacity-40 hover:text-muted-foreground",
            )}
          >
            <Icon aria-hidden="true" className="size-3" />
            <span className="hidden sm:inline">{item.label}</span>
            {item.indicator && (
              <span
                aria-hidden="true"
                data-slot="files-diff-indicator"
                className="bg-warning size-1.5 shrink-0 rounded-full"
              />
            )}
          </button>
        );
      })}
    </div>
  );
}

function parseGitTargetRef(target: string): string | null {
  return target.startsWith("git:") ? target.slice(4) : null;
}

function formatCommitOption(commit: FsGitCommit): string {
  const subj =
    commit.subject.length > 48 ? `${commit.subject.slice(0, 47).trimEnd()}…` : commit.subject;
  return subj ? `${commit.short_sha} · ${subj}` : commit.short_sha;
}

function formatDiffTargetLabel(
  target: string,
  dirty: boolean,
  commits: readonly FsGitCommit[],
): string {
  if (target === "working") return dirty ? "Working buffer (unsaved)" : "Working tree (disk)";
  if (target === "disk") return "Saved (disk)";
  const rev = parseGitTargetRef(target);
  if (!rev) return target;
  if (rev === "HEAD") {
    const head = commits[0];
    return head ? `HEAD (${head.short_sha})` : "HEAD";
  }
  const found = commits.find((c) => c.sha === rev || c.short_sha === rev);
  return found ? `${found.short_sha}` : rev;
}

export function Files() {
  const [source] = useFilesSource();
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
  const queryClient = useQueryClient();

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

  // Text file state (md, csv, tsv, docs, text/code) with undo/redo history
  const textHistory = useUndoState<string>("");
  const buffer = textHistory.value;
  const setBuffer = textHistory.set;
  const [baseline, setBaseline] = useState<{ key: string; content: string } | null>(null);

  // Binary file state (xlsx workbook / docx html) with undo/redo history
  const xlsxHistory = useUndoState<WorkbookData | null>(null);
  const xlsxWorkbook = xlsxHistory.value;
  const setXlsxWorkbook = xlsxHistory.set;
  const [xlsxBaseline, setXlsxBaseline] = useState<string | null>(null);
  const docxHistory = useUndoState<string>("");
  const docxHtml = docxHistory.value;
  const setDocxHtml = docxHistory.set;
  const [docxBaseline, setDocxBaseline] = useState<string | null>(null);
  const [docxDecoding, setDocxDecoding] = useState(false);
  const [docxDecodeError, setDocxDecodeError] = useState<string | null>(null);
  const [docResetCounter, setDocResetCounter] = useState(0);
  const pptxHistory = useUndoState<PresentationData | null>(null);
  const pptxDeck = pptxHistory.value;
  const setPptxDeck = pptxHistory.set;
  const [pptxBaseline, setPptxBaseline] = useState<string | null>(null);
  const [pptxDecoding, setPptxDecoding] = useState(false);
  const [pptxDecodeError, setPptxDecodeError] = useState<string | null>(null);

  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [copiedPath, setCopiedPath] = useState(false);
  const [quickPath, setQuickPath] = useState("");
  const [quickError, setQuickError] = useState<string | null>(null);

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

  function handleModeChange(next: FileViewMode) {
    if (!support[next]) return;
    if (next === "diff" && activeMode !== "diff") {
      setLastNonDiffMode({ key: fileIdentity, mode: activeMode });
    }
    setModeState({ key: fileIdentity, mode: next });
    if (fileKind === "docs" || fileKind === "docx") {
      setDocResetCounter((c) => c + 1);
    }
  }

  const returnFromDiffMode: FileViewMode =
    lastNonDiffMode.key === fileIdentity &&
    lastNonDiffMode.mode !== "diff" &&
    support[lastNonDiffMode.mode]
      ? lastNonDiffMode.mode
      : defaultModeForKind(fileKind);

  // Text file query
  const fileQuery = useQuery({
    queryKey: fsFileKey(source, activePath),
    queryFn: ({ signal }) => readStoreFile(source, activePath, signal),
    enabled: Boolean(activePath) && !invalid && isTextKind,
    retry: false,
  });

  // Binary file query (XLSX / DOCX)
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

  // Optional base file query when comparing two files via `?compare=<path>`
  const compareTextQuery = useQuery({
    queryKey: fsFileKey(source, comparePath ?? ""),
    queryFn: ({ signal }) => readStoreFile(source, comparePath ?? "", signal),
    enabled: Boolean(comparePath) && !invalid && isTextKind && activeMode === "diff",
    retry: false,
  });

  // Optional git baseline query for single-file git diff (default HEAD or `?ref=<rev>`)
  const gitBaseQuery = useQuery({
    queryKey: fsGitBaseKey(source, activePath, gitRef),
    queryFn: ({ signal }) => readStoreFileGitBase(source, activePath, gitRef, signal),
    enabled: Boolean(activePath) && !invalid && isTextKind && !isDirectory && !comparePath,
    staleTime: 10_000,
    retry: false,
  });

  const gitBase = gitBaseQuery.data?.in_git ? gitBaseQuery.data : null;
  const hasGitChanges = Boolean(
    gitBase && typeof gitBase.content === "string" && buffer !== gitBase.content,
  );

  // Recent git commits for the From/To diff selector (also tells us if history diff is possible)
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

  // Sync loaded text content into editor buffer.
  useEffect(() => {
    if (!isTextKind || !fileQuery.data) return;
    setBaseline((current) => {
      if (current && current.key === fileIdentity && buffer !== current.content) {
        return current;
      }
      textHistory.reset(fileQuery.data.content);
      setDocResetCounter((c) => c + 1);
      return { key: fileIdentity, content: fileQuery.data.content };
    });
    setSaveError(null);
  }, [isTextKind, fileIdentity, fileQuery.data, fileQuery.dataUpdatedAt]);

  // Sync loaded binary content (XLSX or DOCX).
  useEffect(() => {
    if (!isBinaryKind || !binaryQuery.data) return;
    const base64 = binaryQuery.data.base64;
    setSaveError(null);

    if (fileKind === "xlsx") {
      try {
        const parsed = parseXlsxBase64(base64);
        const snap = JSON.stringify(parsed);
        xlsxHistory.reset(parsed);
        setXlsxBaseline(snap);
      } catch (err) {
        setSaveError(err instanceof Error ? err.message : "Could not parse XLSX workbook.");
      }
      return;
    }

    if (fileKind === "docx") {
      let cancelled = false;
      setDocxDecoding(true);
      setDocxDecodeError(null);
      void decodeDocxBase64ToHtml(base64)
        .then((html) => {
          if (cancelled) return;
          docxHistory.reset(html);
          setDocxBaseline(html);
          setDocResetCounter((c) => c + 1);
        })
        .catch((err) => {
          if (cancelled) return;
          setDocxDecodeError(err instanceof Error ? err.message : "Could not decode DOCX file.");
        })
        .finally(() => {
          if (!cancelled) setDocxDecoding(false);
        });
      return () => {
        cancelled = true;
      };
    }

    if (fileKind === "pptx") {
      let cancelled = false;
      setPptxDecoding(true);
      setPptxDecodeError(null);
      void decodePptxBase64(base64)
        .then((deck) => {
          if (cancelled) return;
          pptxHistory.reset(deck);
          setPptxBaseline(JSON.stringify(deck));
        })
        .catch((err) => {
          if (cancelled) return;
          setPptxDecodeError(err instanceof Error ? err.message : "Could not decode PPTX file.");
        })
        .finally(() => {
          if (!cancelled) setPptxDecoding(false);
        });
      return () => {
        cancelled = true;
      };
    }
  }, [isBinaryKind, fileKind, fileIdentity, binaryQuery.data, binaryQuery.dataUpdatedAt]);

  // Clear local state when navigating away from a file.
  useEffect(() => {
    if (!activePath) {
      setBaseline(null);
      textHistory.reset("");
      xlsxHistory.reset(null);
      setXlsxBaseline(null);
      docxHistory.reset("");
      setDocxBaseline(null);
      pptxHistory.reset(null);
      setPptxBaseline(null);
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

  const textLoaded = isTextKind && baseline?.key === fileIdentity ? fileQuery.data : undefined;
  const binaryLoaded = isBinaryKind ? binaryQuery.data : undefined;

  const dirty = useMemo(() => {
    if (isTextKind) return Boolean(textLoaded) && buffer !== baseline?.content;
    if (fileKind === "xlsx") {
      return (
        Boolean(xlsxWorkbook && xlsxBaseline !== null) &&
        JSON.stringify(xlsxWorkbook) !== xlsxBaseline
      );
    }
    if (fileKind === "docx") {
      return docxBaseline !== null && docxHtml !== docxBaseline;
    }
    if (fileKind === "pptx") {
      return (
        Boolean(pptxDeck && pptxBaseline !== null) && JSON.stringify(pptxDeck) !== pptxBaseline
      );
    }
    return false;
  }, [
    isTextKind,
    textLoaded,
    buffer,
    baseline,
    fileKind,
    xlsxWorkbook,
    xlsxBaseline,
    docxHtml,
    docxBaseline,
    pptxDeck,
    pptxBaseline,
  ]);

  const loadedSize = textLoaded?.size ?? binaryLoaded?.size ?? null;

  const hasGitHistoryDiff = (gitLogQuery.data?.commits.length ?? 0) >= 2;
  const canShowDiff =
    support.diff &&
    (dirty || Boolean(comparePath) || Boolean(gitRef) || hasGitChanges || hasGitHistoryDiff);
  const diffPending = isTextKind && !comparePath && (fileQuery.isPending || gitBaseQuery.isPending);

  // If the user is in Diff mode and a diff is no longer possible (e.g. after Save/Revert on a
  // non-git file), return to the previous editor mode automatically.
  useEffect(() => {
    if (activeMode === "diff" && !diffPending && !canShowDiff) {
      setModeState({ key: fileIdentity, mode: returnFromDiffMode });
    }
  }, [activeMode, diffPending, canShowDiff, fileIdentity, returnFromDiffMode]);

  // CSV / TSV workbook derived from `buffer` so interactive/view/raw stay in sync.
  const delimitedWorkbook = useMemo<WorkbookData | null>(() => {
    if (fileKind !== "csv" && fileKind !== "tsv") return null;
    const delim = fileKind === "tsv" ? "\t" : ",";
    return {
      sheets: [{ name: fileNameOf(activePath), rows: parseDelimited(buffer, delim) }],
    };
  }, [fileKind, buffer, activePath]);

  // Scroll CodeEditor to `#L<line>` when navigating to a specific line number.
  useEffect(() => {
    if (!textLoaded || !targetLine || activeMode !== "raw") return;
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
  }, [fileIdentity, textLoaded, targetLine, activeMode]);

  async function handleSave() {
    if (!activePath || !dirty || saving || isSqliteKind) return;
    setSaving(true);
    setSaveError(null);
    try {
      if (isTextKind) {
        const saved: FsContent = await writeStoreFile(source, activePath, buffer);
        queryClient.setQueryData(fsFileKey(source, activePath), saved);
        setBaseline({ key: fileIdentity, content: saved.content });
        if (saved.content !== buffer) {
          textHistory.reset(saved.content);
        }
      } else if (fileKind === "xlsx" && xlsxWorkbook) {
        const base64 = serializeXlsxBase64(xlsxWorkbook);
        const saved: FsBinaryContent = await writeStoreFileBinary(source, activePath, base64);
        queryClient.setQueryData(fsBinaryKey(source, activePath), saved);
        setXlsxBaseline(JSON.stringify(xlsxWorkbook));
      } else if (fileKind === "docx") {
        const base64 = await encodeHtmlToDocxBase64(docxHtml);
        const saved: FsBinaryContent = await writeStoreFileBinary(source, activePath, base64);
        queryClient.setQueryData(fsBinaryKey(source, activePath), saved);
        setDocxBaseline(docxHtml);
      } else if (fileKind === "pptx" && pptxDeck) {
        const base64 = await encodePresentationToPptxBase64(pptxDeck);
        const saved: FsBinaryContent = await writeStoreFileBinary(source, activePath, base64);
        queryClient.setQueryData(fsBinaryKey(source, activePath), saved);
        setPptxBaseline(JSON.stringify(pptxDeck));
      }
    } catch (cause) {
      setSaveError(cause instanceof Error ? cause.message : "Could not save file. Try again.");
    } finally {
      setSaving(false);
    }
  }

  async function handleReload() {
    if (!activePath || saving) return;
    setSaveError(null);
    if (isSqliteKind) {
      await queryClient.invalidateQueries({ queryKey: fsSqliteTablesKey(source, activePath) });
      await queryClient.invalidateQueries({
        queryKey: ["files", "sqlite-rows", source ?? "", activePath],
      });
      await queryClient.invalidateQueries({
        queryKey: ["files", "sqlite-schema", source ?? "", activePath],
      });
      return;
    }
    if (isBinaryKind) {
      await binaryQuery.refetch();
      return;
    }
    const result = await fileQuery.refetch();
    if (result.data) {
      setBaseline({ key: fileIdentity, content: result.data.content });
      textHistory.reset(result.data.content);
      setDocResetCounter((c) => c + 1);
    }
    if (!comparePath) {
      await gitBaseQuery.refetch();
      if (gitBase) {
        await gitLogQuery.refetch();
      }
    }
  }

  const canUndo = isTextKind
    ? textHistory.canUndo
    : fileKind === "xlsx"
      ? xlsxHistory.canUndo
      : fileKind === "docx"
        ? docxHistory.canUndo
        : fileKind === "pptx"
          ? pptxHistory.canUndo
          : false;
  const canRedo = isTextKind
    ? textHistory.canRedo
    : fileKind === "xlsx"
      ? xlsxHistory.canRedo
      : fileKind === "docx"
        ? docxHistory.canRedo
        : fileKind === "pptx"
          ? pptxHistory.canRedo
          : false;
  const isEditableMode =
    !isSqliteKind &&
    activeMode !== "view" &&
    activeMode !== "diff" &&
    !(activeMode === "raw" && support.rawReadOnly);

  const parsedXlsxBaseline = useMemo<WorkbookData | null>(() => {
    if (fileKind !== "xlsx" || activeMode !== "diff" || !xlsxBaseline) return null;
    try {
      return JSON.parse(xlsxBaseline) as WorkbookData;
    } catch {
      return null;
    }
  }, [fileKind, activeMode, xlsxBaseline]);

  const parsedPptxBaseline = useMemo<PresentationData | null>(() => {
    if (fileKind !== "pptx" || activeMode !== "diff" || !pptxBaseline) return null;
    try {
      return JSON.parse(pptxBaseline) as PresentationData;
    } catch {
      return null;
    }
  }, [fileKind, activeMode, pptxBaseline]);

  function handleUndo() {
    if (!isEditableMode) return;
    if (isTextKind) textHistory.undo();
    else if (fileKind === "xlsx") xlsxHistory.undo();
    else if (fileKind === "docx") docxHistory.undo();
    else if (fileKind === "pptx") pptxHistory.undo();
  }

  function handleRedo() {
    if (!isEditableMode) return;
    if (isTextKind) textHistory.redo();
    else if (fileKind === "xlsx") xlsxHistory.redo();
    else if (fileKind === "docx") docxHistory.redo();
    else if (fileKind === "pptx") pptxHistory.redo();
  }

  // Cmd+S / Ctrl+S saves; Cmd+Z / Ctrl+Z undoes; Cmd+Shift+Z / Ctrl+Y redoes across all editors.
  // Also handles `beforeinput` (`historyUndo` / `historyRedo`) so macOS WKWebView's native
  // Edit > Undo / Redo menu items drive the exact same undo/redo stack.
  useEffect(() => {
    if (!activePath || isSqliteKind) return;

    const shouldHandleUndoTarget = (target: EventTarget | null) => {
      if (!isEditableMode) return false;
      const el = target instanceof HTMLElement ? target : null;
      if (el?.dataset.noFileUndo === "true") return false;
      if (el && !el.closest('[data-slot="files-page"]')) return false;
      return true;
    };

    const onKeyDown = (event: KeyboardEvent) => {
      const mod = event.metaKey || event.ctrlKey;
      if (!mod || event.altKey) return;
      const key = event.key.toLowerCase();

      if (key === "s" && !event.shiftKey) {
        event.preventDefault();
        if (dirty && !saving) void handleSave();
        return;
      }

      if (!shouldHandleUndoTarget(event.target)) return;

      if (key === "z") {
        event.preventDefault();
        if (event.shiftKey) {
          handleRedo();
        } else {
          handleUndo();
        }
      } else if (key === "y" && event.ctrlKey && !event.metaKey) {
        event.preventDefault();
        handleRedo();
      }
    };

    const onBeforeInput = (event: InputEvent) => {
      if (event.inputType !== "historyUndo" && event.inputType !== "historyRedo") return;
      if (!shouldHandleUndoTarget(event.target)) return;
      if (event.inputType === "historyUndo" && canUndo) {
        event.preventDefault();
        handleUndo();
      } else if (event.inputType === "historyRedo" && canRedo) {
        event.preventDefault();
        handleRedo();
      }
    };

    window.addEventListener("keydown", onKeyDown, { capture: true });
    window.addEventListener("beforeinput", onBeforeInput, { capture: true });
    return () => {
      window.removeEventListener("keydown", onKeyDown, { capture: true });
      window.removeEventListener("beforeinput", onBeforeInput, { capture: true });
    };
  }, [
    activePath,
    isSqliteKind,
    isEditableMode,
    isTextKind,
    fileKind,
    dirty,
    saving,
    canUndo,
    canRedo,
    buffer,
    xlsxWorkbook,
    docxHtml,
    pptxDeck,
    source,
    textHistory,
    xlsxHistory,
    docxHistory,
    pptxHistory,
  ]);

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
  const isFetching = isTextKind
    ? fileQuery.isFetching
    : isBinaryKind
      ? binaryQuery.isFetching
      : false;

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
            Pick a file from the sidebar or enter a store path below. Supports PPTX, XLSX, DOCX,
            DOCS, Markdown, CSV, TSV, SQLite, and code files.
          </p>
        </div>
        <form onSubmit={openQuickPath} className="w-full max-w-sm space-y-1.5">
          <div className="border-input bg-background focus-within:border-ring focus-within:ring-ring/50 flex items-center gap-1.5 rounded-md border px-2.5 py-1.5 focus-within:ring-2">
            <input
              type="text"
              data-slot="files-empty-path-input"
              aria-label="File path"
              placeholder="e.g. samples/budget.xlsx"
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
          <div className="flex shrink-0 items-center gap-2">
            <ModeSwitcher
              kind={fileKind}
              mode={activeMode}
              showDiff={canShowDiff}
              dirty={dirty || hasGitChanges}
              onChange={handleModeChange}
            />

            {loadedSize !== null &&
              (dirty && support.diff ? (
                <button
                  type="button"
                  data-slot="files-status"
                  onClick={() =>
                    handleModeChange(activeMode === "diff" ? returnFromDiffMode : "diff")
                  }
                  title={
                    activeMode === "diff"
                      ? "Return to editor"
                      : "Click to view unsaved changes diff"
                  }
                  className="text-warning hover:underline hidden text-xs font-medium md:inline"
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
                  onClick={handleUndo}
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
                  onClick={handleRedo}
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
              onClick={() => void handleReload()}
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
                disabled={!dirty || saving}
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
            {fileKind.toUpperCase()} interactive view &amp; saving is in beta — complex formatting,
            fonts, charts, or macros may not render or round-trip identically.
          </span>
        </div>
      )}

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
      ) : isSqliteKind ? (
        <SqliteViewer source={source} path={activePath} mode={activeMode} />
      ) : (isTextKind && fileQuery.isPending) ||
        (isBinaryKind && binaryQuery.isPending) ||
        docxDecoding ||
        pptxDecoding ? (
        <div className="flex flex-1 items-center justify-center p-6">
          <p role="status" className="text-muted-foreground flex items-center gap-2 text-sm">
            <LoaderCircle aria-hidden="true" className="size-4 motion-safe:animate-spin" />
            Loading file…
          </p>
        </div>
      ) : (isTextKind && fileQuery.isError) ||
        (isBinaryKind && binaryQuery.isError) ||
        docxDecodeError ||
        pptxDecodeError ? (
        <div className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
          <p role="alert" className="text-destructive max-w-md text-sm">
            {docxDecodeError ??
              pptxDecodeError ??
              (isTextKind ? fileQuery.error?.message : binaryQuery.error?.message) ??
              "Could not open file."}
          </p>
          <Button type="button" size="sm" variant="outline" onClick={() => void handleReload()}>
            Retry
          </Button>
        </div>
      ) : activeMode === "diff" && support.diff ? (
        fileKind === "xlsx" ? (
          <DiffViewer
            path={activePath}
            original={formatWorkbookForDiff(parsedXlsxBaseline)}
            modified={formatWorkbookForDiff(xlsxWorkbook)}
            note="Workbook sheet & row diff vs. saved XLSX on disk"
            onRevert={
              dirty && parsedXlsxBaseline
                ? () => {
                    setXlsxWorkbook(parsedXlsxBaseline);
                  }
                : undefined
            }
            onBackToEditor={() => handleModeChange(returnFromDiffMode)}
          />
        ) : fileKind === "docx" ? (
          <DiffViewer
            path={activePath}
            original={formatHtmlForDiff(docxBaseline ?? "")}
            modified={formatHtmlForDiff(docxHtml)}
            note="Document HTML diff vs. saved DOCX on disk"
            onRevert={
              dirty && docxBaseline !== null
                ? () => {
                    setDocxHtml(docxBaseline);
                    setDocResetCounter((c) => c + 1);
                  }
                : undefined
            }
            onBackToEditor={() => handleModeChange(returnFromDiffMode)}
          />
        ) : fileKind === "pptx" ? (
          <DiffViewer
            path={activePath}
            original={formatPresentationForDiff(parsedPptxBaseline)}
            modified={formatPresentationForDiff(pptxDeck)}
            note="Presentation slide diff vs. saved PPTX on disk"
            onRevert={
              dirty && parsedPptxBaseline
                ? () => {
                    setPptxDeck(parsedPptxBaseline);
                  }
                : undefined
            }
            onBackToEditor={() => handleModeChange(returnFromDiffMode)}
          />
        ) : comparePath ? (
          compareTextQuery.isPending ? (
            <div className="flex flex-1 items-center justify-center p-6">
              <p role="status" className="text-muted-foreground flex items-center gap-2 text-sm">
                <LoaderCircle aria-hidden="true" className="size-4 motion-safe:animate-spin" />
                Loading comparison file…
              </p>
            </div>
          ) : compareTextQuery.isError ? (
            <div className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
              <p role="alert" className="text-destructive max-w-md text-sm">
                Could not load comparison file <span className="font-mono">{comparePath}</span>:{" "}
                {compareTextQuery.error.message}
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
          ) : (
            <DiffViewer
              path={activePath}
              original={compareTextQuery.data.content}
              modified={buffer}
              note={`Comparing ${comparePath} → ${activePath}`}
              originalLabel={comparePath}
              modifiedLabel={dirty ? `${activePath} (unsaved)` : activePath}
              headerBar={
                <div
                  data-slot="file-diff-range-bar"
                  className="bg-muted/20 flex shrink-0 flex-wrap items-center gap-2 border-b px-3 py-1.5 text-xs sm:px-4"
                >
                  <span className="text-muted-foreground font-medium">From</span>
                  <span className="bg-background border-input max-w-[260px] truncate rounded-md border px-2 py-1 font-mono text-xs">
                    {comparePath}
                  </span>
                  <Button
                    type="button"
                    size="icon"
                    variant="ghost"
                    className="size-7"
                    title="Swap From and To files"
                    aria-label="Swap From and To files"
                    onClick={() =>
                      navigate(filesHref(comparePath, null, { compare: activePath, mode: "diff" }))
                    }
                  >
                    <ArrowLeftRight aria-hidden="true" className="size-3.5" />
                  </Button>
                  <span className="text-muted-foreground font-medium">To</span>
                  <span className="bg-background border-input max-w-[260px] truncate rounded-md border px-2 py-1 font-mono text-xs">
                    {activePath}
                  </span>
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    className="text-muted-foreground ml-auto h-7 px-2 text-xs"
                    onClick={() => navigate(filesHref(activePath, null, { mode: "diff" }))}
                    title="Exit two-file comparison"
                  >
                    <X aria-hidden="true" className="size-3.5" />
                    Clear compare
                  </Button>
                </div>
              }
              onBackToEditor={() => handleModeChange(returnFromDiffMode)}
            />
          )
        ) : (fromGitRef && fromGitQuery.isPending) || (toGitRef && toGitQuery.isPending) ? (
          <div className="flex flex-1 items-center justify-center p-6">
            <p role="status" className="text-muted-foreground flex items-center gap-2 text-sm">
              <LoaderCircle aria-hidden="true" className="size-4 motion-safe:animate-spin" />
              Loading git revision…
            </p>
          </div>
        ) : (fromGitRef && fromGitQuery.isError) || (toGitRef && toGitQuery.isError) ? (
          <div className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
            <p role="alert" className="text-destructive max-w-md text-sm">
              Could not load git revision:{" "}
              {fromGitQuery.error?.message ?? toGitQuery.error?.message ?? "Unknown git error"}
            </p>
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => {
                setDiffTargets({ key: diffTargetKey, from: "git:HEAD", to: "working" });
              }}
            >
              Reset to HEAD → Working
            </Button>
          </div>
        ) : (
          (() => {
            const commits = gitLogQuery.data?.commits ?? [];
            const branch = gitLogQuery.data?.branch ?? null;
            const selectOptions: { value: string; label: string }[] = [
              {
                value: "working",
                label: dirty ? "Working buffer (unsaved)" : "Working tree (disk)",
              },
              ...(dirty ? [{ value: "disk", label: "Saved (disk)" }] : []),
              ...(gitBase
                ? [
                    {
                      value: "git:HEAD",
                      label: commits[0]
                        ? `HEAD (${commits[0].short_sha}) · ${commits[0].subject.slice(0, 42)}`
                        : "HEAD",
                    },
                    ...commits.map((c) => ({
                      value: `git:${c.sha}`,
                      label: formatCommitOption(c),
                    })),
                  ]
                : []),
            ];

            const ensureOption = (val: string) => {
              if (!selectOptions.some((o) => o.value === val)) {
                const rev = parseGitTargetRef(val);
                selectOptions.push({ value: val, label: rev ? `Ref: ${rev}` : val });
              }
            };
            ensureOption(activeFromTarget);
            ensureOption(activeToTarget);

            const resolveTargetText = (
              target: string,
              gitData: typeof fromGitQuery.data,
            ): string => {
              if (target === "working") return buffer;
              if (target === "disk") return baseline?.content ?? "";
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
                    <div
                      data-slot="file-diff-range-bar"
                      className="bg-muted/20 flex shrink-0 flex-wrap items-center gap-2 border-b px-3 py-1.5 text-xs sm:px-4"
                    >
                      {branch && (
                        <span className="text-muted-foreground hidden items-center gap-1 font-mono text-[11px] lg:inline-flex">
                          <GitBranch aria-hidden="true" className="size-3" />
                          {branch}
                        </span>
                      )}
                      <label className="flex min-w-0 items-center gap-1.5">
                        <span className="text-muted-foreground shrink-0 font-medium">From</span>
                        <select
                          data-slot="file-diff-from"
                          aria-label="Diff from"
                          value={activeFromTarget}
                          onChange={(e) =>
                            setDiffTargets({
                              key: diffTargetKey,
                              from: e.target.value,
                              to: activeToTarget,
                            })
                          }
                          className="bg-background border-input focus-visible:ring-ring/50 h-7 max-w-[260px] truncate rounded-md border px-2 font-mono text-xs outline-none focus-visible:ring-2"
                        >
                          {selectOptions.map((opt) => (
                            <option key={opt.value} value={opt.value}>
                              {opt.label}
                            </option>
                          ))}
                        </select>
                      </label>
                      <Button
                        type="button"
                        size="icon"
                        variant="ghost"
                        className="size-7 shrink-0"
                        data-slot="file-diff-swap"
                        title="Swap From and To"
                        aria-label="Swap From and To"
                        onClick={() =>
                          setDiffTargets({
                            key: diffTargetKey,
                            from: activeToTarget,
                            to: activeFromTarget,
                          })
                        }
                      >
                        <ArrowLeftRight aria-hidden="true" className="size-3.5" />
                      </Button>
                      <label className="flex min-w-0 items-center gap-1.5">
                        <span className="text-muted-foreground shrink-0 font-medium">To</span>
                        <select
                          data-slot="file-diff-to"
                          aria-label="Diff to"
                          value={activeToTarget}
                          onChange={(e) =>
                            setDiffTargets({
                              key: diffTargetKey,
                              from: activeFromTarget,
                              to: e.target.value,
                            })
                          }
                          className="bg-background border-input focus-visible:ring-ring/50 h-7 max-w-[260px] truncate rounded-md border px-2 font-mono text-xs outline-none focus-visible:ring-2"
                        >
                          {selectOptions.map((opt) => (
                            <option key={opt.value} value={opt.value}>
                              {opt.label}
                            </option>
                          ))}
                        </select>
                      </label>
                    </div>
                  ) : undefined
                }
                onRevert={
                  activeToTarget === "working" && originalText !== modifiedText
                    ? () => {
                        setBuffer(originalText);
                        if (fileKind === "docs") {
                          setDocResetCounter((c) => c + 1);
                        }
                      }
                    : undefined
                }
                onBackToEditor={() => handleModeChange(returnFromDiffMode)}
              />
            );
          })()
        )
      ) : fileKind === "xlsx" ? (
        activeMode === "raw" ? (
          <div className="flex min-h-0 flex-1 flex-col">
            <div className="bg-muted/30 text-muted-foreground border-b px-4 py-1.5 text-xs">
              Binary XLSX workbook — showing read-only JSON representation. Switch to{" "}
              <span className="text-foreground font-medium">Interactive</span> to edit cells &amp;
              sheets.
            </div>
            <CodeEditor
              value={JSON.stringify(xlsxWorkbook ?? { sheets: [] }, null, 2)}
              onValueChange={() => {}}
              readOnly
              language="json"
              label={activePath}
              aria-label={`Raw JSON view of ${activePath}`}
              className="h-full max-h-none flex-1 resize-none rounded-none border-0 focus-within:ring-0"
              style={{ height: undefined }}
            />
          </div>
        ) : (
          <SpreadsheetViewer
            workbook={xlsxWorkbook ?? { sheets: [{ name: "Sheet1", rows: [[""]] }] }}
            mode={activeMode === "interactive" ? "interactive" : "view"}
            multiSheet
            onChange={setXlsxWorkbook}
          />
        )
      ) : fileKind === "docx" ? (
        activeMode === "raw" ? (
          <div className="flex min-h-0 flex-1 flex-col">
            <div className="bg-muted/30 text-muted-foreground border-b px-4 py-1.5 text-xs">
              Binary DOCX document — showing read-only extracted HTML structure. Switch to{" "}
              <span className="text-foreground font-medium">Interactive</span> to edit and save back
              to DOCX.
            </div>
            <CodeEditor
              value={docxHtml}
              onValueChange={() => {}}
              readOnly
              language="plain"
              label={activePath}
              aria-label={`Raw HTML view of ${activePath}`}
              className="h-full max-h-none flex-1 resize-none rounded-none border-0 focus-within:ring-0"
              style={{ height: undefined }}
            />
          </div>
        ) : (
          <DocumentViewer
            html={docxHtml}
            resetKey={`${fileIdentity}:${docResetCounter}:${docxHistory.revision}`}
            mode={activeMode === "interactive" ? "interactive" : "view"}
            onChange={setDocxHtml}
          />
        )
      ) : fileKind === "pptx" ? (
        activeMode === "raw" ? (
          <div className="flex min-h-0 flex-1 flex-col">
            <div className="bg-muted/30 text-muted-foreground border-b px-4 py-1.5 text-xs">
              Binary PPTX presentation — showing read-only JSON representation. Switch to{" "}
              <span className="text-foreground font-medium">Interactive</span> to edit slides &amp;
              elements.
            </div>
            <CodeEditor
              value={JSON.stringify(pptxDeck ?? createBlankPresentation(), null, 2)}
              onValueChange={() => {}}
              readOnly
              language="json"
              label={activePath}
              aria-label={`Raw JSON view of ${activePath}`}
              className="h-full max-h-none flex-1 resize-none rounded-none border-0 focus-within:ring-0"
              style={{ height: undefined }}
            />
          </div>
        ) : (
          <PresentationViewer
            presentation={pptxDeck ?? createBlankPresentation()}
            mode={activeMode === "interactive" ? "interactive" : "view"}
            onChange={setPptxDeck}
          />
        )
      ) : (fileKind === "csv" || fileKind === "tsv") && activeMode === "split" ? (
        <div data-slot="delimited-split" className="flex min-h-0 flex-1 divide-x">
          <div className="flex min-h-0 flex-1 flex-col">
            <CodeEditor
              key={`${fileIdentity}:split`}
              value={buffer}
              onValueChange={setBuffer}
              language="plain"
              label={activePath}
              aria-label={`Raw editor for ${activePath}`}
              className="h-full max-h-none flex-1 resize-none rounded-none border-0 focus-within:ring-0"
              style={{ height: undefined }}
            />
          </div>
          <div className="flex min-h-0 flex-1 flex-col">
            <SpreadsheetViewer
              workbook={
                delimitedWorkbook ?? { sheets: [{ name: fileNameOf(activePath), rows: [[""]] }] }
              }
              mode="view"
            />
          </div>
        </div>
      ) : (fileKind === "csv" || fileKind === "tsv") && activeMode !== "raw" ? (
        <SpreadsheetViewer
          workbook={
            delimitedWorkbook ?? { sheets: [{ name: fileNameOf(activePath), rows: [[""]] }] }
          }
          mode={activeMode === "interactive" ? "interactive" : "view"}
          onChange={(wb) => {
            const delim = fileKind === "tsv" ? "\t" : ",";
            setBuffer(serializeDelimited(wb.sheets[0]?.rows ?? [[""]], delim));
          }}
        />
      ) : fileKind === "md" && activeMode !== "raw" ? (
        <MarkdownViewer
          path={activePath}
          value={buffer}
          mode={activeMode === "split" ? "split" : "view"}
          onChange={setBuffer}
        />
      ) : fileKind === "docs" && activeMode !== "raw" ? (
        <DocumentViewer
          html={buffer}
          resetKey={`${fileIdentity}:${docResetCounter}:${textHistory.revision}`}
          mode={
            activeMode === "interactive" ? "interactive" : activeMode === "split" ? "split" : "view"
          }
          onChange={setBuffer}
        />
      ) : (
        <div ref={editorContainerRef} className="flex min-h-0 flex-1 flex-col">
          <CodeEditor
            key={`${fileIdentity}:${activeMode}`}
            value={buffer}
            onValueChange={activeMode === "view" ? () => {} : setBuffer}
            readOnly={activeMode === "view"}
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

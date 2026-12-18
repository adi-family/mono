import { useEffect, useMemo, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";

import { decodeDocxBase64ToHtml, encodeHtmlToDocxBase64 } from "../../lib/docx-codec";
import {
  fileNameOf,
  fsBinaryKey,
  fsFileKey,
  fsSqliteTablesKey,
  writeStoreFile,
  writeStoreFileBinary,
  type FileKind,
  type FileViewMode,
  type FsBinaryContent,
  type FsContent,
} from "../../lib/files";
import {
  decodePptxBase64,
  encodePresentationToPptxBase64,
  type PresentationData,
} from "../../lib/pptx-codec";
import {
  parseDelimited,
  parseXlsxBase64,
  serializeXlsxBase64,
  type WorkbookData,
} from "../../lib/tabular";
import { useUndoState } from "../../lib/undo-history";

export function useFileBuffers(params: {
  source: string | undefined;
  activePath: string;
  fileIdentity: string;
  fileKind: FileKind;
  activeMode: FileViewMode;
  isTextKind: boolean;
  isBinaryKind: boolean;
  isSqliteKind: boolean;
  isEditableMode: boolean;
  fileQueryData: FsContent | undefined;
  fileQueryDataUpdatedAt: number;
  binaryQueryData: FsBinaryContent | undefined;
  binaryQueryDataUpdatedAt: number;
  refetchText: () => Promise<{ data?: FsContent }>;
  refetchBinary: () => Promise<unknown>;
  refetchGit: () => Promise<void>;
}) {
  const {
    source,
    activePath,
    fileIdentity,
    fileKind,
    activeMode,
    isTextKind,
    isBinaryKind,
    isSqliteKind,
    isEditableMode,
    fileQueryData,
    fileQueryDataUpdatedAt,
    binaryQueryData,
    binaryQueryDataUpdatedAt,
    refetchText,
    refetchBinary,
    refetchGit,
  } = params;

  const queryClient = useQueryClient();

  const textHistory = useUndoState<string>("");
  const buffer = textHistory.value;
  const setBuffer = textHistory.set;
  const [baseline, setBaseline] = useState<{ key: string; content: string } | null>(null);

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

  // Sync loaded text content into editor buffer.
  useEffect(() => {
    if (!isTextKind || !fileQueryData) return;
    setBaseline((current) => {
      if (current && current.key === fileIdentity && buffer !== current.content) {
        return current;
      }
      textHistory.reset(fileQueryData.content);
      setDocResetCounter((c) => c + 1);
      return { key: fileIdentity, content: fileQueryData.content };
    });
    setSaveError(null);
  }, [isTextKind, fileIdentity, fileQueryData, fileQueryDataUpdatedAt]);

  // Sync loaded binary content (XLSX, DOCX, or PPTX).
  useEffect(() => {
    if (!isBinaryKind || !binaryQueryData) return;
    const base64 = binaryQueryData.base64;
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
  }, [isBinaryKind, fileKind, fileIdentity, binaryQueryData, binaryQueryDataUpdatedAt]);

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

  const textLoaded = isTextKind && baseline?.key === fileIdentity ? fileQueryData : undefined;
  const binaryLoaded = isBinaryKind ? binaryQueryData : undefined;

  const dirty = useMemo(() => {
    if (isTextKind) return Boolean(textLoaded) && buffer !== baseline?.content;
    if (fileKind === "xlsx") {
      return (
        Boolean(xlsxWorkbook && xlsxBaseline !== null) &&
        JSON.stringify(xlsxWorkbook) !== xlsxBaseline
      );
    }
    if (fileKind === "docx") return docxBaseline !== null && docxHtml !== docxBaseline;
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

  const delimitedWorkbook = useMemo<WorkbookData | null>(() => {
    if (fileKind !== "csv" && fileKind !== "tsv") return null;
    const delim = fileKind === "tsv" ? "\t" : ",";
    return {
      sheets: [{ name: fileNameOf(activePath), rows: parseDelimited(buffer, delim) }],
    };
  }, [fileKind, buffer, activePath]);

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

  const activeHistory = isTextKind
    ? textHistory
    : { xlsx: xlsxHistory, docx: docxHistory, pptx: pptxHistory }[
        fileKind as "xlsx" | "docx" | "pptx"
      ];
  const canUndo = activeHistory?.canUndo ?? false;
  const canRedo = activeHistory?.canRedo ?? false;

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

  async function handleSave() {
    if (!activePath || !dirty || saving || isSqliteKind) return;
    setSaving(true);
    setSaveError(null);
    try {
      if (isTextKind) {
        const saved: FsContent = await writeStoreFile(source, activePath, buffer);
        queryClient.setQueryData(fsFileKey(source, activePath), saved);
        setBaseline({ key: fileIdentity, content: saved.content });
        if (saved.content !== buffer) textHistory.reset(saved.content);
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
      await refetchBinary();
      return;
    }
    const result = await refetchText();
    if (result.data) {
      setBaseline({ key: fileIdentity, content: result.data.content });
      textHistory.reset(result.data.content);
      setDocResetCounter((c) => c + 1);
    }
    await refetchGit();
  }

  return {
    buffer,
    setBuffer,
    textRevision: textHistory.revision,
    baseline,
    textLoaded,
    xlsxWorkbook,
    setXlsxWorkbook,
    parsedXlsxBaseline,
    docxHtml,
    setDocxHtml,
    docxRevision: docxHistory.revision,
    docxBaseline,
    docxDecoding,
    docxDecodeError,
    docResetCounter,
    bumpDocReset: () => setDocResetCounter((c) => c + 1),
    pptxDeck,
    setPptxDeck,
    parsedPptxBaseline,
    pptxDecoding,
    pptxDecodeError,
    delimitedWorkbook,
    dirty,
    loadedSize,
    saving,
    saveError,
    canUndo,
    canRedo,
    handleUndo,
    handleRedo,
    handleSave,
    handleReload,
  };
}

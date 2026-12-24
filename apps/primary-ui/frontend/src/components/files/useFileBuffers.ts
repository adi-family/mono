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
  refetchText: () => Promise<{ data?: FsContent; isError: boolean }>;
  refetchBinary: () => Promise<{ isError: boolean }>;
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

  const docxHistory = useUndoState<string>("");
  const docxHtml = docxHistory.value;
  const setDocxHtml = docxHistory.set;
  const [docxDecoding, setDocxDecoding] = useState(false);
  const [docxDecodeError, setDocxDecodeError] = useState<string | null>(null);
  const [docResetCounter, setDocResetCounter] = useState(0);

  const pptxHistory = useUndoState<PresentationData | null>(null);
  const pptxDeck = pptxHistory.value;
  const setPptxDeck = pptxHistory.set;
  const [pptxDecoding, setPptxDecoding] = useState(false);
  const [pptxDecodeError, setPptxDecodeError] = useState<string | null>(null);

  // The version an office editor was loaded from or last saved as: its bytes on disk, and the
  // content that `dirty` compares with. The editors above keep their content while the next file
  // loads, so `key` says whose it is.
  const [officeBaseline, setOfficeBaseline] = useState<{
    key: string;
    base64: string;
    content: string;
  } | null>(null);
  const held = officeBaseline?.key === fileIdentity ? officeBaseline : null;

  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);

  // Sync loaded text content into editor buffer.
  useEffect(() => {
    if (!isTextKind || !fileQueryData) return;
    setBaseline((current) => {
      if (
        current?.key === fileIdentity &&
        (buffer !== current.content || fileQueryData.content === current.content)
      ) {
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
    if (!isBinaryKind) {
      setOfficeBaseline(null);
      return;
    }
    if (!binaryQueryData) return;
    const base64 = binaryQueryData.base64;
    setSaveError(null);
    // A save and a reconnect bring back the bytes the editor already has. Decoding those again, or a
    // newer version over unsaved edits, would throw the edits and the undo history away.
    if (held && (held.base64 === base64 || dirty)) return;

    if (fileKind === "xlsx") {
      try {
        const parsed = parseXlsxBase64(base64);
        xlsxHistory.reset(parsed);
        setOfficeBaseline({ key: fileIdentity, base64, content: JSON.stringify(parsed) });
      } catch (err) {
        xlsxHistory.reset(null);
        setOfficeBaseline(null);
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
          setOfficeBaseline({ key: fileIdentity, base64, content: html });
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
        // The next run may have nothing to decode, and the page shows a loader while this is set.
        setDocxDecoding(false);
        setDocxDecodeError(null);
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
          setOfficeBaseline({ key: fileIdentity, base64, content: JSON.stringify(deck) });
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
        setPptxDecoding(false);
        setPptxDecodeError(null);
      };
    }
  }, [
    isBinaryKind,
    fileKind,
    fileIdentity,
    binaryQueryData,
    binaryQueryDataUpdatedAt,
    officeBaseline === null,
  ]);

  // Clear local state when navigating away from a file.
  useEffect(() => {
    if (!activePath) {
      setBaseline(null);
      textHistory.reset("");
      xlsxHistory.reset(null);
      docxHistory.reset("");
      pptxHistory.reset(null);
      setOfficeBaseline(null);
      setSaveError(null);
    }
  }, [activePath]);

  const textLoaded = isTextKind && baseline?.key === fileIdentity ? fileQueryData : undefined;
  const binaryLoaded = isBinaryKind ? binaryQueryData : undefined;

  const dirty = useMemo(() => {
    if (isTextKind) return Boolean(textLoaded) && buffer !== baseline?.content;
    if (!held) return false;
    if (fileKind === "xlsx") {
      return Boolean(xlsxWorkbook) && JSON.stringify(xlsxWorkbook) !== held.content;
    }
    if (fileKind === "docx") return docxHtml !== held.content;
    if (fileKind === "pptx") return Boolean(pptxDeck) && JSON.stringify(pptxDeck) !== held.content;
    return false;
  }, [isTextKind, textLoaded, buffer, baseline, held, fileKind, xlsxWorkbook, docxHtml, pptxDeck]);

  const loadedSize = textLoaded?.size ?? binaryLoaded?.size ?? null;

  const delimitedWorkbook = useMemo<WorkbookData | null>(() => {
    if (fileKind !== "csv" && fileKind !== "tsv") return null;
    const delim = fileKind === "tsv" ? "\t" : ",";
    return {
      sheets: [{ name: fileNameOf(activePath), rows: parseDelimited(buffer, delim) }],
    };
  }, [fileKind, buffer, activePath]);

  const parsedXlsxBaseline = useMemo<WorkbookData | null>(() => {
    if (fileKind !== "xlsx" || activeMode !== "diff" || !held) return null;
    try {
      return JSON.parse(held.content) as WorkbookData;
    } catch {
      return null;
    }
  }, [fileKind, activeMode, held]);

  const parsedPptxBaseline = useMemo<PresentationData | null>(() => {
    if (fileKind !== "pptx" || activeMode !== "diff" || !held) return null;
    try {
      return JSON.parse(held.content) as PresentationData;
    } catch {
      return null;
    }
  }, [fileKind, activeMode, held]);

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

  // By the time a save or a reload answers, another file may be open, or this one may have been
  // loaded again. Only a baseline that is still the one it started from may take its answer.
  async function saveText() {
    const saved = await writeStoreFile(source, activePath, buffer);
    setBaseline((current) =>
      current === baseline ? { key: fileIdentity, content: buffer } : current,
    );
    await cacheSaved(fsFileKey(source, activePath), saved);
  }

  async function saveOffice(base64: string, content: string) {
    const saved = await writeStoreFileBinary(source, activePath, base64);
    setOfficeBaseline((current) =>
      current === officeBaseline ? { key: fileIdentity, base64: saved.base64, content } : current,
    );
    await cacheSaved(fsBinaryKey(source, activePath), saved);
  }

  async function cacheSaved(queryKey: readonly unknown[], saved: FsContent | FsBinaryContent) {
    // A read that began before the write may still answer, with the version just replaced.
    await queryClient.cancelQueries({ queryKey });
    queryClient.setQueryData(queryKey, saved);
  }

  async function handleSave() {
    if (!activePath || !dirty || saving || isSqliteKind) return;
    setSaving(true);
    setSaveError(null);
    try {
      if (isTextKind) {
        await saveText();
      } else if (fileKind === "xlsx" && xlsxWorkbook) {
        await saveOffice(serializeXlsxBase64(xlsxWorkbook), JSON.stringify(xlsxWorkbook));
      } else if (fileKind === "docx") {
        await saveOffice(await encodeHtmlToDocxBase64(docxHtml), docxHtml);
      } else if (fileKind === "pptx" && pptxDeck) {
        await saveOffice(await encodePresentationToPptxBase64(pptxDeck), JSON.stringify(pptxDeck));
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
      const { isError } = await refetchBinary();
      // With no baseline the file counts as not loaded, and what was read replaces any edits.
      if (!isError) setOfficeBaseline((current) => (current === officeBaseline ? null : current));
      return;
    }
    const { data, isError } = await refetchText();
    if (data && !isError) {
      setBaseline((current) => {
        if (current !== baseline) return current;
        textHistory.reset(data.content);
        setDocResetCounter((c) => c + 1);
        return { key: fileIdentity, content: data.content };
      });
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
    docxBaseline: fileKind === "docx" && held ? held.content : null,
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

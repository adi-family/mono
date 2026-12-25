import { useEffect, useMemo, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";

import { readLocalStorage, writeLocalStorage } from "@design-system/ui";

import { decodeDocxBase64ToHtml, encodeHtmlToDocxBase64 } from "../../lib/docx-codec";
import {
  ancestorDirs,
  fileNameOf,
  fsBinaryKey,
  fsFileKey,
  fsListKey,
  FsRequestError,
  fsSqliteTablesKey,
  isMissingFileError,
  readStoreFile,
  readStoreFileBinary,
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

/**
 * The last save of each office file from this browser, the latest first. By its size and time a
 * later visit knows that what is on disk came from this page, so the editors can read all of it.
 */
const officeSavesKey = "adi.files.office-saves.v1";
type OfficeSave = Pick<FsBinaryContent, "size" | "modified"> & { file: string };

function readOfficeSaves(): OfficeSave[] {
  const stored = readLocalStorage<unknown>(officeSavesKey, undefined);
  return Array.isArray(stored) ? stored : [];
}

function rememberOfficeSave(file: string, { size, modified }: FsBinaryContent) {
  const others = readOfficeSaves().filter((save) => save?.file !== file);
  // The next save of a file that drops out makes one copy more than it has to.
  writeLocalStorage(officeSavesKey, [{ file, size, modified }, ...others].slice(0, 200));
}

function isOfficeSave(file: string, { size, modified }: FsBinaryContent): boolean {
  const last = readOfficeSaves().find((save) => save?.file === file);
  return typeof modified === "number" && last?.modified === modified && last.size === size;
}

/** What a read finds on disk, or null if there is no such file. */
async function orMissing<T>(read: Promise<T>): Promise<T | null> {
  try {
    return await read;
  } catch (cause) {
    if (isMissingFileError(cause)) return null;
    throw cause;
  }
}

/** What has become of a file on disk since the version that the unsaved edits started from. */
export type FileConflict = "changed" | "gone";

/**
 * What a save may replace: a version of the file, or null if there must be no file. An older
 * machine names no version, and a save there replaces whatever it finds.
 */
type Replaceable = { version?: string | null } | null;

/** Whether a save was refused because the file on disk is not what it may replace. */
const isRefusal = (cause: unknown) => cause instanceof FsRequestError && cause.status === 409;

/**
 * Stores a version of the office file at `path` beside it, as `budget.original.xlsx`, or as
 * `budget.original-2.xlsx` when that is another one. Answers where it is, or was already.
 */
async function keepCopy(source: string | undefined, path: string, base64: string): Promise<string> {
  const dot = path.lastIndexOf(".");
  for (let number = 1; ; number += 1) {
    const mark = number === 1 ? ".original" : `.original-${number}`;
    const copy = path.slice(0, dot) + mark + path.slice(dot);
    const stored = await orMissing(readStoreFileBinary(source, copy));
    if (!stored) await writeStoreFileBinary(source, copy, base64);
    if (!stored || stored.base64 === base64) return copy;
  }
}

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
  /** Why the last read of the open file failed, if it did. */
  readError: Error | null;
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
    readError,
    refetchText,
    refetchBinary,
    refetchGit,
  } = params;

  const queryClient = useQueryClient();

  const textHistory = useUndoState<string>("");
  const buffer = textHistory.value;
  const setBuffer = textHistory.set;
  const [baseline, setBaseline] = useState<{
    key: string;
    content: string;
    version?: string | null;
  } | null>(null);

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
    version?: string | null;
  } | null>(null);

  // The open file's baseline, null until the file has loaded.
  const heldText = baseline?.key === fileIdentity ? baseline : null;
  const heldOffice = officeBaseline?.key === fileIdentity ? officeBaseline : null;
  const held = heldText ?? heldOffice;

  const activeHistory = isTextKind
    ? textHistory
    : { xlsx: xlsxHistory, docx: docxHistory, pptx: pptxHistory }[
        fileKind as "xlsx" | "docx" | "pptx"
      ];

  const [saving, setSaving] = useState(false);
  // `key` is the file that shows the error. A save that fails when another file is open has none:
  // its message names the file it is about, and stays on whatever is open until Save or Reload.
  const [saveError, setSaveError] = useState<{
    key: string | null;
    message: string;
    refused?: boolean;
  } | null>(null);
  // Where the version is that the last save replaced, if it had to be kept.
  const [kept, setKept] = useState<{ key: string; path: string } | null>(null);
  // What the last save of an office file wrote, as a browser may refuse to store anything.
  const lastOfficeSaveRef = useRef<string | null>(null);

  const textLoaded = heldText ? fileQueryData : undefined;
  const dirty = useMemo(() => {
    if (heldText) return Boolean(textLoaded) && buffer !== heldText.content;
    if (!heldOffice) return false;
    if (fileKind === "xlsx") {
      return Boolean(xlsxWorkbook) && JSON.stringify(xlsxWorkbook) !== heldOffice.content;
    }
    if (fileKind === "docx") return docxHtml !== heldOffice.content;
    if (fileKind === "pptx") {
      return Boolean(pptxDeck) && JSON.stringify(pptxDeck) !== heldOffice.content;
    }
    return false;
  }, [heldText, textLoaded, buffer, heldOffice, fileKind, xlsxWorkbook, docxHtml, pptxDeck]);

  // Whether a version that was read has to wait: the editor has unsaved edits, or a save is
  // running, during which `dirty` compares with the version being replaced. It is loaded once this
  // ends. Else the editor would show an outdated version as saved, and the next save would put
  // that over the newer one.
  const pinned = held !== null && (dirty || saving);

  // What the last save sent, until it is confirmed, and what it started from. The answer can get
  // lost after the save has landed. What is on disk then is not somebody else's.
  const [unconfirmed, setUnconfirmed] = useState<{ from: typeof held; stored: string } | null>(
    null,
  );
  const isOwnSave = (found: FsContent | FsBinaryContent) =>
    unconfirmed !== null &&
    unconfirmed.from === held &&
    unconfirmed.stored === ("base64" in found ? found.base64 : found.content);

  // A version that has to wait is one that a save would undo, so the reader decides.
  const lastRead = isTextKind ? fileQueryData : isBinaryKind ? binaryQueryData : undefined;
  let conflict: FileConflict | null = null;
  if (held?.version && dirty && !saving) {
    if (isMissingFileError(readError)) conflict = "gone";
    else if (lastRead?.version && lastRead.version !== held.version && !isOwnSave(lastRead)) {
      conflict = "changed";
    }
  }

  // What a save or a Reload finds when it answers.
  const latest = { fileIdentity, held, content: activeHistory?.value };
  const latestRef = useRef(latest);
  latestRef.current = latest;
  // The Reload whose answer is still wanted. A Save calls it off, even one that fails.
  const reloadRef = useRef<object | null>(null);

  function loadText({ content, version }: FsContent) {
    textHistory.reset(content);
    setBaseline({ key: fileIdentity, content, version });
    setDocResetCounter((c) => c + 1);
  }

  function clearOwnError() {
    setSaveError((error) => (error?.key === fileIdentity ? null : error));
  }

  // Sync loaded text content into editor buffer.
  useEffect(() => {
    if (!isTextKind || !fileQueryData) return;
    if (pinned || heldText?.content === fileQueryData.content) return;
    clearOwnError();
    loadText(fileQueryData);
  }, [isTextKind, fileIdentity, fileQueryData, fileQueryDataUpdatedAt, heldText, pinned]);

  // Sync loaded binary content (XLSX, DOCX, or PPTX).
  useEffect(() => {
    if (!isBinaryKind) {
      setOfficeBaseline(null);
      return;
    }
    if (!binaryQueryData) return;
    const { base64, version } = binaryQueryData;
    // A save and a reconnect bring back the bytes the editor already has. Decoding those again
    // would throw the undo history away.
    if (pinned || heldOffice?.base64 === base64) return;
    clearOwnError();

    if (fileKind === "xlsx") {
      try {
        const parsed = parseXlsxBase64(base64);
        xlsxHistory.reset(parsed);
        setOfficeBaseline({ key: fileIdentity, base64, content: JSON.stringify(parsed), version });
      } catch (err) {
        xlsxHistory.reset(null);
        setOfficeBaseline(null);
        const message = err instanceof Error ? err.message : "Could not parse XLSX workbook.";
        setSaveError({ key: fileIdentity, message });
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
          setOfficeBaseline({ key: fileIdentity, base64, content: html, version });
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
          setOfficeBaseline({ key: fileIdentity, base64, content: JSON.stringify(deck), version });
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
    heldOffice,
    pinned,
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

  const binaryLoaded = isBinaryKind ? binaryQueryData : undefined;
  const loadedSize = textLoaded?.size ?? binaryLoaded?.size ?? null;

  const delimitedWorkbook = useMemo<WorkbookData | null>(() => {
    if (fileKind !== "csv" && fileKind !== "tsv") return null;
    const delim = fileKind === "tsv" ? "\t" : ",";
    return {
      sheets: [{ name: fileNameOf(activePath), rows: parseDelimited(buffer, delim) }],
    };
  }, [fileKind, buffer, activePath]);

  const parsedXlsxBaseline = useMemo<WorkbookData | null>(() => {
    if (fileKind !== "xlsx" || activeMode !== "diff" || !heldOffice) return null;
    try {
      return JSON.parse(heldOffice.content) as WorkbookData;
    } catch {
      return null;
    }
  }, [fileKind, activeMode, heldOffice]);

  const parsedPptxBaseline = useMemo<PresentationData | null>(() => {
    if (fileKind !== "pptx" || activeMode !== "diff" || !heldOffice) return null;
    try {
      return JSON.parse(heldOffice.content) as PresentationData;
    } catch {
      return null;
    }
  }, [fileKind, activeMode, heldOffice]);

  // Until the open file has loaded, the history is still that of the file before it.
  const loadedHistory = held ? activeHistory : undefined;
  const canUndo = loadedHistory?.canUndo ?? false;
  const canRedo = loadedHistory?.canRedo ?? false;

  function handleUndo() {
    if (isEditableMode) loadedHistory?.undo();
  }

  function handleRedo() {
    if (isEditableMode) loadedHistory?.redo();
  }

  // By the time a save answers, another file may be open, or this one may have been loaded again.
  // Only a baseline that is still the one it started from may take its answer.
  async function saveText(base: Replaceable) {
    // The machine compares the version. But none stands for a file that is not there, and which
    // one an unconfirmed save has left is not known. So in those cases this looks first.
    const looksFirst = !base || (base.version && unconfirmed?.from === held);
    const version = looksFirst
      ? checkReplaced(await orMissing(readStoreFile(source, activePath)), base)
      : base.version;
    setUnconfirmed({ from: held, stored: buffer });
    const saved = await writeStoreFile(source, activePath, buffer, version).finally(refreshTree);
    setUnconfirmed(null);
    setBaseline((current) =>
      current === baseline
        ? { key: fileIdentity, content: buffer, version: saved.version }
        : current,
    );
    await cacheSaved(fsFileKey(source, activePath), saved);
  }

  async function saveOffice(base64: string, content: string, base: Replaceable) {
    const { copy, version } = await keepReplaced(base);
    setUnconfirmed({ from: held, stored: base64 });
    const saved = await writeStoreFileBinary(source, activePath, base64, version).finally(() =>
      refreshTree(copy),
    );
    setUnconfirmed(null);
    lastOfficeSaveRef.current = saved.base64;
    rememberOfficeSave(fileIdentity, saved);
    if (copy) setKept({ key: fileIdentity, path: copy });
    setOfficeBaseline((current) =>
      current === officeBaseline
        ? { key: fileIdentity, base64: saved.base64, content, version: saved.version }
        : current,
    );
    await cacheSaved(fsBinaryKey(source, activePath), saved);
  }

  /**
   * The version that a save replaces, after a look at the disk. If what was found there is not
   * what the save may replace, this refuses it in the words of the machine.
   */
  function checkReplaced(found: FsContent | FsBinaryContent | null, base: Replaceable) {
    const refused = base
      ? base.version && (!found || (found.version && found.version !== base.version))
      : found;
    if (refused && !(found && isOwnSave(found))) {
      const what = found ? "changed on disk" : "was moved or deleted";
      const message = `${activePath} ${what} since it was opened, so it was not saved`;
      throw new FsRequestError(message, 409);
    }
    return found?.version;
  }

  /**
   * Keeps a copy of what a save is about to replace, because the office editors cannot read all of
   * a file, and write only what they could. Answers where the copy is, or null if there is nothing
   * to lose, and which version it is of. The file is read again for it: the page does not hear of
   * it when another program writes to a file that is open here.
   */
  async function keepReplaced(base: Replaceable) {
    try {
      const onDisk = await orMissing(readStoreFileBinary(source, activePath));
      // Before the copy, as a refused save has no use for one.
      const version = checkReplaced(onDisk, base);
      // A file that was deleted or emptied since is kept as it was opened.
      const replaced = onDisk?.base64 || officeBaseline?.base64;
      // One that was empty when it was opened has nothing to keep.
      if (!replaced) return { copy: null, version };
      // Nor has what this page saved, as long as the edits started from it. They did not if another
      // window of the browser has saved it since, or if the file was opened again before it landed.
      const isStart = replaced === officeBaseline?.base64;
      const isSave =
        replaced === lastOfficeSaveRef.current || (onDisk && isOfficeSave(fileIdentity, onDisk));
      if ((isSave && isStart) || (onDisk && isOwnSave(onDisk))) return { copy: null, version };
      return { copy: await keepCopy(source, activePath, replaced), version };
    } catch (cause) {
      if (isRefusal(cause)) throw cause;
      const reason = cause instanceof Error ? cause.message : "Try again.";
      throw new Error(`Could not keep the previous version, so nothing was saved: ${reason}`);
    }
  }

  /**
   * Has the file tree read again what a save may have added to it: the copy in the file's folder,
   * or a file that was gone, for which the machine also makes the missing folders again. A folder
   * can have thousands of files, so the other saves leave its listing alone.
   */
  function refreshTree(copy?: string | null) {
    const folders = ancestorDirs(activePath);
    const outdated = isMissingFileError(readError) ? folders : copy ? folders.slice(-1) : [];
    for (const dir of outdated) {
      void queryClient.invalidateQueries({ queryKey: fsListKey(source, dir) });
    }
  }

  async function cacheSaved(queryKey: readonly unknown[], saved: FsContent | FsBinaryContent) {
    // A read that began before the write may still answer, with the version just replaced.
    await queryClient.cancelQueries({ queryKey });
    queryClient.setQueryData(queryKey, saved);
  }

  /** With `anyway` it also replaces what `conflict` tells of, but nothing that came after that. */
  async function handleSave({ anyway = false } = {}) {
    if (!activePath || !dirty || saving || isSqliteKind || (conflict && !anyway)) return;
    const base = conflict === "gone" ? null : ((conflict ? lastRead : held) ?? null);
    reloadRef.current = null;
    setSaving(true);
    setSaveError(null);
    setKept(null);
    try {
      if (isTextKind) {
        await saveText(base);
      } else if (fileKind === "xlsx" && xlsxWorkbook) {
        const base64 = serializeXlsxBase64(xlsxWorkbook);
        await saveOffice(base64, JSON.stringify(xlsxWorkbook), base);
      } else if (fileKind === "docx") {
        await saveOffice(await encodeHtmlToDocxBase64(docxHtml), docxHtml, base);
      } else if (fileKind === "pptx" && pptxDeck) {
        const base64 = await encodePresentationToPptxBase64(pptxDeck);
        await saveOffice(base64, JSON.stringify(pptxDeck), base);
      }
    } catch (cause) {
      const isOpen = () => latestRef.current.fileIdentity === fileIdentity;
      const refused = isRefusal(cause);
      // What is there now is what `conflict` tells of, and what a save may replace after that.
      if (refused && isOpen()) await (isBinaryKind ? refetchBinary() : refetchText());
      const message = cause instanceof Error ? cause.message : "Could not save file. Try again.";
      setSaveError(
        isOpen()
          ? { key: fileIdentity, message, refused }
          : { key: null, message: `Could not save ${activePath}: ${message}` },
      );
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
    // The answer replaces what Reload was pressed on, and nothing that came later: not another file,
    // and not what was typed since. A file that had not loaded yet is left to the effects above.
    const reload = {};
    reloadRef.current = reload;
    const mayReplace = () =>
      held !== null &&
      reloadRef.current === reload &&
      latestRef.current.held === held &&
      latestRef.current.content === latest.content;
    if (isBinaryKind) {
      const { isError } = await refetchBinary();
      // With no baseline the file counts as not loaded, and what was read replaces any edits.
      if (!isError && mayReplace()) setOfficeBaseline(null);
      return;
    }
    const { data, isError } = await refetchText();
    if (data && !isError && mayReplace()) loadText(data);
    await refetchGit();
  }

  /** Reads the file again after that has failed. Unlike Reload, it leaves unsaved edits alone. */
  async function handleRetry() {
    if (isBinaryKind) await refetchBinary();
    else await Promise.all([refetchText(), refetchGit()]);
  }

  /** Drops the unsaved edits: with no baseline, the effects above load what was read last. */
  function handleDiscard() {
    setBaseline(null);
    setOfficeBaseline(null);
  }

  const shownError = saveError?.key === null || saveError?.key === fileIdentity ? saveError : null;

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
    docxBaseline: fileKind === "docx" && heldOffice ? heldOffice.content : null,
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
    conflict,
    // `conflict` says it all, unless what is on disk could not be read after the refusal.
    saveError: shownError?.refused && conflict ? null : (shownError?.message ?? null),
    keptAs: kept?.key === fileIdentity ? kept.path : null,
    dismissKept: () => setKept(null),
    canUndo,
    canRedo,
    handleUndo,
    handleRedo,
    handleSave,
    handleReload,
    handleRetry,
    handleDiscard,
  };
}

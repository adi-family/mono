import { useEffect, useRef, useState } from "react";

import { errorText } from "../../lib/app-chat-errors";
import { readProjectFile, writeProjectFile } from "../../lib/projects";

type OpenFile = {
  /** Relative to the project. */
  path: string;
  /** What the machine has, as far as the editor knows. */
  original: string;
  buffer: string;
  loading: boolean;
  /** The text of the save that is on its way, if there is one. */
  sent?: string;
};

/**
 * The saves that are on their way, by file. They are kept here because they outlive the editor,
 * which goes when its tab of the page is left. A file is only read once its save has been answered.
 * Before that, the editor could show the version being replaced as the saved one, and the next save
 * would bring it back.
 */
const saves = new Map<string, Promise<unknown>>();

/**
 * An editor for one file of a project at a time. A slow machine may answer when that file has been
 * closed, replaced by another or opened again. The answer then changes nothing in the editor, but
 * a save that failed is still reported.
 *
 * Text that is not saved stays until somebody agrees to lose it. Whatever would drop it waits in
 * `leaving`, and the page asks. As soon as the text is saved, what waits goes on by itself.
 */
export function useProjectFileEditor({
  source,
  projectId,
  onSaved,
  onError,
}: {
  source: string | undefined;
  projectId: string;
  /** Hears of every save that succeeds, also when its file is no longer open. */
  onSaved: (path: string) => void;
  onError: (message: string) => void;
}) {
  const [file, setFile] = useState<OpenFile | null>(null);
  /** `to` is the file to open next, the open one itself for a reload, or null for closing it. */
  const [leaving, setLeaving] = useState<{ to: string | null } | null>(null);
  /** Another object every time a file is opened or closed, even if it is the same file again. */
  const opening = useRef({});
  const saving = file?.sent !== undefined;
  // Until a save is answered the machine may end up with either text, so neither counts as saved.
  const dirty = file !== null && (saving || file.buffer !== file.original);

  const saveKey = (path: string) => JSON.stringify([source, projectId, path]);

  async function show(path: string | null) {
    const mine = (opening.current = {});
    setLeaving(null);
    if (path === null) {
      setFile(null);
      return;
    }
    setFile({ path, original: "", buffer: "", loading: true });
    try {
      await saves.get(saveKey(path))?.catch(() => {});
      const { content } = await readProjectFile(source, projectId, path);
      if (opening.current !== mine) return;
      setFile({ path, original: content, buffer: content, loading: false });
    } catch (cause) {
      if (opening.current !== mine) return;
      setFile(null);
      onError(`Failed to read “${path}”: ${errorText(cause)}`);
    }
  }

  function leave(to: string | null) {
    if (dirty) setLeaving({ to });
    else void show(to);
  }

  useEffect(() => {
    if (leaving && !dirty) void show(leaving.to);
  }, [leaving, dirty]);

  async function save() {
    if (!file || !dirty || saving) return;
    const { path, buffer } = file;
    const mine = opening.current;
    const update = (change: Partial<OpenFile>) => {
      if (opening.current === mine) setFile((open) => open && { ...open, ...change });
    };
    update({ sent: buffer });
    const request = writeProjectFile(source, projectId, path, buffer);
    saves.set(saveKey(path), request);
    try {
      await request;
      // Not the buffer, because it may have been typed in since.
      update({ original: buffer });
      onSaved(path);
    } catch (cause) {
      onError(`Failed to save “${path}”: ${errorText(cause)}`);
    } finally {
      saves.delete(saveKey(path));
      update({ sent: undefined });
    }
  }

  return {
    file,
    dirty,
    saving,
    /** Opens a file, or reads the open one again. */
    open: (path: string) => leave(path),
    close: () => leave(null),
    edit: (buffer: string) => setFile((open) => open && { ...open, buffer }),
    save,
    leaving,
    /** Goes on with what waits, and gives up on the text that is not saved. */
    discard: () => leaving && void show(leaving.to),
    /** Calls off what waits. */
    stay: () => setLeaving(null),
  };
}

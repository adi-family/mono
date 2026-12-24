import { useEffect, useRef, useState } from "react";

import { errorText } from "../../lib/app-chat-errors";
import { AppChatError } from "../../lib/app-chat/types";
import { readProjectFile, writeProjectFile } from "../../lib/projects";

type OpenFile = {
  /** Relative to the project. */
  path: string;
  /** What the machine has, as far as the editor knows. `null` if the file is gone from there. */
  original: string | null;
  /** Which version that is. A save replaces this one and no other. An older machine has none. */
  version?: string | null;
  buffer: string;
  loading: boolean;
  /** The text of the save that is on its way, if there is one. */
  sent?: string;
  /** The last save found another version than its own, and `original` is what it found. */
  refused?: boolean;
};

const statusOf = (cause: unknown) => (cause instanceof AppChatError ? cause.status : undefined);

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
 *
 * Others write to the same files, agents above all. A save is refused if the file is no longer what
 * the text was made from. The text stays, and from then on it counts as an edit of what is there
 * now: saving again replaces that, so the page asks before it does.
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
  const mounted = useRef(false);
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
      const { content, version } = await readProjectFile(source, projectId, path);
      if (opening.current !== mine) return;
      setFile({ path, original: content, version, buffer: content, loading: false });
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

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  /** What the machine has at `path` by now. */
  async function find(path: string): Promise<Pick<OpenFile, "original" | "version">> {
    try {
      const { content, version } = await readProjectFile(source, projectId, path);
      return { original: content, version };
    } catch (cause) {
      if (statusOf(cause) !== 404) throw cause;
      return { original: null, version: undefined };
    }
  }

  /** Saves over the version of the file that is known here, and over no other. */
  async function replace({ path, original, version, buffer }: OpenFile) {
    // No version stands for a file that is gone, so this looks whether somebody has made it again.
    if (original === null && (await find(path)).original !== null)
      throw new AppChatError(
        `${path} changed on disk since it was opened, so it was not saved`,
        409,
      );
    return writeProjectFile(source, projectId, path, buffer, version);
  }

  async function save() {
    if (!file || !dirty || saving) return;
    const { path, buffer } = file;
    const mine = opening.current;
    const update = (change: Partial<OpenFile>) => {
      if (opening.current === mine) setFile((open) => open && { ...open, ...change });
    };
    update({ sent: buffer, refused: false });
    const request = replace(file).finally(() => saves.delete(saveKey(path)));
    saves.set(saveKey(path), request);
    try {
      const saved = await request;
      // Not the buffer, because it may have been typed in since.
      update({ original: buffer, version: saved.version });
      onSaved(path);
    } catch (cause) {
      const found = statusOf(cause) === 409 && (await find(path).catch(() => null));
      // An editor that is gone, or has another file, cannot say that this one was refused.
      if (found && mounted.current && opening.current === mine) update({ ...found, refused: true });
      else onError(`Failed to save “${path}”: ${errorText(cause)}`);
    } finally {
      update({ sent: undefined });
    }
  }

  return {
    file,
    dirty,
    saving,
    /** The text was not saved, because the file is no longer what it was made from. */
    refused: dirty && file.refused === true,
    /** Opens a file, or reads the open one again. */
    open: (path: string) => leave(path),
    close: () => leave(null),
    edit: (buffer: string) => setFile((open) => open && { ...open, buffer }),
    /** Once `refused`, this replaces a version that nobody has seen here, so ask first. */
    save,
    leaving,
    /** Goes on with what waits, and gives up on the text that is not saved. */
    discard: () => leaving && void show(leaving.to),
    /** Calls off what waits. */
    stay: () => setLeaving(null),
  };
}

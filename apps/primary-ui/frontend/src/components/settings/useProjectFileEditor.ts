import { useEffect, useRef, useState } from "react";

import { errorText } from "../../lib/app-chat-errors";
import { AppChatError } from "../../lib/app-chat/types";
import { readProjectFile, writeProjectFile } from "../../lib/projects";

/** What a machine answers when a file is read or saved. */
type Answer = { content: string; version?: string | null };

type Target = {
  /** What the machine knows the file by: its path in a project, or the id of its tool. */
  path: string;
  /** What messages call it. */
  name: string;
};

type OpenFile<A extends Answer> = Target & {
  /** What the machine last said of the file. */
  answer?: A;
  /** What the machine has, as far as the editor knows. `null` if the file is gone from there. */
  original: string | null;
  /** Which version that is. A save replaces this one and no other. An older machine has none. */
  version?: string | null;
  buffer: string;
  loading: boolean;
  /** The text of the save that is on its way, if there is one. */
  sent?: string;
  /**
   * The last save found another version than its own, and `original` is what it found. Settled once
   * the text is the same, because what is typed from then on is an edit of that version.
   */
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
 * An editor for one file at a time. A slow machine may answer when that file has been closed,
 * replaced by another or opened again. The answer then changes nothing in the editor, but a save
 * that failed is still reported.
 *
 * Text that is not saved stays until somebody agrees to lose it. Whatever would drop it waits in
 * `leaving`, and the page asks. As soon as the text is saved, what waits goes on by itself.
 *
 * Others write to the same files, agents above all. A save is refused if the file is no longer what
 * the text was made from. The text stays, and from then on it counts as an edit of what is there
 * now: saving again replaces that, so the page asks before it does.
 */
export function useFileEditor<A extends Answer>({
  keyOf,
  read,
  write,
  onSaved,
  onError,
}: {
  /** Tells a file from every other one that an editor can have open, on any machine. */
  keyOf: (path: string) => string;
  read: (path: string) => Promise<A>;
  /** Replaces only the given version, on a machine that knows versions. */
  write: (path: string, content: string, version?: string | null) => Promise<A>;
  /** Hears of every save that succeeds, also when its file is no longer open. */
  onSaved: (name: string) => void;
  onError: (message: string) => void;
}) {
  const [file, setFile] = useState<OpenFile<A> | null>(null);
  /** `to` is the file to open next, the open one itself for a reload, or null for closing it. */
  const [leaving, setLeaving] = useState<{ to: Target | null } | null>(null);
  /** Another object every time a file is opened or closed, even if it is the same file again. */
  const opening = useRef({});
  const mounted = useRef(false);
  const saving = file?.sent !== undefined;
  // Until a save is answered the machine may end up with either text, so neither counts as saved.
  const dirty = file !== null && (saving || file.buffer !== file.original);

  function change(part: Partial<OpenFile<A>>) {
    setFile((open) => {
      if (!open) return open;
      const next = { ...open, ...part };
      return { ...next, refused: next.refused && next.buffer !== next.original };
    });
  }

  async function show(to: Target | null) {
    const mine = (opening.current = {});
    setLeaving(null);
    if (to === null) {
      setFile(null);
      return;
    }
    setFile({ ...to, original: "", buffer: "", loading: true });
    try {
      await saves.get(keyOf(to.path))?.catch(() => {});
      const answer = await read(to.path);
      if (opening.current !== mine) return;
      const { content, version } = answer;
      setFile({ ...to, answer, original: content, version, buffer: content, loading: false });
    } catch (cause) {
      if (opening.current !== mine) return;
      setFile(null);
      onError(`Failed to read “${to.name}”: ${errorText(cause)}`);
    }
  }

  function leave(to: Target | null) {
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
  async function find(path: string): Promise<Pick<OpenFile<A>, "original" | "version">> {
    try {
      const { content, version } = await read(path);
      return { original: content, version };
    } catch (cause) {
      if (statusOf(cause) !== 404) throw cause;
      return { original: null, version: undefined };
    }
  }

  /** Saves over the version of the file that is known here, and over no other. */
  async function replace({ path, name, original, version, buffer }: OpenFile<A>) {
    // No version stands for a file that is gone, so this looks whether somebody has made it again.
    if (original === null && (await find(path)).original !== null)
      throw new AppChatError(
        `${name} changed on disk since it was opened, so it was not saved`,
        409,
      );
    return write(path, buffer, version);
  }

  async function save() {
    if (!file || !dirty || saving) return;
    const { path, name, buffer } = file;
    const mine = opening.current;
    const update = (part: Partial<OpenFile<A>>) => {
      if (opening.current === mine) change(part);
    };
    update({ sent: buffer, refused: false });
    const request = replace(file).finally(() => saves.delete(keyOf(path)));
    saves.set(keyOf(path), request);
    try {
      const saved = await request;
      // Not the buffer, because it may have been typed in since.
      update({ answer: saved, original: buffer, version: saved.version });
      onSaved(name);
    } catch (cause) {
      const found = statusOf(cause) === 409 && (await find(path).catch(() => null));
      // An editor that is gone, or has another file, cannot say that this one was refused.
      if (found && mounted.current && opening.current === mine) update({ ...found, refused: true });
      else onError(`Failed to save “${name}”: ${errorText(cause)}`);
    } finally {
      update({ sent: undefined });
    }
  }

  return {
    file,
    dirty,
    saving,
    /** The text was not saved, because the file is no longer what it was made from. */
    refused: file?.refused === true,
    /** Opens a file, or reads the open one again. */
    open: (path: string, name = path) => leave({ path, name }),
    close: () => leave(null),
    edit: (buffer: string) => change({ buffer }),
    /** Once `refused`, this replaces a version that nobody has seen here, so ask first. */
    save,
    leaving,
    /** Gives up on the text that is not saved, and goes on with what waits, or closes the file. */
    discard: () => void show(leaving?.to ?? null),
    /** Calls off what waits. */
    stay: () => setLeaving(null),
  };
}

export type FileEditor = ReturnType<typeof useFileEditor>;

/** The editor for the files of one project. */
export function useProjectFileEditor({
  source,
  projectId,
  onSaved,
  onError,
}: {
  source: string | undefined;
  projectId: string;
  onSaved: (path: string) => void;
  onError: (message: string) => void;
}) {
  return useFileEditor({
    keyOf: (path) => JSON.stringify([source, projectId, path]),
    read: (path) => readProjectFile(source, projectId, path),
    write: (path, content, version) => writeProjectFile(source, projectId, path, content, version),
    onSaved,
    onError,
  });
}

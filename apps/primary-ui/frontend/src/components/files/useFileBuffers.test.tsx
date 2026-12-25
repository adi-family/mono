/// <reference types="node" />
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";

import {
  onlineManager,
  QueryClient,
  QueryClientProvider,
  QueryObserver,
  useQuery,
} from "@tanstack/react-query";
import { act, StrictMode, type ComponentProps } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";

import { encodeHtmlToDocxBase64 } from "../../lib/docx-codec";
import {
  fileKindForPath,
  filesHref,
  fsBinaryKey,
  fsFileKey,
  fsListKey,
  fsReadOptions,
  listStoreDir,
  readStoreFile,
  readStoreFileBinary,
} from "../../lib/files";
import { createBlankSlide, encodePresentationToPptxBase64 } from "../../lib/pptx-codec";
import { serializeXlsxBase64 } from "../../lib/tabular";
import { FilesHeader } from "./FilesHeader";
import { useFileBuffers } from "./useFileBuffers";

type Buffers = ReturnType<typeof useFileBuffers>;

const workbook = (line: string) => ({ sheets: [{ name: "Sheet1", rows: [[line]] }] });
const deck = (line: string) => ({
  widthInches: 10,
  heightInches: 5,
  slides: [{ ...createBlankSlide(), notes: line }],
});

/** A file of each kind that holds one line: how it is stored, shown by its editor, and edited. */
const kinds = {
  txt: {
    store: async (line: string) => line,
    shown: (buffers: Buffers) => buffers.buffer,
    edit: (buffers: Buffers, line: string) => buffers.setBuffer(line),
  },
  xlsx: {
    store: async (line: string) => serializeXlsxBase64(workbook(line)),
    shown: (buffers: Buffers) => buffers.xlsxWorkbook?.sheets[0]?.rows[0]?.[0],
    edit: (buffers: Buffers, line: string) => buffers.setXlsxWorkbook(workbook(line)),
  },
  docx: {
    store: (line: string) => encodeHtmlToDocxBase64(`<p>${line}</p>`),
    shown: (buffers: Buffers) => buffers.docxHtml.replace(/<\/?p>/g, ""),
    edit: (buffers: Buffers, line: string) => buffers.setDocxHtml(`<p>${line}</p>`),
  },
  pptx: {
    store: (line: string) => encodePresentationToPptxBase64(deck(line)),
    shown: (buffers: Buffers) => buffers.pptxDeck?.slides[0]?.notes,
    edit: (buffers: Buffers, line: string) => buffers.setPptxDeck(deck(line)),
  },
};
const officeKinds = ["xlsx", "docx", "pptx"] as const;
const everyKind = ["txt", ...officeKinds] as const;
const diskFull = "No space left on device";
const noAnswer = "studio did not answer in time";
const changedOnDisk = (path: string) =>
  `${path} changed on disk since it was opened, so it was not saved`;
const deletedOnDisk = (path: string) =>
  `${path} was moved or deleted since it was opened, so it was not saved`;

/**
 * Opens the file `a` on a store that holds `a` and `b`, with the hook wired to its queries as
 * pages/Files.tsx wires it. `window` and the container hold the few fields that React reads to run
 * a component that draws nothing, and the storage of the browser.
 */
async function openEditor(
  context: TestContext,
  extension: keyof typeof kinds,
  { versions = true } = {},
) {
  const kind = kinds[extension];
  const cache = new QueryClient();
  const page = {} as {
    buffers: Buffers;
    /** What the page last drew of the open file's query. */
    read: { dataUpdatedAt: number; status: string; fetchStatus: string };
  };
  const gates: { read?: Promise<void>; write?: Promise<void>; reload?: Promise<void> } = {};
  let seconds = 0;
  const server = {
    disk: new Map<string, string>(),
    /** The second in which each file was written last. */
    times: new Map<string, number>(),
    write(path: string, stored: string) {
      server.disk.set(path, stored);
      server.times.set(path, (seconds += 1));
    },
    put: async (name: string, line: string) =>
      server.write(`${name}.${extension}`, await kind.store(line)),
    /** The files it was asked to write, in order. */
    writes: [] as string[],
    /** Whether it tells versions of a file apart. An older one neither answers nor compares them. */
    versions,
    /** The versions that these writes named as the ones they may replace. */
    bases: [] as (string | undefined)[],
    /** The files of which the answer to a write gets lost on the way. */
    silent: undefined as RegExp | undefined,
    /** How many reads it was asked for. */
    reads: 0,
    /** The folders it was asked to list, in order. */
    listed: [] as string[],
    /** The files of which no read succeeds. */
    unreachable: undefined as RegExp | undefined,
    /** How many more writes succeed. */
    room: Infinity,
    /** What another program leaves in a file right after each write. */
    overwriteWith: undefined as string | undefined,
    /**
     * Holds back these answers until the returned function is called. `read` is for the reads that
     * put a file on the page, and not for those of a save. `reload` is what Reload hears of its
     * read, which the page has drawn by then.
     */
    hold(answers: keyof typeof gates) {
      let open = () => {};
      gates[answers] = new Promise<void>((resolve) => (open = resolve));
      return () =>
        step(() => {
          delete gates[answers];
          open();
        });
    },
  };

  // Every answer gets a time of its own, which is how `step` tells whether the page has seen it.
  let now = Date.now();
  const originalNow = Date.now;
  Date.now = () => (now += 1);
  const storage = new Map<string, string>();
  const globals: Record<string, unknown> = {
    IS_REACT_ACT_ENVIRONMENT: true,
    window: {
      HTMLIFrameElement: class {},
      localStorage: {
        getItem: (key: string) => storage.get(key) ?? null,
        setItem: (key: string, value: string) => void storage.set(key, value),
      },
    },
    fetch: async (url: string, init: RequestInit) => {
      const { path, ...sent } = JSON.parse(String(init.body)) as Record<string, string>;
      const refuse = (status: number, error: string) =>
        Response.json({ ok: false, error }, { status });
      const versionOf = (stored?: string) => (server.versions ? `version of ${stored}` : undefined);
      const answer = (stored = server.disk.get(path)) => {
        if (stored === undefined) return refuse(404, `no such file or directory: ${path}`);
        const modified = server.times.get(path);
        return Response.json({
          path,
          content: stored,
          base64: stored,
          size: stored.length,
          modified,
          version: versionOf(stored),
        });
      };
      if (url.includes("/fs/list")) {
        server.listed.push(path);
        const inside = path && `${path}/`;
        const names = [...server.disk.keys()]
          .filter((file) => file.startsWith(inside))
          .map((file) => file.slice(inside.length).split("/")[0]);
        return Response.json({ entries: [...new Set(names)].map((name) => ({ name })) });
      }
      if (url.includes("/fs/write")) {
        server.writes.push(path);
        server.bases.push(sent.base_version);
        await gates.write;
        const [found, saving] = [server.disk.get(path), sent.content ?? sent.base64];
        if (server.versions && sent.base_version) {
          if (found === undefined) return refuse(409, deletedOnDisk(path));
          if (versionOf(found) !== sent.base_version && found !== saving)
            return refuse(409, changedOnDisk(path));
        }
        if (server.room <= 0) return refuse(507, diskFull);
        server.room -= 1;
        server.write(path, server.overwriteWith ?? saving);
        if (server.silent?.test(path)) return refuse(504, noAnswer);
        // An older one reads the file again, and answers what it finds.
        return answer(server.versions ? saving : undefined);
      }
      server.reads += 1;
      // What the file held when it was asked for, however late the answer comes.
      const read = server.unreachable?.test(path) ? refuse(502, "no answer") : answer();
      if (init.signal) await gates.read;
      return read;
    },
  };
  const originals = Object.keys(globals).map(
    (name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const,
  );
  Object.assign(globalThis, globals);

  async function reloadHears<T>(read: Promise<T>) {
    const result = await read;
    await gates.reload;
    return result;
  }
  function Page({ path }: { path: string }) {
    const fileKind = fileKindForPath(path);
    const isBinaryKind = fileKind !== "text";
    const text = useQuery({
      queryKey: fsFileKey(undefined, path),
      queryFn: ({ signal }) => readStoreFile(undefined, path, signal),
      enabled: !isBinaryKind,
      retry: false,
      ...fsReadOptions,
    });
    const binary = useQuery({
      queryKey: fsBinaryKey(undefined, path),
      queryFn: ({ signal }) => readStoreFileBinary(undefined, path, signal),
      enabled: isBinaryKind,
      retry: false,
      ...fsReadOptions,
    });
    // Read while drawing, because a query only draws the page again for the fields it saw used.
    const { dataUpdatedAt, status, fetchStatus, error } = isBinaryKind ? binary : text;
    page.read = { dataUpdatedAt, status, fetchStatus };
    page.buffers = useFileBuffers({
      source: undefined,
      activePath: path,
      fileIdentity: `::${path}`,
      fileKind,
      activeMode: "interactive",
      isTextKind: !isBinaryKind,
      isBinaryKind,
      isSqliteKind: false,
      isEditableMode: true,
      fileQueryData: text.data,
      fileQueryDataUpdatedAt: text.dataUpdatedAt,
      binaryQueryData: binary.data,
      binaryQueryDataUpdatedAt: binary.dataUpdatedAt,
      readError: error,
      refetchText: () => reloadHears(text.refetch()),
      refetchBinary: () => reloadHears(binary.refetch()),
      refetchGit: async () => {},
    });
    return null;
  }
  const root = createRoot({
    nodeType: 1,
    tagName: "DIV",
    addEventListener() {},
    ownerDocument: { nodeType: 9, addEventListener() {} },
  } as unknown as Element);
  let queryKey: readonly unknown[] = [];
  /** Shows a file by its full name, or leaves the page. */
  function show(path: string | null) {
    if (path) {
      queryKey = path.endsWith(".txt") ? fsFileKey(undefined, path) : fsBinaryKey(undefined, path);
    }
    root.render(
      <StrictMode>
        <QueryClientProvider client={cache}>{path && <Page path={path} />}</QueryClientProvider>
      </StrictMode>,
    );
  }
  context.after(async () => {
    await act(async () => root.unmount());
    cache.clear();
    onlineManager.setOnline(true);
    Date.now = originalNow;
    for (const [name, original] of originals) {
      if (original) Object.defineProperty(globalThis, name, original);
      else Reflect.deleteProperty(globalThis, name);
    }
  });

  /** Whether the page still has something to draw, apart from what waits for a held answer. */
  function busy() {
    const { saving, docxDecoding, pptxDecoding } = page.buffers;
    const { dataUpdatedAt, status, fetchStatus } = cache.getQueryState(queryKey)!;
    return (
      docxDecoding ||
      pptxDecoding ||
      (saving && !gates.write) ||
      (cache.isFetching() > 0 && !gates.read) ||
      page.read.dataUpdatedAt !== dataUpdatedAt ||
      page.read.status !== status ||
      page.read.fetchStatus !== fetchStatus
    );
  }
  async function step(action: () => unknown) {
    await act(async () => void action());
    for (let turn = 0; busy(); turn += 1) {
      assert.ok(turn < 1_000, "the page never settled");
      await act(() => new Promise<void>((resolve) => setTimeout(resolve, 0)));
    }
  }

  /** Shows these folders as the file tree beside the page does, and answers what is in them. */
  async function openTree(...dirs: string[]) {
    const folders = dirs.map(
      (dir) =>
        new QueryObserver(cache, {
          queryKey: fsListKey(undefined, dir),
          queryFn: () => listStoreDir(undefined, dir),
        }),
    );
    await step(() => {
      for (const folder of folders) context.after(folder.subscribe(() => {}));
    });
    return () =>
      folders.map((folder) => folder.getCurrentResult().data?.entries.map(({ name }) => name));
  }

  const editor = {
    open: (name: string) => step(() => show(`${name}.${extension}`)),
    edit: (line: string) => step(() => kind.edit(page.buffers, line)),
    undo: () => step(() => page.buffers.handleUndo()),
    redo: () => step(() => page.buffers.handleRedo()),
    save: () => step(() => page.buffers.handleSave()),
    saveAnyway: () => step(() => page.buffers.handleSave({ anyway: true })),
    reload: () => step(() => page.buffers.handleReload()),
    retry: () => step(() => page.buffers.handleRetry()),
    discard: () => step(() => page.buffers.handleDiscard()),
    /** Loads the page anew, to which only the storage of the browser is left. */
    async visitAgain() {
      await act(async () => show(null));
      cache.clear();
      await editor.open("a");
    },
    /** Loses the network for a moment, on which the open file is read again. */
    async reconnect() {
      const { reads } = server;
      await step(() => onlineManager.setOnline(false));
      await step(() => onlineManager.setOnline(true));
      assert.ok(server.reads > reads, "nothing was read");
    },
    shows: () => [kind.shown(page.buffers), page.buffers.dirty ? "unsaved" : "saved"],
    /** The same, and what has become of the file on disk since the edits were begun. */
    stands: () => [...editor.shows(), page.buffers.conflict],
  };
  await server.put("a", "a");
  await server.put("b", "b");
  await editor.open("a");
  assert.deepEqual(editor.shows(), ["a", "saved"]);
  return { editor, server, page, cache, show, step, openTree };
}

for (const extension of everyKind) {
  test(`${extension}: unsaved edits outlive a reconnect, and Reload drops them`, async (context) => {
    const { editor, server, page } = await openEditor(context, extension);
    await editor.edit("a, edited");
    await editor.reconnect();
    assert.deepEqual(editor.shows(), ["a, edited", "unsaved"]);
    assert.equal(page.buffers.canUndo, true);

    await server.put("a", "a, by an agent");
    await editor.reconnect();
    assert.deepEqual(editor.shows(), ["a, edited", "unsaved"]);
    await editor.reload();
    assert.deepEqual(editor.shows(), ["a, by an agent", "saved"]);

    // From here on Reload reads the bytes that the editor was loaded from.
    await editor.edit("a, edited again");
    await editor.reload();
    assert.deepEqual(editor.shows(), ["a, by an agent", "saved"]);
    await editor.edit("a, edited once more");
    for (const pressedOn of ["unsaved edits", "a saved file"]) {
      const answer = server.hold("reload");
      await editor.reload();
      await answer();
      assert.deepEqual(editor.shows(), ["a, by an agent", "saved"], pressedOn);
    }
    await editor.edit("a, edited yet again");
    assert.deepEqual(editor.shows(), ["a, edited yet again", "unsaved"]);
    await editor.reload();

    await server.put("a", "a, by an agent again");
    await editor.reconnect();
    assert.deepEqual(editor.shows(), ["a, by an agent again", "saved"]);
  });

  test(`${extension}: discarding the unsaved edits shows what was read last`, async (context) => {
    const { editor, server, page, show, step } = await openEditor(context, extension);
    await editor.edit("a, edited");
    await editor.discard();
    assert.deepEqual(editor.shows(), ["a", "saved"]);

    await editor.edit("a, edited again");
    await server.put("a", "a, by an agent");
    await editor.reconnect();
    await editor.discard();
    assert.deepEqual(editor.shows(), ["a, by an agent", "saved"]);

    // The page goes on to the next file at once, and that one may never load.
    await editor.edit("a, edited once more");
    await step(() => {
      page.buffers.handleDiscard();
      show(`missing.${extension}`);
    });
    await editor.open("a");
    assert.deepEqual(editor.shows(), ["a, by an agent", "saved"]);
  });

  test(`${extension}: an edit made during a save stays, with the undo history`, async (context) => {
    const { editor, server, page } = await openEditor(context, extension);
    await editor.edit("first");
    const answer = server.hold("write");
    await editor.save();
    await editor.edit("second");
    await answer();
    assert.deepEqual(editor.shows(), ["second", "unsaved"]);

    await editor.save();
    assert.deepEqual(editor.shows(), ["second", "saved"]);
    assert.equal(page.buffers.canUndo, true);
    await editor.reload();
    assert.deepEqual(editor.shows(), ["second", "saved"]);
  });

  test(`${extension}: Save writes nothing until the file switched to has loaded`, async (context) => {
    const { editor, server, page } = await openEditor(context, extension);
    await editor.edit("a, edited");
    const answer = server.hold("read");
    await editor.open("b");
    await editor.save();
    assert.deepEqual(server.writes, []);
    assert.equal(page.buffers.dirty, false);
    await answer();
    assert.deepEqual(editor.shows(), ["b", "saved"]);

    await editor.edit("b, edited");
    await editor.open("missing");
    await editor.save();
    assert.deepEqual(server.writes, []);
  });

  test(`${extension}: a save that answers after a switch leaves the open file alone`, async (context) => {
    const { editor, server } = await openEditor(context, extension);
    await editor.edit("a, edited");
    const answer = server.hold("write");
    await editor.save();
    await editor.open("b");
    assert.deepEqual(editor.shows(), ["b", "saved"]);
    await answer();
    assert.deepEqual(editor.shows(), ["b", "saved"]);

    await editor.edit("b, edited");
    assert.deepEqual(editor.shows(), ["b, edited", "unsaved"]);
    await editor.save();
    await editor.open("a");
    assert.deepEqual(editor.shows(), ["a, edited", "saved"]);
    await editor.open("b");
    assert.deepEqual(editor.shows(), ["b, edited", "saved"]);
  });

  test(`${extension}: a save that answers once its file is open again shows what it wrote`, async (context) => {
    const { editor, server } = await openEditor(context, extension);
    await editor.edit("a, edited");
    const answer = server.hold("write");
    await editor.save();
    await editor.open("b");
    await editor.open("a");
    assert.deepEqual(editor.shows(), ["a", "saved"]);
    await answer();
    assert.deepEqual(editor.shows(), ["a, edited", "saved"]);
  });

  test(`${extension}: a read that a save overtakes does not bring the old version back`, async (context) => {
    const { editor, server } = await openEditor(context, extension);
    await editor.edit("a, edited");
    const answer = server.hold("read");
    await editor.reconnect();
    await editor.save();
    await answer();
    assert.deepEqual(editor.shows(), ["a, edited", "saved"]);
  });

  test(`${extension}: a Reload that a switch overtakes leaves both files alone`, async (context) => {
    const { editor, server } = await openEditor(context, extension);
    await editor.open("b");
    await editor.open("a");
    const answer = server.hold("read");
    await editor.reload();
    await editor.open("b");
    await editor.edit("b, edited");
    assert.deepEqual(editor.shows(), ["b, edited", "unsaved"]);
    await editor.open("a");
    assert.deepEqual(editor.shows(), ["a", "saved"]);
    await answer();
  });

  test(`${extension}: Reload costs no edits when it fails or a save overtakes it`, async (context) => {
    const { editor, server } = await openEditor(context, extension);
    await editor.edit("first");
    server.unreachable = /./;
    await editor.reload();
    assert.deepEqual(editor.shows(), ["first", "unsaved"]);
    server.unreachable = undefined;
    await editor.reconnect();
    assert.deepEqual(editor.shows(), ["first", "unsaved"]);

    const readAnswer = server.hold("read");
    await editor.reload();
    const writeAnswer = server.hold("write");
    await editor.save();
    await editor.edit("second");
    await writeAnswer();
    await readAnswer();
    assert.deepEqual(editor.shows(), ["second", "unsaved"]);
  });

  test(`${extension}: a Save, even one that fails, calls off a Reload that still waits`, async (context) => {
    const { editor, server, page } = await openEditor(context, extension);
    await editor.edit("a, edited");
    const readAnswer = server.hold("read");
    await editor.reload();
    const writeAnswer = server.hold("write");
    await editor.save();
    await readAnswer();
    assert.deepEqual(editor.shows(), ["a, edited", "unsaved"]);
    await writeAnswer();
    assert.deepEqual(editor.shows(), ["a, edited", "saved"]);
    assert.equal(page.buffers.canUndo, true);

    await editor.edit("a, edited again");
    const lateAnswer = server.hold("read");
    await editor.reload();
    server.room = 0;
    await editor.save();
    await lateAnswer();
    assert.deepEqual(editor.shows(), ["a, edited again", "unsaved"]);
  });

  test(`${extension}: Reload keeps what is typed before its read answers`, async (context) => {
    const { editor, server, page } = await openEditor(context, extension);
    await editor.edit("first");
    const answer = server.hold("read");
    await editor.reload();
    await editor.edit("second");
    await answer();
    assert.deepEqual(editor.shows(), ["second", "unsaved"]);
    assert.equal(page.buffers.canUndo, true);
    await editor.reload();
    assert.deepEqual(editor.shows(), ["a", "saved"]);
  });

  test(`${extension}: Reload of a file that has not loaded leaves the previous one alone`, async (context) => {
    const { editor, server, page } = await openEditor(context, extension);
    await editor.edit("a, edited");
    await editor.open("missing");
    assert.equal(page.read.status, "error");
    const answer = server.hold("read");
    await editor.reload();
    await editor.open("a");
    assert.deepEqual(editor.shows(), ["a, edited", "unsaved"]);
    await answer();

    const lateAnswer = server.hold("read");
    await editor.open("b");
    assert.equal(page.read.status, "pending");
    await editor.reload();
    await editor.open("c");
    await editor.open("a");
    assert.deepEqual(editor.shows(), ["a, edited", "unsaved"]);

    // Leaving a file ends its own Reload, too.
    await editor.reload();
    await editor.open("b");
    await editor.open("a");
    await lateAnswer();
    assert.deepEqual(editor.shows(), ["a, edited", "unsaved"]);

    await editor.save();
    const copies = extension === "txt" ? [] : [`a.original.${extension}`];
    assert.deepEqual(server.writes, [...copies, `a.${extension}`]);
    await editor.reconnect();
    assert.deepEqual(editor.shows(), ["a, edited", "saved"]);
  });

  test(`${extension}: after a failed read, Retry keeps unsaved edits and Reload drops them`, async (context) => {
    const { editor, server, page } = await openEditor(context, extension);
    const failToRead = async () => {
      server.unreachable = /./;
      await editor.reconnect();
      assert.equal(page.read.status, "error");
      server.unreachable = undefined;
    };
    await editor.edit("a, edited");
    await server.put("a", "a, by an agent");
    await failToRead();
    await editor.retry();
    assert.equal(page.read.status, "success");
    assert.deepEqual(editor.shows(), ["a, edited", "unsaved"]);
    assert.equal(page.buffers.canUndo, true);

    await failToRead();
    await editor.reload();
    assert.deepEqual(editor.shows(), ["a, by an agent", "saved"]);

    await server.put("a", "a, by an agent again");
    await failToRead();
    await editor.retry();
    assert.deepEqual(editor.shows(), ["a, by an agent again", "saved"]);
  });

  test(`${extension}: Undo and Redo do nothing until the file switched to has loaded`, async (context) => {
    const { editor, server, page } = await openEditor(context, extension);
    const canDo = () => [page.buffers.canUndo, page.buffers.canRedo];
    await editor.edit("first");
    await editor.undo();
    await editor.redo();
    await editor.edit("second");
    await editor.undo();
    assert.deepEqual([...editor.shows(), ...canDo()], ["first", "unsaved", true, true]);

    for (const press of [editor.undo, editor.redo]) {
      await editor.open("missing");
      assert.deepEqual(canDo(), [false, false]);
      await press();
      await editor.open("a");
      assert.deepEqual([...editor.shows(), ...canDo()], ["first", "unsaved", true, true]);
    }

    const answer = server.hold("read");
    await editor.open("b");
    assert.deepEqual(canDo(), [false, false]);
    await editor.undo();
    await answer();
    assert.deepEqual([...editor.shows(), ...canDo()], ["b", "saved", false, false]);
  });

  test(`${extension}: a newer version that unsaved edits kept out is loaded once they are undone`, async (context) => {
    const { editor, server } = await openEditor(context, extension);
    await editor.edit("a, edited");
    await server.put("a", "a, by an agent");
    await editor.reconnect();
    assert.deepEqual(editor.shows(), ["a, edited", "unsaved"]);
    await editor.undo();
    assert.deepEqual(editor.shows(), ["a, by an agent", "saved"]);

    // While a save runs, the version it started from is no longer the saved one.
    await editor.edit("a, edited again");
    await server.put("a", "a, by an agent again");
    await editor.reconnect();
    const answer = server.hold("write");
    await editor.saveAnyway();
    await editor.undo();
    await answer();
    assert.deepEqual(editor.shows(), ["a, by an agent", "unsaved"]);
  });

  test(`${extension}: a failed save is reported for its own file`, async (context) => {
    const { editor, server, page } = await openEditor(context, extension);
    const error = () => page.buffers.saveError;
    const refusal =
      extension === "txt"
        ? diskFull
        : `Could not keep the previous version, so nothing was saved: ${diskFull}`;
    server.room = 0;
    await editor.edit("a, edited");
    await editor.save();
    assert.equal(error(), refusal);
    await editor.reconnect();
    assert.deepEqual([...editor.shows(), error()], ["a, edited", "unsaved", refusal]);
    await editor.open("b");
    assert.deepEqual([...editor.shows(), error()], ["b", "saved", null]);
    await editor.open("a");
    assert.deepEqual([...editor.shows(), error()], ["a", "saved", null]);

    // With another file open by then, it names the file. That one loading does not clear it.
    await editor.open("b");
    const lost = `Could not save b.${extension}: ${refusal}`;
    await server.put("c", "c");
    await editor.edit("b, edited");
    const writeAnswer = server.hold("write");
    await editor.save();
    const readAnswer = server.hold("read");
    await editor.open("c");
    await writeAnswer();
    assert.equal(error(), lost);
    await readAnswer();
    assert.deepEqual([...editor.shows(), error()], ["c", "saved", lost]);
    await editor.open("b");
    assert.deepEqual([...editor.shows(), error()], ["b", "saved", lost]);
    await editor.reload();
    assert.equal(error(), null);
  });

  const file = `a.${extension}`;

  test(`${extension}: a save replaces nothing that was written since, unless somebody says so`, async (context) => {
    const { editor, server, page } = await openEditor(context, extension);
    await editor.edit("a, edited");
    await server.put("a", "a, by an agent");
    const byAgent = server.disk.get(file);
    await editor.save();
    assert.equal(server.disk.get(file), byAgent);
    assert.deepEqual(editor.stands(), ["a, edited", "unsaved", "changed"]);
    assert.deepEqual([page.buffers.saveError, page.buffers.canUndo], [null, true]);
    // The page finds out by itself before it keeps a copy of an office file, and makes none.
    assert.deepEqual(server.writes, extension === "txt" ? [file] : []);
    server.writes = [];
    await editor.save();
    assert.deepEqual(server.writes, []);

    await server.put("a", "a, by an agent again");
    const byAgentAgain = server.disk.get(file);
    await editor.saveAnyway();
    assert.equal(server.disk.get(file), byAgentAgain, "nobody has been told of this one");
    assert.deepEqual(editor.stands(), ["a, edited", "unsaved", "changed"]);
    await editor.saveAnyway();
    assert.deepEqual(editor.stands(), ["a, edited", "saved", null]);
    if (extension !== "txt") assert.equal(server.disk.get(page.buffers.keptAs!), byAgentAgain);

    await editor.edit("a, edited again");
    await editor.save();
    assert.deepEqual(editor.stands(), ["a, edited again", "saved", null]);
    await editor.visitAgain();
    assert.deepEqual(editor.stands(), ["a, edited again", "saved", null]);

    await editor.edit("a, edited in vain");
    await server.put("a", "a, by an agent at last");
    await editor.save();
    await editor.undo();
    assert.deepEqual(editor.stands(), ["a, by an agent at last", "saved", null]);
    assert.equal(page.buffers.saveError, null);
  });

  test(`${extension}: a change on disk shows once it is read, before anybody saves`, async (context) => {
    const { editor, server } = await openEditor(context, extension);
    await editor.edit("a, edited");
    await editor.reconnect();
    assert.deepEqual(editor.stands(), ["a, edited", "unsaved", null]);
    await server.put("a", "a, by an agent");
    await editor.reconnect();
    assert.deepEqual(editor.stands(), ["a, edited", "unsaved", "changed"]);
    assert.deepEqual(server.writes, []);

    await editor.discard();
    assert.deepEqual(editor.stands(), ["a, by an agent", "saved", null]);
    await editor.edit("a, by both");
    await editor.save();
    assert.deepEqual(editor.stands(), ["a, by both", "saved", null]);
  });

  test(`${extension}: a deleted file only comes back if somebody says so`, async (context) => {
    const { editor, server } = await openEditor(context, extension);
    const opened = server.disk.get(file);
    await editor.edit("a, edited");
    server.disk.delete(file);
    await editor.save();
    assert.equal(server.disk.has(file), false);
    assert.deepEqual(editor.stands(), ["a, edited", "unsaved", "gone"]);

    // No version stands for a file that is not there, for a machine to compare.
    await server.put("a", "a, by an agent");
    const byAgent = server.disk.get(file);
    await editor.saveAnyway();
    assert.equal(server.disk.get(file), byAgent);
    assert.deepEqual(editor.stands(), ["a, edited", "unsaved", "changed"]);

    server.disk.delete(file);
    await editor.reconnect();
    assert.deepEqual(editor.stands(), ["a, edited", "unsaved", "gone"]);
    server.writes = [];
    await editor.saveAnyway();
    assert.deepEqual(editor.stands(), ["a, edited", "saved", null]);
    const copy = `a.original.${extension}`;
    assert.deepEqual(server.writes, extension === "txt" ? [file] : [copy, file]);
    if (extension !== "txt") assert.equal(server.disk.get(copy), opened);
  });

  test(`${extension}: a file that a save brings back is in the file tree again, with its folder`, async (context) => {
    const { editor, server, cache, step, openTree } = await openEditor(context, extension);
    await server.put("plans/a", "a");
    await editor.open("plans/a");
    const tree = await openTree("", "plans");
    const before = tree();
    await editor.edit("a, edited");
    server.disk.delete(`plans/${file}`);
    await editor.save();
    await step(() => cache.invalidateQueries({ queryKey: ["files", "list"] }));
    assert.deepEqual(tree(), [[file, `b.${extension}`], []]);

    await editor.saveAnyway();
    const copies = extension === "txt" ? [] : [`a.original.${extension}`];
    assert.deepEqual(tree(), [before[0], [...copies, file].sort()]);
  });

  test(`${extension}: a file that changes while its save is on the way is not replaced either`, async (context) => {
    const { editor, server, page } = await openEditor(context, extension);
    const error = () => page.buffers.saveError;
    await editor.edit("first");
    const answer = server.hold("write");
    await editor.save();
    await editor.edit("second");
    await server.put("a", "a, by an agent");
    const byAgent = server.disk.get(file);
    server.unreachable = /./;
    await answer();
    assert.equal(server.disk.get(file), byAgent);
    // What would be replaced is not known, so nothing offers to do that.
    assert.deepEqual(editor.stands(), ["second", "unsaved", null]);
    assert.equal(error(), changedOnDisk(file));

    server.unreachable = undefined;
    await editor.retry();
    assert.deepEqual(editor.stands(), ["second", "unsaved", "changed"]);
    assert.equal(error(), null);
    server.room = 0;
    await editor.saveAnyway();
    assert.deepEqual(editor.stands(), ["second", "unsaved", "changed"]);
    assert.ok(error()?.endsWith(diskFull), "why it was not saved this time");
    server.room = Infinity;
    await editor.saveAnyway();
    assert.deepEqual(editor.stands(), ["second", "saved", null]);
  });

  test(`${extension}: a save whose answer got lost does not count as somebody else's`, async (context) => {
    const { editor, server, page } = await openEditor(context, extension);
    await editor.edit("first");
    await editor.save();
    for (const reconnects of [false, true]) {
      server.silent = new RegExp(`^${file}$`);
      await editor.edit(`second, reconnects: ${reconnects}`);
      await editor.save();
      assert.equal(page.buffers.saveError, noAnswer);
      server.silent = undefined;
      if (reconnects) await editor.reconnect();
      await editor.edit(`third, reconnects: ${reconnects}`);
      assert.deepEqual(editor.stands(), [`third, reconnects: ${reconnects}`, "unsaved", null]);
      server.writes = [];
      await editor.save();
      assert.deepEqual(editor.stands(), [`third, reconnects: ${reconnects}`, "saved", null]);
      assert.deepEqual(server.writes, [file], "it is no version that has to be kept");
    }

    server.silent = new RegExp(`^${file}$`);
    await editor.edit("fourth");
    await editor.save();
    await server.put("a", "a, by an agent");
    const byAgent = server.disk.get(file);
    await editor.save();
    assert.equal(server.disk.get(file), byAgent);
    assert.deepEqual(editor.stands(), ["fourth", "unsaved", "changed"]);
  });

  test(`${extension}: a save that is refused once another file is open names its own`, async (context) => {
    const { editor, server, page } = await openEditor(context, extension);
    await editor.edit("a, edited");
    const answer = server.hold("write");
    await editor.save();
    await editor.open("b");
    await server.put("a", "a, by an agent");
    await answer();
    assert.deepEqual(editor.stands(), ["b", "saved", null]);
    assert.equal(page.buffers.saveError, `Could not save ${file}: ${changedOnDisk(file)}`);
    await editor.open("a");
    assert.deepEqual(editor.stands(), ["a, by an agent", "saved", null]);
  });

  test(`${extension}: a machine that knows no versions replaces what is there, as it always did`, async (context) => {
    const { editor, server, page } = await openEditor(context, extension, { versions: false });
    await editor.edit("a, edited");
    await server.put("a", "a, by an agent");
    const byAgent = server.disk.get(file);
    await editor.reconnect();
    assert.deepEqual(editor.stands(), ["a, edited", "unsaved", null]);
    await editor.save();
    assert.deepEqual(editor.stands(), ["a, edited", "saved", null]);
    if (extension !== "txt") assert.equal(server.disk.get(page.buffers.keptAs!), byAgent);

    await editor.edit("a, edited again");
    server.disk.delete(file);
    await editor.reconnect();
    assert.deepEqual(editor.stands(), ["a, edited again", "unsaved", null]);
    await editor.save();
    assert.deepEqual(editor.stands(), ["a, edited again", "saved", null]);

    await editor.edit("a, edited in vain");
    server.room = 0;
    await editor.save();
    server.room = Infinity;
    const { reads } = server;
    await editor.save();
    assert.deepEqual(editor.stands(), ["a, edited in vain", "saved", null]);
    if (extension === "txt") assert.equal(server.reads, reads, "there is nothing to compare");
    assert.deepEqual(new Set(server.bases), new Set([undefined]));
  });
}

for (const extension of officeKinds) {
  const file = `a.${extension}`;
  const copy = `a.original.${extension}`;
  const secondCopy = `a.original-2.${extension}`;

  test(`${extension}: the first save keeps the previous version, and later ones leave it alone`, async (context) => {
    const { editor, server, page } = await openEditor(context, extension);
    const original = server.disk.get(file);
    await editor.edit("first");
    await editor.save();
    assert.deepEqual(server.writes, [copy, file]);
    assert.equal(server.disk.get(copy), original);
    assert.equal(page.buffers.keptAs, copy);

    await editor.edit("second");
    await editor.save();
    assert.equal(page.buffers.keptAs, null);
    await editor.visitAgain();
    await editor.edit("third");
    await editor.save();
    await editor.open("b");
    await editor.edit("b, edited");
    await editor.save();
    await editor.open("a");
    await editor.edit("fourth");
    await editor.save();
    const [b, bCopy] = [`b.${extension}`, `b.original.${extension}`];
    assert.deepEqual(server.writes, [copy, file, file, file, bCopy, b, file]);
    assert.equal(server.disk.get(copy), original);
  });

  test(`${extension}: the copy is in the folder of its file, which is read again for it`, async (context) => {
    const { editor, server, openTree } = await openEditor(context, extension);
    await server.put("plans.v2/a", "a");
    await editor.open("plans.v2/a");
    const tree = await openTree("", "plans.v2");
    server.listed = [];
    await editor.edit("a, edited");
    await editor.save();
    assert.deepEqual(server.writes, [`plans.v2/${copy}`, `plans.v2/${file}`]);
    assert.deepEqual(tree()[1], [copy, file].sort());
    await editor.edit("a, edited again");
    await editor.save();
    assert.deepEqual(server.listed, ["plans.v2"], "nothing else has a new file");
  });

  for (const versions of [true, false]) {
    const machine = versions ? "" : ", on a machine that knows no versions";

    test(`${extension}: what another program wrote since is kept as well${machine}`, async (context) => {
      const { editor, server, page } = await openEditor(context, extension, { versions });
      const original = server.disk.get(file);
      await editor.edit("first");
      await editor.save();

      // The page only reads a file again when somebody asks for it, or after a reconnect.
      await server.put("a", "a, by an agent");
      const byAgent = server.disk.get(file);
      await editor.edit("second");
      await editor.save();
      if (versions) await editor.saveAnyway();
      assert.equal(page.buffers.keptAs, secondCopy);

      await server.put("a", "a, by an agent again");
      const byAgentAgain = server.disk.get(file);
      await editor.reload();
      await editor.edit("third");
      await editor.save();
      const thirdCopy = `a.original-3.${extension}`;
      assert.deepEqual(server.writes, [copy, file, secondCopy, file, thirdCopy, file]);
      const copies = [copy, secondCopy, thirdCopy].map((name) => server.disk.get(name));
      assert.deepEqual(copies, [original, byAgent, byAgentAgain]);
    });

    test(`${extension}: what another window of the browser has saved since is kept as well${machine}`, async (context) => {
      const { editor, server, page } = await openEditor(context, extension, { versions });
      const original = server.disk.get(file)!;
      await editor.edit("in the other window");
      await editor.save();
      const saved = server.disk.get(file)!;
      // From here on this is a window that was opened before that save. They share the storage.
      server.disk.set(file, original);
      await editor.visitAgain();
      server.disk.set(file, saved);

      await editor.edit("in this window");
      await editor.save();
      if (versions) await editor.saveAnyway();
      assert.equal(page.buffers.keptAs, secondCopy);
      assert.equal(server.disk.get(secondCopy), saved);
      assert.equal(server.disk.get(copy), original);
    });

    test(`${extension}: an earlier save that lands once its file is open again is kept as well${machine}`, async (context) => {
      const { editor, server, page } = await openEditor(context, extension, { versions });
      await editor.edit("first");
      const answer = server.hold("write");
      await editor.save();
      await editor.open("b");
      await editor.open("a");
      await editor.edit("second");
      await answer();
      const first = server.disk.get(file);
      await (versions ? editor.saveAnyway() : editor.save());
      assert.deepEqual(editor.stands(), ["second", "saved", null]);
      assert.equal(page.buffers.keptAs, secondCopy);
      assert.equal(server.disk.get(secondCopy), first);
    });

    test(`${extension}: a file that is gone or empty by the time of its save is kept as it was opened${machine}`, async (context) => {
      const { editor, server } = await openEditor(context, extension, { versions });
      const opened = new Map(server.disk);
      await editor.edit("a, edited");
      server.disk.delete(file);
      await editor.save();
      if (versions) await editor.saveAnyway();
      const [b, bCopy] = [`b.${extension}`, `b.original.${extension}`];
      await editor.open("b");
      await editor.edit("b, edited");
      server.write(b, "");
      await editor.save();
      if (versions) await editor.saveAnyway();
      assert.deepEqual(server.writes, [copy, file, bCopy, b]);
      assert.equal(server.disk.get(copy), opened.get(file));
      assert.equal(server.disk.get(bCopy), opened.get(b));
    });
  }

  test(`${extension}: a version that has a copy already gets no second one`, async (context) => {
    const { editor, server, page } = await openEditor(context, extension);
    const original = server.disk.get(file)!;
    await editor.edit("first");
    await editor.save();
    server.write(file, original);
    await editor.reload();
    await editor.edit("second");
    await editor.save();
    assert.deepEqual(server.writes, [copy, file, file]);
    assert.equal(page.buffers.keptAs, copy);
  });

  test(`${extension}: a save that cannot keep the previous version writes nothing`, async (context) => {
    const { editor, server, page, openTree } = await openEditor(context, extension);
    const tree = await openTree("");
    const original = server.disk.get(file);
    const refused = async (writes: string[], reason: string, press = editor.save) => {
      server.writes = [];
      await press();
      assert.deepEqual(server.writes, writes);
      assert.ok(page.buffers.saveError?.endsWith(reason), page.buffers.saveError ?? "no error");
      assert.equal(page.buffers.keptAs, null);
      assert.equal(page.buffers.dirty, true);
    };
    await editor.edit("first");
    server.unreachable = /./;
    await refused([], ": no answer");
    server.unreachable = undefined;
    server.room = 0;
    await refused([copy], `: ${diskFull}`);
    // The copy takes the last of the room.
    server.room = 1;
    await refused([copy, file], diskFull);
    assert.equal(server.disk.get(file), original);
    assert.deepEqual(tree(), [[copy, file, `b.${extension}`].sort()]);

    server.room = Infinity;
    server.writes = [];
    await editor.save();
    assert.deepEqual(server.writes, [file]);
    assert.equal(page.buffers.saveError, null);
    assert.equal(page.buffers.keptAs, copy);

    // Whether a copy that cannot be read may be written over is not known.
    await server.put("a", "a, by an agent");
    const byAgent = server.disk.get(file);
    await editor.edit("second");
    await editor.save();
    server.unreachable = /original/;
    await refused([], ": no answer", editor.saveAnyway);
    assert.equal(server.disk.get(file), byAgent);
    assert.equal(server.disk.get(copy), original);
  });

  test(`${extension}: an empty file has nothing to keep`, async (context) => {
    const { editor, server, page } = await openEditor(context, extension);
    server.write(`b.${extension}`, "");
    await editor.open("b");
    await editor.edit("b, edited");
    await editor.save();
    assert.deepEqual(server.writes, [`b.${extension}`]);
    assert.equal(page.buffers.keptAs, null);
  });

  test(`${extension}: a later visit knows the last save of a file by its size and time`, async (context) => {
    const { editor, server } = await openEditor(context, extension);
    let visits = 0;
    /** The copies that are made by a save in a visit of its own. */
    const copiesOf = async (name: string) => {
      await editor.visitAgain();
      await editor.open(name);
      await editor.edit(`${name}, edited in visit ${(visits += 1)}`);
      server.writes = [];
      await editor.save();
      return server.writes.slice(0, -1);
    };
    assert.deepEqual(await copiesOf("a"), [copy]);
    assert.deepEqual(await copiesOf("a"), []);

    // Written again by another program, with what it held before.
    server.write(file, server.disk.get(file)!);
    assert.deepEqual(await copiesOf("a"), [secondCopy]);

    // Changed by another program in the second of the save.
    server.disk.set(file, await kinds[extension].store("a, by an agent that has more to say"));
    assert.deepEqual(await copiesOf("a"), [`a.original-3.${extension}`]);

    const other = `b.${extension}`;
    server.disk.set(other, server.disk.get(file)!);
    server.times.set(other, server.times.get(file)!);
    assert.deepEqual(await copiesOf("b"), [`b.original.${extension}`]);

    // On a machine that does not say when a file was written.
    server.times.get = () => undefined;
    assert.deepEqual(await copiesOf("b"), [`b.original-2.${extension}`]);
    assert.deepEqual(await copiesOf("b"), [`b.original-3.${extension}`]);
  });

  test(`${extension}: without storage, a visit still knows its own last save`, async (context) => {
    const { editor, server } = await openEditor(context, extension);
    Reflect.deleteProperty(window, "localStorage");
    for (const line of ["first", "second", "third"]) {
      await editor.edit(line);
      await editor.save();
    }
    assert.deepEqual(server.writes, [copy, file, file, file]);
    await editor.visitAgain();
    await editor.edit("fourth");
    await editor.save();
    assert.deepEqual(server.writes.slice(4), [secondCopy, file]);
  });

  test(`${extension}: where the previous version is, is said with its own file until dismissed`, async (context) => {
    const { editor, server, page, step } = await openEditor(context, extension);
    await editor.edit("a, edited");
    const answer = server.hold("write");
    await editor.save();
    await editor.open("b");
    await answer();
    assert.equal(page.buffers.keptAs, null);
    await editor.open("a");
    assert.equal(page.buffers.keptAs, copy);
    await step(() => page.buffers.dismissKept());
    assert.equal(page.buffers.keptAs, null);
  });
}

for (const extension of ["docx", "pptx"] as const) {
  test(`${extension}: neither decoding nor its error follows to the next file`, async (context) => {
    const { editor, server, page, show, step } = await openEditor(context, extension);
    const decoding = () => page.buffers.docxDecoding || page.buffers.pptxDecoding;
    const decodeError = () => page.buffers.docxDecodeError ?? page.buffers.pptxDecodeError;
    await step(() => show("missing.txt"));
    await step(() => {
      // Still in the cache, so it is being decoded as soon as it is open.
      flushSync(() => show(`a.${extension}`));
      flushSync(() => show("missing.txt"));
      assert.equal(decoding(), true);
    });
    assert.equal(decoding(), false);

    server.disk.set(`b.${extension}`, btoa("not an office file"));
    await editor.open("b");
    assert.ok(decodeError());
    await step(() => show("missing.txt"));
    assert.equal(decodeError(), null);

    // Mounted with the file already in the cache, StrictMode cancels the first of two decodes.
    await act(async () => show(null));
    await editor.open("a");
    assert.deepEqual(editor.shows(), ["a", "saved"]);
  });
}

test("xlsx: a workbook that cannot be read shows nothing of the previous one", async (context) => {
  const { editor, server, page } = await openEditor(context, "xlsx");
  await editor.edit("a, edited");
  server.disk.set("b.xlsx", btoa("PK\x03\x04, and then nothing a workbook has"));
  await editor.open("b");
  assert.ok(page.buffers.saveError);
  assert.deepEqual(editor.shows(), [undefined, "saved"]);

  // The page draws an empty sheet for it, which can be typed in.
  await editor.edit("typed");
  await editor.save();
  assert.deepEqual(server.writes, []);
  await editor.open("a");
  assert.deepEqual(editor.shows(), ["a", "saved"]);

  await server.put("b", "b");
  await editor.open("b");
  assert.equal(page.buffers.saveError, null);
  assert.deepEqual(editor.shows(), ["b", "saved"]);
});

test("txt: what another program writes right after a save is shown at once, or stops the next one", async (context) => {
  for (const versions of [false, true]) {
    const { editor, server } = await openEditor(context, "txt", { versions });
    server.overwriteWith = "theirs";
    await editor.edit("mine");
    await editor.save();
    assert.deepEqual(editor.stands(), [versions ? "mine" : "theirs", "saved", null]);
    if (!versions) continue;
    await editor.edit("mine, edited again");
    await editor.save();
    assert.equal(server.disk.get("a.txt"), "theirs");
    assert.deepEqual(editor.stands(), ["mine, edited again", "unsaved", "changed"]);
  }
});

test("the header says what a save drops of each kind, and where the previous version is", () => {
  const header = (activePath: string, keptAs: string | null) => {
    const fileKind = fileKindForPath(activePath);
    const nothing = () => {};
    const props: ComponentProps<typeof FilesHeader> = {
      activePath,
      isDirectory: false,
      isBinaryKind: fileKind !== "text",
      isSqliteKind: false,
      fileKind,
      activeMode: "interactive",
      returnFromDiffMode: "interactive",
      canShowDiff: false,
      supportsDiff: false,
      dirty: false,
      hasGitChanges: false,
      loadedSize: 1,
      isEditableMode: true,
      canUndo: false,
      canRedo: false,
      isFetching: false,
      saving: false,
      conflict: null,
      readError: null,
      saveError: null,
      keptAs,
      onModeChange: nothing,
      onUndo: nothing,
      onRedo: nothing,
      onReload: nothing,
      onRetry: nothing,
      onSave: nothing,
      onSaveAnyway: nothing,
      onLoadFromDisk: nothing,
      onDismissKept: nothing,
    };
    const html = renderToStaticMarkup(
      <MemoryRouter>
        <FilesHeader {...props} />
      </MemoryRouter>,
    );
    return { html, text: html.replace(/<[^>]*>/g, "") };
  };
  const dropped = {
    xlsx: "formulas, number formats, merged cells, styles, charts",
    docx: "headers, footers, comments, page setup",
    pptx: "charts, diagrams, layouts, animations",
  };
  for (const extension of officeKinds) {
    const copy = `plans/a.original.${extension}`;
    const { html, text } = header(`plans/a.${extension}`, copy);
    assert.ok(text.includes(`such as ${dropped[extension]}`), text);
    assert.ok(text.includes(`Previous version kept as a.original.${extension}`), text);
    assert.ok(html.includes(`href="${filesHref(copy)}"`), html);
  }
  assert.doesNotMatch(header("a.xlsx", null).text, /Previous version/);
  assert.doesNotMatch(header("a.txt", null).text, /a save drops/);
});

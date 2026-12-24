/// <reference types="node" />
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";

import { onlineManager, QueryClient, QueryClientProvider, useQuery } from "@tanstack/react-query";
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

/**
 * Opens the file `a` on a store that holds `a` and `b`, with the hook wired to its queries as
 * pages/Files.tsx wires it. `window` and the container hold the few fields that React reads to run
 * a component that draws nothing, and the storage of the browser.
 */
async function openEditor(context: TestContext, extension: keyof typeof kinds) {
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
    /** How many reads it was asked for. */
    reads: 0,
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
      const answer = () => {
        const stored = server.disk.get(path);
        if (stored === undefined) return refuse(404, `no such file or directory: ${path}`);
        const modified = server.times.get(path);
        return Response.json({
          path,
          content: stored,
          base64: stored,
          size: stored.length,
          modified,
        });
      };
      if (url.includes("/fs/write")) {
        server.writes.push(path);
        await gates.write;
        if (server.room <= 0) return refuse(507, diskFull);
        server.room -= 1;
        server.write(path, server.overwriteWith ?? sent.content ?? sent.base64);
        return answer();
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
    const { dataUpdatedAt, status, fetchStatus } = isBinaryKind ? binary : text;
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

  const editor = {
    open: (name: string) => step(() => show(`${name}.${extension}`)),
    edit: (line: string) => step(() => kind.edit(page.buffers, line)),
    undo: () => step(() => page.buffers.handleUndo()),
    redo: () => step(() => page.buffers.handleRedo()),
    save: () => step(() => page.buffers.handleSave()),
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
  };
  await server.put("a", "a");
  await server.put("b", "b");
  await editor.open("a");
  assert.deepEqual(editor.shows(), ["a", "saved"]);
  return { editor, server, page, cache, show, step };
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
    await editor.save();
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
    const { editor, server, cache } = await openEditor(context, extension);
    const outdated = (dir: string) => cache.getQueryState(fsListKey(undefined, dir))?.isInvalidated;
    for (const dir of ["", "plans.v2"]) cache.setQueryData(fsListKey(undefined, dir), {});
    await server.put("plans.v2/a", "a");
    await editor.open("plans.v2/a");
    await editor.edit("a, edited");
    await editor.save();
    assert.deepEqual(server.writes, [`plans.v2/${copy}`, `plans.v2/${file}`]);
    assert.equal(outdated("plans.v2"), true);
    assert.equal(outdated(""), false);
  });

  test(`${extension}: what another program wrote since is kept as well`, async (context) => {
    const { editor, server, page } = await openEditor(context, extension);
    const original = server.disk.get(file);
    await editor.edit("first");
    await editor.save();

    // The page only reads a file again when somebody asks for it, or after a reconnect.
    await server.put("a", "a, by an agent");
    const byAgent = server.disk.get(file);
    await editor.edit("second");
    await editor.save();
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
    const { editor, server, page } = await openEditor(context, extension);
    const original = server.disk.get(file);
    const refused = async (writes: string[], reason: string) => {
      server.writes = [];
      await editor.save();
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
    server.unreachable = /original/;
    await refused([], ": no answer");
    assert.equal(server.disk.get(file), byAgent);
    assert.equal(server.disk.get(copy), original);
  });

  test(`${extension}: a file that is gone or empty by the time of its save is kept as it was opened`, async (context) => {
    const { editor, server } = await openEditor(context, extension);
    const opened = new Map(server.disk);
    await editor.edit("a, edited");
    server.disk.delete(file);
    await editor.save();
    const [b, bCopy] = [`b.${extension}`, `b.original.${extension}`];
    await editor.open("b");
    await editor.edit("b, edited");
    server.write(b, "");
    await editor.save();
    assert.deepEqual(server.writes, [copy, file, bCopy, b]);
    assert.equal(server.disk.get(copy), opened.get(file));
    assert.equal(server.disk.get(bCopy), opened.get(b));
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

test("txt: a save that another program has written over by then shows what is on disk", async (context) => {
  const { editor, server } = await openEditor(context, "txt");
  server.overwriteWith = "theirs";
  await editor.edit("mine");
  await editor.save();
  assert.deepEqual(editor.shows(), ["theirs", "saved"]);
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
      readError: null,
      saveError: null,
      keptAs,
      onModeChange: nothing,
      onUndo: nothing,
      onRedo: nothing,
      onReload: nothing,
      onRetry: nothing,
      onSave: nothing,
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

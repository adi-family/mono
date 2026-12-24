/// <reference types="node" />
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";

import { onlineManager, QueryClient, QueryClientProvider, useQuery } from "@tanstack/react-query";
import { act, StrictMode } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";

import { encodeHtmlToDocxBase64 } from "../../lib/docx-codec";
import {
  fileKindForPath,
  fsBinaryKey,
  fsFileKey,
  readStoreFile,
  readStoreFileBinary,
} from "../../lib/files";
import { createBlankSlide, encodePresentationToPptxBase64 } from "../../lib/pptx-codec";
import { serializeXlsxBase64 } from "../../lib/tabular";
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
const everyKind = ["txt", "xlsx", "docx", "pptx"] as const;

/**
 * Opens the file `a` on a store that holds `a` and `b`, with the hook wired to its queries as
 * pages/Files.tsx wires it. `window`, the container and the parser hold the few fields that React
 * and the .docx encoder read to run a component that draws nothing.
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
  const server = {
    disk: new Map<string, string>(),
    put: async (name: string, line: string) =>
      void server.disk.set(`${name}.${extension}`, await kind.store(line)),
    /** The files it was asked to write, in order. */
    writes: [] as string[],
    /** While true, no read succeeds. */
    unreachable: false,
    /** What another program leaves in a file right after each write. */
    overwriteWith: undefined as string | undefined,
    /**
     * Holds back these answers until the returned function is called. `reload` is what Reload hears
     * of its read, which the page has drawn by then.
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
  const globals: Record<string, unknown> = {
    IS_REACT_ACT_ENVIRONMENT: true,
    window: { HTMLIFrameElement: class {} },
    Node: { ELEMENT_NODE: 1, TEXT_NODE: 3 },
    DOMParser: class {
      parseFromString(html: string) {
        const text = { nodeType: 3, textContent: html.replace(/<\/?p>/g, "") };
        return { body: { childNodes: [{ nodeType: 1, tagName: "P", childNodes: [text] }] } };
      }
    },
    fetch: async (url: string, init: RequestInit) => {
      const { path, ...sent } = JSON.parse(String(init.body)) as Record<string, string>;
      const request = url.includes("/fs/write") ? "write" : "read";
      if (request === "write") server.writes.push(path);
      // A read answers with what the file held when it was asked for, a write once it is done.
      let stored = server.unreachable ? undefined : server.disk.get(path);
      await gates[request];
      if (request === "write") {
        stored = server.overwriteWith ?? sent.content ?? sent.base64;
        server.disk.set(path, stored);
      }
      return stored === undefined
        ? Response.json({ ok: false, error: "no answer" }, { status: 502 })
        : Response.json({ path, content: stored, base64: stored, size: stored.length });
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
    });
    const binary = useQuery({
      queryKey: fsBinaryKey(undefined, path),
      queryFn: ({ signal }) => readStoreFileBinary(undefined, path, signal),
      enabled: isBinaryKind,
      retry: false,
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
    save: () => step(() => page.buffers.handleSave()),
    reload: () => step(() => page.buffers.handleReload()),
    /** Loses the network and gets it back, on which the open file is read again. */
    async reconnect() {
      const { dataUpdatedAt } = page.read;
      await step(() => {
        onlineManager.setOnline(false);
        onlineManager.setOnline(true);
      });
      assert.ok(gates.read || page.read.dataUpdatedAt > dataUpdatedAt, "nothing was read");
    },
    shows: () => [kind.shown(page.buffers), page.buffers.dirty ? "unsaved" : "saved"],
  };
  await server.put("a", "a");
  await server.put("b", "b");
  await editor.open("a");
  assert.deepEqual(editor.shows(), ["a", "saved"]);
  return { editor, server, page, show, step };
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
    const answer = server.hold("reload");
    await editor.reload();
    await answer();
    assert.deepEqual(editor.shows(), ["a, by an agent", "saved"]);

    await server.put("a", "a, by an agent again");
    await editor.reconnect();
    assert.deepEqual(editor.shows(), ["a, by an agent again", "saved"]);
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
    server.unreachable = true;
    await editor.reload();
    assert.deepEqual(editor.shows(), ["first", "unsaved"]);
    server.unreachable = false;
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
});

test("txt: a save that another program has written over by then shows what is on disk", async (context) => {
  const { editor, server } = await openEditor(context, "txt");
  server.overwriteWith = "theirs";
  await editor.edit("mine");
  await editor.save();
  assert.deepEqual(editor.shows(), ["theirs", "saved"]);
});

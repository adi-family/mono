/// <reference types="node" />
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";

import { ChatSelectionProvider } from "../../lib/app-chat-selection";
import { saveLocalApps } from "../../lib/home-apps";
import {
  CANVAS_PADDING,
  CELL_GAP,
  CELL_HEIGHT,
  CELL_WIDTH,
  cellToPixel,
  columnsForWidth,
  gridOffsetX,
  HOME_LAYOUT_KEY,
} from "../../lib/home-layout";
import { Home } from "../../pages/Home";

type Listener = (event: object) => void;
type Props = Record<string, (event: object) => void>;

/** As much of a DOM node as React draws Home with and a test finds and points at. */
class FakeNode {
  nodeType = 1;
  namespaceURI = "http://www.w3.org/1999/xhtml";
  style = {};
  attributes: Record<string, string> = {};
  parentNode?: FakeNode;
  childNodes: FakeNode[] = [];
  constructor(
    readonly ownerDocument: { width: number },
    readonly tagName: string,
    public nodeValue = "",
  ) {}
  get clientWidth() {
    return this.ownerDocument.width;
  }
  getBoundingClientRect() {
    return { left: 0, top: 0, width: 0, height: 0 };
  }
  addEventListener() {}
  focus() {}
  select() {}
  querySelector() {
    return null;
  }
  setAttribute(name: string, value: unknown) {
    this.attributes[name] = String(value);
  }
  removeAttribute(name: string) {
    delete this.attributes[name];
  }
  appendChild(child: FakeNode) {
    this.insertBefore(child);
  }
  insertBefore(child: FakeNode, next?: FakeNode) {
    child.parentNode?.removeChild(child);
    child.parentNode = this;
    this.childNodes.splice(next ? this.childNodes.indexOf(next) : this.childNodes.length, 0, child);
  }
  removeChild(child: FakeNode) {
    this.childNodes.splice(this.childNodes.indexOf(child), 1);
    child.parentNode = undefined;
  }
  get textContent(): string {
    return this.nodeValue + this.childNodes.map((child) => child.textContent).join("");
  }
  set textContent(text: string) {
    this.childNodes = [];
    this.nodeValue = text;
  }
  all(matches: (node: FakeNode) => boolean): FakeNode[] {
    return this.childNodes.flatMap((child) => [
      ...(matches(child) ? [child] : []),
      ...child.all(matches),
    ]);
  }
}

const APPS = Array.from({ length: 18 }, (_, index) => `App ${index}`);

/** Opens Home, with eighteen apps, in a window with room for `columns` columns of icons. */
async function openHome(context: TestContext, columns: number) {
  const items = new Map<string, string>();
  const storage = {
    getItem: (key) => items.get(key) ?? null,
    setItem: (key, value) => void items.set(key, value),
    removeItem: (key) => void items.delete(key),
  } as Storage;
  let listeners: [type: string, listener: Listener][] = [];
  let lastTimer = 0;
  const timers = new Map<number, () => void>();
  const measure = new Set<() => void>();
  const widthOf = (count: number) => 2 * CANVAS_PADDING + count * (CELL_WIDTH + CELL_GAP);
  const document = {
    nodeType: 9,
    width: widthOf(columns),
    body: undefined as FakeNode | undefined,
    addEventListener() {},
    removeEventListener() {},
    createElement: (tag: string) => new FakeNode(document, tag),
    createElementNS: (_namespace: string, tag: string) => new FakeNode(document, tag),
    createTextNode: (text: string) => new FakeNode(document, "", text),
  };
  const body = (document.body = new FakeNode(document, "body"));
  const globals: Record<string, unknown> = {
    IS_REACT_ACT_ENVIRONMENT: true,
    document,
    window: {
      localStorage: storage,
      innerWidth: 1280,
      innerHeight: 800,
      HTMLIFrameElement: class {},
      setTimeout(run: () => void) {
        timers.set((lastTimer += 1), run);
        return lastTimer;
      },
      clearTimeout: (timer: number) => timers.delete(timer),
      addEventListener: (type: string, listener: Listener) => listeners.push([type, listener]),
      removeEventListener(_type: string, listener: Listener) {
        listeners = listeners.filter(([, each]) => each !== listener);
      },
    },
    ResizeObserver: class {
      constructor(readonly run: () => void) {}
      observe = () => measure.add(this.run);
      disconnect = () => measure.delete(this.run);
    },
    fetch: () => new Promise(() => {}),
  };
  const originals = Object.keys(globals).map(
    (name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const,
  );
  Object.assign(globalThis, globals);
  const page = new FakeNode(document, "div");
  body.appendChild(page);
  const root = createRoot(page as unknown as Element);
  context.after(async () => {
    await act(async () => root.unmount());
    for (const [name, original] of originals) {
      if (original) Object.defineProperty(globalThis, name, original);
      else Reflect.deleteProperty(globalThis, name);
    }
  });

  /** React hears of events only from a real DOM, so this calls what it drew the node with. */
  const send = (node: FakeNode, handler: string, event: object = {}) =>
    act(async () => {
      const [, props] = Object.entries(node).find(([key]) => key.startsWith("__reactProps$"))!;
      (props as Props)[handler]({ preventDefault() {}, stopPropagation() {}, ...event });
    });
  const inWindow = (type: string, event: object = {}) =>
    act(async () => {
      for (const [each, listener] of listeners) if (each === type) listener(event);
    });
  const passTime = () =>
    act(async () => {
      for (const [timer, run] of [...timers]) {
        timers.delete(timer);
        run();
      }
    });
  const slot = (name: string) => {
    const [node] = body.all((each) => each.attributes["data-slot"] === name);
    assert.ok(node, `the page shows ${name}`);
    return node;
  };
  const icons = () =>
    body
      .all((node) => /^home-freeform-(item|folder)$/.test(node.attributes["data-slot"] ?? ""))
      .map((node) => ({ node, name: node.all((each) => each.tagName === "h4")[0].textContent }));

  const home = {
    storage,
    /** The column and row of every icon and folder on the desktop. */
    shown: () =>
      Object.fromEntries(
        icons().map(({ node, name }) => [
          name,
          `${node.attributes["data-col"]},${node.attributes["data-row"]}`,
        ]),
      ),
    async resize(count: number) {
      document.width = widthOf(count);
      await act(async () => measure.forEach((run) => run()));
    },
    /** Drags an icon to a cell. Held over another icon for long, it makes a folder with that one. */
    async drag(name: string, to: string, hold = false) {
      const icon = icons().find((each) => each.name === name)!.node;
      const [fromCol, fromRow] = home.shown()[name].split(",").map(Number);
      const [col, row] = to.split(",").map(Number);
      await send(icon, "onPointerDown", { button: 0, clientX: 0, clientY: 0 });
      await inWindow("pointermove", {
        clientX: (col - fromCol) * (CELL_WIDTH + CELL_GAP),
        clientY: (row - fromRow) * (CELL_HEIGHT + CELL_GAP),
      });
      if (hold) await passTime();
      await inWindow("pointerup");
      await passTime();
    },
    /** Makes a folder with the menu that a right click on an empty cell opens. */
    async addFolder(at: string) {
      const [col, row] = at.split(",").map(Number);
      const { width } = document;
      const { x, y } = cellToPixel({ col, row }, gridOffsetX(width, columnsForWidth(width)));
      const [desktop] = body.all((node) => node.attributes["data-home-mode"] === "freeform");
      await send(desktop, "onContextMenu", {
        clientX: x + CELL_WIDTH / 2,
        clientY: y + CELL_HEIGHT / 2,
      });
      await send(slot("freeform-menu-new-folder"), "onClick");
    },
    deleteOpenFolder: () => send(slot("home-folder-delete"), "onClick"),
  };

  saveLocalApps({ dashboards: APPS.map((name) => ({ id: name, name })) }, storage);
  await act(async () =>
    root.render(
      <QueryClientProvider client={new QueryClient()}>
        <MemoryRouter>
          <ChatSelectionProvider>
            <Home />
          </ChatSelectionProvider>
        </MemoryRouter>
      </QueryClientProvider>,
    ),
  );
  return home;
}

type Desktop = Awaited<ReturnType<typeof openHome>>;

test("the wide arrangement is back after icons and folders were moved in a narrow window", async (context) => {
  const home = await openHome(context, 10);
  await home.addFolder("4,3");
  await home.drag("App 3", "9,2");
  const wide = home.shown();
  assert.equal(wide["New folder"], "4,3");
  assert.equal(wide["App 3"], "9,2");

  await home.resize(4);
  await home.drag("App 7", "2,6");
  await home.drag("New folder", "0,7");
  const narrow = home.shown();
  assert.equal(narrow["App 7"], "2,6");
  assert.equal(narrow["New folder"], "0,7");

  await home.resize(10);
  assert.deepEqual(home.shown(), wide);
  await home.resize(4);
  assert.deepEqual(home.shown(), narrow);
});

for (const [state, arrange] of [
  ["in its default order", async () => {}],
  ["with a place for a folder only", (home: Desktop) => home.addFolder("2,3")],
] as const) {
  test(`a wide window ${state} stays as it is when an icon is moved in a narrow one`, async (context) => {
    const home = await openHome(context, 4);
    await home.resize(10);
    await arrange(home);
    const wide = home.shown();
    await home.resize(4);
    await home.drag("App 7", "2,6");
    const narrow = home.shown();
    assert.equal(narrow["App 7"], "2,6");

    await home.resize(10);
    assert.deepEqual(home.shown(), wide);
    await home.resize(4);
    assert.deepEqual(home.shown(), narrow);
  });
}

test("what was arranged before any wider window was open is in the first one as well", async (context) => {
  const home = await openHome(context, 9);
  await home.drag("App 7", "2,6");
  const arranged = home.shown();
  await home.resize(10);
  assert.deepEqual(home.shown(), arranged);
});

for (const [state, arrange] of [
  ["in its default order", async () => {}],
  ["arranged", (home: Desktop) => home.drag("App 3", "9,2")],
] as const) {
  test(`a folder made of two icons in a narrow window moves no other, with the wide one ${state}`, async (context) => {
    const home = await openHome(context, 10);
    await arrange(home);
    const { "App 5": target, "App 8": _dragged, ...wide } = home.shown();
    await home.resize(4);
    const { "App 5": narrowTarget, "App 8": _narrowDragged, ...narrow } = home.shown();

    await home.drag("App 8", narrowTarget, true);
    assert.deepEqual(home.shown(), { ...narrow, "New folder": narrowTarget });
    await home.resize(10);
    assert.deepEqual(home.shown(), { ...wide, "New folder": target });
    // Out of the folder again, both go to free places, whatever the width of the window.
    assert.doesNotMatch(home.storage.getItem(HOME_LAYOUT_KEY) ?? "", /App [58]\b/);
  });
}

test("a folder added in a narrow window takes no place that is taken in a wide one", async (context) => {
  const home = await openHome(context, 10);
  await home.drag("App 3", "9,2");
  const wide = home.shown();
  await home.resize(4);
  await home.drag("App 0", "0,8");
  const narrow = home.shown();
  const stored = home.storage.getItem(HOME_LAYOUT_KEY);

  // Free here only: App 0 is still there in the wide window.
  await home.addFolder("0,0");
  assert.deepEqual(home.shown(), { ...narrow, "New folder": "0,0" });
  await home.resize(10);
  assert.deepEqual(home.shown(), { ...wide, "New folder": "3,0" });

  // It stays there when an app goes into it and leaves an earlier cell free.
  await home.drag("App 0", "3,0");
  const { "App 0": _inFolder, ...others } = wide;
  assert.deepEqual(home.shown(), { ...others, "New folder": "3,0" });

  await home.deleteOpenFolder();
  assert.deepEqual(home.shown(), wide);
  assert.equal(home.storage.getItem(HOME_LAYOUT_KEY), stored);
});

test("a folder added in a narrow window has the same cell in wider ones where that is free", async (context) => {
  const home = await openHome(context, 10);
  const wide = home.shown();
  await home.resize(7);
  const between = home.shown();
  await home.resize(4);
  await home.addFolder("2,6");

  await home.resize(7);
  assert.deepEqual(home.shown(), { ...between, "New folder": "2,6" });
  await home.resize(10);
  assert.deepEqual(home.shown(), { ...wide, "New folder": "2,6" });
});

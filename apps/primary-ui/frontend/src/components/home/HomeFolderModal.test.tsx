/// <reference types="node" />
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";

import { act } from "react";
import { createRoot } from "react-dom/client";

import { readFreeformFolders, writeFreeformFolders } from "../../lib/home-layout";
import { HomeFolderModal } from "./HomeFolderModal";
import { useHomeLayoutActions } from "./useHomeLayoutActions";

type Listener = (event: object) => void;

/** As much of a DOM node as React draws the dialog with and a person types and clicks in. */
class FakeNode {
  nodeType = 1;
  namespaceURI = "http://www.w3.org/1999/xhtml";
  style = {};
  /** What was typed into an input. React watches `value` itself, to know its own changes. */
  typed = "";
  attributes: Record<string, string> = {};
  parentNode?: FakeNode;
  children: FakeNode[] = [];
  listeners: [type: string, listener: Listener][] = [];
  constructor(
    readonly ownerDocument: object,
    readonly nodeName: string,
    public nodeValue = "",
  ) {}
  get tagName() {
    return this.nodeName;
  }
  get value() {
    return this.typed;
  }
  set value(text: string) {
    this.typed = text;
  }
  addEventListener(type: string, listener: Listener) {
    this.listeners.push([type, listener]);
  }
  /** Where it was loaded without a DOM, React takes the browser for one that needs these two. */
  attachEvent() {}
  detachEvent() {}
  setAttribute(name: string, value: string) {
    this.attributes[name] = value;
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
    this.children.splice(next ? this.children.indexOf(next) : this.children.length, 0, child);
  }
  removeChild(child: FakeNode) {
    this.children.splice(this.children.indexOf(child), 1);
    child.parentNode = undefined;
  }
  set textContent(text: string) {
    this.children = [];
    this.nodeValue = text;
  }
  find(slot: string): FakeNode | undefined {
    for (const child of this.children) {
      const found = child.attributes["data-slot"] === slot ? child : child.find(slot);
      if (found) return found;
    }
  }
}

/** Opens the folder Work of a Home page, which keeps its folders where the browser does. */
async function openFolder(context: TestContext) {
  const items = new Map<string, string>();
  const storage = {
    getItem: (key) => items.get(key) ?? null,
    setItem: (key, value) => void items.set(key, value),
    removeItem: (key) => void items.delete(key),
  } as Storage;
  let windowListeners: [type: string, listener: Listener][] = [];
  const document = {
    nodeType: 9,
    addEventListener() {},
    createElement: (tag: string) => new FakeNode(document, tag),
    createElementNS: (_namespace: string, tag: string) => new FakeNode(document, tag),
    createTextNode: (text: string) => new FakeNode(document, "#text", text),
  };
  const globals: Record<string, unknown> = {
    IS_REACT_ACT_ENVIRONMENT: true,
    window: {
      localStorage: storage,
      HTMLIFrameElement: class {},
      addEventListener: (type: string, listener: Listener) =>
        windowListeners.push([type, listener]),
      removeEventListener(_type: string, listener: Listener) {
        windowListeners = windowListeners.filter(([, each]) => each !== listener);
      },
    },
  };
  const originals = Object.keys(globals).map(
    (name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const,
  );
  Object.assign(globalThis, globals);

  let layout!: ReturnType<typeof useHomeLayoutActions>;
  function Home() {
    layout = useHomeLayoutActions();
    const folder = layout.folders.find((each) => each.id === layout.openFolderId);
    return (
      folder && (
        <HomeFolderModal
          folder={folder}
          apps={[]}
          hiddenSet={new Set()}
          hasContextMenu={false}
          autoFocusName={false}
          onClearAutoFocus={() => {}}
          onClose={() => layout.setOpenFolderId(null)}
          onRename={layout.handleRenameFolder}
          onDelete={layout.handleDeleteFolder}
          onRemoveApp={layout.handleRemoveAppFromFolder}
          onAppContextMenu={() => {}}
        />
      )
    );
  }
  const page = new FakeNode(document, "div");
  const root = createRoot(page as unknown as Element);
  context.after(async () => {
    await act(async () => root.unmount());
    for (const [name, original] of originals) {
      if (original) Object.defineProperty(globalThis, name, original);
      else Reflect.deleteProperty(globalThis, name);
    }
  });

  const at = (slot: string) => {
    const node = page.find(slot);
    assert.ok(node, `the page shows ${slot}`);
    return node;
  };
  const field = () => at("home-folder-name");
  /** An event at `target`, on its way up to the window. */
  const send = (target: FakeNode, type: string, init: object = {}) =>
    act(async () => {
      const heard: [type: string, listener: Listener][] = [];
      for (let node: FakeNode | undefined = target; node; node = node.parentNode)
        heard.push(...node.listeners);
      heard.push(...windowListeners);
      for (const [each, listener] of heard)
        if (each === type) listener({ type, target, key: "", ...init });
    });
  const home = {
    field: () => field().value,
    isOpen: () => page.find("home-folder-modal") !== undefined,
    stored: () => readFreeformFolders(storage).map((folder) => folder.name),
    /** The names below the folders on the desktop. */
    shown: () => layout.folders.map((folder) => folder.name),
    focus: () => send(field(), "focusin"),
    blur: () => send(field(), "focusout"),
    press: (key: string, init: object = {}) => send(field(), "keydown", { key, ...init }),
    /** What each key leaves in the field, one after the other. */
    async edit(...texts: string[]) {
      for (const text of texts) {
        field().typed = text;
        // Loaded without a DOM, React looks at the field on keyup instead of on input.
        await send(field(), "input");
        await send(field(), "keyup");
        assert.equal(home.field(), text);
      }
    },
    click: (slot: string) => send(at(slot), "click"),
    leave: () => act(async () => root.render(null)),
  };

  writeFreeformFolders([{ id: "work", name: "Work", appKeys: ["mail"] }], storage);
  await act(async () => root.render(<Home />));
  await act(async () => layout.setOpenFolderId("work"));
  await home.focus();
  assert.equal(home.field(), "Work");
  return home;
}

test("a folder's name can be emptied and typed letter by letter", async (context) => {
  const home = await openFolder(context);
  await home.edit("Wor", "Wo", "W", "", "M", "My", "My ", "My a", "My ap", "My app", "My apps");
  assert.deepEqual(home.stored(), ["My apps"]);
  await home.edit("My apps ");
  await home.blur();
  assert.equal(home.field(), "My apps");
  assert.deepEqual(home.stored(), ["My apps"]);
  assert.deepEqual(home.shown(), ["My apps"]);
});

test("an emptied field goes back to the name it had", async (context) => {
  const home = await openFolder(context);
  await home.edit("Wor", "Wo", "W", "");
  assert.deepEqual(home.stored(), ["Work"]);
  await home.blur();
  assert.equal(home.field(), "Work");

  await home.focus();
  await home.edit("W", "", " ");
  await home.press("Enter");
  assert.equal(home.field(), "Work");

  await home.edit("W", "");
  await home.press("Escape");
  assert.equal(home.isOpen(), false);
  assert.deepEqual(home.stored(), ["Work"]);
  assert.deepEqual(home.shown(), ["Work"]);
});

test("Enter ends an edit, unless it picks a word in an input method", async (context) => {
  const home = await openFolder(context);
  await home.edit("Work ");
  await home.press("Enter", { isComposing: true });
  await home.press("Enter", { keyCode: 229 });
  assert.equal(home.field(), "Work ");
  await home.edit("Work a");
  await home.press("Enter");
  // The name to go back to is the one that Enter left.
  await home.edit("");
  await home.blur();
  assert.equal(home.field(), "Work a");
  assert.deepEqual(home.stored(), ["Work a"]);
});

// The field reports no blur in any of these.
for (const [how, leave] of [
  ["Escape", (home) => home.press("Escape")],
  ["the close button", (home) => home.click("home-folder-close")],
  ["a click beside the dialog", (home) => home.click("home-folder-backdrop")],
  ["leaving Home", (home) => home.leave()],
] as [string, (home: Awaited<ReturnType<typeof openFolder>>) => Promise<void>][])
  test(`${how} keeps the name that was typed`, async (context) => {
    const home = await openFolder(context);
    await home.edit("Work ", "Work a");
    await leave(home);
    assert.equal(home.isOpen(), false);
    assert.deepEqual(home.stored(), ["Work a"]);
  });

test("deleting a folder while its name is typed does not bring it back", async (context) => {
  const home = await openFolder(context);
  await home.edit("Work ", "Work a");
  await home.click("home-folder-delete");
  assert.equal(home.isOpen(), false);
  assert.deepEqual(home.stored(), []);
  assert.deepEqual(home.shown(), []);
});

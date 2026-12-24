/// <reference types="node" />
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";

import { act, createElement } from "react";
import { createRoot } from "react-dom/client";

import { createMachineChoice } from "./machine-choice";

type Heard = { type: string; key?: string };

const storage = (items: Map<string, string>, onWrite = (_key: string) => {}) => ({
  getItem: (key: string) => items.get(key) ?? null,
  setItem(key: string, value: string) {
    items.set(key, value);
    onWrite(key);
  },
});

/**
 * A browser whose tabs share one `localStorage` and hear of the writes that the others make to it.
 * Each tab has a window of its own and loads the module once, and again when it is reloaded.
 */
function openBrowser(context: TestContext) {
  const stored = new Map<string, string>();
  const tabs: { hear: (event: Heard) => void }[] = [];
  let inUse: object;

  function openTab({ inBackground = false } = {}) {
    let choice: ReturnType<typeof createMachineChoice>;
    let listeners: { type: string; listener: (event: Heard) => void }[] = [];
    const page = {
      document: {
        visibilityState: inBackground ? "hidden" : "visible",
        hasFocus: () => inUse === tab,
      },
      window: {
        localStorage: storage(stored, (key) => {
          for (const other of tabs) if (other !== tab) other.hear({ type: "storage", key });
        }),
        sessionStorage: storage(new Map()),
        addEventListener(type: string, listener: (event: Heard) => void) {
          listeners.push({ type, listener });
        },
        HTMLIFrameElement: class {},
      },
    };
    /** Runs a part of this tab's page, which knows no other window than its own. */
    const run = <T>(action: () => T): T => {
      Object.assign(globalThis, page);
      return action();
    };
    const tab = {
      hear(event: Heard) {
        for (const item of listeners) if (item.type === event.type) item.listener(event);
      },
      read: () => run(() => choice.read()),
      set: (source?: string) => run(() => choice.set(source)),
      use: () => choice.use(),
      focus() {
        inUse = tab;
        page.document.visibilityState = "visible";
        run(() => tab.hear({ type: "focus" }));
      },
      /** Loads the page again, by default in a tab that has the focus before its page is back. */
      reload({ focused = true } = {}) {
        if (focused) inUse = tab;
        listeners = [];
        choice = run(() => createMachineChoice("page-source"));
      },
    };
    tabs.push(tab);
    tab.reload({ focused: !inBackground });
    return tab;
  }

  const originals = ["window", "document", "IS_REACT_ACT_ENVIRONMENT"].map(
    (name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const,
  );
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  context.after(() => {
    for (const [name, original] of originals) {
      if (original) Object.defineProperty(globalThis, name, original);
      else Reflect.deleteProperty(globalThis, name);
    }
  });
  return { stored, openTab };
}

test("a new tab starts on the machine of the tab in use, and an open one keeps its own", (context) => {
  const { openTab } = openBrowser(context);
  const first = openTab();
  const second = openTab();
  assert.equal(first.read(), undefined);

  second.set("studio");
  assert.equal(first.read(), undefined);
  assert.equal(second.read(), "studio");
  assert.equal(openTab().read(), "studio");

  first.set("server");
  assert.equal(second.read(), "studio");
  assert.equal(openTab().read(), "server");

  // What a link does before it opens a new tab, here with the machine this tab is on already.
  second.set("studio");
  assert.equal(openTab().read(), "studio");

  // Most links do not, and leave the machine out of their address too.
  first.focus();
  assert.equal(first.read(), "server");
  assert.equal(openTab().read(), "server");
});

test("a reload keeps the tab's machine, whatever another tab picked since", (context) => {
  const { openTab } = openBrowser(context);
  const picked = openTab();
  picked.set("studio");
  const started = openTab();
  assert.equal(started.read(), "studio");
  const other = openTab();
  other.set(undefined);

  for (const tab of [picked, started]) {
    other.focus();
    assert.equal(openTab().read(), undefined);
    tab.reload();
    assert.equal(tab.read(), "studio");
    assert.equal(openTab().read(), "studio");
  }

  // As when the browser opens its windows again: one beside the window in use does not take over.
  other.reload({ focused: false });
  assert.equal(other.read(), undefined);
  assert.equal(openTab().read(), "studio");
});

test("a page that a link opens in the background is not the tab in use until it is shown", (context) => {
  const { openTab } = openBrowser(context);
  openTab().set("studio");
  const opened = openTab({ inBackground: true });
  opened.set("server");
  assert.equal(opened.read(), "server");
  assert.equal(openTab().read(), "studio");

  opened.focus();
  assert.equal(openTab().read(), "server");
});

test("a machine that nobody chose is not stored for new tabs", (context) => {
  const { openTab, stored } = openBrowser(context);
  const tab = openTab();
  assert.equal(tab.read(), undefined);
  tab.focus();
  assert.equal(stored.size, 0);
});

test("an open page follows the picks made in its own tab, wherever they come from", async (context) => {
  const { openTab } = openBrowser(context);
  const elsewhere = openTab();
  const here = openTab();
  const page = {} as { source?: string; choose: (source?: string) => void };
  const root = createRoot({
    nodeType: 1,
    tagName: "DIV",
    addEventListener() {},
    ownerDocument: { nodeType: 9, addEventListener() {} },
  } as unknown as Element);
  await act(async () =>
    root.render(
      createElement(function Page() {
        [page.source, page.choose] = here.use();
        return null;
      }),
    ),
  );

  await act(async () => elsewhere.set("studio"));
  assert.equal(page.source, undefined);

  await act(async () => page.choose("server"));
  assert.equal(page.source, "server");
  await act(async () => here.set("studio"));
  assert.equal(page.source, "studio");
  await act(async () => root.unmount());
});

test("a pick holds in its tab when the browser keeps no storage", () => {
  const tab = createMachineChoice("page-source");
  assert.equal(tab.read(), undefined);
  tab.set("studio");
  assert.equal(tab.read(), "studio");
});

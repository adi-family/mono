/// <reference types="node" />
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";

import { act, createElement, type MouseEvent } from "react";
import { createRoot } from "react-dom/client";

import { createMachineChoice } from "./machine-choice";

type Heard = { type: string; key?: string };
type Link = { href: string; source?: string; target?: string };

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

  function openTab({ inBackground = false, address = "http://app.adi/" } = {}) {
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
        location: { href: address },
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
      /** Clicks a link on this tab's page. What opens then is up to the test. */
      click({ href, source, target = "" }: Link, click: Partial<MouseEvent> = {}) {
        const event = { button: 0, currentTarget: { href, target }, ...click };
        const { onClick, onAuxClick } = choice.set.linkHandlers(source);
        const handler = event.button === 0 ? onClick : onAuxClick;
        run(() => handler(event as MouseEvent<HTMLAnchorElement>));
      },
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

  // Picking the machine that the tab is on already counts too.
  second.set("studio");
  assert.equal(openTab().read(), "studio");

  // Most links leave the machine out of their address and mean the one their page shows.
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

const links: Link[] = [
  { href: "http://app.adi/tasks/T-9?node=server", source: "server" },
  // An address leaves this machine out, as it does the machine of the page that a link stands on.
  { href: "http://app.adi/tasks/T-9" },
];

test("a link followed in its own tab moves the tab to the link's machine", (context) => {
  const { openTab } = openBrowser(context);
  const tab = openTab();
  for (const link of links)
    for (const target of ["", "_self"]) {
      tab.set("studio");
      tab.click({ ...link, target });
      assert.equal(tab.read(), link.source);
      assert.equal(openTab().read(), link.source);
    }
});

for (const { how, target, click } of [
  { how: "⌘", click: { metaKey: true } },
  { how: "Ctrl", click: { ctrlKey: true } },
  { how: "Shift", click: { shiftKey: true } },
  { how: "⌥", click: { altKey: true } },
  { how: "the middle button", click: { button: 1 } },
  { how: "a target of its own", target: "_blank" },
])
  test(`a link that ${how} leaves to the browser keeps its tab on its machine`, (context) => {
    const { openTab } = openBrowser(context);
    const tab = openTab();
    tab.set("studio");
    for (const link of links) {
      tab.click({ ...link, target }, click);
      assert.equal(tab.read(), "studio");
      // The user can be back here before the other tab has loaded, and can have opened it twice.
      tab.focus();
      const opened = [1, 2].map(() => openTab({ address: link.href, inBackground: true }).read());
      assert.deepEqual(opened, [link.source, link.source]);
      // Any other link means the machine of the page it stands on, as before.
      assert.equal(openTab().read(), "studio");
    }
  });

test("links opened one after another each lead to their own machine", (context) => {
  const { openTab } = openBrowser(context);
  const tab = openTab();
  tab.set("studio");
  const [, here] = links;
  // Of two links with the same address, the last one clicked decides.
  for (const link of [...links, { ...here, source: "laptop" }]) tab.click(link, { metaKey: true });
  const opened = links.map(({ href }) => openTab({ address: href, inBackground: true }).read());
  assert.deepEqual(opened, ["server", "laptop"]);
});

test("a link's machine is for the tab that a click has just opened", (context) => {
  const { openTab, stored } = openBrowser(context);
  const { now } = Date;
  context.after(() => {
    Date.now = now;
  });
  const tab = openTab();
  tab.set("studio");
  const [, link] = links;
  const opened = () => openTab({ address: link.href }).read();
  tab.click(link, { button: 2 });
  assert.equal(opened(), "studio", "the right button opens a menu");

  tab.click(link, { metaKey: true });
  assert.equal(opened(), undefined);
  tab.focus();
  Date.now = () => now() + 60_000;
  assert.equal(opened(), "studio");

  stored.set("page-source-links", "[null, 7]");
  assert.equal(opened(), "studio");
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

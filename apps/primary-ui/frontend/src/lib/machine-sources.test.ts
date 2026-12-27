/// <reference types="node" />
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";

import { type MouseEvent } from "react";

import { createMachineSources } from "./machine-sources";

const storage = (items: Map<string, string>) => ({
  getItem: (key: string) => items.get(key) ?? null,
  setItem(key: string, value: string) {
    items.set(key, value);
  },
});

function openBrowser(context: TestContext) {
  const stored = new Map<string, string>();
  let inUse: object;

  function openTab({
    inBackground = false,
    address = "http://app.adi/",
    key = "page-sources",
    legacyKey,
  }: {
    inBackground?: boolean;
    address?: string;
    key?: string;
    legacyKey?: string;
  } = {}) {
    let store: ReturnType<typeof createMachineSources>;
    const session = new Map<string, string>();
    const page = {
      document: {
        visibilityState: inBackground ? "hidden" : "visible",
        hasFocus: () => inUse === tab,
      },
      window: {
        localStorage: storage(stored),
        sessionStorage: storage(session),
        location: { href: address },
        addEventListener() {},
        HTMLIFrameElement: class {},
      },
    };
    const run = <T>(action: () => T): T => {
      Object.assign(globalThis, page);
      return action();
    };
    const tab = {
      read: () => run(() => store.read()),
      toggle: (source?: string) => run(() => store.toggle(source)),
      include: (source?: string) => run(() => store.include(source)),
      selectOnly: (source?: string) => run(() => store.selectOnly(source)),
      click(
        link: { href: string; source?: string; target?: string },
        click: Partial<MouseEvent> = {},
      ) {
        const event = {
          button: 0,
          currentTarget: { href: link.href, target: link.target ?? "" },
          ...click,
        };
        const { onClick, onAuxClick } = store.linkHandlers(link.source);
        const handler = event.button === 0 ? onClick : onAuxClick;
        run(() => handler(event as MouseEvent<HTMLAnchorElement>));
      },
      reload({ focused = true } = {}) {
        if (focused) inUse = tab;
        store = run(() => createMachineSources(key, legacyKey));
      },
    };
    tab.reload({ focused: !inBackground });
    return tab;
  }

  const originals = ["window", "document"].map(
    (name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const,
  );
  context.after(() => {
    for (const [name, original] of originals) {
      if (original) Object.defineProperty(globalThis, name, original);
      else Reflect.deleteProperty(globalThis, name);
    }
  });
  return { stored, openTab };
}

test("toggling machines supports multi-select and keeps at least one selected", (context) => {
  const { openTab } = openBrowser(context);
  const tab = openTab();
  assert.deepEqual(tab.read(), { local: true, nodes: [] });

  // Adding remote machines keeps local checked.
  tab.toggle("studio");
  assert.deepEqual(tab.read(), { local: true, nodes: ["studio"] });
  tab.toggle("server");
  assert.deepEqual(tab.read(), { local: true, nodes: ["server", "studio"] });

  // Unchecking local leaves remote machines selected.
  tab.toggle();
  assert.deepEqual(tab.read(), { local: false, nodes: ["server", "studio"] });

  // Unchecking the last remaining remote falls back to local.
  tab.toggle("server");
  tab.toggle("studio");
  assert.deepEqual(tab.read(), { local: true, nodes: [] });

  // Attempting to uncheck local when it's the only source keeps local checked.
  tab.toggle();
  assert.deepEqual(tab.read(), { local: true, nodes: [] });
});

test("reloads keep the tab selection and new tabs inherit the active tab's selection", (context) => {
  const { openTab } = openBrowser(context);
  const first = openTab();
  first.toggle("studio");
  assert.deepEqual(openTab().read(), { local: true, nodes: ["studio"] });

  const second = openTab();
  second.selectOnly("server");
  assert.deepEqual(first.read(), { local: true, nodes: ["studio"] });
  first.reload();
  assert.deepEqual(first.read(), { local: true, nodes: ["studio"] });
});

test("migrates a legacy single-machine key when the multi-source key is absent", (context) => {
  const { stored, openTab } = openBrowser(context);
  stored.set("adi-tasks-source", JSON.stringify("studio"));
  const tab = openTab({ key: "adi-tasks-sources", legacyKey: "adi-tasks-source" });
  assert.deepEqual(tab.read(), { local: false, nodes: ["studio"] });
});

test("links opened in another tab add their machine only in the new tab", (context) => {
  const { openTab } = openBrowser(context);
  const tab = openTab();
  tab.selectOnly("studio");
  const href = "http://app.adi/tasks/T-9?node=server";
  tab.click({ href, source: "server" }, { metaKey: true });

  assert.deepEqual(tab.read(), { local: false, nodes: ["studio"] });
  assert.deepEqual(openTab({ address: href, inBackground: true }).read(), {
    local: false,
    nodes: ["server", "studio"],
  });
  assert.deepEqual(openTab({ address: "http://app.adi/tasks" }).read(), {
    local: false,
    nodes: ["studio"],
  });
});

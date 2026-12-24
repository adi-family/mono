/// <reference types="node" />
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";

import { act, createElement } from "react";
import { createRoot } from "react-dom/client";

import { createMachineChoice } from "./machine-choice";

/**
 * A browser whose tabs share one `localStorage` and hear of every write to it. A tab loads the
 * module once, so each choice created here stands for another tab on the same page.
 */
function openBrowser(context: TestContext) {
  const stored = new Map<string, string>();
  const onStorage = new Set<(event: { key: string }) => void>();
  const globals: Record<string, unknown> = {
    IS_REACT_ACT_ENVIRONMENT: true,
    window: {
      localStorage: {
        getItem: (key: string) => stored.get(key) ?? null,
        setItem(key: string, value: string) {
          stored.set(key, value);
          for (const listener of onStorage) listener({ key });
        },
      },
      addEventListener(type: string, listener: (event: { key: string }) => void) {
        if (type === "storage") onStorage.add(listener);
      },
      removeEventListener(_type: string, listener: (event: { key: string }) => void) {
        onStorage.delete(listener);
      },
      HTMLIFrameElement: class {},
    },
  };
  const originals = Object.keys(globals).map(
    (name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const,
  );
  Object.assign(globalThis, globals);
  const root = createRoot({
    nodeType: 1,
    tagName: "DIV",
    addEventListener() {},
    ownerDocument: { nodeType: 9, addEventListener() {} },
  } as unknown as Element);
  context.after(async () => {
    await act(async () => root.unmount());
    for (const [name, original] of originals) {
      if (original) Object.defineProperty(globalThis, name, original);
      else Reflect.deleteProperty(globalThis, name);
    }
  });
  return {
    openTab: () => createMachineChoice("page-source"),
    show: (Page: () => null) => act(async () => root.render(createElement(Page))),
  };
}

test("a new tab starts with the last machine picked, and an open one keeps its own", (context) => {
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
});

test("an open page follows the picks made in its own tab, wherever they come from", async (context) => {
  const { openTab, show } = openBrowser(context);
  const here = openTab();
  const elsewhere = openTab();
  const page = {} as { source?: string; choose: (source?: string) => void };
  await show(function Page() {
    [page.source, page.choose] = here.use();
    return null;
  });

  await act(async () => elsewhere.set("studio"));
  assert.equal(page.source, undefined);

  await act(async () => page.choose("server"));
  assert.equal(page.source, "server");
  await act(async () => here.set("studio"));
  assert.equal(page.source, "studio");
});

test("a pick holds in its tab when the browser keeps no storage", () => {
  const tab = createMachineChoice("page-source");
  tab.set("studio");
  assert.equal(tab.read(), "studio");
});

/// <reference types="node" />
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";

import { Messages } from "./settings/shared";
import { ToolsSettings } from "./settings/ToolsSettings";

/** As much of a DOM node as React draws a page with and a test reads and clicks. */
class FakeNode {
  nodeType = 1;
  namespaceURI = "http://www.w3.org/1999/xhtml";
  style = {};
  options = [];
  attributes: Record<string, string> = {};
  parentNode?: FakeNode;
  childNodes: FakeNode[] = [];
  constructor(
    readonly ownerDocument: object,
    readonly tagName: string,
    public nodeValue = "",
  ) {}
  addEventListener() {}
  select() {}
  setAttribute(name: string, value: unknown) {
    this.attributes[name] = String(value);
  }
  removeAttribute(name: string) {
    delete this.attributes[name];
  }
  append(child: FakeNode) {
    this.insertBefore(child);
  }
  appendChild(child: FakeNode) {
    this.insertBefore(child);
  }
  insertBefore(child: FakeNode, next?: FakeNode) {
    child.remove();
    child.parentNode = this;
    this.childNodes.splice(next ? this.childNodes.indexOf(next) : this.childNodes.length, 0, child);
  }
  removeChild(child: FakeNode) {
    this.childNodes.splice(this.childNodes.indexOf(child), 1);
    child.parentNode = undefined;
  }
  remove() {
    this.parentNode?.removeChild(this);
  }
  get textContent(): string {
    return this.nodeValue + this.childNodes.map((child) => child.textContent).join("");
  }
  set textContent(text: string) {
    this.childNodes = [];
    this.nodeValue = text;
  }
  find(matches: (node: FakeNode) => boolean): FakeNode | undefined {
    for (const child of this.childNodes) {
      const found = matches(child) ? child : child.find(matches);
      if (found) return found;
    }
  }
}

/** A page in a browser that copies nothing, and whose clock moves only with `pass`. */
function openPage(context: TestContext, slotPrefix: string) {
  const timers = new Map<number, { run: () => void; due: number }>();
  let now = 0;
  let lastTimer = 0;
  const document = {
    nodeType: 9,
    body: undefined as FakeNode | undefined,
    addEventListener() {},
    removeEventListener() {},
    createElement: (tag: string) => new FakeNode(document, tag),
    createElementNS: (_namespace: string, tag: string) => new FakeNode(document, tag),
    createTextNode: (text: string) => new FakeNode(document, "", text),
    execCommand: () => false,
  };
  const body = (document.body = new FakeNode(document, "body"));
  const globals: Record<string, unknown> = {
    IS_REACT_ACT_ENVIRONMENT: true,
    document,
    window: {
      HTMLIFrameElement: class {},
      setTimeout(run: () => void, ms: number) {
        timers.set((lastTimer += 1), { run, due: now + ms });
        return lastTimer;
      },
      clearTimeout: (timer: number) => timers.delete(timer),
    },
    HTMLElement: FakeNode,
    fetch: async (url: string) => ({
      ok: true,
      json: async () =>
        url.endsWith("/tools") ? { tools: [], bin_dir: "/bin" } : { projects: [] },
    }),
  };
  const originals = Object.keys(globals).map(
    (name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const,
  );
  Object.assign(globalThis, globals);
  const container = new FakeNode(document, "div");
  body.append(container);
  const root = createRoot(container as unknown as Element);
  context.after(async () => {
    await act(async () => root.unmount());
    for (const [name, original] of originals) {
      if (original) Object.defineProperty(globalThis, name, original);
      else Reflect.deleteProperty(globalThis, name);
    }
  });

  /** Does something and gives React Query, which passes answers on a turn later, time to do so. */
  async function step(action: () => unknown) {
    await act(async () => void action());
    for (let turn = 0; turn < 3; turn += 1)
      await act(() => new Promise<void>((resolve) => setTimeout(resolve, 0)));
  }
  const slot = (message: string) =>
    body.find((node) => node.attributes["data-slot"] === `${slotPrefix}-${message}`);
  /** React hears of events only from a real DOM, so this calls what it drew the node with. */
  const send = (node: FakeNode | undefined, handler: string) =>
    step(() => {
      const [, props] = Object.entries(node!).find(([key]) => key.startsWith("__reactProps$"))!;
      props[handler]({});
    });
  return {
    draw: (page: ReactNode) => step(() => root.render(page)),
    pass: (ms: number) =>
      step(() => {
        now += ms;
        for (const [timer, { run, due }] of timers) if (due <= now && timers.delete(timer)) run();
      }),
    click: (label: string) =>
      send(
        body.find(
          ({ tagName, textContent, attributes }) =>
            tagName === "button" && (attributes["aria-label"] ?? textContent) === label,
        ),
        "onClick",
      ),
    point: (at: "onMouseEnter" | "onMouseLeave") => send(slot("notice"), at),
    notice: () => slot("notice")?.textContent,
    error: () => slot("error")?.textContent,
  };
}

test("a notice hides itself in time, however often its page is drawn meanwhile", async (context) => {
  const page = openPage(context, "page");
  let notice: string | null = "Saved.";
  const draw = () =>
    page.draw(
      <Messages
        actions={{ notice, error: null, clear: () => (notice = null) }}
        slotPrefix="page"
      />,
    );
  await draw();
  await page.pass(3000);
  await draw();
  await page.pass(1999);
  assert.equal(page.notice(), "Saved.");
  await page.pass(1);
  assert.equal(page.notice(), undefined);
  assert.equal(notice, null, "its page has forgotten it, so it can come again");
});

test("a notice stays while the pointer is on it", async (context) => {
  const page = openPage(context, "page");
  await page.draw(
    <Messages actions={{ notice: "Saved.", error: null, clear() {} }} slotPrefix="page" />,
  );
  await page.pass(3000);
  await page.point("onMouseEnter");
  await page.pass(60_000);
  assert.equal(page.notice(), "Saved.");
  await page.point("onMouseLeave");
  await page.pass(4999);
  assert.equal(page.notice(), "Saved.");
  await page.pass(1);
  assert.equal(page.notice(), undefined);
});

test("an error that comes while a notice is shown stays long enough to be read", async (context) => {
  const page = openPage(context, "page");
  let notice: string | null = "Saved.";
  let error: string | null = null;
  // Several pages forget both messages, whichever of them was dismissed or has hidden itself.
  const clear = () => (notice = error = null);
  const draw = () => page.draw(<Messages actions={{ notice, error, clear }} slotPrefix="page" />);
  await draw();
  await page.pass(4800);
  error = "Failed to fetch";
  await draw();
  await page.pass(4999);
  await draw();
  assert.equal(page.error(), "Failed to fetch");
});

test("only the message that is dismissed is forgotten", async (context) => {
  const page = openPage(context, "page");
  const cleared: string[] = [];
  await page.draw(
    <Messages
      actions={{
        notice: "Renamed.",
        error: "One link is broken.",
        clear: (message) => cleared.push(message),
      }}
      slotPrefix="page"
    />,
  );
  await page.click("Dismiss error");
  assert.deepEqual([page.notice(), page.error(), cleared], ["Renamed.", undefined, ["error"]]);
  await page.click("Dismiss notice");
  assert.deepEqual([page.notice(), cleared], [undefined, ["error", "notice"]]);
});

test("the tools page says every time that copying failed", async (context) => {
  const page = openPage(context, "tools");
  await page.draw(
    <QueryClientProvider client={new QueryClient()}>
      <MemoryRouter>
        <ToolsSettings />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  for (let attempt = 0; attempt < 2; attempt += 1) {
    await page.click("Copy path");
    assert.equal(page.error(), "Could not copy PATH directory to clipboard.");
    await page.click("Dismiss error");
    assert.equal(page.error(), undefined);
  }
});

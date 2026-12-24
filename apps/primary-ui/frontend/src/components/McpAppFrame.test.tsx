/// <reference types="node" />
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";

import { act } from "react";
import { createRoot } from "react-dom/client";

import { InlineSnippetFrame } from "./McpAppFrame";

type Listener = (event: object) => void;
type Message = { params?: { displayMode?: string } };

/** The height that the page's layout gives an iframe without one of its own. */
const EXPANDED = 868;

/** As much of a DOM node as React draws the frame with and a test reads back. */
class FakeNode {
  namespaceURI = "http://www.w3.org/1999/xhtml";
  style: { height?: string } = {};
  attributes: Record<string, string> = {};
  parentNode?: FakeNode;
  childNodes: FakeNode[] = [];
  listeners: [type: string, listener: Listener][] = [];
  /** How often an iframe loaded its document: once each time that it is put into the page. */
  loads = 0;
  received: Message[] = [];
  contentWindow = { postMessage: (message: Message) => this.received.push(message) };
  constructor(
    readonly ownerDocument: object,
    readonly tagName: string,
    readonly nodeType = 1,
    public nodeValue = "",
  ) {}
  get clientHeight() {
    return parseInt(this.style.height || String(EXPANDED));
  }
  addEventListener(type: string, listener: Listener) {
    this.listeners.push([type, listener]);
  }
  setAttribute(name: string, value: string) {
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
    const iframe = child.find((node) => node.tagName === "iframe");
    if (iframe && this.isInPage) iframe.loads += 1;
  }
  removeChild(child: FakeNode) {
    this.childNodes.splice(this.childNodes.indexOf(child), 1);
    child.parentNode = undefined;
  }
  set textContent(text: string) {
    this.childNodes = [];
    this.nodeValue = text;
  }
  get isInPage(): boolean {
    return this.parentNode ? this.parentNode.isInPage : this.tagName === "page";
  }
  find(matches: (node: FakeNode) => boolean): FakeNode | undefined {
    if (matches(this)) return this;
    for (const child of this.childNodes) {
      const found = child.find(matches);
      if (found) return found;
    }
  }
  click() {
    for (let node: FakeNode | undefined = this; node; node = node.parentNode)
      for (const [type, listener] of node.listeners)
        if (type === "click") listener({ type, target: this, preventDefault() {} });
  }
}

/** Shows a form in a message, 210px tall by its own report, on a page whose clock a test moves. */
async function openForm(context: TestContext) {
  let listeners: [type: string, listener: Listener][] = [];
  let lastTimer = 0;
  const timers = new Map<number, () => void>();
  const document = {
    nodeType: 9,
    documentElement: { classList: { contains: () => false }, dataset: { theme: "dark" } },
    addEventListener() {},
    removeEventListener() {},
    createElement: (tag: string) => new FakeNode(document, tag),
    createElementNS: (_namespace: string, tag: string) => new FakeNode(document, tag),
    createTextNode: (text: string) => new FakeNode(document, "", 3, text),
  };
  const globals: Record<string, unknown> = {
    IS_REACT_ACT_ENVIRONMENT: true,
    document,
    window: {
      HTMLIFrameElement: class {},
      getSelection: () => null,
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
  };
  const originals = Object.keys(globals).map(
    (name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const,
  );
  Object.assign(globalThis, globals);

  const page = new FakeNode(document, "page");
  const root = createRoot(page as unknown as Element);
  context.after(async () => {
    await act(async () => root.unmount());
    for (const [name, original] of originals) {
      if (original) Object.defineProperty(globalThis, name, original);
      else Reflect.deleteProperty(globalThis, name);
    }
  });

  const at = (what: string, matches: (node: FakeNode) => boolean) => {
    const node = page.find(matches);
    assert.ok(node, `the page has ${what}`);
    return node;
  };
  const iframe = () => at("an iframe", (node) => node.tagName === "iframe");
  const dispatch = (type: string, event: object) =>
    act(async () => {
      for (const [each, listener] of listeners) if (each === type) listener(event);
    });
  const send = (method: string, params: object, id?: string) =>
    dispatch("message", {
      source: iframe().contentWindow,
      data: { jsonrpc: "2.0", id, method, params },
    });
  const report = (height: number) => send("ui/notifications/size-changed", { height });

  await act(async () => root.render(<InlineSnippetFrame title="Order" html="<form></form>" />));
  const newHeight = iframe().clientHeight;
  await send("ui/notifications/initialized", {});
  await report(210);
  return {
    /** The height of the iframe before the app has reported one. */
    newHeight,
    iframe,
    report,
    isExpanded: () => page.find((node) => node.attributes.role === "dialog") !== undefined,
    press: (label: string) =>
      act(async () => at(label, (node) => node.attributes["aria-label"] === label).click()),
    clickBeside: () =>
      act(async () => at("a backdrop", (node) => /inset-0/.test(node.attributes.class)).click()),
    pressEscape: () => dispatch("keydown", { key: "Escape", preventDefault() {} }),
    /** What the app does to change its own display mode. */
    ask: (mode: string) => send("ui/request-display-mode", { mode }, mode),
    /** Lets every wait that the page is in run out. */
    wait: () =>
      act(async () => {
        for (const [timer, run] of [...timers]) if (timers.delete(timer)) run();
      }),
  };
}

test("a snippet knows the height of a new frame", async (context) => {
  const { iframe, newHeight } = await openForm(context);
  assert.match(iframe().attributes.srcDoc, new RegExp(`min-height:${newHeight}px !important`));
});

test("a view that is reloaded starts in a frame of the height that a new one has", async (context) => {
  const page = await openForm(context);
  const iframe = page.iframe();
  assert.notEqual(iframe.clientHeight, page.newHeight);
  await page.press("Reload view");
  assert.notEqual(page.iframe(), iframe);
  assert.equal(page.iframe().clientHeight, page.newHeight);
});

test("a view keeps its document and its height, however it is expanded and closed", async (context) => {
  const page = await openForm(context);
  const iframe = page.iframe();
  const expand = () => page.press("Expand view");
  for (const [way, open, close] of [
    ["with its button", expand, () => page.press("Exit fullscreen")],
    ["with Escape", expand, page.pressEscape],
    ["with a click beside it", expand, page.clickBeside],
    ["by the app", () => page.ask("fullscreen"), () => page.ask("inline")],
  ] as const) {
    iframe.received = [];
    for (const [change, expanded, height] of [
      [open, true, EXPANDED],
      [close, false, 210],
    ] as const) {
      await change();
      await page.wait();
      assert.equal(page.iframe(), iframe, `expanded or closed ${way}, it is the same iframe`);
      assert.equal(iframe.loads, 1, `expanded or closed ${way}, it does not load again`);
      assert.equal(page.isExpanded(), expanded);
      assert.equal(iframe.clientHeight, height);
    }
    const modes = iframe.received.flatMap(({ params }) => params?.displayMode ?? []);
    assert.deepEqual(modes, ["fullscreen", "inline"]);
  }
});

for (const [what, whileExpanded, afterwards, height] of [
  ["grew while it was expanded, and does not say so again", 520, [], 520],
  ["got shorter while it filled the expanded frame", EXPANDED, [120], 120],
  ["got shorter, but measures the expanded frame once more", EXPANDED, [EXPANDED, 120], 120],
  ["fills its frame, and is not told of the smaller one yet", EXPANDED, [EXPANDED], 210],
] as const) {
  test(`the height of a closed view that ${what}`, async (context) => {
    const page = await openForm(context);
    await page.press("Expand view");
    await page.report(whileExpanded);
    await page.press("Exit fullscreen");
    for (const reported of afterwards) await page.report(reported);
    await page.wait();
    assert.equal(page.iframe().clientHeight, height);
  });
}

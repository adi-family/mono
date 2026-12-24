/// <reference types="node" />
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, type ReactElement } from "react";
import { createRoot } from "react-dom/client";

import { MCP_APP_MIME, mcpAppResourceKey } from "../lib/mcp-apps";
import { InlineSnippetFrame, McpAppFrame } from "./McpAppFrame";

type Listener = (event: object) => void;
type Message = { params?: { displayMode?: string } };

/** The height that the page's layout gives an iframe without one of its own. */
const EXPANDED = 868;

/** As much of a DOM node as React draws the frame with and a test reads back. */
class FakeNode {
  namespaceURI = "http://www.w3.org/1999/xhtml";
  style: { height?: string; marginBottom?: string } = {};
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
  /** What the node takes up on the page. */
  get outerHeight() {
    return this.clientHeight + parseInt(this.style.marginBottom || "0");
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

/** Shows `view` in a message, on a page whose clock a test moves. */
async function openView(context: TestContext, view: ReactElement) {
  let listeners: [type: string, listener: Listener][] = [];
  let lastTimer = 0;
  const timers = new Map<number, { run: () => void; delay: number }>();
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
      setTimeout(run: () => void, delay: number) {
        timers.set((lastTimer += 1), { run, delay });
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

  await act(async () => root.render(view));
  const newHeight = iframe().clientHeight;
  await send("ui/notifications/initialized", {});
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
    /** Lets every wait that the page is in run out, or each of at most `ms`. */
    wait: (ms = Infinity) =>
      act(async () => {
        for (const [timer, { run, delay }] of [...timers])
          if (delay <= ms && timers.delete(timer)) run();
      }),
  };
}

/** Shows a form, 210px tall by its own report. */
async function openForm(context: TestContext) {
  const form = <InlineSnippetFrame title="Order" html="<form></form>" />;
  const page = await openView(context, form);
  await page.report(210);
  return page;
}

/**
 * Shows an app of an MCP server, in which the page has no script. `measure` gives the height that it
 * has in a frame. Like one built with the MCP Apps SDK, it reports that only if it is another one
 * than the last, but one written by hand may do so in several `copies`.
 */
async function openApp(context: TestContext, measure: (frame: number) => number, copies = 1) {
  const resources = new QueryClient();
  const uri = "ui://shop/order";
  const resource = { uri, mime_type: MCP_APP_MIME, html: "<form></form>" };
  for (const reloads of [0, 1])
    resources.setQueryData([...mcpAppResourceKey("shop", uri), reloads], resource);
  const page = await openView(
    context,
    <QueryClientProvider client={resources}>
      <McpAppFrame serverId="shop" resourceUri={uri} toolName="order" />
    </QueryClientProvider>,
  );
  context.after(() => resources.clear());
  let last = 0;
  const onTheirWay: number[] = [];
  /** Lets the app see the frame as it is now. The page has not heard of its answer yet. */
  const look = () => {
    const height = measure(page.iframe().clientHeight);
    if (height !== last) onTheirWay.push(...Array<number>(copies).fill(height));
    last = height;
  };
  return {
    ...page,
    look,
    /** Lets the page hear of each height, and the app see each frame, until nothing changes. */
    async settle() {
      look();
      for (let pass = 0; onTheirWay.length > 0; pass += 1) {
        assert.ok(pass < 20, "the frame and the app come to rest");
        await page.report(onTheirWay.shift()!);
        look();
      }
    },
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
    assert.equal(page.iframe().clientHeight, 210, "a snippet is left to measure itself");
    for (const reported of afterwards) await page.report(reported);
    await page.wait();
    assert.equal(page.iframe().clientHeight, height);
  });
}

const fillsAnyFrame = (content: number, frame: number) => Math.max(content, frame);
const fillsExpandedFrame = (content: number, frame: number) =>
  frame === EXPANDED ? frame : content;
const scrollsInAnyFrame = (_content: number, frame: number) => frame;

for (const [what, measure, before, content, after] of [
  ["fills any frame, and got shorter", fillsAnyFrame, 500, 120, 120],
  ["fills any frame, and got taller", fillsAnyFrame, 500, 700, 700],
  ["fills any frame, and is as before", fillsAnyFrame, 500, 500, 500],
  ["fills the expanded frame only", fillsExpandedFrame, 500, 120, 120],
  ["scrolls in any frame", scrollsInAnyFrame, 400, 900, 400],
] as const) {
  for (const [how, isLate, copies] of [
    ["at once", false, 1],
    ["at once, and twice", false, 2],
    ["after the page has stopped waiting", true, 1],
    ["after the page has stopped waiting, and twice", true, 2],
  ] as const) {
    test(`the height of a closed app that ${what}, if it answers ${how}`, async (context) => {
      let current: number = before;
      const page = await openApp(context, (frame) => measure(current, frame), copies);
      await page.report(before);
      await page.settle();
      const iframe = page.iframe();
      await page.press("Expand view");
      await page.settle();
      current = content;
      await page.settle();
      await page.press("Exit fullscreen");
      if (isLate) {
        page.look();
        await page.wait();
      }
      assert.equal(iframe.outerHeight, before, "until it answers, the page does not jump");
      await page.settle();
      assert.equal(iframe.clientHeight, after);
      assert.equal(iframe.outerHeight, after);
      await page.wait();
      await page.settle();
      assert.equal(iframe.clientHeight, after);
      assert.equal(page.iframe(), iframe);
      assert.equal(iframe.loads, 1);
    });
  }
}

test("a closed app that does not answer gets the height from before", async (context) => {
  const page = await openApp(context, () => 0);
  await page.report(500);
  await page.press("Expand view");
  await page.report(EXPANDED);
  await page.press("Exit fullscreen");
  await page.wait(250);
  assert.notEqual(page.iframe().clientHeight, 500, "a slow app has more time");
  await page.wait();
  assert.equal(page.iframe().clientHeight, 500);
});

test("a closed app is not measured if it told the height of its content", async (context) => {
  const page = await openApp(context, () => 0);
  await page.report(500);
  await page.press("Expand view");
  await page.report(600);
  await page.press("Exit fullscreen");
  assert.equal(page.iframe().clientHeight, 500);
  await page.wait(250);
  assert.equal(page.iframe().clientHeight, 600);
});

test("a closed app gets each height that it asks for, also one from before", async (context) => {
  let content = 500;
  const page = await openApp(context, (frame) => fillsExpandedFrame(content, frame));
  await page.settle();
  await page.press("Expand view");
  await page.settle();
  await page.press("Exit fullscreen");
  for (content of [120, 500, 120, 500]) {
    await page.settle();
    assert.equal(page.iframe().clientHeight, content);
  }
});

test("a closed app that answered late gets the height from before when it needs it", async (context) => {
  let content = 500;
  const page = await openApp(context, (frame) => fillsAnyFrame(content, frame));
  await page.settle();
  await page.press("Expand view");
  await page.settle();
  content = 120;
  await page.press("Exit fullscreen");
  page.look();
  await page.wait();
  for (content of [120, 500]) {
    await page.settle();
    assert.equal(page.iframe().clientHeight, content);
  }
});

test("an app that is reloaded while it is measured starts in a frame of a new one's height", async (context) => {
  const page = await openApp(context, (frame) => fillsAnyFrame(500, frame));
  await page.settle();
  await page.press("Expand view");
  await page.settle();
  await page.press("Exit fullscreen");
  assert.notEqual(page.iframe().clientHeight, 500);
  await page.press("Reload view");
  assert.equal(page.iframe().clientHeight, page.newHeight);
});

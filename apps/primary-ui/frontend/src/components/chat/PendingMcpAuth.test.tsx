/// <reference types="node" />
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";

import { act } from "react";
import { createRoot } from "react-dom/client";

import type { McpOAuthStarted } from "../../lib/agents";
import { PendingMcpAuth } from "./PendingMcpAuth";

const minute = 60_000;
const startedAs = (state: string): McpOAuthStarted => ({
  authorize_url: `https://provider.example/authorize?state=${state}`,
  redirect_uri: "http://127.0.0.1:50123/callback",
});
const linkTo = (state: string) => ({
  text: "Open the sign-in page",
  href: startedAs(state).authorize_url,
  target: "_blank",
  rel: "noopener noreferrer",
});

type Listener = (event: object) => void;

/** As much of a DOM node as React draws the card with and a test reads and clicks. */
class FakeNode {
  nodeType = 1;
  namespaceURI = "http://www.w3.org/1999/xhtml";
  style = {};
  attributes: Record<string, string> = {};
  parentNode?: FakeNode;
  childNodes: FakeNode[] = [];
  clickListeners: Listener[] = [];
  constructor(
    readonly ownerDocument: object,
    readonly tagName: string,
    public nodeValue = "",
  ) {}
  addEventListener(type: string, listener: Listener) {
    if (type === "click") this.clickListeners.push(listener);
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
  all(tagName: string): FakeNode[] {
    return this.childNodes.flatMap((child) => [
      ...(child.tagName === tagName ? [child] : []),
      ...child.all(tagName),
    ]);
  }
  click() {
    for (let node: FakeNode | undefined = this; node; node = node.parentNode)
      for (const listener of node.clickListeners) listener({ type: "click", target: this });
  }
}

/**
 * Opens the card of a sign-in to a tool server, in a browser that answers `window.open` with `tab`
 * and whose clock moves only with `pass`.
 */
async function openCard(context: TestContext, tab: object | null = null) {
  const timers = new Map<number, { run: () => void; due: number }>();
  let now = 0;
  let lastTimer = 0;
  const stopTimer = (timer: number) => timers.delete(timer);
  const unanswered: ((body: object) => void)[] = [];

  const document = {
    nodeType: 9,
    addEventListener() {},
    removeEventListener() {},
    createElement: (tag: string) => new FakeNode(document, tag),
    createElementNS: (_namespace: string, tag: string) => new FakeNode(document, tag),
    createTextNode: (text: string) => new FakeNode(document, "", text),
  };
  const globals: Record<string, unknown> = {
    IS_REACT_ACT_ENVIRONMENT: true,
    document,
    window: {
      HTMLIFrameElement: class {},
      clearTimeout: stopTimer,
      open(...asked: string[]) {
        card.opened.push(asked);
        return tab;
      },
    },
    setTimeout(run: () => void, ms = 0) {
      timers.set((lastTimer += 1), { run, due: now + ms });
      return lastTimer;
    },
    clearTimeout: stopTimer,
    fetch: async (url: string, init?: RequestInit) => {
      assert.match(url, /\/mcp\/oauth\/start$/);
      card.asked.push(JSON.parse(String(init?.body)));
      const body = await new Promise<object>((resolve) => unanswered.push(resolve));
      return { ok: !("error" in body), json: async () => body };
    },
  };
  const originals = Object.keys(globals).map(
    (name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const,
  );
  Object.assign(globalThis, globals);

  const page = new FakeNode(document, "div");
  const root = createRoot(page as unknown as Element);
  context.after(async () => {
    await act(async () => root.unmount());
    assert.equal(timers.size, 0, "a card that is gone leaves nothing running");
    for (const [name, original] of originals) {
      if (original) Object.defineProperty(globalThis, name, original);
      else Reflect.deleteProperty(globalThis, name);
    }
  });

  const button = (label: string) => {
    const found = page.all("button").find((node) => node.textContent === label);
    assert.ok(found, `the card has a button ${label}`);
    return found;
  };
  const card = {
    /** What the machine was asked to start a sign-in for, in order. */
    asked: [] as object[],
    /** What the page had the browser open, in order. */
    opened: [] as string[][],
    links: () =>
      page.all("a").map(({ textContent, attributes: { href, target, rel } }) => ({
        text: textContent,
        href,
        target,
        rel,
      })),
    text: () => page.textContent,
    offers: (label: string) => !("disabled" in button(label).attributes),
    click: (label: string) => act(async () => button(label).click()),
    /** Has the machine answer the oldest request that waits. */
    answer: (body: McpOAuthStarted | { error: string }) =>
      act(async () => {
        unanswered.shift()!(body);
        await new Promise((resolve) => setImmediate(resolve));
      }),
    /** Moves the clock on, and runs what is due by then. */
    pass: (ms: number) =>
      act(async () => {
        now += ms;
        for (const [timer, { run, due }] of timers)
          if (due <= now) {
            timers.delete(timer);
            run();
          }
      }),
  };

  await act(async () =>
    root.render(
      <PendingMcpAuth
        item={{
          id: "w-1",
          note: "Sign in to go on.",
          summary: "",
          mcpAuth: { server: "product-hunt", serverName: "Product Hunt", agent: "scout" },
        }}
        cancelling={false}
        onCancel={() => {}}
      />,
    ),
  );
  return card;
}

for (const { answers, tab } of [
  { answers: "null", tab: null },
  { answers: "a window", tab: {} },
])
  test(`the card leads to a sign-in the browser answered with ${answers}`, async (context) => {
    const card = await openCard(context, tab);
    assert.deepEqual(card.links(), []);
    await card.click("Sign in to Product Hunt");
    assert.deepEqual(card.asked, [{ id: "product-hunt", agent: "scout" }]);

    await card.answer(startedAs("s-1"));
    assert.deepEqual(card.opened, [[startedAs("s-1").authorize_url, "_blank", "noopener"]]);
    assert.deepEqual(card.links(), [linkTo("s-1")]);
    assert.match(card.text(), /If no page opened, your browser blocked it/);
  });

test("a sign-in that was refused at the provider can be started again", async (context) => {
  const card = await openCard(context);
  await card.click("Sign in to Product Hunt");
  await card.answer(startedAs("s-1"));
  await card.click("Start again");
  assert.equal(card.asked.length, 2, "the machine has stopped waiting for the first one");
  assert.deepEqual(card.links(), []);
  assert.equal(card.offers("Starting…"), false);

  await card.answer(startedAs("s-2"));
  assert.equal(card.opened.length, 2);
  assert.deepEqual(card.links(), [linkTo("s-2")]);
});

test("the card leads to a sign-in only as long as the machine waits for it", async (context) => {
  const card = await openCard(context);
  await card.click("Sign in to Product Hunt");
  await card.answer(startedAs("s-1"));
  await card.pass(4 * minute);
  await card.click("Start again");
  await card.answer(startedAs("s-2"));
  await card.pass(4 * minute);
  assert.deepEqual(card.links(), [linkTo("s-2")], "the second one has five minutes of its own");

  await card.pass(minute);
  assert.deepEqual(card.links(), []);
  assert.match(card.text(), /not finished within 5 minutes/);
  await card.click("Sign in to Product Hunt");
  assert.doesNotMatch(card.text(), /not finished/);
  await card.answer(startedAs("s-3"));
  assert.deepEqual(card.links(), [linkTo("s-3")]);
});

test("a sign-in the machine could not start can be tried again", async (context) => {
  const card = await openCard(context);
  await card.click("Sign in to Product Hunt");
  await card.answer({ error: "could not discover the authorization server" });
  assert.match(card.text(), /could not discover the authorization server/);
  assert.deepEqual([card.opened, card.links()], [[], []]);

  await card.click("Sign in to Product Hunt");
  assert.doesNotMatch(card.text(), /could not discover/);
  await card.answer(startedAs("s-1"));
  assert.deepEqual(card.links(), [linkTo("s-1")]);
});

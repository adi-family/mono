/// <reference types="node" />
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";

import type { OAuthFlowStatus, StartedOAuthFlow } from "../../lib/secrets";
import { NewSecretForm } from "./SecretEditor";

const started: StartedOAuthFlow = {
  flow_id: "f-1",
  authorize_url: "https://provider.example/authorize?client_id=c-1&state=s-1",
  callback_url: "https://relay.example/c/1",
};
const atTheClick = ["about:blank", "_blank"];
const linked = [{ href: started.authorize_url, rel: "noopener noreferrer" }];

type Listener = (event: object) => void;

/** As much of a DOM node as React draws the form with and a test reads, clicks and fills in. */
class FakeNode {
  nodeType = 1;
  namespaceURI = "http://www.w3.org/1999/xhtml";
  style = {};
  options = [];
  attributes: Record<string, string> = {};
  parentNode?: FakeNode;
  childNodes: FakeNode[] = [];
  listeners: [type: string, listener: Listener][] = [];
  constructor(
    readonly ownerDocument: object,
    readonly tagName: string,
    public nodeValue = "",
  ) {}
  addEventListener(type: string, listener: Listener) {
    this.listeners.push([type, listener]);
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
  findAll(matches: (node: FakeNode) => boolean): FakeNode[] {
    return this.childNodes.flatMap((child) => [
      ...(matches(child) ? [child] : []),
      ...child.findAll(matches),
    ]);
  }
  click() {
    for (let node: FakeNode | undefined = this; node; node = node.parentNode)
      for (const [type, listener] of node.listeners)
        if (type === "click") listener({ type, target: this, button: 0, preventDefault() {} });
  }
  /** React hears typing only from a real DOM, so this calls what it drew the node with. */
  enter(value: string) {
    const [, props] = Object.entries(this).find(([key]) => key.startsWith("__reactProps$"))!;
    props.onChange({ target: { name: props.name, value } });
  }
}

/** A tab as the browser opens it at the click, on a blank page of the panel's own. */
function blankTab() {
  const tab = {
    /** What a page in this tab can reach the panel by. */
    opener: {} as object | null,
    /** The addresses the tab was led to, and what its opener was by then. */
    led: [] as { to: string; opener: object | null }[],
    closed: 0,
    location: {
      set href(to: string) {
        tab.led.push({ to, opener: tab.opener });
      },
    },
    close() {
      tab.closed += 1;
    },
  };
  return tab;
}

/**
 * Opens the form of a secret that comes through the callback relay, in a browser that answers
 * `window.open` with `tab` and whose clock moves only with `pass`.
 */
async function openRelayForm(context: TestContext, tab: object | null) {
  const timers = new Map<number, { run: () => void; due: number }>();
  let now = 0;
  let lastTimer = 0;
  const stopTimer = (timer: number) => timers.delete(timer);
  let answer!: (body: StartedOAuthFlow | { error: string }) => void;
  const start = new Promise<object>((resolve) => (answer = resolve));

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
        form.opened.push(asked);
        return tab;
      },
    },
    setTimeout(run: () => void, ms = 0) {
      timers.set((lastTimer += 1), { run, due: now + ms });
      return lastTimer;
    },
    clearTimeout: stopTimer,
    fetch: async (url: string) => {
      const body = url.endsWith("/oauth/start")
        ? await start
        : url.endsWith("/oauth/status?flow=f-1")
          ? form.status
          : { projects: [] };
      return { ok: !("error" in body), json: async () => body };
    },
  };
  const originals = Object.keys(globals).map(
    (name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const,
  );
  Object.assign(globalThis, globals);
  const { now: realNow } = Date;
  Date.now = () => now;

  const page = new FakeNode(document, "div");
  const root = createRoot(page as unknown as Element);
  context.after(async () => {
    await act(async () => root.unmount());
    Date.now = realNow;
    for (const [name, original] of originals) {
      if (original) Object.defineProperty(globalThis, name, original);
      else Reflect.deleteProperty(globalThis, name);
    }
  });

  const find = (what: string, matches: (node: FakeNode) => boolean) => {
    const [node] = page.findAll(matches);
    assert.ok(node, `the form has ${what}`);
    return node;
  };
  const button = (label: string) =>
    find(`a button ${label}`, (node) => node.tagName === "button" && node.textContent === label);
  /** Moves the clock on, and lets what came due by then run its course. */
  const pass = (ms: number) =>
    act(async () => {
      const end = now + ms;
      for (;;) {
        await new Promise((resolve) => setImmediate(resolve));
        const [next] = [...timers].sort(([, a], [, b]) => a.due - b.due);
        if (!next || next[1].due > end) break;
        timers.delete(next[0]);
        now = next[1].due;
        next[1].run();
      }
      now = end;
    });
  const form = {
    /** What the page had the browser open, in order. */
    opened: [] as string[][],
    /** What the machine says about the sign-in when it is asked. */
    status: { status: "pending" } as OAuthFlowStatus | { error: string },
    /** The addresses the form links to in a new tab. */
    links: () =>
      page
        .findAll((node) => node.attributes.target === "_blank")
        .map(({ attributes: { href, rel } }) => ({ href, rel })),
    text: () => page.textContent,
    offers: (label: string) => !("disabled" in button(label).attributes),
    async click(label: string) {
      await act(async () => button(label).click());
      await pass(0);
    },
    pass,
    /** Has the machine answer the request to start the sign-in. */
    async answer(body: Parameters<typeof answer>[0]) {
      answer(body);
      await pass(0);
    },
  };

  await act(async () =>
    root.render(
      <QueryClientProvider client={new QueryClient()}>
        <MemoryRouter>
          <NewSecretForm
            secrets={[]}
            initialProject={null}
            busy={false}
            error={null}
            onSave={async () => true}
            onAuthorize={() => {}}
          />
        </MemoryRouter>
      </QueryClientProvider>,
    ),
  );
  await form.click("Callback relay");
  await act(async () =>
    find("a name", (node) => node.attributes.placeholder === "API_KEY").enter("X_TOKEN"),
  );
  return form;
}

test("a sign-in that got no tab at the click is opened once its address is known", async (context) => {
  const form = await openRelayForm(context, null);
  await form.click("Connect X");
  assert.deepEqual(form.opened, [atTheClick]);
  assert.deepEqual(form.links(), []);

  await form.answer(started);
  assert.deepEqual(form.opened, [atTheClick, [started.authorize_url, "_blank", "noopener"]]);
  assert.match(form.text(), /Waiting for sign-in…/);
  assert.deepEqual(form.links(), linked, "the browser may have blocked that one too");
});

test("a tab opened at the click is led to the sign-in, whose page cannot reach the panel", async (context) => {
  const tab = blankTab();
  const form = await openRelayForm(context, tab);
  await form.click("Connect X");
  await form.answer(started);
  assert.deepEqual(tab.led, [{ to: started.authorize_url, opener: null }]);
  assert.deepEqual(form.opened, [atTheClick], "no other tab is opened");
  assert.deepEqual(form.links(), linked, "the tab may be closed by mistake");
});

test("a sign-in at anything but a web address is not opened", async (context) => {
  const tab = blankTab();
  const form = await openRelayForm(context, tab);
  await form.click("Connect X");
  // In a page of the panel's own, this would run as the panel.
  await form.answer({ ...started, authorize_url: "javascript:void 0" });
  assert.deepEqual(tab.led, []);
  assert.equal(tab.closed, 1);
  assert.match(form.text(), /Error: The machine gave no web address to sign in at\./);
  assert.deepEqual(form.links(), []);
  assert.equal(form.offers("Connect X"), true);
});

for (const { status, says } of [
  { status: { status: "done", name: "X_TOKEN" }, says: /Connected — stored as X_TOKEN\./ },
  { status: { status: "error", message: "access_denied" }, says: /Error: access_denied/ },
  { status: { status: "unknown" }, says: /Lost track of this sign-in\./ },
] as const)
  test(`the form links to the sign-in until it hears ${JSON.stringify(status)}`, async (context) => {
    const form = await openRelayForm(context, null);
    await form.click("Connect X");
    await form.answer(started);
    for (const open of ["pending", "exchanging"] as const) {
      form.status = { status: open };
      await form.pass(1500);
      assert.deepEqual(form.links(), linked, open);
      assert.equal(form.offers("Connect X"), false);
    }

    form.status = status;
    await form.pass(1500);
    assert.match(form.text(), says);
    assert.deepEqual(form.links(), []);
    assert.equal(form.offers("Connect X"), true);
    assert.equal(form.opened.length, 2, "nothing was opened while it waited");
  });

test("a sign-in is stored although the machine gave no answer about it for a while", async (context) => {
  const form = await openRelayForm(context, null);
  await form.click("Connect X");
  await form.answer(started);
  form.status = { error: "studio did not answer in time" };
  await form.pass(15 * 60_000);
  assert.match(
    form.text(),
    /Waiting for sign-in… The last check failed \(studio did not answer in time\)\./,
  );
  assert.deepEqual(form.links(), linked);
  assert.equal(form.offers("Connect X"), false);

  form.status = { status: "pending" };
  await form.pass(1500);
  assert.doesNotMatch(form.text(), /The last check failed/);
  form.status = { status: "done", name: "X_TOKEN" };
  await form.pass(1500);
  assert.match(form.text(), /Connected — stored as X_TOKEN\./);
});

test("the form stops waiting when the sign-in's time is over and the machine gives no answer", async (context) => {
  const form = await openRelayForm(context, null);
  await form.click("Connect X");
  await form.answer(started);
  // A machine that was asleep meanwhile did not count that time, and waits for longer.
  await form.pass(60 * 60_000);
  assert.deepEqual(form.links(), linked);
  assert.equal(form.offers("Connect X"), false);

  form.status = { error: "studio did not answer in time" };
  await form.pass(1500);
  assert.match(
    form.text(),
    /Stopped waiting for this sign-in\. The last check failed \(studio did not answer in time\)\./,
  );
  assert.deepEqual(form.links(), []);
  assert.equal(form.offers("Connect X"), true);
});

test("the form that comes back after another kind of value links to no earlier sign-in", async (context) => {
  const form = await openRelayForm(context, null);
  await form.click("Connect X");
  await form.answer(started);
  await form.click("Typed value");
  await form.click("Callback relay");
  await form.pass(1500);
  assert.deepEqual(form.links(), []);
  assert.equal(form.offers("Connect X"), true);
});

test("a sign-in the machine refuses closes the tab it got", async (context) => {
  const tab = blankTab();
  const form = await openRelayForm(context, tab);
  await form.click("Connect X");
  await form.answer({ error: "X_CLIENT_ID is not set" });
  assert.match(form.text(), /Error: X_CLIENT_ID is not set/);
  assert.equal(tab.closed, 1);
  assert.deepEqual(form.opened, [atTheClick]);
  assert.deepEqual(form.links(), []);
});

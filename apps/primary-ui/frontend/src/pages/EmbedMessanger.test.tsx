/// <reference types="node" />
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";

import { EmbedMessanger } from "./EmbedMessanger";

type Listener = (event: object) => void;

/** As much of a DOM node as React and the composer draw the page with and a test reads back. */
class FakeNode {
  namespaceURI = "http://www.w3.org/1999/xhtml";
  style = {};
  dataset = {};
  value = "";
  attributes: Record<string, string> = {};
  parentNode?: FakeNode;
  childNodes: FakeNode[] = [];
  listeners: [type: string, listener: Listener][] = [];
  constructor(
    readonly ownerDocument: object,
    readonly tagName: string,
    readonly nodeType = 1,
    public nodeValue = "",
  ) {}
  addEventListener(type: string, listener: Listener) {
    this.listeners.push([type, listener]);
  }
  setAttribute(name: string, value: string | boolean) {
    this.attributes[name] = String(value);
  }
  removeAttribute(name: string) {
    delete this.attributes[name];
  }
  /** The composer looks for its input to focus it, which nothing here depends on. */
  querySelector() {}
  scrollTo() {}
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
  /** Of a fragment, it is the children that move in. */
  replaceChildren(...nodes: FakeNode[]) {
    this.childNodes = [];
    for (const node of nodes)
      for (const child of node.nodeType === 11 ? [...node.childNodes] : [node])
        this.appendChild(child);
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
  fire(type: string) {
    for (let node: FakeNode | undefined = this; node; node = node.parentNode)
      for (const [each, listener] of node.listeners)
        if (each === type) listener({ type, target: this, preventDefault() {} });
  }
}

const thread = { name: "helper", run_id: "r-1", caps: {}, turns: [], total_turns: 0, awaits: [] };

/** Opens the messenger as a host page does, on a server that answers a message when it is told to. */
async function openMessenger(context: TestContext, address: string) {
  /** Each message the server got, after "new" for a new conversation or "reply". */
  const sent: string[] = [];
  let answer!: (response: Response) => void;
  let listeners: [type: string, listener: Listener][] = [];
  const document = {
    nodeType: 9,
    addEventListener() {},
    removeEventListener() {},
    createElement: (tag: string) => new FakeNode(document, tag),
    createElementNS: (_namespace: string, tag: string) => new FakeNode(document, tag),
    createTextNode: (text: string) => new FakeNode(document, "", 3, text),
    createDocumentFragment: () => new FakeNode(document, "", 11),
  };
  const globals: Record<string, unknown> = {
    IS_REACT_ACT_ENVIRONMENT: true,
    document,
    window: {
      HTMLIFrameElement: class {},
      getSelection: () => null,
      clearTimeout,
      addEventListener: (type: string, listener: Listener) => listeners.push([type, listener]),
      removeEventListener(_type: string, listener: Listener) {
        listeners = listeners.filter(([, each]) => each !== listener);
      },
    },
    requestAnimationFrame: () => 0,
    fetch(url: string, init?: RequestInit) {
      if (/\/agents\/run(\/reply)?$/.test(url)) {
        const { message } = JSON.parse(String(init?.body));
        sent.push(`${url.endsWith("/reply") ? "reply" : "new"}: ${message}`);
        return new Promise((resolve) => (answer = resolve));
      }
      return Promise.resolve(
        Response.json(url.endsWith("/peek") ? thread : { agents: [], tools: [], servers: [] }),
      );
    },
  };
  const originals = Object.keys(globals).map(
    (name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const,
  );
  Object.assign(globalThis, globals);

  const cache = new QueryClient();
  const page = new FakeNode(document, "div");
  const root = createRoot(page as unknown as Element);
  context.after(async () => {
    await act(async () => root.unmount());
    cache.clear();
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
  const box = () => at("a box", (n) => n.attributes["data-slot"] === "chat-composer-input");
  /** Waits until `done`, and one task more, in which the page hears of the last answer. */
  const until = async (done: () => boolean) => {
    let waiting: boolean;
    do {
      waiting = !done();
      await act(() => new Promise<void>((resolve) => setTimeout(resolve, 0)));
    } while (waiting);
  };
  const isIdle = () => box().attributes.contentEditable === "true" && cache.isFetching() === 0;

  await act(async () =>
    root.render(
      <QueryClientProvider client={cache}>
        <MemoryRouter initialEntries={[address]}>
          <EmbedMessanger />
        </MemoryRouter>
      </QueryClientProvider>,
    ),
  );
  await until(isIdle);
  return {
    sent,
    box: () => box().textContent,
    alert: () => page.find((node) => node.attributes.role === "alert")?.textContent,
    async type(text: string) {
      box().replaceChildren(document.createTextNode(text));
      await act(async () => box().fire("input"));
    },
    /** Sends what is in the box. The server has the message then, and has not answered yet. */
    async send() {
      const before = sent.length;
      await act(async () => at("a form", (node) => node.tagName === "form").fire("submit"));
      await until(() => sent.length > before);
    },
    async accept() {
      answer(Response.json(thread));
      await until(isIdle);
    },
    async refuse(error: string) {
      answer(Response.json({ ok: false, error }, { status: 503 }));
      await until(isIdle);
    },
    /** The host page puts `draft` into the box, of a new chat unless it says otherwise. */
    prefill: (draft: string, newChat?: false) =>
      act(async () => {
        const data = { type: "adi:embed:prefill", draft, newChat };
        for (const [type, listener] of listeners) if (type === "message") listener({ data });
      }),
  };
}

for (const [what, kind, address] of [
  ["first message", "new", "/embed/messenger?agent=helper"],
  ["reply", "reply", "/embed/messenger?agent=helper&run=r-1"],
] as const) {
  test(`a ${what} leaves the box, and goes back into it if it is refused`, async (context) => {
    const page = await openMessenger(context, address);
    await page.type("  Check the notes. ");
    await page.send();
    assert.equal(page.box(), "");
    await page.refuse("ADI is restarting");
    assert.equal(page.alert(), "ADI is restarting");
    assert.equal(page.box(), "  Check the notes. ");

    await page.send();
    await page.accept();
    assert.equal(page.alert(), undefined);
    assert.equal(page.box(), "");

    await page.type("Thanks");
    await page.send();
    assert.deepEqual(page.sent, [
      `${kind}: Check the notes.`,
      `${kind}: Check the notes.`,
      "reply: Thanks",
    ]);
  });

  for (const [chat, newChat] of [
    ["a new chat", undefined],
    ["the open chat", false],
  ] as const) {
    test(`a host page's draft for ${chat} outlives a ${what} that is accepted`, async (context) => {
      const page = await openMessenger(context, address);
      await page.type("Typed by hand");
      await page.send();
      await page.prefill("From the host", newChat);
      await page.accept();
      assert.equal(page.box(), "From the host");
      await page.send();
      assert.deepEqual(page.sent, [
        `${kind}: Typed by hand`,
        `${newChat === false ? "reply" : "new"}: From the host`,
      ]);
    });

    test(`a host page's draft for ${chat} outlives a ${what} that is refused`, async (context) => {
      const page = await openMessenger(context, address);
      await page.type("Typed by hand");
      await page.send();
      await page.prefill("From the host", newChat);
      await page.refuse("ADI is restarting");
      assert.equal(page.alert(), "ADI is restarting");
      assert.equal(page.box(), "From the host");
    });
  }
}

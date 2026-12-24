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
  contentWindow = { postMessage() {} };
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

/** What every conversation has in it: an answer with two apps. */
const apps = ["Map", "Calendar"].map((title) => `\`\`\`adi-ui title="${title}"\n<p></p>\n\`\`\``);
const turns = [{ role: "assistant", steps: [{ kind: "message", text: apps.join("\n\n") }] }];
const thread = { name: "helper", run_id: "r-1", caps: {}, turns, total_turns: 0, awaits: [] };

/** Opens the messenger as a host page does, on a server that answers a message when it is told to. */
async function openMessenger(context: TestContext, address: string) {
  /** Each message the server got, after "new" for a new conversation or "reply". */
  const sent: string[] = [];
  /** What the host page is told. */
  const heard: object[] = [];
  /** The runs that go on, those of which the list says so, and how often the page asked again. */
  let running: string[] = [];
  let listed = running;
  let polls = 0;
  let answer!: (response: Response) => void;
  let listeners: [type: string, listener: Listener][] = [];
  const document = {
    nodeType: 9,
    documentElement: { classList: { contains: () => false }, dataset: { theme: "dark" } },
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
      parent: { postMessage: (message: object) => heard.push(message) },
      getSelection: () => null,
      // Only the frames of the apps wait for something here, and no test needs it to come.
      setTimeout: () => 0,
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
      if (url.endsWith("/peek")) {
        const { run_id } = JSON.parse(String(init?.body));
        return Promise.resolve(
          Response.json({
            ...thread,
            run_id,
            running: running.includes(run_id),
            total_turns: polls,
          }),
        );
      }
      const runs = ["r-1", "r-2"].map((run_id) => ({
        run_id,
        title: `Chat ${run_id}`,
        running: listed.includes(run_id),
      }));
      return Promise.resolve(
        Response.json({
          agents: url.includes("/runs/all") ? [{ name: "helper", runs }] : [],
          tools: [],
          servers: [],
        }),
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
  const post = (message: object) =>
    act(async () => {
      for (const [type, listener] of listeners) if (type === "message") listener(message);
    });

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
    heard,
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
    /** The page asks again for what it shows, as it does every few seconds. Only `runs` go on. */
    async poll(runs: string[], runsInList = runs) {
      running = runs;
      listed = runsInList;
      polls += 1;
      await act(() => cache.refetchQueries({ type: "active" }));
      await until(isIdle);
    },
    /** Presses the button of a conversation or another one, also while a message is on its way. */
    async open(title: string) {
      const button = at(
        title,
        (node) =>
          node.tagName === "button" &&
          (node.textContent.includes(title) || node.attributes["aria-label"] === title),
      );
      await act(async () => button.fire("click"));
      await until(() => cache.isFetching() === 0);
    },
    /** The title of the open chat, and what comes after it. */
    header: () => at("a header", (node) => node.tagName === "header").textContent,
    /** Whether the list takes the place of the open chat on a page too narrow for both. */
    showsList: () => / hidden /.test(at("a chat", (n) => n.tagName === "main").attributes.class),
    /** The app `title` in the open conversation attaches a context to the next message. */
    attach(title: string, text: string) {
      const app = at(title, (n) => n.tagName === "iframe" && n.attributes.title === title);
      const params = { content: [{ type: "text", text }] };
      return post({
        source: app.contentWindow,
        data: { jsonrpc: "2.0", method: "ui/update-model-context", params },
      });
    },
    async refuse(error: string) {
      answer(Response.json({ ok: false, error }, { status: 503 }));
      await until(isIdle);
    },
    /** The host page puts `draft` into the box, of a new chat unless it says otherwise. */
    prefill: (draft: string, newChat?: false) =>
      post({ data: { type: "adi:embed:prefill", draft, newChat } }),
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

for (const [what, button, header] of [
  ["another conversation", "Chat r-2", /^Chat r-2/],
  ["a new chat", "New", /^New conversation/],
] as const) {
  test(`${what} that is opened while a first message is sent stays open`, async (context) => {
    const page = await openMessenger(context, "/embed/messenger?agent=helper&draft=Hello");
    await page.send();
    await page.open(button);
    await page.accept();
    assert.match(page.header(), header);
  });
}

test("a narrow page stays on the list if it went back there while a first message is sent", async (context) => {
  const page = await openMessenger(context, "/embed/messenger?agent=helper&draft=Hello");
  assert.equal(page.showsList(), false);
  await page.send();
  await page.open("Back to conversations");
  await page.accept();
  assert.equal(page.showsList(), true);
});

test("a new conversation is opened after its first message, whatever was open before", async (context) => {
  const page = await openMessenger(context, "/embed/messenger?agent=helper&run=r-2");
  await page.open("New");
  await page.type("Check the notes.");
  await page.send();
  await page.accept();
  assert.match(page.header(), /^Chat r-1/);
});

const withContext = (app: string, text: string, message: string) =>
  `reply: [Context from MCP App ${app} (snippet)]\n${text}\n\n${message}`;

for (const [what, app, text, goes] of [
  ["goes with the next one if it is another app's", "Calendar", "Monday", true],
  ["goes with the next one if it replaces the one that is sent", "Map", "Lviv", true],
  ["does not go again if it is the one that is sent", "Map", "Kyiv", false],
] as const) {
  test(`a context that is attached while a reply is sent ${what}`, async (context) => {
    const page = await openMessenger(context, "/embed/messenger?agent=helper&run=r-1");
    await page.attach("Map", "Kyiv");
    await page.type("How far is it?");
    await page.send();
    await page.attach(app, text);
    await page.accept();
    await page.type("And then?");
    await page.send();
    assert.deepEqual(page.sent, [
      withContext("Map", "Kyiv", "How far is it?"),
      goes ? withContext(app, text, "And then?") : "reply: And then?",
    ]);
  });
}

for (const [what, address] of [
  ["first message", "/embed/messenger?agent=helper"],
  ["reply", "/embed/messenger?agent=helper&run=r-1"],
] as const) {
  test(`a context in a chat that is opened while a ${what} is sent stays attached`, async (context) => {
    const page = await openMessenger(context, address);
    if (what === "reply") await page.attach("Map", "Kyiv");
    await page.type("How far is it?");
    await page.send();
    await page.open("Chat r-2");
    await page.attach("Map", "Kyiv");
    await page.accept();
    await page.type("And then?");
    await page.send();
    assert.equal(page.sent[1], withContext("Map", "Kyiv", "And then?"));
  });
}

const finished = (runId: string) => ({ type: "adi:embed:run-finished", agent: "helper", runId });

for (const [what, address] of [
  ["first message", "/embed/messenger?agent=helper"],
  ["reply", "/embed/messenger?agent=helper&run=r-1"],
] as const) {
  for (const newChat of [undefined, "while it is sent", "after the answer"] as const) {
    const name = `the host page hears once that the run of a ${what} has ended`;
    test(newChat ? `${name}, also if it opened a new chat ${newChat}` : name, async (context) => {
      const page = await openMessenger(context, address);
      await page.type("Check the notes.");
      await page.send();
      if (newChat === "while it is sent") await page.prefill("The next article");
      // The page then asks about the run, and what it hears may be from before the message.
      await page.accept();
      await page.poll(["r-1"]);
      if (newChat === "after the answer") await page.prefill("The next article");
      await page.poll(["r-1"]);
      assert.deepEqual(page.heard, []);

      await page.poll([]);
      await page.poll([]);
      assert.deepEqual(page.heard, [finished("r-1")]);
    });
  }
}

test("a run that is left for another conversation has ended when it ends, not when it is left", async (context) => {
  const page = await openMessenger(context, "/embed/messenger?agent=helper&run=r-1");
  await page.poll(["r-1"]);
  await page.open("Chat r-2");
  assert.deepEqual(page.heard, []);
  await page.poll([]);
  await page.open("Chat r-1");
  assert.deepEqual(page.heard, [finished("r-1")]);
});

test("a run that is open has not ended because an older list says so", async (context) => {
  const page = await openMessenger(context, "/embed/messenger?agent=helper&run=r-1");
  await page.poll(["r-1"]);
  await page.poll(["r-1"], []);
  assert.deepEqual(page.heard, []);
  await page.poll([]);
  assert.deepEqual(page.heard, [finished("r-1")]);
});

test("a run that is open has ended also if only the list showed that it went on", async (context) => {
  const page = await openMessenger(context, "/embed/messenger?agent=helper&run=r-1");
  await page.type("Check the notes.");
  await page.send();
  await page.accept();
  await page.poll([], ["r-1"]);
  await page.poll([]);
  assert.deepEqual(page.heard, [finished("r-1")]);
});

test("the host page hears nothing of a run that was not open here", async (context) => {
  const page = await openMessenger(context, "/embed/messenger?agent=helper&run=r-1");
  await page.poll(["r-2"]);
  await page.poll([]);
  assert.deepEqual(page.heard, []);
});

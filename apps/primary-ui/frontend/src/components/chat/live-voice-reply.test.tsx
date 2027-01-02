/// <reference types="node" />
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter, Route, Routes, useNavigate } from "react-router-dom";

import { AppChatProvider } from "../../lib/app-chat-state";
import { CallProvider } from "../../lib/call-context";
import { CustomChat } from "../../pages/CustomChat";
import { Interface } from "../../pages/Interface";

type Listener = (event: object) => void;

/** As much of a DOM node as React and the composer draw a chat with and a test reads back. */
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
  /** For the element that plays the voice of the agent. */
  pause() {}
  remove() {}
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
  all(matches: (node: FakeNode) => boolean): FakeNode[] {
    return this.childNodes.flatMap((child) => [
      ...(matches(child) ? [child] : []),
      ...child.all(matches),
    ]);
  }
  fire(type: string, more = {}) {
    for (let node: FakeNode | undefined = this; node; node = node.parentNode)
      for (const [each, listener] of node.listeners)
        if (each === type)
          listener({ type, target: this, button: 0, preventDefault() {}, ...more });
  }
}

const app = '```adi-ui title="Map"\n<p></p>\n```';
const turns = [{ role: "assistant", seq: 1, steps: [{ kind: "message", text: app }] }];
const thread = { name: "helper", caps: {}, answerable: true, turns, total_turns: 1 };
const room = {
  id: "room-1",
  title: "Design",
  participants: [{ kind: "agent", id: "helper", label: "Helper" }],
  messages: [],
  created_at: 1,
  updated_at: 1,
};
/** What the server says to a request that is not a message. */
const answers: Record<string, object> = {
  "/user/me/config": { featured_agents: ["helper"] },
  "/agents": { agents: [{ name: "helper" }] },
  "/custom-chats/get": { room, running_agents: [] },
  "/voice": {
    engines: [],
    default_engine: "",
    agents: [{ id: "openai", label: "Voice", ready: true, model: "live", detail: "Talks" }],
    default_agent: "openai",
  },
  "/voice/realtime/session": { client_secret: "s", webrtc_url: "http://voice.test/" },
};

/** Opens a chat as the app does, on a server that answers a message when it is told to. */
async function openChat(context: TestContext, address: string) {
  /** The messages that the server got. */
  const sent: { to: string; message: string; attachments: string[] }[] = [];
  /** Answers the last of them: with `error`, or as a server that has taken it. */
  let answer!: (error?: string) => void;
  let navigate!: ReturnType<typeof useNavigate>;
  /** The chats that the server lists. */
  let runs: object[] = [];
  /** The end of an upload, while the server is slow with them. */
  let finishUpload: (() => void) | undefined;
  /** The channel on which the page hears the voice agent. */
  let voice: { onopen?: () => void; onmessage?: (event: { data: string }) => void } = {};
  let listeners: [type: string, listener: Listener][] = [];

  const document = {
    nodeType: 9,
    title: "",
    documentElement: { classList: { contains: () => false }, dataset: { theme: "dark" } },
    addEventListener() {},
    removeEventListener() {},
    getElementById: () => null,
    createElement: (tag: string) => new FakeNode(document, tag),
    createElementNS: (_namespace: string, tag: string) => new FakeNode(document, tag),
    createTextNode: (text: string) => new FakeNode(document, "", 3, text),
    createDocumentFragment: () => new FakeNode(document, "", 11),
  };
  const requestAnimationFrame = (draw: () => void) => setTimeout(draw, 0);
  class RTCPeerConnection {
    addTrack() {}
    close() {}
    createDataChannel = () => (voice = {});
    createOffer = async () => ({ type: "offer", sdp: "v=0" });
    async setLocalDescription() {}
    async setRemoteDescription() {
      voice.onopen?.();
    }
  }
  const globals: Record<string, unknown> = {
    IS_REACT_ACT_ENVIRONMENT: true,
    document,
    RTCPeerConnection,
    navigator: { mediaDevices: { getUserMedia: async () => ({ getTracks: () => [] }) } },
    window: {
      HTMLIFrameElement: class {},
      RTCPeerConnection,
      isSecureContext: true,
      location: { origin: "http://adi.test", pathname: "/", search: "" },
      matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
      getSelection: () => null,
      // Only the frame of the app waits for something here, and no test needs it to come.
      setTimeout: () => 0,
      clearTimeout() {},
      requestAnimationFrame,
      cancelAnimationFrame: clearTimeout,
      addEventListener: (type: string, listener: Listener) => listeners.push([type, listener]),
      removeEventListener(_type: string, listener: Listener) {
        listeners = listeners.filter(([, each]) => each !== listener);
      },
    },
    requestAnimationFrame,
    async fetch(url: string, init?: RequestInit) {
      const path = url.replace(/^\/api\/app|\?.*$/g, "");
      if (path === "http://voice.test/") return new Response("v=0");
      if (path === "/agents/attachment") {
        const id = new Headers(init?.headers).get("X-Adi-Filename");
        if (id?.startsWith("slow"))
          await new Promise<void>((resolve) => (finishUpload = () => resolve()));
        return Response.json({ id });
      }
      const { run_id = "r-2", ...body } = init?.body ? JSON.parse(String(init.body)) : {};
      if (path === "/agents/run/peek") return Response.json({ ...thread, run_id });
      if (path === "/agents/runs/all") return Response.json({ agents: [{ name: "helper", runs }] });
      const to = {
        "/agents/run": "new",
        "/agents/run/reply": run_id,
        "/custom-chats/message": body.id,
      }[path];
      if (to) {
        const { message = body.text, attachments = [] } = body;
        sent.push({ to, message, attachments });
        return new Promise<Response>((resolve) => {
          answer = (error) =>
            resolve(
              error
                ? Response.json({ ok: false, error }, { status: 502 })
                : Response.json({ ...thread, run_id, room, running_agents: [] }),
            );
        });
      }
      return Response.json(answers[path] ?? { nodes: [], agents: [], tools: [], servers: [] });
    },
  };
  const originals = Object.keys(globals).map(
    (name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const,
  );
  for (const [name, value] of Object.entries(globals))
    Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });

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
    const [node] = page.all(matches);
    assert.ok(node, `the page has ${what}`);
    return node;
  };
  const box = () => at("a box", (n) => n.attributes["data-slot"] === "chat-composer-input");
  /** Waits until `done`, and one task more, in which the page hears of the last answer. */
  const until = async (done: () => boolean) => {
    let settled = false;
    do {
      const before = done();
      const queries = cache.getQueryCache().getAll().length;
      await act(() => new Promise<void>((resolve) => setTimeout(resolve, 0)));
      settled = before && done() && cache.getQueryCache().getAll().length === queries;
    } while (!settled);
  };
  const isIdle = () => cache.isFetching() === 0;
  const settle = async (error?: string) => {
    // Before the first look, as the page reads again what the answer has changed.
    await act(async () => answer(error));
    await until(isIdle);
  };

  function Address() {
    navigate = useNavigate();
    return null;
  }
  await act(async () =>
    root.render(
      <QueryClientProvider client={cache}>
        <MemoryRouter initialEntries={[address]}>
          <AppChatProvider>
            <CallProvider>
              <Address />
              <Routes>
                <Route path="/chats" element={<Interface />} />
                <Route path="/chats/custom/:roomId" element={<CustomChat />} />
                <Route path="/chats/:runId" element={<Interface />} />
              </Routes>
            </CallProvider>
          </AppChatProvider>
        </MemoryRouter>
      </QueryClientProvider>,
    ),
  );
  await until(isIdle);
  return {
    sent,
    async open(another: string) {
      await act(async () => navigate(another));
      await until(isIdle);
    },
    /** Another chat was started elsewhere, and the page hears of it when it asks again. */
    async listAnotherChat() {
      runs = [{ run_id: "r-1", title: "Old" }];
      await act(() => cache.refetchQueries({ type: "active" }));
      await until(isIdle);
    },
    box: () => box().textContent,
    files: () =>
      page
        .all((node) => /^Remove /.test(node.attributes["aria-label"]))
        .map((node) => node.attributes["aria-label"].slice("Remove ".length)),
    alerts: () =>
      page.all((node) => node.attributes.role === "alert").map((node) => node.textContent),
    async type(text: string) {
      box().replaceChildren(document.createTextNode(text));
      await act(async () => box().fire("input"));
      // A room looks for the caret in the next frame.
      await until(isIdle);
    },
    async attach(name: string) {
      const files = [new File(["x"], name)];
      await act(async () => box().fire("paste", { clipboardData: { files } }));
      await until(isIdle);
    },
    async finishUpload() {
      finishUpload!();
      await until(isIdle);
    },
    /** The app in the open conversation attaches a context to the next message. */
    async attachContext(text: string) {
      const frames = () => page.all((node) => node.tagName === "iframe");
      await until(() => frames().length > 0);
      const source = frames()[0].contentWindow;
      const params = { content: [{ type: "text", text }] };
      const data = { jsonrpc: "2.0", method: "ui/update-model-context", params };
      await act(async () => {
        for (const [type, listener] of listeners)
          if (type === "message") listener({ source, data });
      });
    },
    /** Whether it lists who can be mentioned at the caret. */
    listsMentions: () => page.all((node) => node.attributes.role === "listbox").length > 0,
    contexts: () =>
      page
        .all((node) => /^Clear .* context$/.test(node.attributes["aria-label"]))
        .map((node) => node.parentNode!.textContent),
    /** Sends what is in the box. The server has the message then, and has not answered yet. */
    async send() {
      const before = sent.length;
      await act(async () => at("a form", (node) => node.tagName === "form").fire("submit"));
      await until(() => sent.length > before);
    },
    /** Talks to the voice agent, which then ends the call by sending `reply` to the chat. */
    async say(reply: string) {
      const microphone = () =>
        at("a microphone", (node) => /Voice/.test(node.attributes["aria-label"]));
      await act(async () => microphone().fire("click"));
      await until(() => microphone().attributes["aria-label"] === "End Voice call");
      const call = { name: "commit_reply", arguments: JSON.stringify({ text: reply }) };
      const data = JSON.stringify({ type: "response.function_call_arguments.done", ...call });
      await act(async () => voice.onmessage!({ data }));
      await until(isIdle);
    },
    accept: () => settle(),
    refuse: () => settle("no route"),
  };
}

const conversation = "/chats/r-1?agent=helper";
const newChat = "/chats?agent=helper";
const customChat = "/chats/custom/room-1";
const notSent = "Your spoken reply was not sent. It is in the composer.";

test("a spoken reply goes out alone and leaves what waits in the composer", async (context) => {
  const page = await openChat(context, conversation);
  await page.type("Half a thought");
  await page.attach("plan.pdf");
  await page.say("Ship it.");
  assert.deepEqual(page.sent, [{ to: "r-1", message: "Ship it.", attachments: [] }]);
  await page.accept();
  assert.equal(page.box(), "Half a thought");
  assert.deepEqual(page.files(), ["plan.pdf"]);
  assert.deepEqual(page.alerts(), []);
});

for (const [what, address] of [
  ["conversation", conversation],
  ["new chat", newChat],
  ["custom chat", customChat],
] as const) {
  test(`a spoken reply that a ${what} refuses goes into its composer`, async (context) => {
    const page = await openChat(context, address);
    await page.type("Half a thought");
    await page.say("Ship it.");
    await page.refuse();
    assert.equal(page.box(), "Half a thought Ship it.");
    assert.ok(page.alerts().includes(notSent), page.alerts().join());
  });
}

test("a spoken reply goes into the composer if another message is still on its way", async (context) => {
  const page = await openChat(context, conversation);
  await page.type("First");
  await page.send();
  await page.type("Half a thought");
  await page.say("Ship it.");
  assert.equal(page.box(), "Half a thought Ship it.");
  assert.deepEqual(page.alerts(), [notSent]);
  await page.accept();
  assert.deepEqual(
    page.sent.map(({ message }) => message),
    ["First"],
  );
  assert.equal(page.box(), "Half a thought Ship it.");
});

for (const [spokenIn, opened] of [
  [conversation, "/chats/r-3?agent=helper"],
  [conversation, customChat],
  [customChat, conversation],
  [customChat, "/chats/custom/room-2"],
]) {
  test(`a reply that ${spokenIn} refuses goes there, also if ${opened} is open by then`, async (context) => {
    const page = await openChat(context, spokenIn);
    await page.say("Ship it.");
    await page.open(opened);
    await page.refuse();
    assert.equal(page.box(), "");
    await page.open(spokenIn);
    assert.equal(page.box(), "Ship it.");
  });
}

test("a refused reply leaves the list of mentions alone in a room opened since", async (context) => {
  const page = await openChat(context, customChat);
  await page.say("No.");
  await page.open("/chats/custom/room-2");
  // The page looks for the caret after each change, and here it finds it where the last one ended.
  await page.type("Hello @h");
  await page.type("Hello @he");
  assert.equal(page.listsMentions(), true);
  await page.refuse();
  assert.equal(page.listsMentions(), true);
});

// The second one has no address of its own, and opens the newest chat if nothing is written there.
for (const address of [newChat, "/chats"]) {
  test(`what waits in ${address} follows a spoken reply into the thread it starts`, async (context) => {
    const page = await openChat(context, address);
    await page.type("Half a thought");
    await page.attach("plan.pdf");
    await page.attach("slow.pdf");
    await page.listAnotherChat();
    await page.say("Ship it.");
    await page.accept();
    assert.equal(page.box(), "Half a thought");
    assert.deepEqual(page.files(), ["plan.pdf", "slow.pdf"]);
    await page.finishUpload();
    await page.send();
    assert.deepEqual(page.sent, [
      { to: "new", message: "Ship it.", attachments: [] },
      { to: "r-2", message: "Half a thought", attachments: ["plan.pdf", "slow.pdf"] },
    ]);
    await page.accept();

    await page.open(newChat);
    assert.equal(page.box(), "");
    assert.deepEqual(page.files(), []);
  });
}

test("what waits on the new-chat page stays there if another chat is open by then", async (context) => {
  const page = await openChat(context, newChat);
  await page.type("Half a thought");
  await page.attach("plan.pdf");
  await page.say("Ship it.");
  await page.open(conversation);
  await page.accept();
  assert.equal(page.box(), "");
  await page.open(newChat);
  assert.equal(page.box(), "Half a thought");
  assert.deepEqual(page.files(), ["plan.pdf"]);
});

const withContext = "[Context from MCP App Map (snippet)]\nKyiv\n\nShip it.";

test("the context of an app goes out with a spoken reply, unlike one attached since", async (context) => {
  const page = await openChat(context, conversation);
  await page.attachContext("Kyiv");
  await page.say("Ship it.");
  await page.attachContext("Lviv");
  await page.accept();
  assert.deepEqual(page.sent, [{ to: "r-1", message: withContext, attachments: [] }]);
  assert.deepEqual(page.contexts(), ["MapLviv"]);
});

test("the context of an app stays attached to a spoken reply that is refused", async (context) => {
  const page = await openChat(context, conversation);
  await page.attachContext("Kyiv");
  await page.say("Ship it.");
  await page.refuse();
  assert.equal(page.box(), "Ship it.");
  assert.deepEqual(page.contexts(), ["MapKyiv"]);
  await page.send();
  assert.equal(page.sent[1].message, withContext);
});

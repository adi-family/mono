// `sw.js` and `js/bridge.js` as they are shipped, against a browser that stops the worker at will.
//
//   node --test crates/adi-mesh-client/harness/*.test.mjs

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import vm from "node:vm";

const ORIGIN = "https://client.test";
const source = (path) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
const WORKER = source("sw.js");
// Run as a classic script, one context for each tab, because a module would be shared by them all.
const BRIDGE = source("js/bridge.js").replace(/^export /gm, "");

const settled = () => new Promise((resolve) => setImmediate(resolve));

/** Delivers in microtasks, so that one turn of the event loop settles whatever was started. */
class Port {
  postMessage(message, transfer) {
    const data = structuredClone(message, { transfer });
    queueMicrotask(() => !this.gone && this.peer.onmessage?.({ data }));
  }
}

class Channel {
  port1 = new Port();
  port2 = new Port();
  constructor() {
    this.port1.peer = this.port2;
    this.port2.peer = this.port1;
  }
}

class Browser {
  stored = new Map();
  clients = new Map();
  timers = [];
  now = 0;
  #worker = null;
  #workerPorts = [];

  /** What a browser does to a worker with nothing to do. The next event starts the script afresh. */
  stopWorker() {
    this.#worker = null;
    // Nothing that is posted to a worker that is gone arrives, and nothing comes back.
    for (const port of this.#workerPorts.splice(0)) port.gone = port.peer.gone = true;
  }

  #dispatch(type, event) {
    this.#worker ??= this.#startWorker();
    this.#worker[type](event);
  }

  #startWorker() {
    const listeners = {};
    const request = (result) => {
      const made = { result };
      queueMicrotask(() => made.onsuccess?.());
      return made;
    };
    const store = {
      get: (key) => request(this.stored.get(key)),
      put: (value, key) => request(void this.stored.set(key, value)),
    };
    const worker = vm.createContext({
      addEventListener: (type, listener) => (listeners[type] = listener),
      location: { origin: ORIGIN },
      clients: {
        get: async (id) => this.clients.get(id),
        matchAll: async () => [...this.clients.values()],
      },
      caches: { open: async () => ({ match: async () => {}, put: async () => {} }) },
      fetch: async () => new Response("the client's own page"),
      indexedDB: { open: () => request({ transaction: () => ({ objectStore: () => store }) }) },
      setTimeout: (run, ms) => void this.timers.push({ at: this.now + ms, run }),
      Headers,
      ReadableStream,
      Response,
      TextDecoder,
      TextEncoder,
      URL,
    });
    worker.self = worker;
    vm.runInContext(WORKER, worker);
    return listeners;
  }

  async advance(ms) {
    await settled();
    this.now += ms;
    for (const { run } of this.timers.filter(({ at }) => at <= this.now)) run();
    this.timers = this.timers.filter(({ at }) => at > this.now);
    await settled();
  }

  /** What `client` gets for `path`. */
  fetch(path, client, { resulting = "", mode = "cors", method = "GET" } = {}) {
    const request = {
      url: ORIGIN + path,
      method,
      mode,
      headers: new Headers(),
      arrayBuffer: async () => new ArrayBuffer(0),
    };
    return new Promise((respondWith) => {
      const event = { request, clientId: client ?? "", resultingClientId: resulting, respondWith };
      this.#dispatch("fetch", event);
    });
  }

  /** Opens the panel of `node` in a frame, and answers with its client id. */
  async openPanel(node) {
    const id = `panel of ${node}`;
    this.clients.set(id, { id, postMessage() {} });
    await this.fetch(`/n/${node}/`, "", { resulting: id, mode: "navigate" });
    return id;
  }

  /**
   * Opens this client in a tab. It answers each request with its own name and what was asked, but
   * leaves one for `/open…` without an end. Unless it `answers` the worker's question for a port at
   * once, the test does that with `answer`.
   */
  openTab(id, { since = 0, answers = true } = {}) {
    const listeners = {};
    const tab = { id, requests: [], asked: 0 };
    const worker = {
      postMessage: (data, ports = []) => {
        this.#workerPorts.push(...ports);
        queueMicrotask(() => this.#dispatch("message", { data, ports, source: tab }));
      },
    };
    tab.postMessage = (data) => {
      tab.asked += 1;
      tab.answer = () => listeners.message({ data, source: worker });
      if (answers) tab.answer();
    };
    tab.fire = (type) => listeners[type]({});
    const handlers = {
      fetch(node, method, path, headers, body, sink) {
        tab.requests.push({ path, sink });
        sink.head(200, "OK", '{"content-type":"text/plain"}');
        sink.chunk(new TextEncoder().encode(`${id}: ${method} ${node} ${path}`));
        if (!path.startsWith("/open")) sink.end();
      },
    };
    const page = vm.createContext({
      navigator: {
        serviceWorker: {
          controller: worker,
          ready: Promise.resolve({ active: worker }),
          addEventListener: (type, listener) => (listeners[type] = listener),
        },
      },
      window: { addEventListener() {} },
      performance: { timeOrigin: since },
      location: { origin: ORIGIN },
      MessageChannel: Channel,
      console,
      handlers,
    });
    this.clients.set(id, tab);
    vm.runInContext(`${BRIDGE}\ninstallBridge(handlers);`, page);
    return tab;
  }

  closeTab({ id }) {
    this.clients.delete(id);
  }
}

test("a worker that was stopped finds the tab that holds the mesh again", async () => {
  const browser = new Browser();
  const tab = browser.openTab("tab");
  const panel = await browser.openPanel("box");

  browser.stopWorker();
  const answers = await Promise.all([
    browser.fetch("/api/health", panel),
    browser.fetch("/assets/app.js", panel),
  ]);

  assert.deepEqual(await Promise.all(answers.map((answer) => answer.text())), [
    "tab: GET box /api/health",
    "tab: GET box /assets/app.js",
  ]);
  assert.equal(tab.asked, 1, "requests that wait together ask once");
});

test("without a tab that answers, a panel hears so after five seconds", async () => {
  const browser = new Browser();
  const tab = browser.openTab("tab");
  const panel = await browser.openPanel("box");
  browser.closeTab(tab);
  browser.stopWorker();

  let answer;
  browser.fetch("/api/health", panel).then((response) => (answer = response));
  await browser.advance(4_999);
  assert.equal(answer, undefined);
  await browser.advance(1);
  assert.equal(answer.status, 503);
});

test("when the tab in use is closed, its requests fail and the next go to the one left", async () => {
  const browser = new Browser();
  browser.openTab("older", { since: 1 });
  const newer = browser.openTab("newer", { since: 2 });
  const panel = await browser.openPanel("box");
  const open = await browser.fetch("/open", panel);

  browser.closeTab(newer);
  const next = await browser.fetch("/api/health", panel);

  assert.equal(await next.text(), "older: GET box /api/health");
  await assert.rejects(open.text(), /closed/);
});

for (const [first, last] of [
  ["older", "newer"],
  ["newer", "older"],
])
  test(`of two tabs the newer is used when the ${first} one answers first`, async () => {
    const browser = new Browser();
    const tabs = {
      older: browser.openTab("older", { since: 1, answers: false }),
      newer: browser.openTab("newer", { since: 2, answers: false }),
    };
    const panel = await browser.openPanel("box");

    browser.stopWorker();
    const answer = browser.fetch("/api/health", panel);
    await settled();
    tabs[first].answer();
    await browser.advance(50);
    tabs[last].answer();
    await browser.advance(50);

    assert.equal(await (await answer).text(), "newer: GET box /api/health");
  });

test("a tab that does not answer holds up the one that did for a moment only", async () => {
  const browser = new Browser();
  browser.openTab("tab", { since: 1 });
  browser.openTab("frozen", { since: 2, answers: false });
  const panel = await browser.openPanel("box");

  browser.stopWorker();
  const answer = browser.fetch("/api/health", panel);
  await browser.advance(100);

  assert.equal(await (await answer).text(), "tab: GET box /api/health");
});

test("a tab ends what a stopped worker asked for, and nothing of the next one", async () => {
  const browser = new Browser();
  const tab = browser.openTab("tab");
  const panel = await browser.openPanel("box");
  await browser.fetch("/open/before", panel);

  // The next worker counts its requests from 1 again, so its second has the number of the last.
  browser.stopWorker();
  await browser.fetch("/api/health", panel);
  const { body } = await browser.fetch("/open/after", panel);
  const before = tab.requests.find(({ path }) => path === "/open/before").sink;
  const after = tab.requests.find(({ path }) => path === "/open/after").sink;
  assert.deepEqual([before.cancelled, after.cancelled], [true, false]);

  before.end();
  await body.cancel();
  await settled();
  assert.equal(after.cancelled, true);
});

test("a tab that announces itself twice loses no request", async () => {
  const browser = new Browser();
  const tab = browser.openTab("tab");
  const panel = await browser.openPanel("box");

  // It answers the new worker, and then hears by itself that there is one.
  browser.stopWorker();
  await browser.fetch("/open", panel);
  tab.fire("controllerchange");
  await settled();

  const { path, sink } = tab.requests.at(-1);
  assert.deepEqual([path, sink.cancelled], ["/open", false]);
});

test("a page from before a deploy serves a panel until there is a newer one", async () => {
  const browser = new Browser();
  // Such a page does not say how old it is, and does not know the question.
  const old = browser.openTab("old", { since: null, answers: false });
  const panel = await browser.openPanel("box");
  const first = await browser.fetch("/api/health", panel);
  assert.equal(await first.text(), "old: GET box /api/health");

  browser.openTab("new", { since: 1 });
  old.fire("controllerchange");
  await settled();
  const second = await browser.fetch("/api/health", panel);
  assert.equal(await second.text(), "new: GET box /api/health");
});

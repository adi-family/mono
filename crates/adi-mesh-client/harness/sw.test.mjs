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

const HTML = { "content-type": "text/html; charset=utf-8" };
/** What a machine has, by path: headers and the chunks. For any other path it says who answers. */
const FILES = {
  "/page": [HTML, "<html><head>", "<title>a page</title>"],
  "/page-without-type": [{}, "<html><head>", "<title>a page</title>"],
  // Not text in any encoding, so that reading it as such would show.
  "/picture": [{ "content-type": "image/png" }, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0xff, 0x00])],
  "/download": [{ ...HTML, "content-disposition": 'attachment; filename="a.html"' }, "<head>"],
  "/utf-16": [HTML, Buffer.from("\ufeff<html><head>", "utf16le")],
};
const SHIM = '<script src="/__adi/panel-shim.js" data-node="box"></script>';
const SHIMMED = `<html><head>${SHIM}<title>a page</title>`;

const settled = () => new Promise((resolve) => setImmediate(resolve));

/** How an answer without an end came to one. Asked at once, as a test that waits for it hangs. */
const failure = (answer) =>
  Promise.race([answer.text().catch(({ message }) => message), settled().then(() => "none")]);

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
  fetch(path, client, { resulting = "", mode = "cors", method = "GET", ...more } = {}) {
    const request = {
      ...more,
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
        const said = `${id}: ${method} ${node} ${path}`;
        const [its, ...parts] = FILES[path] ?? [{ "content-type": "text/plain" }, said];
        const chunks = parts.map((part) => Uint8Array.from(Buffer.from(part)));
        const length = String(Buffer.concat(chunks).length);
        sink.head(200, "OK", JSON.stringify({ ...its, "content-length": length }));
        for (const chunk of chunks) sink.chunk(chunk);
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

test("when the tab in use is loaded again, its requests fail at once", async () => {
  const browser = new Browser();
  browser.openTab("older", { since: 1 });
  const newer = browser.openTab("newer", { since: 2 });
  const panel = await browser.openPanel("box");
  const open = await browser.fetch("/open", panel);

  browser.closeTab(newer);
  browser.openTab("newer, loaded again", { since: 3 });

  assert.match(await failure(open), /closed or reloaded/);
});

test("requests through a page that lingers after a reload fail with the next one", async () => {
  const browser = new Browser();
  const newer = browser.openTab("newer", { since: 2 });
  const panel = await browser.openPanel("box");
  const open = await browser.fetch("/open", panel);

  // The new page is there first, so nothing is wrong yet when it announces itself.
  browser.openTab("newer, loaded again", { since: 3 });
  await settled();
  browser.closeTab(newer);
  const next = await browser.fetch("/api/health", panel);

  assert.equal(await next.text(), "newer, loaded again: GET box /api/health");
  assert.match(await failure(open), /closed or reloaded/);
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

test("a panel that is loaded again is still its machine's", async () => {
  const browser = new Browser();
  browser.openTab("tab");
  const panel = await browser.openPanel("box");

  const page = await browser.fetch("/page", panel, { mode: "navigate", resulting: "reloaded" });
  assert.equal(await page.text(), SHIMMED);
  const answer = await browser.fetch("/api/health", "reloaded");
  assert.equal(await answer.text(), "tab: GET box /api/health");
});

test("the page that a machine redirects to is still that machine's", async () => {
  const browser = new Browser();
  const tab = browser.openTab("tab");
  // The browser asks for the link, and under the same id for where it leads.
  const follow = async (path) => {
    const link = { mode: "navigate", resulting: "docs", destination: "document", referrer: "" };
    await browser.fetch("/n/box/docs", tab.id, link);
    return (await browser.fetch(path, tab.id, link)).text();
  };

  assert.equal(await follow("/page"), SHIMMED);
  assert.equal(await follow("/"), "tab: GET box /");
  const answer = async (client) => (await browser.fetch("/api/health", client)).text();
  assert.equal(await answer("docs"), "tab: GET box /api/health");
  assert.equal(await answer(tab.id), "the client's own page", "the page it replaces is no panel");
});

test("this client's address leads out of a panel, and the panel's own link home does not", async () => {
  const browser = new Browser();
  browser.openTab("tab");
  const panel = await browser.openPanel("box");
  const open = async (request) =>
    (await browser.fetch("/", panel, { mode: "navigate", resulting: "next", ...request })).text();

  const typed = { destination: "document", referrer: "" };
  assert.equal(await open(typed), "the client's own page");
  assert.equal(await open({ ...typed, isReloadNavigation: true }), "tab: GET box /");
  const home = { destination: "document", referrer: `${ORIGIN}/files` };
  assert.equal(await open(home), "tab: GET box /");
  assert.equal(await open({ destination: "iframe", referrer: "" }), "tab: GET box /");
});

test("a page gets the shim, and a file that a panel opens arrives as it is", async () => {
  const browser = new Browser();
  browser.openTab("tab");
  const panel = await browser.openPanel("box");
  const open = (path) => browser.fetch(path, panel, { mode: "navigate", resulting: path });

  // The length no longer fits, and the browser would cut the page off there.
  const page = await open("/page");
  assert.equal(page.headers.get("content-length"), null);
  // The browser takes this one for a page, too.
  const untyped = await open("/page-without-type");
  assert.equal(await untyped.text(), SHIMMED);

  const picture = await open("/picture");
  assert.equal(picture.headers.get("content-length"), "6");
  assert.deepEqual(Buffer.from(await picture.arrayBuffer()), FILES["/picture"][1]);

  // The browser saves this one, with whatever is in it.
  const download = await open("/download");
  assert.equal(download.headers.get("content-length"), "6");
  assert.equal(await download.text(), "<head>");
  // A tag in ASCII is no tag here, and what follows it no text.
  const wide = await open("/utf-16");
  assert.deepEqual(Buffer.from(await wide.arrayBuffer()), FILES["/utf-16"][1]);
});

// What comes before the shim, and what after it. The rest is in chunks of its own.
for (const [what, before, after, ...rest] of [
  ["in another encoding", "<html><head>", Buffer.from([0xcf, 0xf0, 0xe8, 0xe2])],
  ["cut inside a letter", "<html><head>", Buffer.from([0xc3]), Buffer.from([0xa9])],
  ["that starts with a byte order mark", "\ufeff<!doctype html><html><head>", "<title>"],
  // Ahead of the doctype it would change how the page is laid out.
  ["without a head", "<!-- a > b -->\n<!--><!doctype html>\n", "<title>"],
  ["cut before its head", "<!doctype html>\n", "<html", ' lang="en"><head>'],
  ["with a header and no head", "<!DOCTYPE html><html>", "<header><script></script>"],
  ["with a head in its script", "<!doctype html>", "<script>'<head>'</script>"],
  ["with attributes", `<html title="a > b" lang='>'><head id=a>`, "<title>"],
])
  test(`a page ${what} gets the shim ahead of its scripts, and nothing else changes`, async (t) => {
    t.after(() => delete FILES["/it"]);
    const [head, start, ...chunks] = [before, after, ...rest].map((part) => Buffer.from(part));
    FILES["/it"] = [HTML, Buffer.concat([head, start]), ...chunks];
    const browser = new Browser();
    browser.openTab("tab");
    const panel = await browser.openPanel("box");

    const page = await browser.fetch("/it", panel, { mode: "navigate", resulting: "it" });

    const arrived = Buffer.from(await page.arrayBuffer());
    const expected = Buffer.concat([head, Buffer.from(SHIM), start, ...chunks]);
    assert.equal(arrived.toString("latin1"), expected.toString("latin1"));
  });

test("a file in a tab of its own arrives as it is", async () => {
  const browser = new Browser();
  browser.openTab("tab");
  const picture = await browser.fetch("/n/box/picture", "", { mode: "navigate", resulting: "new" });
  assert.equal(picture.headers.get("content-length"), "6");
  assert.deepEqual(Buffer.from(await picture.arrayBuffer()), FILES["/picture"][1]);
});

test("a tab that a link opens does not make the worker forget the panel", async () => {
  const browser = new Browser();
  browser.openTab("tab");
  const panel = await browser.openPanel("box");
  const health = async () => (await browser.fetch("/api/health", panel)).text();

  // The new tab can be what the browser starts the worker for.
  browser.stopWorker();
  await browser.fetch("/n/box/picture", "", { mode: "navigate", resulting: "first" });
  browser.stopWorker();
  assert.equal(await health(), "tab: GET box /api/health");

  for (let i = 0; i < 100; i++) {
    await browser.fetch("/n/box/picture", "", { mode: "navigate", resulting: `picture ${i}` });
    await health();
  }
  assert.equal(await health(), "tab: GET box /api/health");
});

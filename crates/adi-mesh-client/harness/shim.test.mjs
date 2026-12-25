// `js/panel-shim.js`, which runs in another machine's panel, and the script in `index.html` that
// leads a panel back when it was given this client's own page.
//
//   node --test crates/adi-mesh-client/harness/*.test.mjs

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import vm from "node:vm";

const ORIGIN = "https://client.test";
const source = (path) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
const SHIM = source("js/panel-shim.js");
const [HEAD] = source("index.html").split("</head>");
const WAY_BACK = /<script>(.*?)<\/script>/s.exec(HEAD)?.[1] ?? "";

const settled = () => new Promise((resolve) => setImmediate(resolve));

class Anchor {
  constructor(attributes) {
    this.attributes = attributes;
  }
  getAttribute = (name) => this.attributes[name] ?? null;
  setAttribute = (name, value) => (this.attributes[name] = value);
  hasAttribute = (name) => name in this.attributes;
  get href() {
    return this.hasAttribute("href") ? new URL(this.attributes.href, ORIGIN).href : "";
  }
  get target() {
    return this.attributes.target ?? "";
  }
}

/**
 * A page at `path` that runs `script`. In a frame, that one was opened at the path `frame`. `tab` is
 * what earlier pages have stored in the tab, and `how` says what made the browser load this one.
 */
function load(script, path, options = {}) {
  const { frame, state = null, tab = new Map(), how = "navigate", referrer = "" } = options;
  const page = { path, state, reloads: 0, handlers: [], timers: [], opened: [] };
  const find = (type, run, capture) =>
    page.handlers.findIndex((is) => is.type === type && is.run === run && is.capture === capture);
  const listen = (on, type, run, capture = false) => {
    // One that is there already stays where it is.
    if (find(type, run, capture) < 0) page.handlers.push({ on, type, run, capture });
  };
  const unlisten = (type, run, capture = false) => {
    const at = find(type, run, capture);
    if (at >= 0) page.handlers.splice(at, 1);
  };
  const ready = new Promise((resolve) => (page.startWorker = resolve));
  const { href, pathname, search, hash } = new URL(path, ORIGIN);
  const context = vm.createContext({
    addEventListener: (...args) => listen("window", ...args),
    removeEventListener: unlisten,
    document: {
      addEventListener: (...args) => listen("document", ...args),
      currentScript: { dataset: { node: "box" } },
      referrer,
      get baseURI() {
        return new URL(page.path, ORIGIN).href;
      },
    },
    frameElement: frame ? { src: ORIGIN + frame } : null,
    history: {
      state,
      replaceState: (state, _, path = page.path) => Object.assign(page, { path, state }),
    },
    location: {
      href,
      origin: ORIGIN,
      pathname,
      search,
      hash,
      replace: (path) => Object.assign(page, { path }),
      reload: () => (page.reloads += 1),
    },
    navigator: { serviceWorker: { ready } },
    open: (...args) => page.opened.push(args),
    performance: { getEntriesByType: () => [{ type: how }] },
    sessionStorage: {
      getItem: (key) => tab.get(key) ?? null,
      setItem: (key, value) => tab.set(key, value),
    },
    setTimeout: (run) => page.timers.push(run),
    EventTarget,
    HTMLAnchorElement: Anchor,
    URL,
  });
  context.window = context;
  context.parent = frame ? {} : context;
  vm.runInContext(script, context);
  page.window = context;
  return page;
}

/** The address of `link` when a click on it, which the page `handles`, is up to the browser. */
function follow(page, link, { type = "click", button = 0, handle = () => {}, ...keys } = {}) {
  let stopped = false;
  const event = {
    ...{ button, ...keys, defaultPrevented: false },
    composedPath: () => [{}, link, page.window],
    preventDefault: () => (event.defaultPrevented = true),
    stopPropagation: () => (stopped = true),
  };
  event.stopImmediatePropagation = event.stopPropagation;
  const run = (on, capture) => {
    const here = page.handlers.filter((is) => is.on === on && is.capture === capture);
    for (const is of here) if (is.type === type) is.run(event);
  };
  run("window", true);
  handle(event);
  if (!stopped) run("document", false);
  if (!stopped) run("window", false);
  const { href } = link;
  for (const run of page.timers.splice(0)) run();
  return href;
}

test("a panel is given its own address, whichever page of it is loaded", () => {
  assert.equal(load(SHIM, "/n/box/").path, "/");
  assert.equal(load(SHIM, "/n/box/chats/x?y=1#z").path, "/chats/x?y=1#z");
  assert.equal(load(SHIM, "/n/box?y=1#z").path, "/?y=1#z");
  assert.equal(load(SHIM, "/n/boxer/").path, "/n/boxer/");
});

test("a panel that is loaded again finds the state its router left", () => {
  const { path, state } = load(SHIM, "/chats/x", { state: "the router's" });
  assert.deepEqual([path, state], ["/chats/x", "the router's"]);
});

test("a panel's frame that was given the client goes back to the page it asked for", () => {
  const { path } = load(WAY_BACK, "/chats/x?y=1#z", { frame: "/n/box/" });
  assert.equal(path, "/n/box/chats/x?y=1#z");
});

test("a panel's frame that was opened before there is a worker asks again, once", async () => {
  const first = load(WAY_BACK, "/n/box/", { frame: "/n/box/" });
  await settled();
  assert.deepEqual([first.path, first.reloads], ["/n/box/", 0]);
  first.startWorker();
  await settled();
  assert.deepEqual([first.path, first.reloads], ["/n/box/", 1]);

  // The browser passes the worker by, so that this page is here again.
  const second = load(WAY_BACK, "/n/box/", { frame: "/n/box/", state: first.state });
  second.startWorker();
  await settled();
  assert.equal(second.reloads, 0);
});

test("the client stays where it is in a tab, and in a frame that is not a panel's", () => {
  assert.equal(load(WAY_BACK, "/chats/x").path, "/chats/x");
  assert.equal(load(WAY_BACK, "/chats/x", { frame: "/elsewhere" }).path, "/chats/x");
});

const ATTACHMENT = { href: "/api/agents/attachment/1", target: "_blank" };
const NAMED = `${ORIGIN}/n/box/api/agents/attachment/1`;

test("a tab of the panel's own that was given the client goes back to its machine", () => {
  const tab = new Map();
  load(SHIM, "/n/box/files?path=a.md", { tab });

  for (const [path, how, referrer] of [
    ["/files?path=a.md#l3", "reload"],
    ["/files", "back_forward"],
    ["/other", "navigate", `${ORIGIN}/files`],
    // This client has the same address as the panel's home page.
    ["/", "reload"],
    ["/", "back_forward"],
    ["/?chat=1", "navigate", `${ORIGIN}/files`],
  ]) {
    assert.equal(load(WAY_BACK, path, { tab, how, referrer }).path, `/n/box${path}`, how);
  }
});

test("a tab of the panel's own shows the client where that is wanted", () => {
  const tab = new Map();
  load(SHIM, "/n/box/files", { tab });
  const stays = (path, options) => {
    const page = load(WAY_BACK, path, { tab, ...options });
    assert.equal(page.path, path);
    return page;
  };

  const typed = stays("/#adi-invite:abc");
  stays("/", { referrer: "https://example.com/" });
  // The entry in the tab's history is the client's from then on.
  stays("/", { state: typed.state, how: "reload" });
  stays("/", { state: typed.state, how: "back_forward" });
  // The static host has answered, and would do so again.
  stays("/n/box/files", { how: "reload" });
});

test("a panel in a frame leaves no name for the tab around it", () => {
  const tab = new Map();
  load(SHIM, "/n/box/files", { tab, frame: "/n/box/" });
  assert.equal(load(WAY_BACK, "/", { tab, how: "reload" }).path, "/");
});

test("a link that opens another tab says whose it is, while the browser follows it", () => {
  const panel = load(SHIM, "/n/box/");
  const attachment = new Anchor({ ...ATTACHMENT });
  assert.equal(follow(panel, attachment), NAMED);
  assert.equal(attachment.getAttribute("href"), ATTACHMENT.href);

  const file = new Anchor({ href: "/files?path=a.md#l3" });
  for (const how of [
    { metaKey: true },
    { ctrlKey: true },
    { shiftKey: true },
    { type: "auxclick", button: 1 },
  ])
    assert.equal(follow(panel, file, how), `${ORIGIN}/n/box/files?path=a.md#l3`);
});

test("a panel's own handlers come first", () => {
  const panel = load(SHIM, "/n/box/");
  const attachment = new Anchor({ ...ATTACHMENT });

  const seen = [];
  const handle = (event) => {
    seen.push(attachment.href);
    event.stopPropagation();
  };
  panel.window.addEventListener("click", () => seen.push("not stopped"));
  assert.equal(follow(panel, attachment, { handle }), NAMED);
  assert.deepEqual(seen, [ORIGIN + ATTACHMENT.href]);

  const prevent = (event) => event.preventDefault();
  assert.equal(follow(panel, attachment, { handle: prevent }), ORIGIN + ATTACHMENT.href);

  const change = () => attachment.setAttribute("href", "/api/changed");
  assert.equal(follow(panel, attachment, { handle: change }), `${ORIGIN}/n/box/api/changed`);
  assert.equal(attachment.getAttribute("href"), "/api/changed");
});

test("a panel's own handlers come first on the window, too, with each click", () => {
  const panel = load(SHIM, "/n/box/");
  const link = new Anchor({ ...ATTACHMENT });
  const seen = [];
  panel.window.addEventListener("click", () => seen.push(link.getAttribute("href")));
  assert.equal(follow(panel, link), NAMED);
  panel.window.addEventListener("click", () => seen.push(link.getAttribute("href")));
  assert.equal(follow(panel, link), NAMED);
  assert.deepEqual(seen, Array(3).fill(ATTACHMENT.href));

  panel.window.addEventListener("click", (event) => event.preventDefault());
  assert.equal(follow(panel, link), ORIGIN + ATTACHMENT.href);
});

test("a link that gets another address while the browser follows it keeps that one", () => {
  const panel = load(SHIM, "/n/box/");
  const attachment = new Anchor({ ...ATTACHMENT });
  // As when the panel draws the link anew, which it had put off before the shim did.
  const handle = () => panel.timers.push(() => attachment.setAttribute("href", "/api/next"));
  follow(panel, attachment, { handle });
  assert.equal(attachment.getAttribute("href"), "/api/next");
});

test("a link that the panel follows itself, or that leads elsewhere, stays as it is", () => {
  const panel = load(SHIM, "/n/box/");
  const target = "_blank";
  for (const attributes of [
    { href: "/files" },
    { href: "/files", target: "_self" },
    { href: "/files", target, download: "" },
    { href: "/n/other/files", target },
    { href: "https://example.com/files", target },
    { href: `blob:${ORIGIN}/0b2c`, target },
    { href: "mailto:a@example.com", target },
  ]) {
    const link = new Anchor({ ...attributes });
    assert.equal(follow(panel, link), new URL(attributes.href, ORIGIN).href);
  }

  // For the right button the browser only has a menu.
  const link = new Anchor({ href: "/files", target });
  assert.equal(follow(panel, link, { type: "auxclick", button: 2 }), `${ORIGIN}/files`);
  assert.equal(follow(panel, new Anchor({}), { metaKey: true }), "");
});

test("a link home says whose it is where this client has the same address", () => {
  const home = { href: "/?chat=1" };
  const own = load(SHIM, "/n/box/files");
  assert.equal(follow(own, new Anchor({ ...home })), `${ORIGIN}/n/box/?chat=1`);
  assert.equal(follow(own, new Anchor({ href: "https://example.com/" })), "https://example.com/");
  const framed = load(SHIM, "/n/box/files", { frame: "/n/box/" });
  assert.equal(follow(framed, new Anchor({ ...home })), `${ORIGIN}/?chat=1`);

  // This one leads to a part of the page, which would be loaded again.
  assert.equal(follow(load(SHIM, "/"), new Anchor({ href: "#part" })), `${ORIGIN}/#part`);
});

test("a window that a panel opens says whose it is", () => {
  const panel = load(SHIM, "/n/box/");
  panel.window.open("/files", "_blank", "noopener");
  panel.window.open("https://example.com/", "_blank");
  panel.window.open("about:blank");
  panel.window.open("https://:not-a-url");
  assert.deepEqual(panel.opened, [
    ["/n/box/files", "_blank", "noopener"],
    ["https://example.com/", "_blank"],
    ["about:blank"],
    ["https://:not-a-url"],
  ]);
});

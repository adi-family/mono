// `js/panel-shim.js`, which runs in another machine's panel, and the script in `index.html` that
// leads a panel's frame back when it was given this client's own page.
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
const FRAME_CHECK = /<script>(.*?)<\/script>/s.exec(HEAD)?.[1] ?? "";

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

/** A page at `path` that runs `script`. In a frame, that one was opened at the path `frame`. */
function load(script, path, { frame, state = null } = {}) {
  const page = { path, state, reloads: 0, listeners: {}, handlers: [], timers: [], opened: [] };
  const { href, pathname, search, hash } = new URL(path, ORIGIN);
  const context = vm.createContext({
    addEventListener: (type, run, capture = false) => page.handlers.push({ type, run, capture }),
    document: {
      currentScript: { dataset: { node: "box" } },
      get baseURI() {
        return new URL(page.path, ORIGIN).href;
      },
    },
    frameElement: frame ? { src: ORIGIN + frame } : null,
    history: { replaceState: (state, _, path) => Object.assign(page, { path, state }) },
    location: {
      href,
      origin: ORIGIN,
      pathname,
      search,
      hash,
      replace: (path) => Object.assign(page, { path }),
      reload: () => (page.reloads += 1),
    },
    navigator: {
      serviceWorker: { addEventListener: (type, listener) => (page.listeners[type] = listener) },
    },
    open: (...args) => page.opened.push(args),
    setTimeout: (run) => page.timers.push(run),
    EventTarget,
    HTMLAnchorElement: Anchor,
    URL,
  });
  context.window = context;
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
  const run = (capture) => {
    for (const on of page.handlers) if (on.type === type && on.capture === capture) on.run(event);
  };
  run(true);
  handle(event);
  if (!stopped) run(false);
  const { href } = link;
  for (const run of page.timers.splice(0)) run();
  return href;
}

test("a panel is given its own address, whichever page of it is loaded", () => {
  assert.equal(load(SHIM, "/n/box/").path, "/");
  assert.equal(load(SHIM, "/n/box/chats/x?y=1#z").path, "/chats/x?y=1#z");
});

test("a panel that is loaded again finds the state its router left", () => {
  const { path, state } = load(SHIM, "/chats/x", { state: "the router's" });
  assert.deepEqual([path, state], ["/chats/x", "the router's"]);
});

test("a panel's frame that was given the client goes back to the page it asked for", () => {
  const { path } = load(FRAME_CHECK, "/chats/x?y=1#z", { frame: "/n/box/" });
  assert.equal(path, "/n/box/chats/x?y=1#z");
});

test("a panel's frame that was opened before there is a worker waits for it", () => {
  const page = load(FRAME_CHECK, "/n/box/", { frame: "/n/box/" });
  assert.deepEqual([page.path, page.reloads], ["/n/box/", 0]);
  page.listeners.controllerchange();
  assert.equal(page.reloads, 1);
});

test("the client stays where it is in a tab, and in a frame that is not a panel's", () => {
  assert.equal(load(FRAME_CHECK, "/chats/x").path, "/chats/x");
  assert.equal(load(FRAME_CHECK, "/chats/x", { frame: "/elsewhere" }).path, "/chats/x");
});

const ATTACHMENT = { href: "/api/agents/attachment/1", target: "_blank" };
const NAMED = `${ORIGIN}/n/box/api/agents/attachment/1`;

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

test("a link that gets another address while the browser follows it keeps that one", () => {
  const panel = load(SHIM, "/n/box/");
  const attachment = new Anchor({ ...ATTACHMENT });
  panel.window.addEventListener("click", () => attachment.setAttribute("href", "/api/next"));
  follow(panel, attachment);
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

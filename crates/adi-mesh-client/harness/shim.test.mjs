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

/** A page at `path` that runs `script`. In a frame, that one was opened at the path `frame`. */
function load(script, path, { frame, state = null } = {}) {
  const page = { path, state, reloads: 0, listeners: {} };
  const { href, pathname, search, hash } = new URL(path, ORIGIN);
  const context = vm.createContext({
    document: { currentScript: { dataset: { node: "box" } } },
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
    EventTarget,
    URL,
  });
  context.window = context;
  vm.runInContext(script, context);
  return page;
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

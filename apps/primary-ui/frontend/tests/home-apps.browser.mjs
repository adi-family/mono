/**
 * Home catalog regressions against isolated Chrome and intercepted app API fixtures.
 * Every /api/* request is fulfilled here, and Home is expected to make reads only.
 * Run: bun frontend/tests/home-apps.browser.mjs
 * Optional: SHOWCASE_URL, CHROME_BIN, BROWSER_SCREENSHOTS_DIR
 */
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";

const origin = new URL(process.env.SHOWCASE_URL ?? "http://design-system.adi").origin;
const apiBase = process.env.APP_API_BASE ?? "/api/app";
const fixturePath = (pathname) => apiBase === "/api" && pathname.startsWith("/api/") ? `/api/app${pathname.slice(4)}` : pathname;
const chromePath = process.env.CHROME_BIN ?? (process.platform === "darwin"
  ? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" : "google-chrome");
const profile = await mkdtemp(resolve(tmpdir(), "design-system-home-tests-"));
const chrome = Bun.spawn([
  chromePath, "--headless=new", "--remote-debugging-port=0", `--user-data-dir=${profile}`,
  "--no-first-run", "--no-default-browser-check", "--disable-background-networking", "about:blank",
], { stdout: "ignore", stderr: "ignore" });

const local = { dashboards: [
  { id: "design-system", name: "Design System", description: "Shared component gallery", host: "design-system.adi", frontend_running: true, archived_at: null },
  { id: "sleeping-app", name: "Sleeping app", description: "A local app that wakes when opened", host: "sleeping-app.adi", frontend_running: false, archived_at: null },
  { id: "archived", name: "Archived app", host: "archived.adi", frontend_running: false, archived_at: 1000 },
] };
const fleet = { nodes: [
  { node: "server-alpha", locked: false, error: null, dashboards: [
    { id: "crm", name: "CRM", description: "Customer accounts", service: "crm", url: "http://crm.server-alpha.n.adi/", allowed: true, running: false },
    { id: "design-system", name: "Design System", service: "design-system", url: "http://design-system.server-alpha.n.adi/", allowed: true, running: true },
    { id: "restricted", name: "Restricted app", service: "restricted", url: "http://restricted.server-alpha.n.adi/", allowed: false, running: true },
    { id: "no-address", name: "Unroutable app", service: null, url: null, allowed: false, running: false },
  ] },
  { node: "server-beta", locked: false, error: null, dashboards: [
    { id: "crm", name: "CRM", description: "Customer accounts on another machine", service: "crm", url: "http://crm.server-beta.n.adi/", allowed: true, running: true },
  ] },
  { node: "locked-machine", locked: true, error: null, dashboards: [] },
  { node: "failed-machine", locked: false, error: "The machine could not be reached.", dashboards: [] },
] };
const requests = [];
const errors = [];
const mockErrors = [];
const checks = [];
const diagnosticsPath = /^\/api\/app\/diagnostics\/(query|report)$/;
let failLocal = false;
let failFleet = false;
let held = null;
let socket;
let send;
let evaluate;
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const q = (selector) => `document.querySelector(${JSON.stringify(selector)})`;
const grid = 'main[aria-label="Home"] ul[aria-label="Applications"]';
const links = `${grid} [data-slot="home-app-link"]`;
const app = (source, name) => `${grid} li[data-source="${source}"] [aria-label^="${name} · "]`;
const selector = '[data-slot="app-topbar"] [data-slot="node-selector"]';
const menu = '[data-slot="node-selector-menu"]';
const menuItem = (name) => `[...document.querySelectorAll('${menu} [role="menuitemcheckbox"]')].find(node=>node.textContent.trim()===${JSON.stringify(name)})`;
const eventLog = `JSON.parse(sessionStorage.getItem('adi.event-log.v1') ?? '{"events":[]}').events`;

async function until(fn, description, timeout = 10000) {
  const deadline = Date.now() + timeout;
  let last;
  do {
    try { const result = await fn(); if (result) return result; } catch (error) { last = error; }
    await pause(25);
  } while (Date.now() < deadline);
  throw new Error(`Timed out: ${description}${last ? ` (${last.message})` : ""}`);
}

async function fulfill(requestId, data) {
  try {
    await send("Fetch.fulfillRequest", {
      requestId, responseCode: 200,
      responseHeaders: [{ name: "Content-Type", value: "application/json" }, { name: "Cache-Control", value: "no-store" }],
      body: Buffer.from(JSON.stringify(data)).toString("base64"),
    });
  } catch (error) {
    // Reloads may cancel an in-flight fixture response.
    if (!/Invalid InterceptionId|Invalid interceptionId|Invalid requestId|No resource with given identifier|interception.*not found/i.test(error.message)) throw error;
  }
}

/** Keeps both catalog reads unanswered until the returned function is called, so a test can look at Home mid-refresh. */
function holdCatalogs() {
  let release;
  held = new Promise((resolve) => { release = resolve; });
  return () => { held = null; release(); };
}

async function intercept({ requestId, request }) {
  const url = new URL(request.url);
  requests.push({ method: request.method, path: fixturePath(url.pathname) });
  // A held read is answered with whatever the fixtures say once it is released.
  if (held && /^\/api\/app\/(fleet\/)?dashboards$/.test(fixturePath(url.pathname))) await held;
  if (request.method === "GET" && fixturePath(url.pathname) === "/api/app/dashboards") {
    // Malformed catalogs exercise the query error path without adding expected HTTP console errors.
    await fulfill(requestId, failLocal ? { error: "Fixture local listing failure" } : local);
  } else if (request.method === "GET" && fixturePath(url.pathname) === "/api/app/fleet/dashboards") {
    await fulfill(requestId, failFleet ? { error: "Fixture fleet listing failure" } : fleet);
  } else if (request.method === "GET" && fixturePath(url.pathname) === "/api/app/fleet/nodes") {
    // The topbar machine selector lists the paired fleet on every page, Home included.
    await fulfill(requestId, { nodes: fleet.nodes.map(({ node, locked }) => ({ node, locked })) });
  } else if (request.method === "GET" && fixturePath(url.pathname) === "/api/app/meta") {
    // Home's quick actions ask whether this machine has its primary agent and sessions to import.
    await fulfill(requestId, { name: "adi-agent", default_prompt: "", agent: { name: "adi-agent" }, form: { backends: [], fields: [] } });
  } else if (request.method === "GET" && fixturePath(url.pathname) === "/api/app/user/me/config") {
    await fulfill(requestId, { featured_agents: [], featured_users: [], seen_find_agent: true });
  } else if (request.method === "GET" && /^\/api\/app\/node\/[^/]+\/api\/health$/.test(fixturePath(url.pathname))) {
    // A chosen machine is asked for its version, which decides how its chats are read.
    await fulfill(requestId, { ok: true, service: "adi-app", version: "1.58.0", uptime_secs: 60 });
  } else if (request.method === "POST" && diagnosticsPath.test(fixturePath(url.pathname))) {
    // The rail's event log keeps its rows on the machine: it asks for the stored ones and files each new one.
    await fulfill(requestId, url.pathname.endsWith("/query") ? { records: [] } : { ok: true });
  } else {
    mockErrors.push(`Unexpected API request: ${request.method} ${url.pathname}`);
    await fulfill(requestId, { error: "Only Home catalog reads are allowed." });
  }
}

try {
  const port = await until(async () => Number((await readFile(resolve(profile, "DevToolsActivePort"), "utf8")).split("\n")[0]), "Chrome debugging port", 20000);
  const tabs = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
  socket = new WebSocket(tabs.find((tab) => tab.type === "page").webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = reject; });
  let nextId = 1;
  const pending = new Map();
  send = (method, params = {}) => {
    const id = nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { pending.delete(id); reject(new Error(`CDP timeout: ${method}`)); }, 10000);
      pending.set(id, { resolve, reject, timer });
      socket.send(JSON.stringify({ id, method, params }));
    });
  };
  socket.onmessage = (event) => {
    const message = JSON.parse(event.data);
    if (message.id) {
      const waiting = pending.get(message.id);
      if (!waiting) return;
      pending.delete(message.id);
      clearTimeout(waiting.timer);
      message.error ? waiting.reject(new Error(JSON.stringify(message.error))) : waiting.resolve(message.result);
    }
    if (message.method === "Fetch.requestPaused") void intercept(message.params).catch((error) => mockErrors.push(error.message));
    if (message.method === "Runtime.exceptionThrown") errors.push(message.params.exceptionDetails.exception?.description ?? message.params.exceptionDetails.text);
    if (message.method === "Runtime.consoleAPICalled" && message.params.type === "error") errors.push(message.params.args.map((item) => item.value ?? item.description).join(" "));
    if (message.method === "Log.entryAdded" && message.params.entry.level === "error") errors.push(message.params.entry.text);
  };
  evaluate = async (expression) => {
    const result = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text);
    return result.result.value;
  };
  async function click(selector) {
    await evaluate(`${q(selector)}.scrollIntoView({block:'center'})`);
    const point = await evaluate(`(() => { const r=${q(selector)}.getBoundingClientRect(); return {x:r.x+r.width/2,y:r.y+r.height/2}; })()`);
    await send("Input.dispatchMouseEvent", { type: "mousePressed", button: "left", clickCount: 1, ...point });
    await send("Input.dispatchMouseEvent", { type: "mouseReleased", button: "left", clickCount: 1, ...point });
    await evaluate("new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))");
  }
  async function type(text) {
    await fill('[aria-label="Search apps"]', text);
  }
  async function fill(selector, text) {
    await click(selector);
    await evaluate(`${q(selector)}.select()`);
    await send("Input.dispatchKeyEvent", { type: "keyDown", key: "Backspace", code: "Backspace", windowsVirtualKeyCode: 8 });
    await send("Input.dispatchKeyEvent", { type: "keyUp", key: "Backspace", code: "Backspace", windowsVirtualKeyCode: 8 });
    if (text) await send("Input.insertText", { text });
    await evaluate("new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))");
  }
  async function key(key, code, windowsVirtualKeyCode, modifiers = 0) {
    await send("Input.dispatchKeyEvent", { type: "keyDown", key, code, windowsVirtualKeyCode, modifiers });
    await send("Input.dispatchKeyEvent", { type: "keyUp", key, code, windowsVirtualKeyCode, modifiers });
    await evaluate("new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))");
  }
  /** Ticks or unticks machines in the topbar selector, the only machine control Home has. */
  async function toggleMachines(...names) {
    await click(selector);
    await until(() => evaluate(`!!${q(menu)}`), "machine selector opens");
    for (const name of names) {
      const before = await evaluate(`${menuItem(name)}.getAttribute('aria-checked')`);
      await evaluate(`${menuItem(name)}.click()`);
      await until(() => evaluate(`${menuItem(name)}.getAttribute('aria-checked')!==${JSON.stringify(before)}`), `${name} is toggled`);
    }
    await key("Escape", "Escape", 27);
    await until(() => evaluate(`!${q(menu)}`), "machine selector closes");
  }
  async function check(name, fn) { await fn(); checks.push(name); console.log(`PASS ${name}`); }
  /** Reloads and waits for the new document: the old one would still satisfy a `ready()` that expects the same count. */
  async function reload() {
    await evaluate("window.staleDocument = true");
    await send("Page.reload", { ignoreCache: true });
    await until(() => evaluate(`!window.staleDocument && !!${q(grid)}`), "the reloaded Home is mounted");
  }
  async function ready(count = 2) {
    await until(() => evaluate(`${q(grid)}?.getAttribute('aria-busy')==='false' && document.querySelectorAll('${grid} > li').length===${count}`), "Home catalog is settled");
  }
  /** Chooses the theme in the command palette, the one place outside Settings that offers it. */
  async function setTheme(dark) {
    if (await evaluate("document.documentElement.classList.contains('dark')") !== dark) {
      await key("k", "KeyK", 75, 2);
      await until(() => evaluate("document.activeElement.getAttribute('aria-label')==='Search commands'"), "command palette opens");
      await send("Input.insertText", { text: `${dark ? "dark" : "light"} theme` });
      await until(() => evaluate("document.querySelectorAll('[data-slot=\"command-palette\"] [role=\"option\"]').length===1"), "the palette offers the theme");
      await key("Enter", "Enter", 13);
    }
    await until(() => evaluate(`document.documentElement.classList.contains('dark')===${dark}`), "theme is applied");
  }
  /** A CSS color as the page computes it, so a painted color can be compared with a theme token. */
  const themeColor = (color) => evaluate(`(() => { const probe=document.createElement('i'); probe.style.color=${JSON.stringify(color)}; document.body.append(probe); const value=getComputedStyle(probe).color; probe.remove(); return value; })()`);
  /** Waits, because colors fade when the theme changes. */
  async function painted(selector, color, property = "backgroundColor") {
    const expected = await themeColor(color);
    await until(async () => await evaluate(`getComputedStyle(${q(selector)})[${JSON.stringify(property)}]`) === expected, `${selector} settles on ${color}, ${expected}`);
  }

  await Promise.all([send("Runtime.enable"), send("Page.enable"), send("Log.enable")]);
  // No continueRequest branch: no API call can escape these fixtures, including future writes.
  await send("Fetch.enable", { patterns: [
    { urlPattern: "*/api/*", requestStage: "Request" },
    { urlPattern: "*://app.adi/api/*", requestStage: "Request" },
  ] });
  // `Fetch` does not see WebSockets. One that never opens keeps the app's live socket off the machine too.
  await send("Page.addScriptToEvaluateOnNewDocument", { source: `window.WebSocket = new Proxy(window.WebSocket, { construct: (target, args) => new URL(args[0], location.href).pathname === "/api/ws" ? { readyState: 0, send() {}, close() {} } : Reflect.construct(target, args) });` });
  await send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 1000, deviceScaleFactor: 1, mobile: false });
  // Every document notes each distinct state its app grid was painted in, from the first frame on.
  await send("Page.addScriptToEvaluateOnNewDocument", { source: `
    window.homeFrames = [];
    (function sample() {
      const list = document.querySelector(${JSON.stringify(grid)});
      if (list) {
        const frame = { apps: list.children.length, busy: list.getAttribute('aria-busy'), status: document.querySelector('main[aria-label="Home"] [role="status"]')?.textContent ?? '' };
        const last = window.homeFrames[window.homeFrames.length - 1];
        if (!last || last.apps !== frame.apps || last.busy !== frame.busy || last.status !== frame.status) window.homeFrames.push(frame);
      }
      requestAnimationFrame(sample);
    })();` });
  const catalogReads = (since) => requests.slice(since).filter((request) => /^\/api\/app\/(fleet\/)?dashboards$/.test(request.path)).length;
  const forgetSaved = (kind) => evaluate(`localStorage.removeItem('adi.home-apps.${kind}.v1')`);
  await send("Page.navigate", { url: `${origin}/` });
  await ready();

  await check("Home has an absolute expand control without a section sidebar", async () => {
    const control = '[data-slot="workspace-expand"]';
    assert.equal(await evaluate(`getComputedStyle(document.querySelector('${control}')).position`), 'absolute');
    assert.equal(await evaluate(`document.querySelector('[data-slot="app-secondary-navigation"]').hidden`), true);
    await click('[aria-label="Expand workspace"]');
    assert.equal(await evaluate(`getComputedStyle(document.querySelector('[data-slot="app-sidebar"]')).display`), 'none');
    assert.equal(await evaluate(`getComputedStyle(document.querySelector('[data-slot="app-topbar"]')).display`), 'none');
    assert.deepEqual(await evaluate(`(() => {const r=document.querySelector('[data-slot="app-content"]').getBoundingClientRect();return [r.x,r.y,r.width,r.height]})()`), [0,0,1280,1000]);
    await click('[aria-label="Restore navigation"]');
    assert.equal(await evaluate(`getComputedStyle(document.querySelector('[data-slot="app-topbar"]')).display`), 'flex');
  });

  await check("Home defaults to Freeform mode without workspace text, mode switch, or New folder button, and has the bottom floating dock", async () => {
    const home = 'main[aria-label="Home"]';
    assert.equal(await evaluate(`${q(home)}.dataset.homeMode`), "freeform");
    assert.equal(await evaluate(`${q(home)}.innerText.includes('Your workspace')`), false);
    assert.equal(await evaluate(`${q(home)}.innerText.includes('Open an app or start a new chat')`), false);
    assert.equal(await evaluate(`!!${q('[data-slot="home-mode-switch"]')}`), false);
    assert.equal(await evaluate(`!!${q('[data-slot="home-new-folder"]')}`), false);
    assert.equal(await evaluate(`!!${q('[aria-label="Search apps"]')}`), false);
    assert.equal(await evaluate(`!!${q('[data-slot="home-floating-dock"]')}`), true);
    assert.equal(await evaluate(`${q('[data-slot="home-new-chat"]')}.textContent.trim()`), "New chat");
    assert.equal(await evaluate(`${q('[data-slot="home-list-chats"]')}.textContent.trim()`), "List chats");
    assert.equal(await evaluate(`${q('[data-slot="home-apps-progress"]')}.textContent.trim()`), "App Center");
    assert.equal(await evaluate(`!!${q('[data-slot="home-create-app-chat"]')}`), false);
  });

  await check("Freeform mode can create, rename, drag apps into, persist, and delete folders", async () => {
    await evaluate(`(() => {
      const el = document.querySelector('main[aria-label="Home"]');
      const r = el.getBoundingClientRect();
      el.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2, clientX: r.left + r.width / 2, clientY: r.top + 200 }));
    })()`);
    await until(() => evaluate(`!!${q('[data-slot="freeform-menu-new-folder"]')}`), "background menu opens for new folder");
    await click('[data-slot="freeform-menu-new-folder"]');
    await until(() => evaluate(`!!${q('[data-slot="home-folder-modal"]')}`), "folder modal opens");
    assert.equal(await evaluate(`!!${q('[data-slot="home-folder-add-app"]')}`), false);
    await fill('[data-slot="home-folder-name"]', "Work");
    await click('[data-slot="home-folder-close"]');
    await until(() => evaluate(`!${q('[data-slot="home-folder-modal"]')}`), "folder modal closes");
    assert.equal(await evaluate(`document.querySelectorAll('[data-slot="home-folder-tile"]').length`), 1);
    assert.equal(await evaluate(`${q('[data-slot="home-folder-tile"]')}.textContent.includes('Work')`), true);
    const pts = await evaluate(`(() => {
      const app = ${q(`${grid} > li[data-slot="home-freeform-item"]`)}.getBoundingClientRect();
      const folder = ${q('[data-slot="home-folder-tile"]')}.getBoundingClientRect();
      return {
        app: { x: app.x + app.width / 2, y: app.y + app.height / 2 },
        folder: { x: folder.x + folder.width / 2, y: folder.y + folder.height / 2 },
      };
    })()`);
    await send("Input.dispatchMouseEvent", { type: "mousePressed", button: "left", clickCount: 1, x: pts.app.x, y: pts.app.y });
    await send("Input.dispatchMouseEvent", { type: "mouseMoved", button: "left", buttons: 1, x: pts.folder.x, y: pts.folder.y });
    await send("Input.dispatchMouseEvent", { type: "mouseReleased", button: "left", clickCount: 1, x: pts.folder.x, y: pts.folder.y });
    await until(() => evaluate(`document.querySelectorAll('${grid} > li[data-slot="home-freeform-item"]').length === 1`), "app is dragged into folder");
    await reload();
    await until(() => evaluate(`document.querySelectorAll('[data-slot="home-folder-tile"]').length === 1`), "folder persists across reload");
    await click('[data-slot="home-folder-tile"]');
    await until(() => evaluate(`!!${q('[data-slot="home-folder-modal"]')} && document.querySelectorAll('[data-slot="home-folder-modal"] ul > li').length === 1`), "folder reopens with dragged app");
    await click('[data-slot="home-folder-delete"]');
    await until(() => evaluate(`!${q('[data-slot="home-folder-modal"]')} && document.querySelectorAll('[data-slot="home-folder-tile"]').length === 0`), "deleting folder returns apps to desktop");
    await ready(2);
  });

  await check("iOS-style long-hover over another app creates a folder, and edge-shift reorders", async () => {
    const first = `${grid} > li[data-slot="home-freeform-item"]:nth-of-type(1)`;
    const second = `${grid} > li[data-slot="home-freeform-item"]:nth-of-type(2)`;
    const rects = await evaluate(`(() => {
      const a = ${q(first)}.getBoundingClientRect();
      const b = ${q(second)}.getBoundingClientRect();
      return {
        a: { x: a.x + a.width / 2, y: a.y + a.height / 2 },
        b: { x: b.x + b.width / 2, y: b.y + b.height / 2 },
        bEdge: { x: b.x + b.width * 0.9, y: b.y + b.height / 2 },
      };
    })()`);

    // 1. Shift slightly onto the outer edge of the second app -> shifts it aside without creating a folder.
    await send("Input.dispatchMouseEvent", { type: "mousePressed", button: "left", clickCount: 1, x: rects.a.x, y: rects.a.y });
    await send("Input.dispatchMouseEvent", { type: "mouseMoved", button: "left", buttons: 1, x: rects.bEdge.x, y: rects.bEdge.y });
    await until(() => evaluate(`${q(second)}.dataset.col === '0'`), "second app shifts left in real time");
    await send("Input.dispatchMouseEvent", { type: "mouseReleased", button: "left", clickCount: 1, x: rects.bEdge.x, y: rects.bEdge.y });
    await until(() => evaluate(`${q(first)}.dataset.col === '1' && ${q(second)}.dataset.col === '0'`), "shift commits new positions");
    assert.equal(await evaluate(`document.querySelectorAll('[data-slot="home-folder-tile"]').length`), 0);
    await pause(220);

    // 2. Long-hover directly over the center of the other app (>=450ms) -> shows New folder badge and creates a folder on drop.
    const afterShift = await evaluate(`(() => {
      const a = ${q(first)}.getBoundingClientRect();
      const b = ${q(second)}.getBoundingClientRect();
      return {
        a: { x: a.x + a.width / 2, y: a.y + a.height / 2 },
        b: { x: b.x + b.width / 2, y: b.y + b.height / 2 },
      };
    })()`);
    await send("Input.dispatchMouseEvent", { type: "mousePressed", button: "left", clickCount: 1, x: afterShift.a.x, y: afterShift.a.y });
    await send("Input.dispatchMouseEvent", { type: "mouseMoved", button: "left", buttons: 1, x: afterShift.b.x, y: afterShift.b.y });
    await until(() => evaluate(`!!${q('[data-slot="home-folder-create-badge"]')}`), "long-hover shows New folder badge");
    await send("Input.dispatchMouseEvent", { type: "mouseReleased", button: "left", clickCount: 1, x: afterShift.b.x, y: afterShift.b.y });
    await until(() => evaluate(`!!${q('[data-slot="home-folder-modal"]')} && document.querySelectorAll('[data-slot="home-folder-modal"] ul > li').length === 2`), "dropping creates folder with both apps");
    await click('[data-slot="home-folder-delete"]');
    await until(() => evaluate(`!${q('[data-slot="home-folder-modal"]')} && document.querySelectorAll('[data-slot="home-folder-tile"]').length === 0`), "cleanup folder");
    await ready(2);
  });

  await check("Freeform right-click supports custom app names, hiding/unhiding, and background images", async () => {
    const rightClick = async (selectorExpr) => {
      await evaluate(`(() => {
        const el = ${selectorExpr};
        if (!el) throw new Error("Right-click target not found");
        const r = el.getBoundingClientRect();
        el.dispatchEvent(new MouseEvent("contextmenu", {
          bubbles: true,
          cancelable: true,
          button: 2,
          clientX: r.left + Math.min(24, r.width / 2),
          clientY: r.top + Math.min(24, r.height / 2),
        }));
      })()`);
    };

    // 1. Right-click an app -> Set custom name -> persists across reload -> Reset name.
    await rightClick(q(app("", "Sleeping app")));
    await until(() => evaluate(`${q('[data-slot="freeform-context-menu"]')}?.dataset.contextKind === 'app'`), "app context menu opens");
    await click('[data-slot="freeform-menu-rename"]');
    await until(() => evaluate(`!!${q('[data-slot="freeform-rename-input"]')}`), "rename input opens");
    await fill('[data-slot="freeform-rename-input"]', "Naptime");
    await click('[data-slot="freeform-rename-save"]');
    await until(() => evaluate(`!!${q(app("", "Naptime"))}`), "app displays custom name");
    await reload();
    await until(() => evaluate(`!!${q(app("", "Naptime"))}`), "custom name persists across reload");

    await rightClick(q(app("", "Naptime")));
    await until(() => evaluate(`!!${q('[data-slot="freeform-menu-reset-name"]')}`), "reset name option shown");
    await click('[data-slot="freeform-menu-reset-name"]');
    await until(() => evaluate(`!!${q(app("", "Sleeping app"))}`), "original name restored");

    // 2. Right-click an app -> Hide -> persists -> right-click background -> Show hidden -> Unhide.
    await rightClick(q(app("", "Sleeping app")));
    await until(() => evaluate(`!!${q('[data-slot="freeform-menu-toggle-hide"]')}`), "hide menu item shown");
    await click('[data-slot="freeform-menu-toggle-hide"]');
    await until(() => evaluate(`document.querySelectorAll('${grid} > li[data-slot="home-freeform-item"]').length === 1`), "hidden app disappears");
    await reload();
    await until(() => evaluate(`document.querySelectorAll('${grid} > li[data-slot="home-freeform-item"]').length === 1`), "hidden state persists across reload");

    await rightClick(`document.querySelector('main[aria-label="Home"]')`);
    await until(() => evaluate(`${q('[data-slot="freeform-context-menu"]')}?.dataset.contextKind === 'background'`), "background context menu opens");
    await click('[data-slot="freeform-menu-toggle-show-hidden"]');
    await until(() => evaluate(`document.querySelectorAll('${grid} > li[data-hidden="true"]').length === 1`), "hidden app is revealed dimmed");

    await rightClick(q(app("", "Sleeping app")));
    await until(() => evaluate(`${q('[data-slot="freeform-menu-toggle-hide"]')}?.textContent.trim() === 'Unhide'`), "unhide menu item shown");
    await click('[data-slot="freeform-menu-toggle-hide"]');
    await until(() => evaluate(`document.querySelectorAll('${grid} > li[data-slot="home-freeform-item"]').length === 2 && document.querySelectorAll('${grid} > li[data-hidden="true"]').length === 0`), "app unhidden");

    // 3. Right-click background -> Set background image -> persists -> Remove background image.
    const sampleBg = "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='4' height='4'%3E%3Crect width='4' height='4' fill='%23222'/%3E%3C/svg%3E";
    await rightClick(`document.querySelector('main[aria-label="Home"]')`);
    await until(() => evaluate(`!!${q('[data-slot="freeform-menu-set-bg"]')}`), "set background menu item shown");
    await click('[data-slot="freeform-menu-set-bg"]');
    await until(() => evaluate(`!!${q('[data-slot="freeform-bg-url-input"]')}`), "background URL input opens");
    await fill('[data-slot="freeform-bg-url-input"]', sampleBg);
    await click('[data-slot="freeform-bg-save"]');
    await until(() => evaluate(`!!${q('[data-slot="home-freeform-background"]')}`), "background layer renders");
    await reload();
    await until(() => evaluate(`!!${q('[data-slot="home-freeform-background"]')}`), "background persists across reload");

    await rightClick(`document.querySelector('main[aria-label="Home"]')`);
    await until(() => evaluate(`!!${q('[data-slot="freeform-menu-remove-bg"]')}`), "remove background menu item shown");
    await click('[data-slot="freeform-menu-remove-bg"]');
    await until(() => evaluate(`!${q('[data-slot="home-freeform-background"]')}`), "background image removed");
    await ready(2);
  });

  await check("Home has no machine filter, lock or unlock controls of its own", async () => {
    const home = 'main[aria-label="Home"]';
    assert.equal(await evaluate(`document.querySelectorAll('${home} nav, ${home} [data-slot="home-machine-filter"], ${home} [aria-label="Unavailable machines"]').length`), 0);
    assert.equal(await evaluate(`[...document.querySelectorAll('${home} button')].filter(el=>/^(Lock|Unlock)\\b/.test(el.getAttribute('aria-label') ?? el.textContent.trim())).length`), 0);
    assert.equal(await evaluate(`${q(home)}.innerText.includes('All machines')`), false);
    assert.equal(await evaluate(`!!${q('dialog')}`), false);
    assert.equal(await evaluate(`${q('[data-slot="home-new-chat"]')}.textContent.trim()`), "New chat");
  });

  await check("a fresh visit lists this machine's apps, matching the topbar selector", async () => {
    assert.equal(await evaluate(`${q(selector)}.textContent.trim()`), "This machine");
    assert.equal(await evaluate(`document.querySelectorAll('${grid} > li').length`), 2);
    assert.equal(await evaluate(`document.querySelectorAll('${grid} > li[data-source=""]').length`), 2);
    assert.equal(await evaluate(`${q(app("", "Sleeping app"))}.textContent.includes('This machine')`), false);
    assert.equal(await evaluate(`${q(grid)}.textContent.includes('Archived app')`), false);
  });

  await check("ticking machines in the topbar selector adds their apps without leaving Home", async () => {
    await click(selector);
    await until(() => evaluate(`${q(`${menu} p`)}?.textContent==='Apps and sessions from'`), "the selector says it decides Home's apps");
    await key("Escape", "Escape", 27);
    await until(() => evaluate(`!${q(menu)}`), "machine selector closes");
    await toggleMachines("server-alpha");
    await ready(6);
    assert.equal(await evaluate(`${q(selector)}.textContent.trim()`), "2 machines");
    assert.equal(await evaluate(`document.querySelectorAll('${grid} > li[data-source="server-alpha"]').length`), 4);
    await toggleMachines("server-beta");
    await ready(7);
    assert.equal(await evaluate(`${q(app("server-beta", "CRM"))}.textContent.includes('server-beta')`), false);
    assert.equal(await evaluate("location.pathname + location.search"), "/");
    assert.deepEqual(await evaluate("JSON.parse(localStorage.getItem('adi-session-sources'))"), { local: true, nodes: ["server-alpha", "server-beta"] });
  });

  await check("unticking a machine, this one included, removes its apps and stays on Home", async () => {
    await toggleMachines("This machine");
    await ready(5);
    assert.equal(await evaluate(`document.querySelectorAll('${grid} > li[data-source=""]').length`), 0);
    assert.equal(await evaluate(`!!${q('main[aria-label="Home"]')} && location.pathname + location.search`), "/");
    await toggleMachines("server-alpha");
    await ready(1);
    assert.equal(await evaluate(`${q(selector)}.textContent.trim()`), "server-beta");
    assert.equal(await evaluate("location.pathname + location.search"), "/");
    await toggleMachines("This machine", "server-alpha");
    await ready(7);
  });

  await check("duplicate remote IDs, stopped apps and remote gallery copies keep their own URLs", async () => {
    const href = (source, name) => evaluate(`${q(app(source, name))}.getAttribute('href')`);
    assert.equal(await href("", "Design System"), "/library");
    assert.equal(await href("", "Sleeping app"), "http://sleeping-app.adi/");
    assert.equal(await href("server-alpha", "CRM"), "http://crm.server-alpha.n.adi/");
    assert.equal(await href("server-beta", "CRM"), "http://crm.server-beta.n.adi/");
    assert.equal(await href("server-alpha", "Design System"), "http://design-system.server-alpha.n.adi/");
    assert.equal(await evaluate(`document.querySelectorAll('${links}').length`), 6);
  });

  await check("access-required and unroutable apps stay visible without requesting grants", async () => {
    assert.equal(await evaluate(`${q(app("server-alpha", "Restricted app"))}.getAttribute('href')`), "http://app.server-alpha.n.adi/");
    assert.equal(await evaluate(`${q(app("server-alpha", "Restricted app"))}.textContent.includes('Access required')`), true);
    assert.equal(await evaluate(`${q(app("server-alpha", "Unroutable app"))}.dataset.slot`), "home-app-unavailable");
    assert.equal(await evaluate(`${q(app("server-alpha", "Unroutable app"))}.textContent.includes('No app address is available.')`), true);
  });

  await check("an unreachable chosen machine is recorded in the event log, not on the page", async () => {
    assert.equal(await evaluate(`${eventLog}.some(event=>event.area==='Apps')`), false, "machines that are not chosen report nothing");
    await toggleMachines("failed-machine");
    await until(() => evaluate(`${eventLog}.some(event=>event.area==='Apps' && event.source==='failed-machine' && event.level==='error' && event.message==='The machine could not be reached.')`), "the failure reaches the event log");
    await ready(7);
    assert.equal(await evaluate(`document.querySelectorAll('main[aria-label="Home"] [role="alert"]').length`), 0);
    assert.equal(await evaluate(`${q('main[aria-label="Home"]')}.innerText.includes('failed-machine')`), false);
    await toggleMachines("failed-machine");
  });

  await check("a locked machine cannot be chosen and none of its state shows on Home", async () => {
    await click(selector);
    await until(() => evaluate(`!!${q(menu)}`), "machine selector opens");
    assert.equal(await evaluate(`${menuItem("locked-machine")}.disabled`), true);
    await key("Escape", "Escape", 27);
    await until(() => evaluate(`!${q(menu)}`), "machine selector closes");
    assert.equal(await evaluate(`${q('main[aria-label="Home"]')}.innerText.includes('locked-machine')`), false);
  });

  await check("Strict mode shows app count and search without workspace header or mode switch", async () => {
    await evaluate(`localStorage.setItem('adi.home-mode.v1', 'strict')`);
    await reload();
    await ready(7);
    assert.equal(await evaluate(`${q('main[aria-label="Home"]')}.dataset.homeMode`), "strict");
    assert.equal(await evaluate(`${q('main[aria-label="Home"]')}.innerText.includes('Your workspace')`), false);
    assert.equal(await evaluate(`${q('main[aria-label="Home"]')}.innerText.includes('Open an app or start a new chat')`), false);
    assert.equal(await evaluate(`!!${q('[data-slot="home-mode-switch"]')}`), false);
    assert.equal(await evaluate(`${q('[data-slot="home-app-count"]')}.textContent`), "7");
    await type("CRM");
    assert.equal(await evaluate(`document.querySelectorAll('${grid} > li').length`), 2);
    await toggleMachines("server-beta");
    assert.equal(await evaluate(`document.querySelectorAll('${grid} > li').length`), 1);
    await toggleMachines("server-beta");
    await type("server-beta");
    assert.equal(await evaluate(`document.querySelectorAll('${grid} > li').length`), 1);
    await type("shared component");
    assert.equal(await evaluate(`document.querySelectorAll('${grid} > li').length`), 1);
    await type("missing application");
    assert.equal(await evaluate(`document.querySelectorAll('${grid} > li').length`), 0);
    assert.equal(await evaluate(`${q('main[aria-label="Home"] [role="status"]')}.textContent`), "No apps found for “missing application”.");
    await click('[aria-label="Clear app search"]');
    assert.equal(await evaluate(`document.activeElement.getAttribute('aria-label')`), "Search apps");
    assert.equal(await evaluate(`document.querySelectorAll('${grid} > li').length`), 7);
  });

  await check("a return visit opens with the saved apps and refreshes them in the background", async () => {
    assert.deepEqual(await evaluate(`Object.keys(localStorage).filter(key=>key.startsWith('adi.home-apps.')).sort()`), ["adi.home-apps.fleet.v1", "adi.home-apps.local.v1"]);
    assert.equal(await evaluate(`/"dir"|"routes"|"service"/.test(localStorage.getItem('adi.home-apps.local.v1') + localStorage.getItem('adi.home-apps.fleet.v1'))`), false);
    const release = holdCatalogs();
    const before = requests.length;
    await reload();
    await until(() => catalogReads(before) >= 2, "both catalogs are being read again");
    await pause(150);
    assert.deepEqual(await evaluate("window.homeFrames"), [{ apps: 7, busy: "false", status: "7 apps." }], "the saved apps are the first and only thing painted while the reads are out");
    assert.equal(await evaluate(`${q(app("", "Design System"))}.getAttribute('href')`), "/library");
    assert.equal(await evaluate(`${q(app("server-beta", "CRM"))}.getAttribute('href')`), "http://crm.server-beta.n.adi/");
    assert.equal(await evaluate(`${q(app("server-alpha", "Restricted app"))}.textContent.includes('Access required')`), true);
    assert.equal(await evaluate(`!!${q(app("", "Design System"))}.querySelector('svg')`), true, "a saved app keeps its icon");
    // The server's answer wins as soon as it arrives: one app is new, another is gone.
    local.dashboards.push({ id: "new-app", name: "New app", host: "new-app.adi", frontend_running: true, archived_at: null });
    const [gone] = fleet.nodes[1].dashboards.splice(0, 1);
    release();
    await until(() => evaluate(`!!${q(app("", "New app"))} && !${q(app("server-beta", "CRM"))}`), "the refresh replaces the saved apps");
    await ready(7);
    const frames = await evaluate("window.homeFrames");
    assert.ok(frames.every((frame) => frame.apps >= 6 && frame.busy === "false" && !frame.status.startsWith("Loading")), `the grid is never emptied or marked loading: ${JSON.stringify(frames)}`);
    local.dashboards.pop();
    fleet.nodes[1].dashboards.push(gone);
    await reload();
    await until(() => evaluate(`!${q(app("", "New app"))} && !!${q(app("server-beta", "CRM"))}`), "the next visit follows the server again");
    await ready(7);
  });

  await check("a refresh that fails keeps the saved apps listed without inline error text", async () => {
    failLocal = true;
    failFleet = true;
    await evaluate("sessionStorage.removeItem('adi.event-log.v1')");
    await reload();
    await until(() => evaluate(`${eventLog}.filter(event=>event.area==='Apps' && event.level==='error').length >= 2`), "both failures are recorded in the event log");
    assert.equal(await evaluate(`document.querySelectorAll('main[aria-label="Home"] [role="alert"]').length`), 0);
    assert.equal(await evaluate(`document.querySelectorAll('${grid} > li').length`), 7);
    failLocal = false;
    failFleet = false;
    await reload();
    await ready(7);
  });

  await check("a machine failure in the saved catalog is logged only once this visit has read it", async () => {
    const logged = `${eventLog}.some(event=>event.area==='Apps' && event.source==='failed-machine')`;
    await toggleMachines("failed-machine");
    await until(() => evaluate(logged), "the failure is logged while the machine is chosen");
    const release = holdCatalogs();
    const before = requests.length;
    await evaluate("sessionStorage.removeItem('adi.event-log.v1')");
    await reload();
    await until(() => catalogReads(before) >= 2, "both catalogs are being read again");
    await pause(150);
    assert.equal(await evaluate(`document.querySelectorAll('${grid} > li').length`), 7);
    assert.equal(await evaluate(logged), false, "what the last visit saw is not reported as news");
    release();
    await until(() => evaluate(logged), "the failure is logged once the machine has answered");
    await toggleMachines("failed-machine");
  });

  await check("a local catalog failure preserves remote apps without showing error text on Home", async () => {
    failLocal = true;
    await forgetSaved("local");
    await reload();
    await ready(5);
    assert.equal(await evaluate(`document.querySelectorAll('main[aria-label="Home"] [role="alert"]').length`), 0);
    assert.equal(await evaluate(`document.querySelectorAll('${grid} > li').length`), 5);
    assert.equal(await evaluate(`!!${q(app("server-beta", "CRM"))}`), true);
    failLocal = false;
    await reload();
    await ready(7);
  });

  await check("a fleet catalog failure preserves local apps without showing error text on Home", async () => {
    failFleet = true;
    await forgetSaved("fleet");
    await reload();
    await ready(2);
    assert.equal(await evaluate(`document.querySelectorAll('main[aria-label="Home"] [role="alert"]').length`), 0);
    assert.equal(await evaluate(`document.querySelectorAll('${grid} > li').length`), 2);
    assert.equal(await evaluate(`${q(app("", "Design System"))}.getAttribute('href')`), "/library");
    failFleet = false;
    await reload();
    await ready(7);
  });

  await check("a fleet catalog failure is not shown while only this machine is chosen", async () => {
    await toggleMachines("server-alpha", "server-beta");
    await ready(2);
    failFleet = true;
    const before = requests.length;
    await reload();
    await ready(2);
    await until(() => requests.slice(before).some((request) => request.path === "/api/app/fleet/dashboards"), "the failing fleet catalog was read");
    await pause(150);
    assert.equal(await evaluate(`document.querySelectorAll('main[aria-label="Home"] [role="alert"]').length`), 0);
    assert.equal(await evaluate(`${q('main[aria-label="Home"] [role="status"]')}.textContent`), "2 apps.");
    failFleet = false;
    await reload();
    await ready(2);
    await toggleMachines("server-alpha", "server-beta");
    await ready(7);
  });

  await check("mobile app tiles wrap into multiple columns without horizontal overflow", async () => {
    for (const width of [390, 430]) {
      await send("Emulation.setDeviceMetricsOverride", { width, height: 900, deviceScaleFactor: 1, mobile: true });
      await evaluate("new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))");
      const layout = await evaluate(`(() => {const list=${q(grid)};const rect=list.getBoundingClientRect();return {columns:getComputedStyle(list).gridTemplateColumns.split(/\\s+/).length,left:rect.left,right:rect.right,overflow:document.documentElement.scrollWidth>innerWidth};})()`);
      assert.ok(layout.columns >= 2, `${width}px viewport has multiple app columns`);
      assert.ok(layout.left >= 0 && layout.right <= width + 1, `${width}px app grid fits the viewport`);
      assert.equal(layout.overflow, false, `${width}px page does not overflow horizontally`);
    }
  });

  await check("light and dark Home apply theme tokens with rendered components and no errors", async () => {
    for (const dark of [false, true]) {
      await setTheme(dark);
      await painted('[data-slot="home-new-chat"]', "var(--brand)");
      await painted(`${grid} [data-slot="card"]`, "var(--card-foreground)", "color");
      await painted(`${grid} [data-slot="card"] .icon-glass`, "var(--muted)");
      assert.equal(await evaluate(`document.querySelectorAll('${grid} [data-slot="card"]').length`), 7);
      assert.equal(await evaluate("document.documentElement.scrollWidth<=innerWidth"), true);
      if (process.env.BROWSER_SCREENSHOTS_DIR) {
        await mkdir(process.env.BROWSER_SCREENSHOTS_DIR, { recursive: true });
        await evaluate("window.scrollTo({top:0,behavior:'instant'})");
        const screenshot = await send("Page.captureScreenshot", { format: "png", captureBeyondViewport: false });
        await writeFile(resolve(process.env.BROWSER_SCREENSHOTS_DIR, `design-system-home-${dark ? "dark" : "light"}.png`), Buffer.from(screenshot.data, "base64"));
      }
    }
  });

  assert.deepEqual(mockErrors, [], "all API requests stayed within the Home fixture contract");
  assert.deepEqual(errors, [], "zero browser exceptions or console errors");
  assert.deepEqual(requests.filter((request) => request.method !== "GET" && !diagnosticsPath.test(request.path)), [], "Home only reads; the event log's own stored rows aside");
  console.log(`\n${checks.length} Home browser scenarios passed; all API requests intercepted; zero real mutations, exceptions or console errors.`);
} catch (error) {
  console.error(`Home browser check failed after ${checks.length} completed scenarios.`);
  if (errors.length) console.error(`Browser errors: ${errors.join("\n")}`);
  if (mockErrors.length) console.error(`Fixture errors: ${mockErrors.join("\n")}`);
  console.error(`Intercepted requests: ${JSON.stringify(requests)}`);
  if (evaluate && socket?.readyState === WebSocket.OPEN) {
    try { console.error(JSON.stringify(await evaluate(`({path:location.pathname,title:document.title,apps:document.querySelectorAll('${grid} > li').length,alerts:Array.from(document.querySelectorAll('[role="alert"]'),el=>el.textContent),viteError:!!document.querySelector('vite-error-overlay')})`))); }
    catch (diagnosticError) { console.error(`Could not collect diagnostics: ${diagnosticError.message}`); }
  }
  throw error;
} finally {
  socket?.close();
  chrome.kill();
  await chrome.exited;
  await rm(profile, { recursive: true, force: true });
}

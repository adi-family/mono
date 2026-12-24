/**
 * Read-only smoke against the activated primary ADI app using an isolated Chrome profile.
 * Run: bun frontend/tests/primary-app.browser.mjs
 * Optional: SHOWCASE_URL (default http://app.adi), CHROME_BIN, BROWSER_SCREENSHOTS_DIR,
 * MARKETPLACE_ONLY=1 to check just the catalog (also works against the dashboard).
 * API GETs, GraphQL queries and the read-only POSTs (two transcript reads, a trigger's log tail, the
 * event log's stored rows, the MCP app catalog) reach the real backend; every other API write is
 * blocked before it leaves Chrome and fails this check. The live socket, `/api/ws`, is not
 * intercepted: it only carries reads.
 */
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";

const origin = new URL(process.env.SHOWCASE_URL ?? "http://app.adi").origin;
const chromePath = process.env.CHROME_BIN ?? (process.platform === "darwin"
  ? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" : "google-chrome");
const profile = await mkdtemp(resolve(tmpdir(), "adi-primary-smoke-"));
const chrome = Bun.spawn([
  chromePath, "--headless=new", "--remote-debugging-port=0", `--user-data-dir=${profile}`,
  "--no-first-run", "--no-default-browser-check", "--disable-background-networking", "about:blank",
], { stdout: "ignore", stderr: "ignore" });

const readPosts = new Set(["/api/agents/run/peek", "/api/agents/run/steps", "/api/triggers/log", "/api/diagnostics/query", "/api/knowledge/notes", "/api/knowledge/note/get", "/api/knowledge/search", "/api/mcp/app/agent-catalog"]);
// The rail's event log files each event the page reports with `POST /api/diagnostics/report`,
// which adds a row to the machine's stored log. A read-only smoke must not, so it is acknowledged
// here without leaving Chrome. Listed in the summary like the stubbed requests.
const acknowledgedPosts = new Set(["/api/diagnostics/report"]);
/** Whether a GraphQL request is a named query. A document that mentions a mutation anywhere is held to be a write. */
const readsOnly = (postData) => {
  const { query = "" } = JSON.parse(postData ?? "{}");
  return /\bquery \w+/.test(query) && !/\bmutation\b/.test(query);
};
// The native Settings page refreshes the updater's record with `POST /api/update/check` whenever
// that record has gone stale (about half a day). That request leaves the machine and rewrites
// ~/.adi/mono/update/state.json, which a read-only smoke must not do — and which could flip the
// panel into an auto-update mid-check — so it is answered with the current `GET /api/update`
// record instead of being blocked. Listed in the summary so a run shows it happened.
const stubbedPosts = new Set(["/api/update/check"]);
const errors = [];
const blocked = [];
const stubbed = [];
const interceptionErrors = [];
const requests = [];
const checks = [];
const pause = (ms) => new Promise((done) => setTimeout(done, ms));
const q = (selector) => `document.querySelector(${JSON.stringify(selector)})`;
const grid = 'main[aria-label="Home"] ul[aria-label="Applications"]';
let stage = "startup";
let socket;
let send;
let evaluate;

async function until(fn, description, timeout = 20000) {
  const deadline = Date.now() + timeout;
  let last;
  do {
    try { const result = await fn(); if (result) return result; } catch (error) { last = error; }
    await pause(50);
  } while (Date.now() < deadline);
  throw new Error(`Timed out: ${description}${last ? ` (${last.message})` : ""}`);
}

async function intercept({ requestId, request }) {
  const url = new URL(request.url);
  const path = url.pathname;
  // The dashboard reaches the same API under /api/app, and a paired machine's through the relay.
  const nativePath = path.replace(/^\/api\/app(?=\/)/, "/api").replace(/^\/api\/node\/[a-z0-9-]+\/api(?=\/)/, "/api");
  const label = `${request.method} ${url.origin}${path}`;
  requests.push({ stage, method: request.method, path });
  if (url.origin === origin && (request.method === "GET" || request.method === "HEAD"
    || (request.method === "POST" && (readPosts.has(nativePath) || (nativePath === "/api/graphql" && readsOnly(request.postData)))))) {
    await send("Fetch.continueRequest", { requestId });
  } else if (url.origin === origin && request.method === "POST" && acknowledgedPosts.has(nativePath)) {
    stubbed.push(label);
    await send("Fetch.fulfillRequest", {
      requestId, responseCode: 200,
      responseHeaders: [{ name: "Content-Type", value: "application/json" }],
      body: Buffer.from(JSON.stringify({ ok: true })).toString("base64"),
    });
  } else if (url.origin === origin && request.method === "POST" && stubbedPosts.has(nativePath)) {
    stubbed.push(label);
    const record = await fetch(`${url.origin}${path.replace(/\/check$/, "")}`);
    await send("Fetch.fulfillRequest", {
      requestId, responseCode: record.status,
      responseHeaders: [{ name: "Content-Type", value: record.headers.get("content-type") ?? "application/json" }],
      body: Buffer.from(await record.arrayBuffer()).toString("base64"),
    });
  } else {
    blocked.push(label);
    await send("Fetch.fulfillRequest", {
      requestId, responseCode: 403,
      responseHeaders: [{ name: "Content-Type", value: "application/json" }],
      body: Buffer.from(JSON.stringify({ ok: false, error: "Blocked by the read-only primary app smoke test." })).toString("base64"),
    });
  }
}

async function screenshot(name) {
  if (!process.env.BROWSER_SCREENSHOTS_DIR) return;
  await mkdir(process.env.BROWSER_SCREENSHOTS_DIR, { recursive: true });
  const shot = await send("Page.captureScreenshot", { format: "png", captureBeyondViewport: false });
  await writeFile(resolve(process.env.BROWSER_SCREENSHOTS_DIR, `primary-app-${name}.png`), Buffer.from(shot.data, "base64"));
}

try {
  const port = await until(async () => Number((await readFile(resolve(profile, "DevToolsActivePort"), "utf8")).split("\n")[0]), "Chrome debugging port");
  const tabs = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
  socket = new WebSocket(tabs.find((tab) => tab.type === "page").webSocketDebuggerUrl);
  await new Promise((done, reject) => { socket.onopen = done; socket.onerror = reject; });
  let nextId = 1;
  const pending = new Map();
  send = (method, params = {}) => {
    const id = nextId++;
    return new Promise((done, reject) => {
      const timer = setTimeout(() => { pending.delete(id); reject(new Error(`CDP timeout: ${method}`)); }, 15000);
      pending.set(id, { done, reject, timer });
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
      message.error ? waiting.reject(new Error(JSON.stringify(message.error))) : waiting.done(message.result);
    }
    if (message.method === "Fetch.requestPaused") void intercept(message.params).catch((error) => {
      // A full document navigation may cancel a read while it is being continued.
      if (!/Invalid InterceptionId|Invalid interceptionId|Invalid requestId|No resource with given identifier|interception.*not found/i.test(error.message)) interceptionErrors.push(error.message);
    });
    let detail;
    if (message.method === "Runtime.exceptionThrown") detail = message.params.exceptionDetails.exception?.description ?? message.params.exceptionDetails.text;
    if (message.method === "Runtime.consoleAPICalled" && message.params.type === "error") detail = message.params.args.map((arg) => arg.value ?? arg.description).join(" ");
    if (message.method === "Log.entryAdded" && message.params.entry.level === "error") detail = message.params.entry.text;
    if (detail) errors.push({ stage, detail });
  };
  evaluate = async (expression) => {
    const result = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text);
    return result.result.value;
  };
  async function check(name, fn) {
    stage = name;
    await fn();
    // Give asynchronously logged render/fetch failures time to arrive.
    await pause(300);
    assert.deepEqual(blocked, [], "no unexpected API writes or cross-origin API requests");
    assert.deepEqual(interceptionErrors, [], "API interception remains active");
    assert.deepEqual(errors, [], "zero browser exceptions or console errors");
    checks.push(name);
    console.log(`PASS ${name}`);
  }
  async function navigate(path, selector) {
    await send("Page.navigate", { url: `${origin}${path}` });
    await until(() => evaluate(`!!${q(selector)}`), `${path} renders ${selector}`);
  }
  async function click(selector) {
    await evaluate(`${q(selector)}.scrollIntoView({block:'center'})`);
    const point = await evaluate(`(() => {const r=${q(selector)}.getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2};})()`);
    await send("Input.dispatchMouseEvent", { type: "mousePressed", button: "left", clickCount: 1, ...point });
    await send("Input.dispatchMouseEvent", { type: "mouseReleased", button: "left", clickCount: 1, ...point });
  }
  /** A CSS color as the page computes it, so a painted color can be compared with a theme token. */
  const themeColor = (color) => evaluate(`(() => { const probe=document.createElement('i'); probe.style.color=${JSON.stringify(color)}; document.body.append(probe); const value=getComputedStyle(probe).color; probe.remove(); return value; })()`);
  async function painted(selector, color, property = "backgroundColor") {
    const expected = await themeColor(color);
    await until(async () => await evaluate(`getComputedStyle(${q(selector)})[${JSON.stringify(property)}]`) === expected, `${selector} settles on ${color}, ${expected}`);
  }
  async function settingsLink() {
    assert.equal(await evaluate(`${q('[data-slot="global-navigation"] a[aria-label="Settings"]')}?.href`), `${origin}/settings`);
  }

  await Promise.all([send("Runtime.enable"), send("Page.enable"), send("Log.enable"), send("Network.enable")]);
  await send("Network.setBypassServiceWorker", { bypass: true });
  await send("Fetch.enable", { patterns: [{ urlPattern: "*/api/*", requestStage: "Request" }] });
  await send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 1000, deviceScaleFactor: 1, mobile: false });

  await check("Marketplace opens the new catalog from global navigation", async () => {
    await navigate("/marketplace", 'main[aria-label="Marketplace"]');
    assert.equal(await evaluate("document.title"), "Marketplace — ADI");
    assert.equal(await evaluate(`${q('a[aria-label="Marketplace"]')}.getAttribute('aria-current')`), "page");
    await until(() => evaluate(`document.querySelectorAll('main[aria-label="Marketplace"] [data-slot="card"]').length > 0`), "marketplace packages load");
    const media = await evaluate(`fetch('${process.env.MARKETPLACE_ONLY === "1" ? "/api/app" : "/api"}/marketplace').then(response=>response.json()).then(data=>({icons:data.apps.filter(item=>item.icon).length,previews:data.apps.filter(item=>item.gallery?.length).length}))`);
    // The catalog is operator data: icons are expected of every entry, a gallery is the publisher's choice.
    assert(media.icons > 0, "live catalog publishes icons");
    assert.equal(await evaluate(`document.querySelectorAll('[data-slot="marketplace-icon"]').length`), media.icons, "catalog icons render");
    // Cards carry no banner: the gallery is the package page's business.
    assert.equal(await evaluate(`document.querySelectorAll('[data-slot="marketplace-preview"]').length`), 0, "catalog cards show no gallery banner");
    const packageLinks = await evaluate(`Array.from(document.querySelectorAll('[data-slot="marketplace-package-link"]'),link=>({href:link.href,tag:link.tagName}))`);
    assert(packageLinks.length > 0 && packageLinks.every(link=>link.tag === "A" && link.href.startsWith(`${origin}/marketplace/`)), "package actions navigate to React detail pages");
    async function imagesLoaded() {
      return evaluate(`Promise.all(Array.from(document.querySelectorAll('main[aria-label="Marketplace"] img'), async image => {await image.decode();return image.naturalWidth>0;})).then(results=>results.length>0&&results.every(Boolean))`);
    }
    await until(imagesLoaded, "marketplace icons and previews decode");
    // Cards are summaries only: no inline preview toggle, galleries live on the package page.
    assert.equal(await evaluate(`document.querySelectorAll('main[aria-label="Marketplace"] [data-slot="card"] button[aria-expanded]').length`), 0, "cards have no quick preview toggle");
    await painted('main[aria-label="Marketplace"] [data-slot="card"]', "var(--card)");
    // The topbar alone says whose marketplace this is; the page does not repeat it.
    assert.match(await evaluate(`${q('button[aria-label="Marketplace machine"]')}?.textContent ?? ''`), /This machine/, "the topbar names the machine being browsed");
    assert.equal(await evaluate(`document.querySelectorAll('[data-slot="marketplace-machine"]').length`), 0, "no machine and sources line under the filters");
    if (process.env.MARKETPLACE_ONLY !== "1") await settingsLink();
    await screenshot("marketplace");
  });

  if (process.env.MARKETPLACE_ONLY !== "1") {
    await check("Package page opens the React installation dialog", async () => {
      // The live catalog is operator data, so the package is picked from it rather than named here — a
      // published entry can be withdrawn. The project-name prefill follows the page's own rule: the
      // scaffold element's published name, else the package name.
      const sample = await evaluate(`fetch('/api/marketplace').then(response=>response.json()).then(data=>{const apps=data.apps.filter(app=>app.marketplace==='adi');const app=apps.find(app=>!(app.elements??[]).some(el=>el.kind==='project'))??apps[0];return app?{slug:app.slug,name:app.name,project:(app.elements??[]).find(el=>el.kind==='project')?.name??app.name}:null;})`);
      assert(sample, "the live catalog lists at least one package");
      await navigate("/marketplace", '[data-slot="marketplace-package-link"]');
      await click(`[data-slot="marketplace-package-link"][href="/marketplace/adi/${sample.slug}"]`);
      await until(() => evaluate(`location.pathname === '/marketplace/adi/${sample.slug}' && ${q('[data-slot="marketplace-package"]')}?.textContent.includes(${JSON.stringify(sample.name)})`), `React ${sample.slug} detail page loads`);
      assert(await evaluate(`!!${q('[data-slot="global-navigation"]')}`), 'package keeps the React application shell');
      await send('Page.reload');
      await until(() => evaluate(`!!${q('[data-slot="marketplace-install"]')}`), 'direct reload keeps the React package page');
      await click('[data-slot="marketplace-install"]');
      await until(() => evaluate(`!!${q('[data-slot="marketplace-install-form"] input[aria-label="Project name"]')}`), "existing installation destination form opens");
      assert.equal(await evaluate(`${q('input[aria-label="Project name"]')}.value`), sample.project);
      await screenshot("package-install");
      await click('[data-slot="marketplace-install-form"] button[type="button"]');
      await until(() => evaluate(`!${q('[data-slot="marketplace-install-form"]')}`), "installation dialog closes without installing");
    });

    await check("Installed package opens React copy management", async () => {
      const installed = await evaluate(`fetch('/api/marketplace').then(response=>response.json()).then(data=>data.apps.find(app=>app.marketplace==='adi'&&app.installs?.length))`);
      if (!installed) return;
      await navigate("/marketplace", '[data-slot="marketplace-package-link"]');
      await click(`[data-slot="marketplace-package-link"][href="/marketplace/adi/${installed.slug}"]`);
      await until(() => evaluate(`!!${q('[data-slot="marketplace-installed"]')}`), "installed copy controls render");
      assert((await evaluate(`${q('[data-slot="marketplace-installed"]')}.textContent`)).includes(installed.installs[0].id), "installed copy identity is visible");
      assert(await evaluate(`!!${q('[data-slot="marketplace-installed"] a')} || !!${q('[data-slot="marketplace-installed"] button')}`), "existing Open or Start actions are available");
      await screenshot("package-installed");
    });

    await check("Home renders the live application grid and styled New chat", async () => {
      await navigate("/", grid);
      await until(() => evaluate(`${q(grid)}?.getAttribute('aria-busy')==='false'`), "live Home catalog settles");
      assert.equal(await evaluate("document.title"), "Home — ADI");
      // The desktop places each app itself; the plain grid is a choice in Settings.
      assert(await evaluate(`(() => { const list=${q(grid)}; return getComputedStyle(list).display==='grid' || Array.from(list.children).every(tile=>getComputedStyle(tile).position==='absolute'); })()`), "the apps are laid out");
      assert.equal(await evaluate(`${q('[data-slot="home-new-chat"]')}?.textContent.trim()`), "New chat");
      await painted('[data-slot="home-new-chat"]', "var(--brand)");
      await settingsLink();
      const health = await evaluate(`fetch('/api/health').then(async response=>({status:response.status,data:await response.json()}))`);
      assert.equal(health.status, 200);
      assert.equal(health.data.ok, true);
      assert.equal(health.data.service, "adi-app");
      assert(requests.some((request) => request.stage === stage && request.path === "/api/dashboards"), "Home reads the native catalog directly");
      assert(requests.some((request) => request.stage === stage && request.path === "/api/fleet/dashboards"), "Home reads the native fleet catalog directly");
      assert.equal(await evaluate(`document.querySelectorAll('main[aria-label="Home"] [role="alert"]').length`), 0, "live catalog has no request errors");
      assert(await evaluate(`!!${q('[data-slot="app-topbar"] button[aria-label="Conversation sources"]')}`), "the machine selector is in the Home topbar");
      await screenshot("home");
    });

    await check("trailing-slash library reload renders card and button theme tokens", async () => {
      await navigate("/library/", '#gallery #button-example [data-slot="button"]');
      await until(() => evaluate("location.pathname==='/library'"), "library URL is canonical");
      assert.equal(await evaluate(`${q('#card-example')}?.dataset.slot`), "card");
      await painted('#button-example [data-slot="button"]', "var(--brand)");
      await painted('#card-example', "var(--card)");
      await screenshot("library");
    });

    await check("trailing-slash chat reload renders composer and same-origin native links", async () => {
      // Explicit empty agent keeps this a new draft instead of opening a real transcript.
      await navigate("/chats/?agent=", '[data-slot="app-chat"] [data-slot="chat-composer-input"]');
      await until(() => evaluate(`location.pathname==='/chats' && !!${q('[data-slot="app-chat-sidebar"]')}`), "chat URL is canonical and its sidebar is mounted");
      assert.equal(await evaluate(`${q('[data-slot="chat-composer-input"]')}.textContent`), "");
      await settingsLink();
      await click('button[aria-label="Conversation sources"]');
      const fleet = '[data-slot="node-selector-menu"] a[role="menuitem"]';
      await until(() => evaluate(`!!${q(fleet)}`), "Fleet link is exposed in the sources menu");
      assert.equal(await evaluate(`${q(fleet)}.href`), `${origin}/settings/users`);
      assert.match(await evaluate(`${q(fleet)}.textContent`), /Fleet/);
      await send("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
      await send("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
      await screenshot("new-chat");
    });

    await check("Settings lists this machine's triggers and survives a direct reload", async () => {
      const section = '[data-slot="settings-triggers"]';
      const settled = `${section} [data-slot="trigger-row"], ${section} [data-slot="triggers-empty"]`;
      await navigate("/", grid);
      // Triggers are operator data: the page is compared with what the machine reports, and nothing is written.
      const live = await evaluate(`fetch('/api/triggers').then(response=>response.json()).then(data=>data.triggers.map(trigger=>trigger.name))`);
      await click('[data-slot="global-navigation"] a[aria-label="Settings"]');
      await until(() => evaluate(`location.pathname==='/settings/triggers' && !!${q(settled)}`), "the rail opens Settings on its Triggers section");
      assert.equal(await evaluate("document.title"), "Triggers — Settings — ADI");
      assert.equal(await evaluate(`${q('[data-slot="app-topbar"] h1')}.textContent`), "Settings");
      assert.deepEqual(await evaluate(`Array.from(document.querySelectorAll('[data-slot="trigger-row"]'),row=>row.dataset.trigger)`), live, "every trigger this machine defines is listed, in the machine's order");
      assert.equal(await evaluate(`${q('[data-slot="settings-setup-wizard"]')}.href`), `${origin}/setup`, "the setup wizard is one click away from Settings");
      assert.match(await evaluate(`${q('button[aria-label="Settings machine"]')}?.textContent ?? ''`), /This machine/);
      assert.equal(await evaluate(`document.querySelectorAll('main[aria-label="Settings"] [role="alert"]').length`), 0, "no request errors");
      await painted('[data-slot="trigger-new"]', "var(--primary)");
      // The native app has to hand these addresses to the React shell, or a reload lands in the old panel.
      for (const path of ["/settings", "/settings/", "/settings/triggers/"]) {
        // The page already on screen matches the same selectors, so wait for the new document.
        await evaluate("window.previousDocument=true");
        await send("Page.navigate", { url: `${origin}${path}` });
        await until(() => evaluate(`window.previousDocument===undefined && location.pathname==='/settings/triggers' && !!${q(settled)}`), `a direct load of ${path} renders the React Settings page at its canonical address`);
        assert(await evaluate(`!!${q('[data-slot="global-navigation"]')}`), `${path} keeps the React application shell`);
      }
      await screenshot("settings");
      if (live.length) {
        const name = live[0];
        await navigate(`/settings/triggers?${new URLSearchParams({ trigger: name })}`, '[data-slot="trigger-form"] [name="code"]');
        assert.equal(await evaluate(`${q('[data-slot="trigger-form"] [name="name"]')}.value`), name);
        assert.equal(await evaluate(`${q('[data-slot="trigger-save"]')}.disabled`), true, "an untouched definition has nothing to save");
        await click('nav[aria-label="Trigger views"] a:last-child');
        await until(() => evaluate(`!!${q('[data-slot="trigger-log"] pre')} || !!${q('[data-slot="trigger-log-empty"]')}`), "the trigger's log tail is read");
        assert(requests.some((request) => request.stage === stage && request.method === "POST" && request.path === "/api/triggers/log"), "the log is read from the native API");
        await screenshot("settings-log");
      }
      await navigate("/settings/triggers?new=1", '[data-slot="trigger-form"] [name="name"]');
      assert.equal(await evaluate(`${q('[data-slot="trigger-form"] [name="name"]')}.value`), "");
      assert(await evaluate(`document.querySelectorAll('[data-slot="trigger-form"] [data-preset]').length > 0`), "the machine's presets are offered");
    });

    await check("Tasks sits between Chats and Marketplace in navigation and renders live tasks", async () => {
      await navigate("/", grid);
      const navLabels = await evaluate(`Array.from(document.querySelectorAll('[data-slot="global-navigation"] a[aria-label]'), a => a.getAttribute('aria-label'))`);
      const ordered = ["ADI home", "Chats", "Tasks", "Knowledge", "Marketplace"];
      assert.deepEqual(navLabels.filter((label) => ordered.includes(label)), ordered, "left bar order is Home, Chats, Tasks, Knowledge, Marketplace");
      await click('[data-slot="global-navigation"] a[aria-label="Tasks"]');
      await until(() => evaluate(`location.pathname==='/tasks' && !!${q('main[aria-label="Tasks"]')}`), "Tasks page opens from global navigation");
      assert.equal(await evaluate("document.title"), "Tasks — ADI");
      assert.equal(await evaluate(`${q('[data-slot="app-topbar"] h1')}.textContent`), "Tasks");
      assert.match(await evaluate(`${q('button[aria-label="Tasks machine"]')}?.textContent ?? ''`), /This machine/);
      const settled = '[data-slot="task-row"], [data-slot="tasks-empty"]';
      await until(() => evaluate(`!!${q(settled)}`), "live tasks settle");
      // Default bar shows Project, Status, Assignee, and Add filter (optional filters start compacted).
      assert.equal(await evaluate(`!!${q('[data-slot="filter-status"]')}`), true, "Status filter shown by default");
      assert.equal(await evaluate(`!!${q('[data-slot="filter-assignee"]')}`), true, "Assignee filter shown by default");
      assert.equal(await evaluate(`!!${q('[data-slot="filter-updated"]')}`), false, "Updated starts inside Add filter");
      // Project picker shows subprojects nested under their parent.
      await click('[data-slot="filter-project"] > button');
      await until(() => evaluate(`!!${q('[data-slot="filter-project"] [role="menu"]')}`), "project popover opens");
      assert.equal(await evaluate(`document.querySelectorAll('[data-slot="filter-project"] [data-depth="1"]').length > 0`), true, "subprojects render with depth > 0");
      await send("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
      await send("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
      // Add filter adds an optional filter into the row, and removing/resetting compacts it back.
      await click('[data-slot="add-filter"] > button');
      await until(() => evaluate(`!!${q('[data-slot="add-filter"] [data-add-filter="updated"]')}`), "Add filter menu lists optional filters");
      await click('[data-slot="add-filter"] [data-add-filter="updated"]');
      await until(() => evaluate(`!!${q('[data-slot="filter-updated"] [role="menu"]')}`), "added Updated filter opens immediately");
      await click('[data-slot="filter-updated"] [role="menuitemradio"]:nth-child(2)');
      assert.equal(await evaluate(`!!${q('[data-slot="filter-updated"]')}`), true, "active Updated filter stays in the row");
      await click('[data-slot="filter-updated"] [data-slot="filter-remove"]');
      assert.equal(await evaluate(`!!${q('[data-slot="filter-updated"]')}`), false, "resetting Updated compacts it back into Add filter");
      // Status filter defaults to Open and is a multi-select popover; clicking Blocked selects both Open and Blocked.
      assert.match(await evaluate(`${q('[data-slot="filter-status"] > button')}.textContent`), /Open/, "Status filter defaults to Open");
      await click('[data-slot="filter-status"] > button');
      await until(() => evaluate(`!!${q('[data-slot="filter-status"] [role="menu"]')}`), "status popover opens");
      assert.equal(await evaluate(`${q('[data-slot="filter-status"] [data-status="open"]')}.getAttribute('aria-checked')`), "true");
      await click('[data-slot="filter-status"] [data-status="blocked"]');
      assert.equal(await evaluate(`${q('[data-slot="filter-status"] [data-status="open"]')}.getAttribute('aria-checked')`), "true");
      assert.equal(await evaluate(`${q('[data-slot="filter-status"] [data-status="blocked"]')}.getAttribute('aria-checked')`), "true");
      await click('[data-slot="filter-status"] [data-status="all"]');
      await until(() => evaluate(`!${q('[data-slot="filter-status"] [role="menu"]')}`), "clicking All statuses clears and closes popover");
      // View switcher toggles between List and Trello-like Board columns.
      await click('[data-slot="tasks-view-switch"] [data-view="board"]');
      await until(() => evaluate(`!!${q('[data-region="task-board"]')}`), "Board view renders Trello-like columns");
      assert.equal(await evaluate(`document.querySelectorAll('[data-slot="task-board-column"]').length >= 3`), true, "Board renders Open, Blocked, and Done columns");
      await click('[data-slot="tasks-view-switch"] [data-view="list"]');
      await until(() => evaluate(`!!${q('[data-region="task-list"]')}`), "List view restores");
      // Sorting lives in the column headers.
      assert.equal(await evaluate(`${q('[data-slot="tasks-sort-column"][data-column="updated"]')}.getAttribute('aria-sort')`), "descending");
      await click('[data-slot="tasks-sort-column"][data-column="task"]');
      assert.equal(await evaluate(`${q('[data-slot="tasks-sort-column"][data-column="task"]')}.getAttribute('aria-sort')`), "ascending");
      await click('[data-slot="tasks-sort-column"][data-column="updated"]');
      assert.equal(await evaluate(`${q('[data-slot="tasks-sort-column"][data-column="updated"]')}.getAttribute('aria-sort')`), "descending");
      assert.equal(await evaluate(`document.querySelectorAll('main[aria-label="Tasks"] [role="alert"]').length`), 0, "no request errors on Tasks");
      for (const path of ["/tasks", "/tasks/"]) {
        await evaluate("window.previousDocument=true");
        await send("Page.navigate", { url: `${origin}${path}` });
        await until(() => evaluate(`window.previousDocument===undefined && location.pathname==='/tasks' && !!${q(settled)}`), `direct load of ${path} keeps the React Tasks shell`);
      }
      await screenshot("tasks");
    });

    await check("Knowledge renders its home, base notes, and survives direct reload", async () => {
      await navigate("/", grid);
      await click('[data-slot="global-navigation"] a[aria-label="Knowledge"]');
      await until(() => evaluate(`location.pathname==='/knowledge' && !!${q('main[aria-label="Knowledge"]')}`), "Knowledge page opens from global navigation");
      assert.equal(await evaluate("document.title"), "Knowledge — ADI");
      assert.equal(await evaluate(`${q('[data-slot="app-topbar"] h1')}.textContent`), "Knowledge");
      assert.match(await evaluate(`${q('button[aria-label="Knowledge machine"]')}?.textContent ?? ''`), /This machine/);
      const settled = '[data-region="knowledge-home"]';
      const liveBases = await evaluate(`fetch('/api/knowledge').then(r => r.json()).then(d => d.bases)`);
      await until(() => evaluate(`${q(settled)}?.textContent.includes(${JSON.stringify(` in ${liveBases.length} knowledge base${liveBases.length === 1 ? "" : "s"}`)})`), "the home counts every live knowledge base");
      for (const level of ["global", "agent", "project"]) {
        const group = `[data-slot="knowledge-sidebar-group-${level}"]`;
        if (await evaluate(`${q(group)}?.dataset.expanded==='false'`)) await click(`${group} > button`);
        await until(() => evaluate(`${q(group)}?.dataset.expanded!=='false'`), `the ${level} knowledge bases unfold`);
      }
      assert.deepEqual((await evaluate(`Array.from(document.querySelectorAll('[data-slot="knowledge-base-item"]'),item=>item.dataset.baseId)`)).sort(), liveBases.map((base) => base.id).sort(), "every knowledge base is listed beside the home");
      await screenshot("knowledge-home");
      const withNotes = liveBases.find((base) => base.notes > 0);
      if (withNotes) {
        await click(`[data-slot="knowledge-base-item"][data-base-id=${JSON.stringify(withNotes.id)}]`);
        await until(() => evaluate(`!!${q('[data-slot="knowledge-note-row"]')}`), "clicking a base opens its notes");
        assert.equal(await evaluate(`!!${q('[data-region="global-search"]')}`), false, "a base is shown without the search over all knowledge");
        assert(await evaluate(`!!${q('article[data-region="note-view"] h2')}`), "first note renders in the reader pane");
        await screenshot("knowledge-base");
        await click('[data-slot="knowledge-home-nav"]');
        await until(() => evaluate(`!!${q(settled)}`), "Home returns to Knowledge home");
      }
      assert.equal(await evaluate(`document.querySelectorAll('main[aria-label="Knowledge"] [role="alert"]').length`), 0, "no request errors on Knowledge");
      for (const path of ["/knowledge", "/knowledge/"]) {
        await evaluate("window.previousDocument=true");
        await send("Page.navigate", { url: `${origin}${path}` });
        await until(() => evaluate(`window.previousDocument===undefined && location.pathname==='/knowledge' && !!${q(settled)}`), `direct load of ${path} keeps the React Knowledge shell`);
      }
    });

    await check("Secrets lists this machine's secrets by name and asks for no value", async () => {
      // Secrets are operator data: only how many there are is compared, nothing is revealed, and
      // no screenshot is kept — a picture of this page would carry every secret's name.
      const section = '[data-slot="settings-secrets"]';
      const settled = `${section} [data-slot="secret-row"], ${section} [data-slot="secrets-empty"]`;
      // A direct load: the native app hands this address to the React shell.
      await navigate("/settings/secrets", settled);
      assert.equal(await evaluate("document.title"), "Secrets — Settings — ADI");
      assert(await evaluate(`!!${q('[data-slot="global-navigation"]')}`), "Secrets keeps the React application shell");
      assert.equal(await evaluate(`${q('[data-slot="settings-nav-item"][aria-current="page"]')}.textContent.trim()`), "Secrets");
      const live = await evaluate(`fetch('/api/secrets').then(response=>response.json()).then(data=>({total:data.secrets.length,global:data.secrets.filter(secret=>!secret.project).length,leaked:data.secrets.some(secret=>'value' in secret)}))`);
      assert.equal(live.leaked, false, "the list API carries no value");
      assert.equal(await evaluate(`document.querySelectorAll('[data-slot="secret-row"]').length`), live.total, "every secret this machine holds is listed");
      if (live.total) {
        assert.match(await evaluate(`${q('select[aria-label="Scope"]')}.options[0].textContent`), new RegExp(`^All scopes \\(${live.total}\\)$`));
        assert.equal(await evaluate(`document.querySelectorAll('[data-slot="secret-row"][data-scope=""]').length`), live.global, "global secrets are told from project ones");
        assert.equal(await evaluate(`document.querySelectorAll('[data-slot="secret-reveal"]').length`), live.total, "each value can be revealed, one at a time");
      }
      assert.equal(await evaluate(`document.querySelectorAll('[data-slot="secret-value"]').length`), 0, "no value is shown");
      assert.equal(await evaluate(`document.querySelectorAll('main[aria-label="Settings"] [role="alert"]').length`), 0, "no request errors");
      await painted('[data-slot="secret-new"]', "var(--primary)");
      await navigate("/settings/secrets?new=1", '[data-slot="secret-form"] [name="value"]');
      assert.equal(await evaluate(`${q('[data-slot="secret-form"] [name="value"]')}.dataset.masked`), "true", "a value being typed is masked");
      assert.deepEqual(requests.filter((request) => request.stage === stage && request.method === "POST" && !request.path.endsWith("/diagnostics/query")), [], "listing secrets and opening the form sent nothing and asked for no value");
    });

    await check("legacy /extended/settings bookmark redirects into React Settings", async () => {
      await navigate("/extended/settings", '[data-slot="settings-triggers"]');
      assert.equal(await evaluate("location.pathname"), "/settings/triggers");
      assert.equal(await evaluate(`!!${q('[data-slot="global-navigation"]')}`), true, "legacy bookmark stays inside the React shell");
      await screenshot("legacy-settings-redirect");
    });

  }
  console.log(`\n${checks.length} primary app smoke checks passed; zero writes, exceptions or console errors.${stubbed.length ? ` Answered locally instead of forwarding: ${JSON.stringify(stubbed)}` : ""}`);
} catch (error) {
  console.error(`Primary app smoke failed during ${stage}; ${checks.length} checks completed.`);
  if (errors.length) console.error(`Browser errors: ${JSON.stringify(errors)}`);
  if (blocked.length) console.error(`Blocked API requests: ${JSON.stringify(blocked)}`);
  if (stubbed.length) console.error(`Stubbed API requests: ${JSON.stringify(stubbed)}`);
  if (interceptionErrors.length) console.error(`Interception errors: ${JSON.stringify(interceptionErrors)}`);
  console.error(`API request paths: ${JSON.stringify(requests)}`);
  if (evaluate && socket?.readyState === WebSocket.OPEN) {
    try {
      console.error(JSON.stringify(await evaluate(`({path:location.pathname,title:document.title,home:!!${q(grid)},gallery:!!${q('#gallery')},chat:!!${q('[data-slot="app-chat"]')},native:!!${q('.adi-workbench')}})`)));
      await screenshot("failure");
    } catch (diagnosticError) { console.error(`Could not collect diagnostics: ${diagnosticError.message}`); }
  }
  throw error;
} finally {
  socket?.close();
  chrome.kill();
  await chrome.exited;
  await rm(profile, { recursive: true, force: true });
}

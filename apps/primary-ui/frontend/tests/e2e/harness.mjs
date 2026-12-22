/**
 * UX-First E2E Browser Harness for the ADI Web Platform.
 *
 * Uses isolated headless Chrome over CDP + a fast in-process static server for `dist-primary`
 * (or connects directly to a live `E2E_URL` like `https://app.adi`).
 *
 * Every journey automatically measures:
 *   - Perceived speed (navigation paint time, warm-reload instant paint vs spinner flash,
 *     click-to-settle interaction latency, API request count & duplicate requests)
 *   - Easiness / friction (click count vs budget, visible form field count vs budget,
 *     typed inputs, jargon fields exposed in default view, unlabeled inputs)
 *   - Platform quality (console errors, uncaught exceptions, 4xx/5xx responses, overflow)
 */

import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, extname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
export const FRONTEND_DIR = resolve(__dirname, "../..");
export const DIST_PRIMARY_DIR = resolve(FRONTEND_DIR, "dist-primary");

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".ttf": "font/ttf",
  ".wasm": "application/wasm",
};

/**
 * Technical/internal jargon field names that should NEVER be dumped onto a default user view
 * without progressive disclosure (e.g. an explicit "Advanced" toggle).
 */
export const JARGON_FIELD_PATTERNS = [
  "frequency_penalty",
  "presence_penalty",
  "repeat_penalty",
  "min_p",
  "top_p",
  "top_k",
  "num_ctx",
  "keep_alive",
  "seed",
  "thinking_budget",
  "api_key_env",
  "base_url",
  "fallback_model",
  "append_system_prompt",
  "dangerously_skip_permissions",
  "terminal_sandbox",
  "print_timeout",
  "disable_slash_commands",
  "skip_git_repo_check",
  "output_format",
  "response_format",
  "code_only",
  "pycode",
  "tscode",
  "max_budget_usd",
];

/**
 * Developer-only copy tokens that should never leak onto consumer/business-facing screens
 * (like Onboarding's default view).
 */
export const DEV_JARGON_COPY_PATTERNS = [
  { pattern: /\bruntime default\b/i, label: "Runtime default" },
  { pattern: /\bcli\b/i, label: "CLI" },
  { pattern: /\bagy\b/i, label: "agy" },
  { pattern: /\bharness:[a-z-]+/i, label: "harness:*" },
  { pattern: /\bprocess:[a-z-]+/i, label: "process:*" },
  { pattern: /\bpty:[a-z-]+/i, label: "pty:*" },
  { pattern: /\bclaude-(?:sonnet|opus|haiku)-[0-9.-]+/i, label: "raw Claude model id" },
  { pattern: /\bkimi-k[0-9.]+/i, label: "raw Kimi model id" },
  { pattern: /\bglm-[0-9.]+/i, label: "raw GLM model id" },
  { pattern: /\bgpt-[0-9.]+/i, label: "raw GPT model id" },
  { pattern: /\bgemini-[0-9.]+/i, label: "raw Gemini model id" },
  { pattern: /\bsystem_prompt\b/i, label: "system_prompt" },
  { pattern: /\bapi_key_env\b/i, label: "api_key_env" },
];

export const pause = (ms) => new Promise((done) => setTimeout(done, ms));

export async function until(fn, description, timeout = 15000) {
  const deadline = Date.now() + timeout;
  let lastError;
  do {
    try {
      const value = await fn();
      if (value) return value;
    } catch (error) {
      lastError = error;
    }
    await pause(25);
  } while (Date.now() < deadline);
  throw new Error(`Timed out (${timeout}ms): ${description}${lastError ? ` (${lastError.message})` : ""}`);
}

/**
 * Serves `dist-primary` with SPA fallback so E2E tests start in milliseconds without Vite.
 */
export function startStaticServer(rootDir = DIST_PRIMARY_DIR) {
  if (!existsSync(resolve(rootDir, "index.html"))) {
    throw new Error(
      `Missing ${resolve(rootDir, "index.html")}. Run \`bun run build:primary\` first or pass E2E_URL.`,
    );
  }
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      let rel = decodeURIComponent(url.pathname).replace(/^\/+/, "");
      if (!rel || rel.endsWith("/")) rel = "index.html";
      const candidate = resolve(rootDir, rel);
      if (candidate.startsWith(rootDir) && existsSync(candidate) && !rel.endsWith("/")) {
        const file = Bun.file(candidate);
        if (await file.exists()) {
          const ext = extname(candidate).toLowerCase();
          return new Response(file, {
            headers: {
              "Content-Type": MIME_TYPES[ext] ?? "application/octet-stream",
              "Cache-Control": "no-store",
            },
          });
        }
      }
      // SPA fallback to index.html for client routes like /setup, /tasks, /settings/agents
      return new Response(Bun.file(resolve(rootDir, "index.html")), {
        headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" },
      });
    },
  });
  return {
    origin: `http://127.0.0.1:${server.port}`,
    close: () => server.stop(true),
  };
}

/**
 * Frame-0 browser observer injected into every document to detect loading spinner flashes,
 * paint milestones, and warm-reload SWR instant-paint quality.
 */
const FRAME_OBSERVER_SCRIPT = `
(() => {
  window.__adiUx = {
    startedAt: performance.now(),
    spinnerFrames: 0,
    firstSpinnerAt: null,
    lastSpinnerAt: null,
    spinnerLabel: null,
    firstContentAt: null,
    sawSpinnerBeforeContent: false,
    contentFrames: 0,
    samples: [],
  };
  function isVisible(el) {
    if (!el) return false;
    const style = getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  }
  function findLoadingIndicator() {
    const statuses = document.querySelectorAll('[role="status"], .animate-spin');
    for (const el of statuses) {
      if (!isVisible(el)) continue;
      if (el.classList.contains('animate-spin')) {
        return el.closest('[data-slot]')?.getAttribute('data-slot') || (el.parentElement?.textContent || '').trim().slice(0, 60) || 'spinner';
      }
      const text = (el.textContent || '').trim();
      if (/loading|fetching|connecting|checking/i.test(text)) return text.slice(0, 60);
    }
    return null;
  }
  function hasMeaningfulContent() {
    const main = document.querySelector('main');
    if (!main || !isVisible(main)) return false;
    if (findLoadingIndicator()) return false;
    const interactive = main.querySelectorAll('button, a, input, select, textarea, h1, h2, li, article, tr');
    return interactive.length >= 2;
  }
  let frames = 0;
  function tick() {
    const now = performance.now();
    const loadingLabel = findLoadingIndicator();
    const content = hasMeaningfulContent();
    if (loadingLabel) {
      window.__adiUx.spinnerFrames++;
      if (!window.__adiUx.spinnerLabel) window.__adiUx.spinnerLabel = loadingLabel;
      if (window.__adiUx.firstSpinnerAt === null) window.__adiUx.firstSpinnerAt = now;
      window.__adiUx.lastSpinnerAt = now;
      if (window.__adiUx.firstContentAt === null) window.__adiUx.sawSpinnerBeforeContent = true;
    }
    if (content) {
      window.__adiUx.contentFrames++;
      if (window.__adiUx.firstContentAt === null) window.__adiUx.firstContentAt = now;
    }
    frames++;
    if (frames < 180) requestAnimationFrame(tick);
  }
  requestAnimationFrame(tick);
})();
`;

const READ_ONLY_LIVE_POSTS = new Set([
  "/api/graphql",
  "/api/agents/run/peek",
  "/api/agents/run/steps",
  "/api/triggers/log",
  "/api/diagnostics/query",
  "/api/knowledge/notes",
  "/api/knowledge/note/get",
  "/api/knowledge/search",
  "/api/fs/list",
  "/api/fs/read",
  "/api/fs/git-base",
  "/api/fs/git-log",
  "/api/llm/backends/models",
]);

const ACK_LIVE_POSTS = new Set(["/api/diagnostics/report"]);

/**
 * Launches a complete UX E2E browser session.
 */
export async function createUxSession({
  origin: externalOrigin = process.env.E2E_URL || "",
  live = process.env.E2E_LIVE === "1",
  freshInstance = null,
  headed = process.env.E2E_HEADED === "1",
  slowMo = Number(process.env.E2E_SLOWMO || 0) || 0,
  onEvent = null,
  captureLiveFrames = false,
  signal = null,
  fixtureHandler = null,
  viewport = { width: 1280, height: 960, mobile: false },
  screenshotsDir = process.env.BROWSER_SCREENSHOTS_DIR || "",
  chromeBin = process.env.CHROME_BIN ||
    (process.platform === "darwin"
      ? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
      : "google-chrome"),
} = {}) {
  const emit = (event) => {
    try {
      onEvent?.(event);
    } catch {}
  };
  const checkAbort = () => {
    if (signal?.aborted) {
      throw new Error("Test run stopped by user");
    }
  };
  let staticServer = null;
  let origin = externalOrigin;
  if (!origin) {
    if (freshInstance) {
      // Isolated fresh adi-app instance: allow full read + write requests to this instance's origin.
      if (url.origin === origin) {
        try {
          await send("Fetch.continueRequest", { requestId });
        } catch {}
        return;
      }
      await safeFulfill(requestId, 403, { error: "Blocked cross-origin API request in fresh E2E instance" });
      return;
    }

    if (live) {
      origin = "https://app.adi";
    } else {
      staticServer = startStaticServer(DIST_PRIMARY_DIR);
      origin = staticServer.origin;
    }
  }
  origin = new URL(origin).origin;

  const profile = await mkdtemp(resolve(tmpdir(), "adi-ux-e2e-"));
  const chromeArgs = [
    chromeBin,
    ...(headed ? [`--window-size=${viewport.width},${viewport.height}`] : ["--headless=new"]),
    "--remote-debugging-port=0",
    `--user-data-dir=${profile}`,
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-background-networking",
    "--ignore-certificate-errors",
    "about:blank",
  ];
  const chrome = Bun.spawn(chromeArgs, { stdout: "ignore", stderr: "ignore" });

  let socket = null;
  const results = [];
  let activeJourney = null;
  let currentFixtureHandler = fixtureHandler;

  const port = await until(
    async () => Number((await readFile(resolve(profile, "DevToolsActivePort"), "utf8")).split("\n")[0]),
    "Chrome DevTools port",
  );
  const tabs = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
  const pageTab = tabs.find((t) => t.type === "page");
  assert(pageTab, "Chrome opened a page tab");

  socket = new WebSocket(pageTab.webSocketDebuggerUrl);
  await new Promise((done, reject) => {
    socket.onopen = done;
    socket.onerror = reject;
  });

  let nextId = 1;
  const pending = new Map();
  const send = (method, params = {}) => {
    const id = nextId++;
    return new Promise((done, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`CDP timeout: ${method}`));
      }, 15000);
      pending.set(id, { done, reject, timer });
      socket.send(JSON.stringify({ id, method, params }));
    });
  };

  async function safeFulfill(requestId, status, data, extraHeaders = []) {
    const isJson = typeof data !== "string";
    const body = isJson ? JSON.stringify(data) : data;
    try {
      await send("Fetch.fulfillRequest", {
        requestId,
        responseCode: status,
        responseHeaders: [
          { name: "Content-Type", value: isJson ? "application/json" : "text/plain; charset=utf-8" },
          { name: "Cache-Control", value: "no-store" },
          ...extraHeaders,
        ],
        body: Buffer.from(body).toString("base64"),
      });
    } catch (error) {
      if (
        !/Invalid InterceptionId|Invalid interceptionId|Invalid requestId|No resource with given identifier|interception.*not found/i.test(
          error.message,
        )
      ) {
        activeJourney?.consoleErrors.push(`Fetch fulfill failed: ${error.message}`);
      }
    }
  }

  async function interceptRequest({ requestId, request }) {
    const url = new URL(request.url);
    const path = url.pathname;
    const nativePath = path.replace(/^\/api\/node\/[a-z0-9-]+\/api(?=\/)/, "/api");
    const method = request.method;

    // Track API request telemetry on active journey.
    if (activeJourney && path.startsWith("/api/")) {
      let opKey = `${method} ${path}`;
      if (path.endsWith("/graphql") && request.postData) {
        try {
          const parsed = JSON.parse(request.postData);
          const opMatch = /(?:query|mutation)\s+(\w+)/.exec(parsed.query || "");
          if (opMatch) opKey = `GQL ${opMatch[1]}`;
        } catch {}
      }
      activeJourney.requests.push({ method, path, opKey, nav: activeJourney.navCount, at: Date.now() });
    }

    if (freshInstance) {
      // Isolated fresh adi-app instance: allow full read + write requests to this instance's origin.
      if (url.origin === origin) {
        try {
          await send("Fetch.continueRequest", { requestId });
        } catch {}
        return;
      }
      await safeFulfill(requestId, 403, { error: "Blocked cross-origin API request in fresh E2E instance" });
      return;
    }

    if (live) {
      // Live read-only mode: allow GET/HEAD and read-only POSTs; block/ack mutations safely.
      if (
        url.origin === origin &&
        (method === "GET" ||
          method === "HEAD" ||
          (method === "POST" && READ_ONLY_LIVE_POSTS.has(nativePath)))
      ) {
        // Never allow GraphQL mutations in live read-only mode.
        if (nativePath === "/api/graphql" && /\bmutation\b/.test(request.postData || "")) {
          await safeFulfill(requestId, 403, { error: "Blocked mutation in live read-only audit" });
          return;
        }
        try {
          await send("Fetch.continueRequest", { requestId });
        } catch {}
        return;
      }
      if (url.origin === origin && method === "POST" && ACK_LIVE_POSTS.has(nativePath)) {
        await safeFulfill(requestId, 200, { ok: true });
        return;
      }
      if (url.origin === origin && method === "POST" && nativePath === "/api/update/check") {
        await safeFulfill(requestId, 200, { ok: true });
        return;
      }
      await safeFulfill(requestId, 403, { error: "Blocked non-read request in live read-only audit" });
      return;
    }

    // Fixture mode: answer every /api/* request via fixtureHandler.
    if (currentFixtureHandler) {
      try {
        const answer = await currentFixtureHandler({ method, path, nativePath, url, request });
        if (answer) {
          if (answer.status >= 400 && activeJourney) {
            activeJourney.networkErrors.push(`${method} ${path} -> ${answer.status}`);
          }
          await safeFulfill(requestId, answer.status ?? 200, answer.data ?? {});
          return;
        }
      } catch (error) {
        activeJourney?.consoleErrors.push(`Fixture error for ${method} ${path}: ${error.message}`);
        await safeFulfill(requestId, 500, { error: error.message });
        return;
      }
    }

    // Fallback: return empty 200 for unhandled diagnostics or warn on unexpected API paths.
    if (nativePath.startsWith("/api/diagnostics/")) {
      await safeFulfill(requestId, 200, nativePath.endsWith("/query") ? { records: [] } : { ok: true });
      return;
    }
    activeJourney?.unhandledApis.push(`${method} ${path}`);
    await safeFulfill(requestId, 200, {});
  }

  socket.onmessage = (event) => {
    const message = JSON.parse(event.data);
    if (message.id) {
      const waiting = pending.get(message.id);
      if (!waiting) return;
      pending.delete(message.id);
      clearTimeout(waiting.timer);
      message.error ? waiting.reject(new Error(JSON.stringify(message.error))) : waiting.done(message.result);
      return;
    }
    if (message.method === "Fetch.requestPaused") {
      void interceptRequest(message.params);
      return;
    }
    if (!activeJourney) return;
    if (message.method === "Runtime.exceptionThrown") {
      const detail =
        message.params.exceptionDetails.exception?.description ?? message.params.exceptionDetails.text;
      activeJourney.pageExceptions.push(detail);
    } else if (message.method === "Runtime.consoleAPICalled" && message.params.type === "error") {
      const text = message.params.args.map((a) => a.value ?? a.description ?? "").join(" ");
      // Ignore expected WebSocket close/reconnect noise when running without a live WS daemon in static fixture mode.
      if (!live && /WebSocket|\/api\/ws/i.test(text)) return;
      activeJourney.consoleErrors.push(text);
    } else if (message.method === "Log.entryAdded" && message.params.entry.level === "error") {
      const text = message.params.entry.text;
      if (!live && /WebSocket|\/api\/ws/i.test(text)) return;
      activeJourney.consoleErrors.push(text);
    }
  };

  const evaluate = async (expression) => {
    const result = await send("Runtime.evaluate", {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    if (result.exceptionDetails) {
      throw new Error(
        result.exceptionDetails.exception?.description ?? result.exceptionDetails.text,
      );
    }
    return result.result.value;
  };

  await Promise.all([
    send("Runtime.enable"),
    send("Page.enable"),
    send("Log.enable"),
    send("Network.enable"),
  ]);
  await send("Network.setBypassServiceWorker", { bypass: true });
  await send("Fetch.enable", {
    patterns: [
      { urlPattern: "*/api/*", requestStage: "Request" },
      { urlPattern: "*://app.adi/api/*", requestStage: "Request" },
    ],
  });
  if (headed) {
    await send("Page.bringToFront").catch(() => {});
  }
  await send("Emulation.setDeviceMetricsOverride", {
    width: viewport.width,
    height: viewport.height,
    deviceScaleFactor: 1,
    mobile: Boolean(viewport.mobile),
  });
  await send("Page.addScriptToEvaluateOnNewDocument", { source: FRAME_OBSERVER_SCRIPT });

  async function flashPointer(x, y) {
    if (!headed) return;
    await evaluate(`(() => {
      const dot = document.createElement('div');
      dot.style.cssText = 'position:fixed;z-index:2147483647;pointer-events:none;width:22px;height:22px;margin:-11px 0 0 -11px;border-radius:9999px;border:2.5px solid #f97316;background:rgba(249,115,22,0.18);transition:transform 280ms ease-out,opacity 280ms ease-out;left:${Math.round(x)}px;top:${Math.round(y)}px;';
      document.documentElement.appendChild(dot);
      requestAnimationFrame(() => { dot.style.transform = 'scale(1.9)'; dot.style.opacity = '0'; });
      setTimeout(() => dot.remove(), 320);
    })()`).catch(() => {});
  }

  async function setViewport(width, height, mobile = false) {
    await send("Emulation.setDeviceMetricsOverride", {
      width,
      height,
      deviceScaleFactor: 1,
      mobile,
    });
  }

  async function clearStorage() {
    try {
      await evaluate(`localStorage.clear(); sessionStorage.clear();`);
    } catch {
      // about:blank has no origin storage yet.
    }
  }

  async function screenshot(name) {
    if (!screenshotsDir) return;
    await mkdir(screenshotsDir, { recursive: true });
    const shot = await send("Page.captureScreenshot", {
      format: "png",
      captureBeyondViewport: false,
    });
    const safe = name.replace(/[^a-z0-9-_]+/gi, "-").toLowerCase();
    await writeFile(resolve(screenshotsDir, `${safe}.png`), Buffer.from(shot.data, "base64"));
  }

  async function capturePreviewDataUrl() {
    if (!captureLiveFrames || socket?.readyState !== WebSocket.OPEN) return null;
    try {
      const shot = await send("Page.captureScreenshot", {
        format: "jpeg",
        quality: 72,
        captureBeyondViewport: false,
      });
      return `data:image/jpeg;base64,${shot.data}`;
    } catch {
      return null;
    }
  }

  /**
   * Executes one named UX E2E journey with speed & easiness budgets and bullshit detection.
   */
  async function journey(name, budgets, fn) {
    checkAbort();
    const state = {
      name,
      budgets: {
        maxLoadMs: 1500,
        maxInteractionMs: 250,
        maxDuplicateRequests: 2,
        enforce: false,
        ...budgets,
      },
      steps: [],
      flags: [],
      requests: [],
      navCount: 0,
      consoleErrors: [],
      pageExceptions: [],
      networkErrors: [],
      unhandledApis: [],
      metrics: {
        firstPaintMs: null,
        maxInteractionMs: 0,
        interactions: [],
        clicks: 0,
        typedFields: 0,
        keystrokes: 0,
        maxVisibleFields: undefined,
        warmReloadInstant: undefined,
        apiRequests: 0,
      },
      screenshot: null,
      failed: false,
      error: null,
    };

    emit({ type: "journey:start", name, budgets: state.budgets, ts: Date.now() });

    const recordStep = async (kind, label, ms = null, detail = "", withShot = false) => {
      const url = captureLiveFrames
        ? await evaluate(`location.pathname + location.search`).catch(() => "")
        : "";
      const shot = withShot ? await capturePreviewDataUrl() : null;
      const step = {
        id: state.steps.length + 1,
        kind,
        label,
        ms: ms === null ? null : Math.round(ms),
        detail,
        url,
        screenshot: shot,
        ts: Date.now(),
      };
      state.steps.push(step);
      if (shot) state.screenshot = shot;
      emit({ type: "step", journey: name, step, screenshot: shot });
    };

    const flag = (code, severity, message, evidence = "") => {
      // Deduplicate identical flags within the same journey.
      if (state.flags.some((f) => f.code === code && f.message === message)) return;
      const item = { code, severity, message, evidence };
      state.flags.push(item);
      emit({ type: "flag", journey: name, flag: item });
    };

    const waitFrames = () =>
      evaluate(
        "new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))",
      );

    const api = {
      origin,
      evaluate,
      until,
      pause,
      screenshot,
      setViewport,
      flag,
      state,

      async goto(path, readySelector, { clearState = false, maxLoadMs } = {}) {
        checkAbort();
        if (clearState) {
          await send("Page.navigate", { url: `${origin}/` });
          await pause(60);
          await clearStorage();
          // Don't charge the journey for requests made while resetting origin storage.
          state.requests.length = 0;
        }
        const t0 = performance.now();
        state.navCount += 1;
        await send("Page.navigate", { url: `${origin}${path}` });
        if (readySelector) {
          await until(
            () => evaluate(`!!document.querySelector(${JSON.stringify(readySelector)})`),
            `${path} renders ${readySelector}`,
          );
        }
        await waitFrames();
        const elapsed = performance.now() - t0;
        if (state.metrics.firstPaintMs === null) state.metrics.firstPaintMs = elapsed;
        await recordStep("goto", `Navigate ${path}`, elapsed, readySelector || "", true);
        if (slowMo > 0) await pause(slowMo);
        const limit = maxLoadMs ?? state.budgets.maxLoadMs;
        if (elapsed > limit) {
          flag(
            "SLOW_LOAD",
            elapsed > limit * 2 ? "critical" : "high",
            `Page ${path} took ${Math.round(elapsed)}ms to become usable (budget ${limit}ms)`,
            `${Math.round(elapsed)}ms`,
          );
        }
        return elapsed;
      },

      /**
       * Reloads the current route and checks whether SWR/cached state paints immediately on frame 0
       * without flashing a loading spinner or empty state.
       */
      async checkWarmReload(readySelector, { expectInstant = true } = {}) {
        await evaluate("window.__adiStale = true");
        const t0 = performance.now();
        await send("Page.reload", { ignoreCache: true });
        await until(
          () =>
            evaluate(
              `!window.__adiStale && !!document.querySelector(${JSON.stringify(readySelector)})`,
            ),
          `warm reload renders ${readySelector}`,
        );
        await waitFrames();
        const elapsed = performance.now() - t0;
        const ux = await evaluate("window.__adiUx");
        const flashedSpinner = Boolean(ux?.sawSpinnerBeforeContent || (ux?.spinnerFrames ?? 0) > 1);
        state.metrics.warmReloadInstant = !flashedSpinner;
        await recordStep(
          "reload",
          "Warm reload (SWR check)",
          elapsed,
          flashedSpinner ? `FLASH (${ux.spinnerFrames} frames)` : "Instant paint (0 spinner frames)",
          true,
        );
        if (expectInstant && flashedSpinner) {
          flag(
            "SPINNER_FLASH_ON_RELOAD",
            "high",
            `Warm reload flashed a loading spinner (${ux.spinnerFrames} frame${ux.spinnerFrames === 1 ? "" : "s"}: "${ux.spinnerLabel ?? "spinner"}") instead of instant SWR paint`,
            `${Math.round(elapsed)}ms reload`,
          );
        }
        return { elapsed, flashedSpinner, ux };
      },

      async click(selector, label = selector, { waitFor = null, countClick = true } = {}) {
        await until(
          () => evaluate(`!!document.querySelector(${JSON.stringify(selector)})`),
          `element ${label} exists`,
        );
        await evaluate(
          `document.querySelector(${JSON.stringify(selector)}).scrollIntoView({block:'center'})`,
        );
        const point = await evaluate(`(() => {
          const el = document.querySelector(${JSON.stringify(selector)});
          const r = el.getBoundingClientRect();
          return { x: r.x + r.width / 2, y: r.y + r.height / 2, w: r.width, h: r.height };
        })()`);
        if (point.w <= 0 || point.h <= 0) {
          flag("DEAD_END_UI", "high", `Clickable element "${label}" has zero size`, selector);
        }
        await flashPointer(point.x, point.y);
        const t0 = performance.now();
        await send("Input.dispatchMouseEvent", {
          type: "mousePressed",
          button: "left",
          clickCount: 1,
          x: point.x,
          y: point.y,
        });
        await send("Input.dispatchMouseEvent", {
          type: "mouseReleased",
          button: "left",
          clickCount: 1,
          x: point.x,
          y: point.y,
        });
        if (waitFor) {
          await until(
            () =>
              typeof waitFor === "string"
                ? evaluate(`!!document.querySelector(${JSON.stringify(waitFor)})`)
                : waitFor(),
            `after clicking ${label}`,
          );
        }
        await waitFrames();
        const elapsed = performance.now() - t0;
        if (countClick) {
          await recordStep("click", `Click: ${label}`, elapsed, selector, true);
        }
        if (slowMo > 0) await pause(slowMo);
        if (countClick) state.metrics.clicks += 1;
        state.metrics.interactions.push({ label, ms: Math.round(elapsed) });
        if (elapsed > state.metrics.maxInteractionMs) state.metrics.maxInteractionMs = elapsed;
        if (elapsed > 600) {
          flag(
            "LAGGY_INTERACTION",
            "high",
            `Interaction "${label}" felt laggy (${Math.round(elapsed)}ms > 600ms)`,
            `${Math.round(elapsed)}ms`,
          );
        } else if (elapsed > state.budgets.maxInteractionMs) {
          flag(
            "SLOW_INTERACTION",
            "medium",
            `Interaction "${label}" exceeded responsiveness budget (${Math.round(elapsed)}ms > ${state.budgets.maxInteractionMs}ms)`,
            `${Math.round(elapsed)}ms`,
          );
        }
        return elapsed;
      },

      async rightClick(selector, label = selector, { waitFor = null, offsetX = 0, offsetY = 0 } = {}) {
        await until(
          () => evaluate(`!!document.querySelector(${JSON.stringify(selector)})`),
          `element ${label} exists`,
        );
        const point = await evaluate(`(() => {
          const el = document.querySelector(${JSON.stringify(selector)});
          const r = el.getBoundingClientRect();
          return { x: r.x + r.width / 2 + ${Number(offsetX)}, y: r.y + r.height / 2 + ${Number(offsetY)} };
        })()`);
        await flashPointer(point.x, point.y);
        const t0 = performance.now();
        await send("Input.dispatchMouseEvent", {
          type: "mousePressed",
          button: "right",
          buttons: 2,
          clickCount: 1,
          x: point.x,
          y: point.y,
        });
        await send("Input.dispatchMouseEvent", {
          type: "mouseReleased",
          button: "right",
          buttons: 0,
          clickCount: 1,
          x: point.x,
          y: point.y,
        });
        if (waitFor) {
          await until(
            () =>
              typeof waitFor === "string"
                ? evaluate(`!!document.querySelector(${JSON.stringify(waitFor)})`)
                : waitFor(),
            `after right-clicking ${label}`,
          );
        }
        await waitFrames();
        const elapsed = performance.now() - t0;
        await recordStep("rightClick", `Right-click: ${label}`, elapsed, selector, true);
        if (slowMo > 0) await pause(slowMo);
        state.metrics.clicks += 1;
        state.metrics.interactions.push({ label: `right-click ${label}`, ms: Math.round(elapsed) });
        if (elapsed > state.metrics.maxInteractionMs) state.metrics.maxInteractionMs = elapsed;
        return elapsed;
      },

      async fill(selector, text, label = selector) {
        await until(
          () => evaluate(`!!document.querySelector(${JSON.stringify(selector)})`),
          `input ${label} exists`,
        );
        await api.click(selector, `focus ${label}`, { countClick: false });
        await evaluate(`(() => {
          const el = document.querySelector(${JSON.stringify(selector)});
          if (!el) return;
          el.focus();
          if (typeof el.select === 'function') {
            el.select();
          } else if (el.isContentEditable) {
            const sel = window.getSelection();
            const range = document.createRange();
            range.selectNodeContents(el);
            sel?.removeAllRanges();
            sel?.addRange(range);
          }
        })()`);
        await send("Input.dispatchKeyEvent", {
          type: "keyDown",
          key: "Backspace",
          code: "Backspace",
          windowsVirtualKeyCode: 8,
        });
        await send("Input.dispatchKeyEvent", {
          type: "keyUp",
          key: "Backspace",
          code: "Backspace",
          windowsVirtualKeyCode: 8,
        });
        if (text) {
          await send("Input.insertText", { text });
        }
        await waitFrames();
        state.metrics.typedFields += 1;
        state.metrics.keystrokes += text.length;
        await recordStep("fill", `Type "${text.slice(0, 32)}${text.length > 32 ? "…" : ""}" into ${label}`, null, selector, true);
      },

      async press(keyName, { code = keyName, keyCode = 0, modifiers = 0 } = {}) {
        const t0 = performance.now();
        await send("Input.dispatchKeyEvent", {
          type: "keyDown",
          key: keyName,
          code,
          windowsVirtualKeyCode: keyCode,
          modifiers,
        });
        await send("Input.dispatchKeyEvent", {
          type: "keyUp",
          key: keyName,
          code,
          windowsVirtualKeyCode: keyCode,
          modifiers,
        });
        await waitFrames();
        const ms = performance.now() - t0;
        await recordStep("press", `Press ${keyName}`, ms, code, false);
        return ms;
      },

      /**
       * Audits visible form fields for cognitive overload, exposed internal jargon,
       * missing labels, and raw text inputs where a picker/preset should exist.
       */
      async inspectForm(rootSelector = "main", { maxFields, label = "view", checkJargon = true } = {}) {
        const report = await evaluate(`(() => {
          const root = document.querySelector(${JSON.stringify(rootSelector)});
          if (!root) return null;
          const isVisible = (el) => {
            if (!el) return false;
            const s = getComputedStyle(el);
            if (s.display === 'none' || s.visibility === 'hidden' || Number(s.opacity) === 0) return false;
            const r = el.getBoundingClientRect();
            return r.width > 0 && r.height > 0;
          };
          const nodes = [...root.querySelectorAll('input:not([type="hidden"]), select, textarea, [role="combobox"]')].filter(isVisible);
          const fields = nodes.map((el) => {
            const id = el.id || '';
            const name = el.getAttribute('name') || '';
            const aria = el.getAttribute('aria-label') || '';
            const labelledBy = el.getAttribute('aria-labelledby');
            const labelEl = (id && document.querySelector('label[for="' + CSS.escape(id) + '"]'))
              || el.closest('label')
              || (labelledBy && document.getElementById(labelledBy));
            const labelText = (labelEl?.textContent || '').trim().replace(/\\s+/g, ' ');
            const placeholder = el.getAttribute('placeholder') || '';
            return {
              tag: el.tagName.toLowerCase(),
              type: el.getAttribute('type') || el.getAttribute('role') || el.tagName.toLowerCase(),
              id,
              name,
              label: aria || labelText,
              placeholder,
            };
          });
          return { count: fields.length, fields };
        })()`);

        if (!report) return { count: 0, fields: [], jargon: [], unlabeled: [] };

        if (
          state.metrics.maxVisibleFields === undefined ||
          report.count > state.metrics.maxVisibleFields
        ) {
          state.metrics.maxVisibleFields = report.count;
        }

        const budget = maxFields ?? state.budgets.maxFields;
        if (budget !== undefined && report.count > budget) {
          flag(
            "TOO_MANY_FIELDS",
            report.count > budget * 2.5 ? "critical" : "high",
            `${label} dumps ${report.count} visible fields at once (budget ≤ ${budget}) — needs progressive disclosure`,
            report.fields
              .slice(0, 8)
              .map((f) => f.label || f.name || f.id || f.type)
              .join(", ") + (report.count > 8 ? `, +${report.count - 8} more` : ""),
          );
        }

        const jargon = [];
        if (checkJargon) {
          for (const f of report.fields) {
            const hay = `${f.id} ${f.name} ${f.label}`.toLowerCase();
            const match = JARGON_FIELD_PATTERNS.find((p) => {
              const spaced = p.replace(/_/g, " ");
              return hay.includes(p) || hay.includes(spaced);
            });
            if (match) jargon.push(f.label || f.name || f.id || match);
          }
          if (jargon.length > 0) {
            flag(
              "JARGON_EXPOSED",
              jargon.length >= 4 ? "critical" : "high",
              `${label} exposes ${jargon.length} low-level technical knob${jargon.length === 1 ? "" : "s"} in the default view`,
              jargon.slice(0, 6).join(", ") + (jargon.length > 6 ? `, +${jargon.length - 6} more` : ""),
            );
          }
        }

        const unlabeled = report.fields.filter((f) => !f.label && !f.placeholder);
        if (unlabeled.length > 0) {
          flag(
            "UNLABELED_INPUT",
            "medium",
            `${label} has ${unlabeled.length} visible input${unlabeled.length === 1 ? "" : "s"} with no accessible label`,
            unlabeled.map((u) => u.id || u.name || u.tag).join(", "),
          );
        }

        await recordStep(
          "inspect",
          `Inspect form: ${label}`,
          null,
          `${report.count} visible field${report.count === 1 ? "" : "s"}${jargon.length ? ` · ${jargon.length} jargon` : ""}`,
          true,
        );
        return { ...report, jargon, unlabeled };
      },

      async inspectPageQuality(label = name) {
        const check = await evaluate(`(() => {
          const overflow = document.documentElement.scrollWidth - window.innerWidth;
          const alerts = [...document.querySelectorAll('main [role="alert"]')]
            .filter((el) => {
              const r = el.getBoundingClientRect();
              return r.width > 0 && r.height > 0;
            })
            .map((el) => (el.textContent || '').trim().slice(0, 120));
          const brokenImages = [...document.querySelectorAll('main img')]
            .filter((img) => {
              const r = img.getBoundingClientRect();
              return r.width > 0 && r.height > 0 && img.complete && img.naturalWidth === 0;
            })
            .map((img) => img.getAttribute('alt') || img.getAttribute('src') || 'img');
          const unlabeledButtons = [...document.querySelectorAll('main button')]
            .filter((btn) => {
              const r = btn.getBoundingClientRect();
              if (r.width === 0 || r.height === 0) return false;
              const text = (btn.textContent || '').trim();
              const aria = (btn.getAttribute('aria-label') || btn.getAttribute('title') || '').trim();
              return !text && !aria;
            }).length;
          // Catch content breaking horizontally past its own Card (even when still inside the viewport!).
          const cardOverflows = [];
          for (const card of document.querySelectorAll('main [data-slot="card"]')) {
            const cr = card.getBoundingClientRect();
            if (cr.width <= 0 || cr.height <= 0) continue;
            const cs = getComputedStyle(card);
            if (cs.overflowX === 'auto' || cs.overflowX === 'scroll') continue;
            for (const el of card.querySelectorAll('button, a, input, select, textarea')) {
              const er = el.getBoundingClientRect();
              if (er.width <= 0 || er.height <= 0) continue;
              // Ignore items inside an explicit horizontal-only scroll container within the card.
              let inHScroll = false;
              for (let p = el.parentElement; p && p !== card; p = p.parentElement) {
                const ps = getComputedStyle(p);
                const explicitHScroll =
                  (ps.overflowX === 'auto' || ps.overflowX === 'scroll') &&
                  ps.overflowY !== 'auto' &&
                  ps.overflowY !== 'scroll';
                if (explicitHScroll && p.getBoundingClientRect().right <= cr.right + 2) {
                  inHScroll = true;
                  break;
                }
              }
              if (inHScroll) continue;
              const rightDelta = Math.round(er.right - cr.right);
              const leftDelta = Math.round(cr.left - er.left);
              if (rightDelta > 2 || leftDelta > 2) {
                cardOverflows.push({
                  slot: card.getAttribute('data-slot') || 'card',
                  text: (el.textContent || el.getAttribute('aria-label') || el.tagName).trim().slice(0, 50),
                  px: Math.max(rightDelta, leftDelta),
                });
                break;
              }
            }
          }
          const buttonOverflows = [];
          for (const btn of document.querySelectorAll('main button')) {
            const br = btn.getBoundingClientRect();
            if (br.width <= 0 || br.height <= 0) continue;
            const delta = Math.round(btn.scrollWidth - btn.clientWidth);
            if (delta > 2) {
              buttonOverflows.push({
                text: (btn.textContent || '').trim().slice(0, 50),
                px: delta,
              });
            }
          }
          return { overflow, alerts, brokenImages, unlabeledButtons, cardOverflows, buttonOverflows };
        })()`);

        if (check.overflow > 2) {
          flag(
            "HORIZONTAL_OVERFLOW",
            "medium",
            `${label} overflows horizontally by ${Math.round(check.overflow)}px`,
            `+${Math.round(check.overflow)}px`,
          );
        }
        if (check.cardOverflows && check.cardOverflows.length > 0) {
          const worst = check.cardOverflows[0];
          flag(
            "CARD_CONTENT_OVERFLOW",
            "high",
            `${label} has content overflowing its card container by ${worst.px}px ("${worst.text}")`,
            `+${worst.px}px`,
          );
        }
        if (check.buttonOverflows && check.buttonOverflows.length > 0) {
          const worst = check.buttonOverflows[0];
          flag(
            "BUTTON_TEXT_OVERFLOW",
            "high",
            `${label} has button text overflowing its button by ${worst.px}px ("${worst.text}")`,
            `+${worst.px}px`,
          );
        }
        if (check.alerts.length > 0 && !state.budgets.allowErrorAlerts) {
          flag(
            "VISIBLE_ERROR_ALERT",
            "high",
            `${label} displays error alert(s)`,
            check.alerts.join(" | "),
          );
        }
        if (check.brokenImages.length > 0) {
          flag(
            "BROKEN_IMAGE",
            "high",
            `${label} has ${check.brokenImages.length} broken image(s)`,
            check.brokenImages.slice(0, 3).join(", "),
          );
        }
        if (check.unlabeledButtons > 0) {
          flag(
            "UNLABELED_BUTTON",
            "medium",
            `${label} has ${check.unlabeledButtons} icon button(s) without an accessible label`,
            `${check.unlabeledButtons} button(s)`,
          );
        }
        return check;
      },

      /**
       * Business-user UX audit: checks for choice overload, leaked developer jargon,
       * raw markdown backticks in UI text, repetitive copy, and distracting app chrome.
       */
      async inspectBusinessClarity(
        label = name,
        {
          rootSelector = "main",
          choiceSelector = '[data-slot="onboarding-option"]',
          maxChoices = 3,
          expectFocusedChrome = false,
          checkDevJargon = true,
        } = {},
      ) {
        const res = await evaluate(`(() => {
          const root = document.querySelector(${JSON.stringify(rootSelector)});
          if (!root) return { text: '', choices: 0, hasSidebar: false, hasTopbar: false, backticks: [] };
          const isVisible = (el) => {
            if (!el) return false;
            const s = getComputedStyle(el);
            if (s.display === 'none' || s.visibility === 'hidden' || Number(s.opacity) === 0) return false;
            const r = el.getBoundingClientRect();
            return r.width > 0 && r.height > 0;
          };
          const text = (root.innerText || '').trim();
          const choices = [...root.querySelectorAll(${JSON.stringify(choiceSelector)})].filter(isVisible).length;
          const sidebar = document.querySelector('[data-slot="global-navigation"]');
          const topbar = document.querySelector('[data-slot="app-topbar"]');
          const backticks = [...text.matchAll(/\`[^\`\\n]{1,32}\`/g)].map((m) => m[0]);
          const noKeyRepeats = (text.match(/no (?:api )?key needed/gi) || []).length;
          return {
            text,
            choices,
            hasSidebar: isVisible(sidebar),
            hasTopbar: isVisible(topbar),
            backticks,
            noKeyRepeats,
          };
        })()`);

        if (maxChoices !== undefined && res.choices > maxChoices) {
          flag(
            "CHOICE_OVERLOAD",
            res.choices > maxChoices * 2 ? "high" : "medium",
            `${label} shows ${res.choices} competing choices at once (budget ≤ ${maxChoices})`,
            `${res.choices}/${maxChoices} choices`,
          );
        }
        if (checkDevJargon) {
          const hits = DEV_JARGON_COPY_PATTERNS.filter((r) => r.pattern.test(res.text)).map((r) => r.label);
          if (hits.length > 0) {
            flag(
              "DEV_JARGON_IN_COPY",
              hits.length >= 3 ? "high" : "medium",
              `${label} leaks developer jargon into business-facing copy`,
              hits.slice(0, 6).join(", "),
            );
          }
        }
        if (res.backticks.length > 0) {
          flag(
            "RAW_MARKDOWN_SYNTAX",
            "medium",
            `${label} renders raw markdown backticks in visible text`,
            res.backticks.slice(0, 4).join(", "),
          );
        }
        if (res.noKeyRepeats >= 3) {
          flag(
            "REPETITIVE_COPY",
            "medium",
            `${label} repeats "no key needed" ${res.noKeyRepeats} times on one screen`,
            `${res.noKeyRepeats}x`,
          );
        }
        if (expectFocusedChrome && (res.hasSidebar || res.hasTopbar)) {
          flag(
            "DISTRACTING_CHROME",
            "medium",
            `${label} displays full app sidebar/topbar chrome instead of a focused onboarding canvas`,
            `sidebar:${res.hasSidebar} topbar:${res.hasTopbar}`,
          );
        }

        await recordStep(
          "inspect",
          `Business clarity: ${label}`,
          null,
          `choices:${res.choices}/${maxChoices} · chrome:${res.hasSidebar || res.hasTopbar ? "full" : "focused"}`,
          false,
        );
        return res;
      },

      /**
       * Audits mobile usability: horizontal overflow, undersized primary touch targets (< 28px),
       * and whether primary submit/CTA buttons stay reachable without clipping.
       */
      async inspectMobileUsability(label = name, rootSelector = "main") {
        const res = await evaluate(`(() => {
          const overflow = document.documentElement.scrollWidth - window.innerWidth;
          const root = document.querySelector(${JSON.stringify(rootSelector)});
          if (!root) return { overflow, tinyTargets: [], clippedCtas: [] };
          const isVisible = (el) => {
            if (!el) return false;
            const s = getComputedStyle(el);
            if (s.display === 'none' || s.visibility === 'hidden' || Number(s.opacity) === 0) return false;
            const r = el.getBoundingClientRect();
            return r.width > 0 && r.height > 0;
          };
          const buttons = [...root.querySelectorAll('button, a[href]')].filter(isVisible);
          const tinyTargets = buttons
            .filter((el) => {
              const r = el.getBoundingClientRect();
              // Ignore tiny inline icon-only chips inside dense paragraphs, focus on primary controls.
              const text = (el.textContent || '').trim();
              return text.length > 0 && (r.height < 26 || r.width < 26);
            })
            .map((el) => ({
              text: (el.textContent || '').trim().slice(0, 30),
              h: Math.round(el.getBoundingClientRect().height),
            }));
          const clippedCtas = buttons
            .filter((el) => {
              const r = el.getBoundingClientRect();
              return r.right > window.innerWidth + 4 || r.left < -4;
            })
            .map((el) => (el.textContent || el.getAttribute('aria-label') || 'button').trim().slice(0, 30));
          return { overflow, tinyTargets, clippedCtas };
        })()`);

        if (res.overflow > 2) {
          flag(
            "MOBILE_OVERFLOW",
            "high",
            `Mobile view "${label}" overflows horizontally by ${Math.round(res.overflow)}px`,
            `+${Math.round(res.overflow)}px`,
          );
        }
        if (res.clippedCtas.length > 0) {
          flag(
            "OFFSCREEN_CTA",
            "high",
            `Mobile view "${label}" clips ${res.clippedCtas.length} control(s) offscreen`,
            res.clippedCtas.slice(0, 4).join(", "),
          );
        }
        if (res.tinyTargets.length > 0) {
          flag(
            "TINY_TOUCH_TARGET",
            "low",
            `Mobile view "${label}" has ${res.tinyTargets.length} small touch target(s) (< 26px height)`,
            res.tinyTargets.slice(0, 4).map((t) => `${t.text} (${t.h}px)`).join(", "),
          );
        }
        await recordStep(
          "mobile",
          `Mobile audit: ${label}`,
          null,
          `overflow:${Math.round(res.overflow)}px · clipped:${res.clippedCtas.length} · tiny:${res.tinyTargets.length}`,
          true,
        );
        return res;
      },

      /**
       * Verifies an empty state gives the user clear guidance AND an actionable next step.
       */
      async inspectEmptyState(label, rootSelector = "main") {
        const res = await evaluate(`(() => {
          const root = document.querySelector(${JSON.stringify(rootSelector)});
          if (!root) return { textLen: 0, actions: 0 };
          const text = (root.innerText || '').trim();
          const actions = [...root.querySelectorAll('button, a[href]')].filter((el) => {
            const r = el.getBoundingClientRect();
            return r.width > 0 && r.height > 0;
          }).length;
          return { textLen: text.length, actions };
        })()`);
        if (res.textLen < 12 || res.actions === 0) {
          flag(
            "DEAD_END_EMPTY_STATE",
            "medium",
            `Empty state on "${label}" gives no clear next-step action`,
            `text:${res.textLen}ch, actions:${res.actions}`,
          );
        }
        await recordStep(
          "inspect",
          `Empty state: ${label}`,
          null,
          `${res.actions} action(s)`,
          true,
        );
        return res;
      },

      /**
       * Verifies an error state clearly explains the problem and offers a recovery button.
       */
      async inspectErrorRecovery(label, rootSelector = "main") {
        const res = await evaluate(`(() => {
          const root = document.querySelector(${JSON.stringify(rootSelector)});
          if (!root) return { hasMessage: false, hasAction: false };
          const text = (root.innerText || '').trim();
          const hasMessage = /could not|failed|error|unable|try again/i.test(text);
          const hasAction = [...root.querySelectorAll('button, a[href]')].some((el) => {
            const r = el.getBoundingClientRect();
            return r.width > 0 && r.height > 0 && /try again|retry|reload|back|skip/i.test(el.textContent || '');
          });
          return { hasMessage, hasAction, snippet: text.slice(0, 120) };
        })()`);
        if (!res.hasMessage || !res.hasAction) {
          flag(
            "NO_ERROR_RECOVERY",
            "high",
            `Error state on "${label}" lacks a clear message or recovery button (Retry/Back)`,
            res.snippet,
          );
        }
        await recordStep(
          "inspect",
          `Error recovery: ${label}`,
          null,
          `message:${res.hasMessage} · action:${res.hasAction}`,
          true,
        );
        return res;
      },
    };

    activeJourney = state;
    try {
      await fn(api);
      await pause(120);

      // Post-journey automatic UX budget checks.
      state.metrics.apiRequests = state.requests.length;

      if (
        state.budgets.maxClicks !== undefined &&
        state.metrics.clicks > state.budgets.maxClicks
      ) {
        flag(
          "EXCESSIVE_CLICKS",
          state.metrics.clicks > state.budgets.maxClicks + 2 ? "critical" : "high",
          `Journey required ${state.metrics.clicks} clicks (budget ≤ ${state.budgets.maxClicks})`,
          `${state.metrics.clicks}/${state.budgets.maxClicks} clicks`,
        );
      }

      if (
        state.budgets.maxTypedFields !== undefined &&
        state.metrics.typedFields > state.budgets.maxTypedFields
      ) {
        flag(
          "EXCESSIVE_TYPING",
          "high",
          `User had to type into ${state.metrics.typedFields} fields (budget ≤ ${state.budgets.maxTypedFields})`,
          `${state.metrics.keystrokes} chars`,
        );
      }

      // Check redundant identical GET/GQL requests within the same page navigation.
      if (state.metrics.warmReloadInstant === undefined && state.budgets.maxDuplicateRequests) {
        const counts = new Map();
        for (const req of state.requests) {
          if (req.method === "GET" || req.opKey.startsWith("GQL ")) {
            const key = `${req.nav}::${req.opKey}`;
            counts.set(key, (counts.get(key) ?? 0) + 1);
          }
        }
        for (const [key, count] of counts.entries()) {
          if (count > state.budgets.maxDuplicateRequests) {
            const opKey = key.slice(key.indexOf("::") + 2);
            flag(
              "REDUNDANT_REQUESTS",
              "medium",
              `${opKey} fired ${count} times on a single page load`,
              `${count}x`,
            );
          }
        }
      }

      if (state.pageExceptions.length > 0) {
        flag("PAGE_EXCEPTION", "critical", `Uncaught exception(s) in browser`, state.pageExceptions[0]);
      }
      if (state.consoleErrors.length > 0) {
        flag("CONSOLE_ERROR", "high", `Console error(s) logged`, state.consoleErrors[0]);
      }
      if (state.networkErrors.length > 0 && !state.budgets.allowNetworkErrors) {
        flag("NETWORK_ERROR", "high", `Failed API request(s)`, state.networkErrors[0]);
      }

      if (state.budgets.enforce) {
        const blockers = state.flags.filter(
          (f) => f.severity === "critical" || f.severity === "high",
        );
        if (blockers.length > 0) {
          state.failed = true;
          state.error = `${blockers.length} blocking UX violation(s): ${blockers.map((b) => b.code).join(", ")}`;
        }
      }
    } catch (error) {
      state.failed = true;
      state.error = error instanceof Error ? error.message : String(error);
      await screenshot(`fail-${name}`).catch(() => {});
    } finally {
      if (captureLiveFrames && !state.screenshot) {
        state.screenshot = await capturePreviewDataUrl();
      }
      activeJourney = null;
      // Restore default desktop viewport if the journey changed to mobile.
      await setViewport(viewport.width, viewport.height, Boolean(viewport.mobile)).catch(() => {});
      results.push(state);
      emit({ type: "journey:end", result: state });
    }

    return state;
  }

  return {
    origin,
    live,
    freshInstance,
    results,
    journey,
    setFixtureHandler(handler) {
      currentFixtureHandler = handler;
    },
    clearStorage,
    setViewport,
    screenshot,
    async close() {
      socket?.close();
      chrome.kill();
      await chrome.exited;
      await rm(profile, { recursive: true, force: true });
      staticServer?.close();
    },
  };
}

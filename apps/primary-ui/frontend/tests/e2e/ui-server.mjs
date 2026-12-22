#!/usr/bin/env bun
/**
 * Interactive UX-First E2E Test Runner UI (Playwright-UI style, zero extra deps).
 *
 * Run:
 *   bun run test:e2e:ui
 *   bun tests/e2e/ui-server.mjs --port 4199 --no-open
 *
 * Opens a live browser dashboard where you can:
 *   - Browse & run all 21 suites (59 journeys) or any single suite
 *   - Toggle Headed Chrome (visible browser window), Slow-mo, Strict, and Live mode
 *   - Watch every step in real time (goto, click, fill, inspect, warm reload) with ms latency bars
 *   - Inspect live browser screenshots right inside the UI
 *   - Triage every flagged UX bullshit item in the Bullshit Radar
 */

import { createPlatformFixture } from "./fixtures.mjs";
import { createUxSession } from "./harness.mjs";
import { startFreshAdiInstance } from "./instance.mjs";
import { gradeFor, scoreJourney } from "./reporter.mjs";
import { ALL_SUITES } from "./suites/index.mjs";

const args = process.argv.slice(2);
const noOpen = args.includes("--no-open") || process.env.E2E_UI_NO_OPEN === "1";
const portIdx = args.indexOf("--port");
const requestedPort =
  portIdx >= 0 && args[portIdx + 1]
    ? Number(args[portIdx + 1])
    : Number(process.env.E2E_UI_PORT || 4199);

const suitesMeta = ALL_SUITES.map((s) => ({ id: s.id, title: s.title }));

// In-memory live run state shared with all connected UI tabs via SSE.
let activeRun = null; // { abort: AbortController, session: any }
const clients = new Set();
const state = {
  running: false,
  config: { headed: true, slowMo: 200, strict: false, fresh: false, live: false, url: "" },
  activeSuiteId: null,
  activeJourneyName: null,
  startedAt: null,
  finishedAt: null,
  suites: Object.fromEntries(
    ALL_SUITES.map((s) => [s.id, { id: s.id, title: s.title, status: "idle", journeys: [] }]),
  ),
  journeys: {}, // keyed by journey name
  journeyOrder: [],
};

function broadcast(event) {
  const payload = `data: ${JSON.stringify(event)}\n\n`;
  for (const ctrl of clients) {
    try {
      ctrl.enqueue(new TextEncoder().encode(payload));
    } catch {
      clients.delete(ctrl);
    }
  }
}

function computeSummary() {
  const list = state.journeyOrder.map((name) => state.journeys[name]).filter(Boolean);
  const done = list.filter((j) => j.status !== "running");
  const totalFlags = done.reduce((s, j) => s + (j.flags?.length ?? 0), 0);
  const criticalCount = done.reduce(
    (s, j) => s + (j.flags?.filter((f) => f.severity === "critical").length ?? 0),
    0,
  );
  const highCount = done.reduce(
    (s, j) => s + (j.flags?.filter((f) => f.severity === "high").length ?? 0),
    0,
  );
  const avgSpeed = done.length
    ? Math.round(done.reduce((s, j) => s + (j.score?.speed ?? 100), 0) / done.length)
    : 100;
  const avgEasiness = done.length
    ? Math.round(done.reduce((s, j) => s + (j.score?.easiness ?? 100), 0) / done.length)
    : 100;
  const avgOverall = Math.round((avgSpeed + avgEasiness) / 2);
  return {
    total: list.length,
    done: done.length,
    passed: done.filter((j) => j.status === "pass").length,
    warned: done.filter((j) => j.status === "warn").length,
    failed: done.filter((j) => j.status === "fail").length,
    avgSpeed,
    avgEasiness,
    avgOverall,
    grade: gradeFor(avgOverall),
    totalFlags,
    criticalCount,
    highCount,
  };
}

async function stopRun() {
  if (!activeRun) return;
  activeRun.abort.abort();
  try {
    await activeRun.session?.close();
  } catch {}
  try {
    await activeRun.freshInstance?.close();
  } catch {}
  activeRun = null;
  state.running = false;
  state.activeSuiteId = null;
  state.activeJourneyName = null;
  state.finishedAt = Date.now();
  broadcast({ type: "run:stopped", summary: computeSummary() });
}

async function startRun(body = {}) {
  if (state.running) await stopRun();

  const suiteIds =
    Array.isArray(body.suites) && body.suites.length > 0
      ? body.suites
      : ALL_SUITES.map((s) => s.id);
  const selectedSuites = ALL_SUITES.filter((s) => suiteIds.includes(s.id));
  if (selectedSuites.length === 0) {
    throw new Error("No valid suites selected.");
  }

  state.config = {
    headed: Boolean(body.headed),
    slowMo: Math.max(0, Number(body.slowMo) || 0),
    strict: Boolean(body.strict),
    fresh: Boolean(body.fresh),
    live: Boolean(body.live),
    url: typeof body.url === "string" ? body.url.trim() : "",
  };
  state.running = true;
  state.startedAt = Date.now();
  state.finishedAt = null;
  state.activeSuiteId = null;
  state.activeJourneyName = null;

  // Reset only the selected suites (or all if running full suite).
  if (selectedSuites.length === ALL_SUITES.length) {
    state.journeys = {};
    state.journeyOrder = [];
  }
  for (const s of selectedSuites) {
    const prevNames = state.suites[s.id]?.journeys ?? [];
    for (const name of prevNames) {
      delete state.journeys[name];
      state.journeyOrder = state.journeyOrder.filter((n) => n !== name);
    }
    state.suites[s.id] = { id: s.id, title: s.title, status: "queued", journeys: [] };
  }

  const abort = new AbortController();
  const runHandle = { abort, session: null, freshInstance: null };
  activeRun = runHandle;

  broadcast({
    type: "run:start",
    suiteIds: selectedSuites.map((s) => s.id),
    config: state.config,
    startedAt: state.startedAt,
  });

  // Execute asynchronously so POST /api/run returns immediately.
  (async () => {
    let currentSuiteId = null;
    try {
      let freshInstance = null;
      if (state.config.fresh) {
        freshInstance = await startFreshAdiInstance();
        runHandle.freshInstance = freshInstance;
      }
      const useRealBackend = state.config.live || Boolean(freshInstance);
      const defaultFixture = createPlatformFixture({ persona: "configuredMachine", latencyMs: 25 });
      const session = await createUxSession({
        origin: freshInstance ? freshInstance.origin : state.config.url || "",
        live: useRealBackend,
        freshInstance,
        headed: state.config.headed,
        slowMo: state.config.slowMo,
        captureLiveFrames: true,
        signal: abort.signal,
        fixtureHandler: useRealBackend ? null : defaultFixture.handler,
        onEvent(evt) {
          if (evt.type === "journey:start") {
            state.activeJourneyName = evt.name;
            const entry = {
              name: evt.name,
              suiteId: currentSuiteId,
              status: "running",
              budgets: evt.budgets,
              steps: [],
              flags: [],
              metrics: {
                firstPaintMs: null,
                maxInteractionMs: 0,
                clicks: 0,
                typedFields: 0,
                maxVisibleFields: undefined,
                warmReloadInstant: undefined,
                apiRequests: 0,
              },
              score: null,
              screenshot: null,
              error: null,
              startedAt: evt.ts,
              endedAt: null,
            };
            state.journeys[evt.name] = entry;
            if (!state.journeyOrder.includes(evt.name)) state.journeyOrder.push(evt.name);
            if (currentSuiteId && !state.suites[currentSuiteId].journeys.includes(evt.name)) {
              state.suites[currentSuiteId].journeys.push(evt.name);
            }
            broadcast({ type: "journey:start", suiteId: currentSuiteId, journey: entry });
          } else if (evt.type === "step") {
            const j = state.journeys[evt.journey];
            if (j) {
              j.steps.push(evt.step);
              if (evt.screenshot) j.screenshot = evt.screenshot;
            }
            broadcast({
              type: "step",
              journey: evt.journey,
              step: evt.step,
              screenshot: evt.screenshot,
            });
          } else if (evt.type === "flag") {
            const j = state.journeys[evt.journey];
            if (j) j.flags.push(evt.flag);
            broadcast({ type: "flag", journey: evt.journey, flag: evt.flag });
          } else if (evt.type === "journey:end") {
            const r = evt.result;
            const score = scoreJourney(r);
            const status = r.failed
              ? "fail"
              : r.flags.some((f) => f.severity === "critical" || f.severity === "high")
                ? "warn"
                : "pass";
            const existing = state.journeys[r.name] ?? {};
            const finalized = {
              ...existing,
              name: r.name,
              suiteId: currentSuiteId,
              status,
              budgets: r.budgets,
              steps: r.steps,
              flags: r.flags,
              metrics: r.metrics,
              score,
              screenshot: r.screenshot ?? existing.screenshot ?? null,
              error: r.error,
              endedAt: Date.now(),
            };
            state.journeys[r.name] = finalized;
            broadcast({
              type: "journey:end",
              suiteId: currentSuiteId,
              journey: finalized,
              summary: computeSummary(),
            });
          }
        },
      });
      runHandle.session = session;

      for (const suite of selectedSuites) {
        if (abort.signal.aborted) break;
        currentSuiteId = suite.id;
        state.activeSuiteId = suite.id;
        state.suites[suite.id].status = "running";
        broadcast({ type: "suite:start", suiteId: suite.id, title: suite.title });

        if (!state.config.live && !state.config.fresh && suite.id !== "onboarding" && suite.id !== "empty-and-error") {
          const fresh = createPlatformFixture({ persona: "configuredMachine", latencyMs: 25 });
          session.setFixtureHandler(fresh.handler);
        }
        try {
          await suite.run(session, { strict: state.config.strict });
        } catch (error) {
          if (!abort.signal.aborted) {
            broadcast({ type: "run:error", message: error instanceof Error ? error.message : String(error) });
          }
        }

        const jStates = state.suites[suite.id].journeys
          .map((n) => state.journeys[n]?.status)
          .filter(Boolean);
        state.suites[suite.id].status = jStates.includes("fail")
          ? "fail"
          : jStates.includes("warn")
            ? "warn"
            : jStates.length > 0
              ? "pass"
              : "idle";
        broadcast({ type: "suite:end", suiteId: suite.id, status: state.suites[suite.id].status });
      }
    } catch (error) {
      if (!abort.signal.aborted) {
        broadcast({
          type: "run:error",
          message: error instanceof Error ? error.message : String(error),
        });
      }
    } finally {
      try {
        await runHandle.session?.close();
      } catch {}
      try {
        await runHandle.freshInstance?.close();
      } catch {}
      if (activeRun === runHandle) {
        activeRun = null;
        state.running = false;
        state.activeSuiteId = null;
        state.activeJourneyName = null;
        state.finishedAt = Date.now();
        broadcast({ type: "run:end", summary: computeSummary(), finishedAt: state.finishedAt });
      }
    }
  })();
}

const HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>ADI UX E2E Runner</title>
<style>
  :root {
    --bg: #0b0c0f;
    --panel: #12141a;
    --panel-2: #181b23;
    --border: #252936;
    --text: #eceef4;
    --muted: #8b93a7;
    --brand: #f97316;
    --green: #22c55e;
    --amber: #f59e0b;
    --red: #ef4444;
    --cyan: #38bdf8;
    --mono: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
    --sans: -apple-system, BlinkMacSystemFont, "Inter", "Geist", system-ui, sans-serif;
  }
  * { box-sizing: border-box; }
  html, body { margin: 0; height: 100%; background: var(--bg); color: var(--text); font-family: var(--sans); font-size: 13px; }
  button, select, input { font-family: inherit; color: inherit; }
  .app { display: grid; grid-template-rows: 54px 1fr; height: 100vh; overflow: hidden; }
  .topbar {
    display: flex; align-items: center; gap: 10px; padding: 0 14px;
    background: var(--panel); border-bottom: 1px solid var(--border); overflow-x: auto;
  }
  .brand { font-weight: 700; letter-spacing: -0.02em; display: flex; align-items: center; gap: 8px; white-space: nowrap; }
  .brand-dot { width: 9px; height: 9px; border-radius: 99px; background: var(--brand); box-shadow: 0 0 10px var(--brand); }
  .sep { width: 1px; height: 22px; background: var(--border); shrink: 0; }
  .btn {
    border: 1px solid var(--border); background: var(--panel-2); color: var(--text);
    padding: 6px 11px; border-radius: 7px; font-size: 12px; font-weight: 500;
    cursor: pointer; display: inline-flex; align-items: center; gap: 6px; white-space: nowrap;
  }
  .btn:hover { border-color: #3a4155; background: #1e222d; }
  .btn.primary { background: var(--brand); border-color: var(--brand); color: #0b0c0f; font-weight: 600; }
  .btn.primary:hover { filter: brightness(1.08); }
  .btn.danger { background: rgba(239,68,68,0.14); border-color: rgba(239,68,68,0.45); color: #fca5a5; }
  .btn:disabled { opacity: 0.45; cursor: not-allowed; }
  .toggle {
    display: inline-flex; align-items: center; gap: 5px; font-size: 12px; color: var(--muted);
    cursor: pointer; user-select: none; white-space: nowrap;
  }
  .toggle input { accent-color: var(--brand); cursor: pointer; }
  select.ctrl {
    background: var(--panel-2); border: 1px solid var(--border); border-radius: 6px;
    padding: 4px 7px; font-size: 12px; color: var(--text);
  }
  .kpis { margin-left: auto; display: flex; align-items: center; gap: 8px; }
  .pill {
    padding: 3px 8px; border-radius: 99px; font-size: 11px; font-weight: 600;
    background: var(--panel-2); border: 1px solid var(--border); white-space: nowrap;
  }
  .pill.good { color: var(--green); border-color: rgba(34,197,94,0.35); background: rgba(34,197,94,0.1); }
  .pill.warn { color: var(--amber); border-color: rgba(245,158,11,0.35); background: rgba(245,158,11,0.1); }
  .pill.bad { color: var(--red); border-color: rgba(239,68,68,0.35); background: rgba(239,68,68,0.1); }

  .workspace { display: grid; grid-template-columns: 330px 1fr; min-height: 0; overflow: hidden; }
  .sidebar {
    background: var(--panel); border-right: 1px solid var(--border);
    display: flex; flex-direction: column; min-height: 0;
  }
  .side-head { padding: 10px; border-bottom: 1px solid var(--border); display: flex; gap: 6px; }
  .search {
    width: 100%; background: var(--bg); border: 1px solid var(--border); border-radius: 7px;
    padding: 6px 9px; font-size: 12px; outline: none;
  }
  .search:focus { border-color: var(--brand); }
  .suite-list { overflow-y: auto; padding: 8px; flex: 1; }
  .suite {
    border: 1px solid transparent; border-radius: 8px; margin-bottom: 6px; background: rgba(255,255,255,0.015);
  }
  .suite.active { border-color: var(--border); background: var(--panel-2); }
  .suite-row {
    display: flex; align-items: center; gap: 7px; padding: 7px 8px; cursor: pointer;
  }
  .suite-title { flex: 1; min-width: 0; font-size: 12px; font-weight: 600; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .dot { width: 8px; height: 8px; border-radius: 99px; background: #475569; flex-shrink: 0; }
  .dot.pass { background: var(--green); }
  .dot.warn { background: var(--amber); }
  .dot.fail { background: var(--red); }
  .dot.running { background: var(--brand); animation: pulse 1s infinite; }
  @keyframes pulse { 0%,100%{opacity:1;transform:scale(1)} 50%{opacity:.45;transform:scale(1.3)} }
  .mini-run {
    border: 1px solid var(--border); background: transparent; color: var(--muted);
    border-radius: 5px; padding: 2px 6px; font-size: 10px; cursor: pointer;
  }
  .mini-run:hover { color: var(--text); border-color: var(--brand); }
  .journey-items { padding: 0 6px 6px 18px; display: flex; flex-direction: column; gap: 2px; }
  .j-item {
    display: flex; align-items: center; gap: 6px; padding: 5px 7px; border-radius: 6px;
    cursor: pointer; font-size: 11.5px; color: var(--muted);
  }
  .j-item:hover { background: rgba(255,255,255,0.04); color: var(--text); }
  .j-item.selected { background: rgba(249,115,22,0.14); color: var(--text); }
  .j-name { flex: 1; min-width: 0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .grade { font-family: var(--mono); font-size: 10px; font-weight: 700; padding: 1px 4px; border-radius: 4px; }
  .grade.A { color: var(--green); background: rgba(34,197,94,0.12); }
  .grade.B { color: var(--cyan); background: rgba(56,189,248,0.12); }
  .grade.C { color: var(--amber); background: rgba(245,158,11,0.12); }
  .grade.D, .grade.F { color: var(--red); background: rgba(239,68,68,0.14); }

  .main { display: flex; flex-direction: column; min-height: 0; overflow: hidden; }
  .tabs {
    display: flex; align-items: center; gap: 4px; padding: 8px 14px 0;
    border-bottom: 1px solid var(--border); background: var(--panel);
  }
  .tab {
    padding: 7px 12px; font-size: 12px; font-weight: 600; color: var(--muted);
    background: transparent; border: none; border-bottom: 2px solid transparent; cursor: pointer;
  }
  .tab.active { color: var(--text); border-bottom-color: var(--brand); }
  .tab-body { flex: 1; min-height: 0; overflow: hidden; display: grid; grid-template-columns: 1fr 1.05fr; }
  .tab-body.single { grid-template-columns: 1fr; overflow-y: auto; padding: 16px; }
  .pane { overflow-y: auto; padding: 14px 16px; min-height: 0; }
  .pane.preview { border-left: 1px solid var(--border); background: #08090c; display: flex; flex-direction: column; gap: 10px; }

  .j-header { margin-bottom: 14px; }
  .j-header h2 { margin: 0 0 8px; font-size: 16px; font-weight: 650; }
  .metrics { display: flex; flex-wrap: wrap; gap: 6px; }
  .metric {
    background: var(--panel); border: 1px solid var(--border); border-radius: 7px;
    padding: 4px 8px; font-family: var(--mono); font-size: 11px; color: var(--muted);
  }
  .metric b { color: var(--text); }

  .steps { display: flex; flex-direction: column; gap: 6px; }
  .step {
    background: var(--panel); border: 1px solid var(--border); border-radius: 8px;
    padding: 8px 10px; display: grid; grid-template-columns: 62px 1fr auto; gap: 8px; align-items: center;
    cursor: pointer; transition: border-color 120ms, background 120ms;
  }
  .step:hover { border-color: #3a4155; background: var(--panel-2); }
  .step.selected { border-color: var(--brand); background: rgba(249,115,22,0.12); }
  .step-url {
    font-family: var(--mono); font-size: 10px; color: var(--cyan);
    background: rgba(56,189,248,0.1); padding: 1px 5px; border-radius: 4px; margin-left: 6px;
  }
  .addr-bar {
    display: flex; align-items: center; gap: 8px; padding: 6px 10px;
    background: var(--panel); border: 1px solid var(--border); border-radius: 8px;
    font-family: var(--mono); font-size: 11.5px; color: var(--text);
  }
  .addr-url { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--cyan); }
  .filmstrip {
    display: flex; gap: 6px; overflow-x: auto; padding: 6px 2px 2px;
  }
  .thumb {
    flex-shrink: 0; width: 104px; border: 2px solid var(--border); border-radius: 6px;
    overflow: hidden; background: var(--panel); cursor: pointer; padding: 0;
  }
  .thumb.selected { border-color: var(--brand); }
  .thumb img { display: block; width: 100%; height: 60px; object-fit: cover; object-position: top; }
  .thumb-cap {
    font-family: var(--mono); font-size: 9.5px; color: var(--muted); padding: 2px 4px;
    white-space: nowrap; overflow: hidden; text-overflow: ellipsis; text-align: left;
  }
  .step-kind {
    font-family: var(--mono); font-size: 10px; font-weight: 700; text-transform: uppercase;
    padding: 2px 6px; border-radius: 5px; text-align: center; background: var(--panel-2); color: var(--cyan);
  }
  .step-kind.click, .step-kind.rightClick { color: var(--brand); }
  .step-kind.reload { color: #c084fc; }
  .step-kind.inspect, .step-kind.mobile { color: var(--green); }
  .step-label { font-size: 12px; font-weight: 500; }
  .step-detail { font-family: var(--mono); font-size: 10.5px; color: var(--muted); margin-top: 2px; word-break: break-all; }
  .step-ms { font-family: var(--mono); font-size: 11px; font-weight: 600; color: var(--green); }
  .step-ms.med { color: var(--amber); }
  .step-ms.slow { color: var(--red); }

  .flags { display: flex; flex-direction: column; gap: 8px; margin-bottom: 14px; }
  .flag-card {
    border-radius: 8px; padding: 9px 11px; border: 1px solid rgba(245,158,11,0.35);
    background: rgba(245,158,11,0.08); cursor: pointer;
  }
  .flag-card.critical, .flag-card.high {
    border-color: rgba(239,68,68,0.4); background: rgba(239,68,68,0.09);
  }
  .flag-top { display: flex; align-items: center; gap: 8px; font-size: 11.5px; font-weight: 700; }
  .sev { font-family: var(--mono); font-size: 10px; text-transform: uppercase; padding: 1px 5px; border-radius: 4px; background: rgba(0,0,0,0.35); }
  .flag-msg { margin-top: 4px; font-size: 12px; line-height: 1.4; }
  .flag-ev { margin-top: 4px; font-family: var(--mono); font-size: 10.5px; color: var(--muted); }

  .shot-wrap {
    flex: 1; display: flex; align-items: flex-start; justify-content: center;
    background: #0e1015; border: 1px solid var(--border); border-radius: 10px; overflow: auto; padding: 8px;
  }
  .shot-wrap img { max-width: 100%; height: auto; border-radius: 6px; box-shadow: 0 12px 32px rgba(0,0,0,0.45); }
  .empty { color: var(--muted); text-align: center; padding: 48px 20px; line-height: 1.6; }
  .error-box {
    border: 1px solid rgba(239,68,68,0.5); background: rgba(239,68,68,0.12); color: #fecaca;
    border-radius: 8px; padding: 10px 12px; margin-bottom: 12px; font-family: var(--mono); font-size: 11.5px;
  }
</style>
</head>
<body>
<div class="app">
  <header class="topbar">
    <div class="brand"><span class="brand-dot"></span>ADI UX E2E Runner</div>
    <span class="sep"></span>
    <button id="runAllBtn" class="btn primary">▶ Run All (21 suites)</button>
    <button id="stopBtn" class="btn danger" disabled>■ Stop</button>
    <span class="sep"></span>
    <label class="toggle" title="Open a real visible Chrome window while tests run">
      <input id="optHeaded" type="checkbox" checked /> Visible Chrome
    </label>
    <label class="toggle">
      Slow-mo
      <select id="optSlowMo" class="ctrl">
        <option value="0">0ms (fast)</option>
        <option value="200" selected>200ms</option>
        <option value="450">450ms</option>
        <option value="900">900ms</option>
      </select>
    </label>
    <label class="toggle" title="Fail journeys on high/critical UX violations">
      <input id="optStrict" type="checkbox" /> Strict
    </label>
    <label class="toggle" title="Spin up an isolated fresh adi-app instance backed by a temporary store">
      <input id="optFresh" type="checkbox" /> Fresh instance
    </label>
    <label class="toggle" title="Run read-only audit against live app.adi (127.0.0.1:8000)">
      <input id="optLive" type="checkbox" /> Live (read-only)
    </label>
    <div id="kpis" class="kpis"></div>
  </header>

  <div class="workspace">
    <aside class="sidebar">
      <div class="side-head">
        <input id="suiteFilter" class="search" type="search" placeholder="Filter suites or journeys…" />
      </div>
      <div id="suiteList" class="suite-list"></div>
    </aside>

    <main class="main">
      <div class="tabs">
        <button id="tabJourney" class="tab active">Journey Steps & Live Screen</button>
        <button id="tabRadar" class="tab">🚩 Bullshit Radar <span id="radarBadge"></span></button>
      </div>
      <div id="tabBody" class="tab-body"></div>
    </main>
  </div>
</div>

<script>
const store = {
  running: false,
  suites: {},
  suiteOrder: [],
  journeys: {},
  journeyOrder: [],
  selectedJourney: null,
  selectedStepId: null,
  activeTab: "journey",
  filter: "",
  followLive: true,
  summary: null,
};

function esc(s) {
  return String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
}

async function fetchInitial() {
  const res = await fetch("/api/state");
  const data = await res.json();
  store.running = data.running;
  store.suites = data.suites;
  store.suiteOrder = data.suiteOrder;
  store.journeys = data.journeys;
  store.journeyOrder = data.journeyOrder;
  store.summary = data.summary;
  if (!store.selectedJourney && store.journeyOrder.length) {
    store.selectedJourney = store.journeyOrder[0];
  }
  render();
}

function connectEvents() {
  const es = new EventSource("/api/events");
  es.onmessage = (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.type === "run:start") {
      store.running = true;
      for (const id of msg.suiteIds) {
        if (store.suites[id]) {
          for (const jn of store.suites[id].journeys) {
            delete store.journeys[jn];
            store.journeyOrder = store.journeyOrder.filter((n) => n !== jn);
          }
          store.suites[id].status = "queued";
          store.suites[id].journeys = [];
        }
      }
      store.followLive = true;
    } else if (msg.type === "suite:start") {
      if (store.suites[msg.suiteId]) store.suites[msg.suiteId].status = "running";
    } else if (msg.type === "suite:end") {
      if (store.suites[msg.suiteId]) store.suites[msg.suiteId].status = msg.status;
    } else if (msg.type === "journey:start") {
      store.journeys[msg.journey.name] = msg.journey;
      if (!store.journeyOrder.includes(msg.journey.name)) store.journeyOrder.push(msg.journey.name);
      if (msg.suiteId && store.suites[msg.suiteId] && !store.suites[msg.suiteId].journeys.includes(msg.journey.name)) {
        store.suites[msg.suiteId].journeys.push(msg.journey.name);
      }
      if (store.followLive) {
        store.selectedJourney = msg.journey.name;
        store.selectedStepId = null;
      }
    } else if (msg.type === "step") {
      const j = store.journeys[msg.journey];
      if (j) {
        j.steps.push(msg.step);
        if (msg.screenshot) j.screenshot = msg.screenshot;
        if (store.followLive && store.selectedJourney === msg.journey && msg.step.screenshot) {
          store.selectedStepId = msg.step.id;
        }
      }
    } else if (msg.type === "flag") {
      const j = store.journeys[msg.journey];
      if (j) j.flags.push(msg.flag);
    } else if (msg.type === "journey:end") {
      store.journeys[msg.journey.name] = msg.journey;
      store.summary = msg.summary;
    } else if (msg.type === "run:end" || msg.type === "run:stopped") {
      store.running = false;
      store.summary = msg.summary;
    }
    render();
  };
}

function getRunConfig(suites = null) {
  const fresh = document.getElementById("optFresh").checked;
  const live = !fresh && document.getElementById("optLive").checked;
  return {
    suites,
    headed: document.getElementById("optHeaded").checked,
    slowMo: Number(document.getElementById("optSlowMo").value) || 0,
    strict: document.getElementById("optStrict").checked,
    fresh,
    live,
    url: live ? "http://127.0.0.1:8000" : "",
  };
}

async function runSuites(suites = null) {
  await fetch("/api/run", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(getRunConfig(suites)),
  });
}

async function stopActiveRun() {
  await fetch("/api/stop", { method: "POST" });
}

function renderKpis() {
  const el = document.getElementById("kpis");
  const s = store.summary;
  if (!s || s.total === 0) {
    el.innerHTML = '<span class="pill">Ready · 21 suites</span>';
    document.getElementById("radarBadge").textContent = "";
    return;
  }
  const overallCls = s.avgOverall >= 90 ? "good" : s.avgOverall >= 75 ? "warn" : "bad";
  const flagCls = s.criticalCount > 0 ? "bad" : s.totalFlags > 0 ? "warn" : "good";
  el.innerHTML = \`
    <span class="pill \${overallCls}">Overall \${esc(s.grade)} (\${s.avgOverall})</span>
    <span class="pill">Speed \${s.avgSpeed}</span>
    <span class="pill">Ease \${s.avgEasiness}</span>
    <span class="pill">\${s.done}/\${s.total} journeys</span>
    <span class="pill \${flagCls}">🚩 \${s.totalFlags}</span>
  \`;
  document.getElementById("radarBadge").textContent = s.totalFlags ? \`(\${s.totalFlags})\` : "";
}

function renderSidebar() {
  const el = document.getElementById("suiteList");
  const needle = store.filter.trim().toLowerCase();
  el.innerHTML = store.suiteOrder.map((id) => {
    const s = store.suites[id];
    const matchingJourneys = (s.journeys || []).filter((jn) => !needle || jn.toLowerCase().includes(needle) || s.title.toLowerCase().includes(needle));
    if (needle && !s.title.toLowerCase().includes(needle) && !s.id.toLowerCase().includes(needle) && matchingJourneys.length === 0) {
      return "";
    }
    const itemsHtml = matchingJourneys.map((jn) => {
      const j = store.journeys[jn];
      if (!j) return "";
      const selected = store.selectedJourney === jn ? "selected" : "";
      const sg = j.score?.speedGrade || "";
      const eg = j.score?.easinessGrade || "";
      return \`
        <div class="j-item \${selected}" data-pick-journey="\${esc(jn)}">
          <span class="dot \${esc(j.status)}"></span>
          <span class="j-name" title="\${esc(jn)}">\${esc(jn)}</span>
          \${sg ? \`<span class="grade \${sg}" title="Speed">S:\${sg}</span>\` : ""}
          \${eg ? \`<span class="grade \${eg}" title="Easiness">E:\${eg}</span>\` : ""}
          \${j.flags?.length ? \`<span style="font-size:10px;color:var(--amber)">🚩\${j.flags.length}</span>\` : ""}
        </div>
      \`;
    }).join("");
    return \`
      <div class="suite \${s.status === "running" ? "active" : ""}">
        <div class="suite-row" data-run-suite-row="\${esc(id)}">
          <span class="dot \${esc(s.status)}"></span>
          <span class="suite-title" title="\${esc(s.title)}">\${esc(s.title)}</span>
          <button class="mini-run" data-run-suite="\${esc(id)}" \${store.running ? "disabled" : ""}>▶</button>
        </div>
        \${itemsHtml ? \`<div class="journey-items">\${itemsHtml}</div>\` : ""}
      </div>
    \`;
  }).join("");
}

function renderMain() {
  const body = document.getElementById("tabBody");
  document.getElementById("tabJourney").classList.toggle("active", store.activeTab === "journey");
  document.getElementById("tabRadar").classList.toggle("active", store.activeTab === "radar");

  if (store.activeTab === "radar") {
    body.className = "tab-body single";
    const allFlags = [];
    for (const jn of store.journeyOrder) {
      const j = store.journeys[jn];
      for (const f of j?.flags ?? []) {
        allFlags.push({ journey: jn, ...f });
      }
    }
    const rank = { critical: 4, high: 3, medium: 2, low: 1 };
    allFlags.sort((a, b) => (rank[b.severity] || 0) - (rank[a.severity] || 0));
    if (allFlags.length === 0) {
      body.innerHTML = '<div class="empty">No UX bullshit flagged yet. Click <b>▶ Run All</b> or run any suite to audit speed & easiness.</div>';
      return;
    }
    body.innerHTML = \`
      <div class="flags">
        \${allFlags.map((f) => \`
          <div class="flag-card \${esc(f.severity)}" data-jump-journey="\${esc(f.journey)}">
            <div class="flag-top">
              <span class="sev">\${esc(f.severity)}</span>
              <span>\${esc(f.code)}</span>
              <span style="margin-left:auto;color:var(--muted);font-weight:500">\${esc(f.journey)} →</span>
            </div>
            <div class="flag-msg">\${esc(f.message)}</div>
            \${f.evidence ? \`<div class="flag-ev">\${esc(f.evidence)}</div>\` : ""}
          </div>
        \`).join("")}
      </div>
    \`;
    return;
  }

  body.className = "tab-body";
  const j = store.selectedJourney ? store.journeys[store.selectedJourney] : null;
  if (!j) {
    body.innerHTML = \`
      <div class="pane"><div class="empty">Click <b>▶ Run All (21 suites)</b> or hit <b>▶</b> next to any suite (e.g. <b>Onboarding</b>) to watch steps, timings, screenshots, and UX bullshit live.</div></div>
      <div class="pane preview"><div class="empty">Live browser preview appears here on every step.</div></div>
    \`;
    return;
  }

  const m = j.metrics || {};
  const stepsWithShots = (j.steps || []).filter((st) => st.screenshot);
  const activeStep =
    (store.selectedStepId ? (j.steps || []).find((st) => st.id === store.selectedStepId) : null) ||
    stepsWithShots[0] ||
    (j.steps || [])[(j.steps || []).length - 1] ||
    null;
  const activeStepIdx = activeStep ? stepsWithShots.findIndex((st) => st.id === activeStep.id) : -1;
  const previewShot = activeStep?.screenshot || j.screenshot || null;
  const previewUrl = activeStep?.url || "";

  const stepsHtml = (j.steps || []).map((st) => {
    const msCls = st.ms > 300 ? "slow" : st.ms > 120 ? "med" : "";
    const isSel = activeStep && st.id === activeStep.id ? "selected" : "";
    return \`
      <div class="step \${isSel}" data-pick-step="\${st.id}">
        <span class="step-kind \${esc(st.kind)}">\${esc(st.kind)}</span>
        <div>
          <div class="step-label">#\${st.id} \${esc(st.label)}\${st.url ? \`<span class="step-url">\${esc(st.url)}</span>\` : ""}\${st.screenshot ? ' <span style="font-size:10px;color:var(--muted)">📷</span>' : ""}</div>
          \${st.detail ? \`<div class="step-detail">\${esc(st.detail)}</div>\` : ""}
        </div>
        <span class="step-ms \${msCls}">\${st.ms === null ? "—" : st.ms + "ms"}</span>
      </div>
    \`;
  }).join("");

  const filmstripHtml = stepsWithShots.length > 1
    ? \`<div class="filmstrip">\${stepsWithShots.map((st) => \`
        <button type="button" class="thumb \${activeStep && st.id === activeStep.id ? "selected" : ""}" data-pick-step="\${st.id}" title="#\${st.id} \${esc(st.label)} (\${esc(st.url)})">
          <img src="\${st.screenshot}" alt="Step \${st.id}" />
          <div class="thumb-cap">#\${st.id} \${esc(st.url || st.kind)}</div>
        </button>
      \`).join("")}</div>\`
    : "";

  const flagsHtml = (j.flags || []).map((f) => \`
    <div class="flag-card \${esc(f.severity)}">
      <div class="flag-top"><span class="sev">\${esc(f.severity)}</span><span>🚩 \${esc(f.code)}</span></div>
      <div class="flag-msg">\${esc(f.message)}</div>
      \${f.evidence ? \`<div class="flag-ev">\${esc(f.evidence)}</div>\` : ""}
    </div>
  \`).join("");

  body.innerHTML = \`
    <div class="pane">
      <div class="j-header">
        <h2>\${esc(j.name)}</h2>
        <div class="metrics">
          \${j.score ? \`<span class="metric">Speed <b>\${j.score.speedGrade} (\${j.score.speed})</b></span>\` : ""}
          \${j.score ? \`<span class="metric">Ease <b>\${j.score.easinessGrade} (\${j.score.easiness})</b></span>\` : ""}
          <span class="metric">paint <b>\${m.firstPaintMs != null ? Math.round(m.firstPaintMs) + "ms" : "…"}</b></span>
          <span class="metric">maxClick <b>\${Math.round(m.maxInteractionMs || 0)}ms</b></span>
          <span class="metric">clicks <b>\${m.clicks ?? 0}\${j.budgets?.maxClicks !== undefined ? "/" + j.budgets.maxClicks : ""}</b></span>
          \${m.maxVisibleFields !== undefined ? \`<span class="metric">fields <b>\${m.maxVisibleFields}\${j.budgets?.maxFields !== undefined ? "/" + j.budgets.maxFields : ""}</b></span>\` : ""}
          <span class="metric">typed <b>\${m.typedFields ?? 0}</b></span>
          <span class="metric">reqs <b>\${m.apiRequests ?? 0}</b></span>
          \${m.warmReloadInstant === true ? '<span class="metric" style="color:var(--green)">warm: <b>instant</b></span>' : m.warmReloadInstant === false ? '<span class="metric" style="color:var(--red)">warm: <b>FLASH!</b></span>' : ""}
        </div>
      </div>
      \${j.error ? \`<div class="error-box">✖ \${esc(j.error)}</div>\` : ""}
      \${flagsHtml ? \`<div class="flags">\${flagsHtml}</div>\` : ""}
      <div class="steps">\${stepsHtml || '<div class="empty">Waiting for steps…</div>'}</div>
    </div>
    <div class="pane preview">
      <div class="addr-bar">
        <span style="color:var(--muted)">Frame</span>
        <span class="addr-url">\${esc(previewUrl || "—")}</span>
        <span style="color:var(--muted);font-size:10.5px">\${activeStep ? "#" + activeStep.id + " " + esc(activeStep.kind) : ""}</span>
        \${stepsWithShots.length > 1 ? \`
          <button class="mini-run" data-step-nav="-1" \${activeStepIdx <= 0 ? "disabled" : ""}>◀</button>
          <button class="mini-run" data-step-nav="1" \${activeStepIdx < 0 || activeStepIdx >= stepsWithShots.length - 1 ? "disabled" : ""}>▶</button>
        \` : ""}
      </div>
      <div class="shot-wrap">
        \${previewShot ? \`<img src="\${previewShot}" alt="Step preview" />\` : '<div class="empty">Capturing frame…</div>'}
      </div>
      \${filmstripHtml}
    </div>
  \`;
}

function render() {
  document.getElementById("runAllBtn").disabled = store.running;
  document.getElementById("stopBtn").disabled = !store.running;
  renderKpis();
  renderSidebar();
  renderMain();
}

document.getElementById("runAllBtn").addEventListener("click", () => runSuites(null));
document.getElementById("stopBtn").addEventListener("click", () => stopActiveRun());
document.getElementById("suiteFilter").addEventListener("input", (e) => {
  store.filter = e.target.value;
  renderSidebar();
});
document.getElementById("tabJourney").addEventListener("click", () => {
  store.activeTab = "journey";
  renderMain();
});
document.getElementById("tabRadar").addEventListener("click", () => {
  store.activeTab = "radar";
  renderMain();
});
document.addEventListener("click", (e) => {
  const runBtn = e.target.closest("[data-run-suite]");
  if (runBtn) {
    e.stopPropagation();
    runSuites([runBtn.getAttribute("data-run-suite")]);
    return;
  }
  const stepBtn = e.target.closest("[data-pick-step]");
  if (stepBtn) {
    store.followLive = false;
    store.selectedStepId = Number(stepBtn.getAttribute("data-pick-step"));
    renderMain();
    return;
  }
  const navBtn = e.target.closest("[data-step-nav]");
  if (navBtn) {
    const j = store.selectedJourney ? store.journeys[store.selectedJourney] : null;
    const shots = (j?.steps || []).filter((st) => st.screenshot);
    if (shots.length) {
      const idx = shots.findIndex((st) => st.id === store.selectedStepId);
      const cur = idx >= 0 ? idx : 0;
      const next = Math.max(0, Math.min(shots.length - 1, cur + Number(navBtn.getAttribute("data-step-nav"))));
      store.followLive = false;
      store.selectedStepId = shots[next].id;
      renderMain();
    }
    return;
  }
  const jBtn = e.target.closest("[data-pick-journey]");
  if (jBtn) {
    store.followLive = false;
    store.selectedJourney = jBtn.getAttribute("data-pick-journey");
    store.selectedStepId = null;
    store.activeTab = "journey";
    render();
    return;
  }
  const jump = e.target.closest("[data-jump-journey]");
  if (jump) {
    store.followLive = false;
    store.selectedJourney = jump.getAttribute("data-jump-journey");
    store.selectedStepId = null;
    store.activeTab = "journey";
    render();
  }
});

fetchInitial();
connectEvents();
</script>
</body>
</html>`;

function startServer(port) {
  return Bun.serve({
    hostname: "127.0.0.1",
    port,
    async fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === "/" && req.method === "GET") {
        return new Response(HTML, {
          headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" },
        });
      }
      if (url.pathname === "/api/state" && req.method === "GET") {
        return Response.json({
          running: state.running,
          config: state.config,
          suiteOrder: suitesMeta.map((s) => s.id),
          suites: state.suites,
          journeys: state.journeys,
          journeyOrder: state.journeyOrder,
          summary: computeSummary(),
        });
      }
      if (url.pathname === "/api/events" && req.method === "GET") {
        let controllerRef = null;
        const stream = new ReadableStream({
          start(controller) {
            controllerRef = controller;
            clients.add(controller);
            controller.enqueue(new TextEncoder().encode(": connected\n\n"));
          },
          cancel() {
            if (controllerRef) clients.delete(controllerRef);
          },
        });
        return new Response(stream, {
          headers: {
            "Content-Type": "text/event-stream",
            "Cache-Control": "no-cache",
            Connection: "keep-alive",
          },
        });
      }
      if (url.pathname === "/api/run" && req.method === "POST") {
        const body = await req.json().catch(() => ({}));
        await startRun(body);
        return Response.json({ ok: true });
      }
      if (url.pathname === "/api/stop" && req.method === "POST") {
        await stopRun();
        return Response.json({ ok: true });
      }
      return new Response("Not found", { status: 404 });
    },
  });
}

let server;
try {
  server = startServer(requestedPort);
} catch {
  server = startServer(0);
}

const uiUrl = `http://127.0.0.1:${server.port}`;
console.log(`\n  ADI UX E2E Runner UI listening at ${uiUrl}`);
console.log(`  21 suites · 59 journeys ready (Ctrl+C to stop)\n`);

if (!noOpen && process.platform === "darwin") {
  Bun.spawn(["open", uiUrl], { stdout: "ignore", stderr: "ignore" });
}

process.on("SIGINT", async () => {
  await stopRun();
  server.stop(true);
  process.exit(0);
});

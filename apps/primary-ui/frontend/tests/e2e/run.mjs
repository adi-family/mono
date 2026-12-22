#!/usr/bin/env bun
/**
 * Comprehensive UX-First E2E Test Runner for the ADI Web Platform.
 *
 * Usage:
 *   bun tests/e2e/run.mjs                                 # Run all 21 suites (~59 journeys) in mock fixture mode
 *   bun tests/e2e/run.mjs --fresh                         # Boot an isolated fresh adi-app instance (real backend!)
 *   bun tests/e2e/run.mjs --fresh --suite onboarding      # Test Onboarding against a real isolated adi-app instance
 *   bun tests/e2e/run.mjs --headed --slowmo 250           # Visible Chrome window with click highlights
 *   bun tests/e2e/run.mjs --suite onboarding --headed     # Watch Onboarding in visible Chrome
 *   bun tests/e2e/run.mjs --suite onboarding,mobile       # Run multiple suites
 *   bun tests/e2e/run.mjs --strict                        # Fail exit code on high/critical UX violations
 *   bun tests/e2e/run.mjs --live                          # Read-only UX audit against live https://app.adi
 *   bun tests/e2e/run.mjs --url http://127.0.0.1:8000
 *   bun tests/e2e/run.mjs --report-dir ./ux-reports
 */

import { createPlatformFixture } from "./fixtures.mjs";
import { createUxSession } from "./harness.mjs";
import { startFreshAdiInstance } from "./instance.mjs";
import { printScorecard, writeReports } from "./reporter.mjs";
import { ALL_SUITES } from "./suites/index.mjs";

function parseArgs(argv) {
  const opts = {
    suites: [],
    live: process.env.E2E_LIVE === "1",
    fresh: process.env.E2E_FRESH === "1",
    bin: process.env.ADI_APP_BIN || "",
    keepDir: process.env.E2E_KEEP_DIR === "1",
    strict: process.env.E2E_STRICT === "1",
    headed: process.env.E2E_HEADED === "1",
    slowMo: Number(process.env.E2E_SLOWMO || 0) || 0,
    url: process.env.E2E_URL || "",
    reportDir: process.env.E2E_REPORT_DIR || "",
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--live") opts.live = true;
    else if (arg === "--fresh" || arg === "--instance") opts.fresh = true;
    else if (arg === "--keep-dir") opts.keepDir = true;
    else if (arg === "--bin" && argv[i + 1]) opts.bin = argv[++i];
    else if (arg === "--strict") opts.strict = true;
    else if (arg === "--headed" || arg === "--headful") opts.headed = true;
    else if (arg === "--slowmo" && argv[i + 1]) opts.slowMo = Number(argv[++i]) || 0;
    else if (arg === "--suite" && argv[i + 1]) {
      opts.suites.push(...argv[++i].split(",").map((s) => s.trim()).filter(Boolean));
    } else if (arg === "--url" && argv[i + 1]) opts.url = argv[++i];
    else if (arg === "--report-dir" && argv[i + 1]) opts.reportDir = argv[++i];
  }
  return opts;
}

const opts = parseArgs(process.argv.slice(2));
const selected = opts.suites.length
  ? ALL_SUITES.filter((s) => opts.suites.includes(s.id))
  : ALL_SUITES;

if (selected.length === 0) {
  console.error(
    `No matching suites for ${JSON.stringify(opts.suites)}. Available: ${ALL_SUITES.map((s) => s.id).join(", ")}`,
  );
  process.exit(2);
}

let freshInstance = null;
if (opts.fresh) {
  freshInstance = await startFreshAdiInstance({
    bin: opts.bin,
    keepDir: opts.keepDir,
  });
  console.log(
    `Started fresh isolated adi-app instance at ${freshInstance.origin} (store: ${freshInstance.storeDir})`,
  );
}

const useRealBackend = opts.live || Boolean(freshInstance);
const defaultFixture = createPlatformFixture({ persona: "configuredMachine", latencyMs: 25 });
let session = null;

try {
  session = await createUxSession({
    origin: freshInstance ? freshInstance.origin : opts.url,
    live: useRealBackend,
    freshInstance,
    headed: opts.headed,
    slowMo: opts.slowMo,
    fixtureHandler: useRealBackend ? null : defaultFixture.handler,
  });

  for (const suite of selected) {
    console.log(`\n▶ Suite: ${suite.title}`);
    if (!useRealBackend && suite.id !== "onboarding" && suite.id !== "empty-and-error") {
      const fresh = createPlatformFixture({ persona: "configuredMachine", latencyMs: 25 });
      session.setFixtureHandler(fresh.handler);
    }
    await suite.run(session, { strict: opts.strict });
  }

  const report = printScorecard(session.results, {
    mode: freshInstance ? "fresh-instance" : opts.live ? "live-readonly" : "fixture",
    origin: session.origin,
  });

  if (opts.reportDir) {
    await writeReports(opts.reportDir, report);
    console.log(`Wrote UX reports to ${opts.reportDir}`);
  }

  if (report.summary.failed > 0) {
    process.exitCode = 1;
  }
} finally {
  if (session) await session.close();
  if (freshInstance) await freshInstance.close();
}

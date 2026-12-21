import assert from "node:assert/strict";
import { test } from "node:test";

import {
  cacheHitPercent,
  computeAnalytics,
  formatDurationSecs,
  formatMoney,
  formatTokenCount,
  promptTokens,
  resolveTimeBounds,
  sortAnalyticsAgents,
  totalTokens,
  type AgentsState,
  type AllAgentRuns,
} from "./analytics";

const NOW = new Date(2026, 11, 11, 12, 0, 0).getTime();
const DAY_MS = 86_400_000;

test("formatMoney formats micro-USD cleanly", () => {
  assert.equal(formatMoney(0), "$0.00");
  assert.equal(formatMoney(500), "$0.0005");
  assert.equal(formatMoney(1_250_000), "$1.25");
  assert.equal(formatMoney(123_450_000), "$123.45");
});

test("formatDurationSecs formats seconds, minutes, hours, and days", () => {
  assert.equal(formatDurationSecs(42), "42s");
  assert.equal(formatDurationSecs(125), "2m 5s");
  assert.equal(formatDurationSecs(3665), "1h 1m");
  assert.equal(formatDurationSecs(90000), "1d 1h");
});

test("token helpers compute prompt, total, cache hit %, and compact formatting", () => {
  const sample = { input: 1000, cached: 8000, cache_write: 1000, output: 500 };
  assert.equal(promptTokens(sample), 10_000);
  assert.equal(totalTokens(sample), 10_500);
  assert.equal(cacheHitPercent(sample), 80);
  assert.equal(cacheHitPercent({ input: 0, cached: 0, cache_write: 0, output: 0 }), null);

  assert.equal(formatTokenCount(0), "0");
  assert.equal(formatTokenCount(850), "850");
  assert.equal(formatTokenCount(4_500), "4.5K");
  assert.equal(formatTokenCount(45_000), "45K");
  assert.equal(formatTokenCount(2_500_000), "2.50M");
  assert.equal(formatTokenCount(183_500_000), "183.5M");
});

test("resolveTimeBounds handles presets and custom ranges", () => {
  assert.deepEqual(resolveTimeBounds({ window: "all" }, NOW), { since: null, until: null });
  assert.deepEqual(resolveTimeBounds({ window: "24h" }, NOW), {
    since: NOW - DAY_MS,
    until: null,
  });
  assert.deepEqual(
    resolveTimeBounds({ window: "custom", since: NOW - 2 * DAY_MS, until: NOW - DAY_MS }, NOW),
    { since: NOW - 2 * DAY_MS, until: NOW - DAY_MS },
  );
});

test("computeAnalytics outer-joins defined agents and respects global time range", () => {
  const agentsState: AgentsState = {
    agents: [
      {
        name: "coder",
        backend: "harness:claude-sdk",
        executor: "harness",
        project: "p1",
        created_at: 1,
        updated_at: 1,
        running: true,
      },
      {
        name: "idle-bot",
        backend: "harness:adi",
        executor: "harness",
        project: null,
        created_at: 1,
        updated_at: 1,
      },
      {
        name: "pty-shell",
        backend: "pty:claude",
        executor: "pty",
        project: null,
        created_at: 1,
        updated_at: 1,
        running: true,
      },
    ],
    form: { backends: [], fields: [] },
  };

  const runsState: AllAgentRuns = {
    agents: [
      {
        name: "coder",
        runs: [
          {
            run_id: "r1",
            started_at: NOW - 10_000,
            last_activity: NOW - 2_000,
            message: "Fix tests",
            running: true,
          },
          {
            run_id: "r2",
            started_at: NOW - 2 * DAY_MS,
            last_activity: NOW - 2 * DAY_MS + 5_000,
            title: "Refactor API",
            running: false,
            outcome: {
              terminal_reason: "completed",
              is_error: false,
              cost_micro_usd: 500_000,
              num_turns: 4,
            },
          },
        ],
      },
      {
        name: "deleted-agent",
        runs: [
          {
            run_id: "r3",
            started_at: NOW - 1_000,
            running: false,
            outcome: {
              terminal_reason: "api_error",
              is_error: true,
              cost_micro_usd: 250_000,
              num_turns: 1,
            },
          },
        ],
      },
    ],
  };

  const week = computeAnalytics(
    agentsState,
    runsState,
    [{ id: "p1", name: "Core" }],
    { window: "7d" },
    NOW,
  );

  assert.equal(week.definedAgents, 3);
  assert.equal(week.busyAgents, 2); // coder + pty-shell
  assert.equal(week.neverRunAgents, 1); // idle-bot only (pty-shell is interactive)
  assert.equal(week.totalRuns, 3);
  assert.equal(week.runningRuns, 1);
  assert.equal(week.failedRuns, 1);
  assert.equal(week.totalCostMicroUsd, 750_000);
  assert.equal(week.busyNow.length, 2);
  assert.equal(week.outcomes.length, 2);

  // Narrowing to 24h excludes r2 (2 days old)
  const day = computeAnalytics(
    agentsState,
    runsState,
    [{ id: "p1", name: "Core" }],
    { window: "24h" },
    NOW,
  );
  assert.equal(day.totalRuns, 2);
  assert.equal(day.totalCostMicroUsd, 250_000);

  // Custom range covering only r2
  const custom = computeAnalytics(
    agentsState,
    runsState,
    [{ id: "p1", name: "Core" }],
    { window: "custom", since: NOW - 3 * DAY_MS, until: NOW - DAY_MS },
    NOW,
  );
  assert.equal(custom.totalRuns, 1);
  assert.equal(custom.totalCostMicroUsd, 500_000);

  const deletedRow = week.agents.find((a) => a.name === "deleted-agent");
  assert.equal(deletedRow?.state, "removed");
  assert.equal(deletedRow?.defined, false);

  const sortedByCost = sortAnalyticsAgents(week.agents, "cost", true);
  assert.equal(sortedByCost[0].name, "coder");
  assert.equal(sortedByCost[1].name, "deleted-agent");

  // Explicit hourly division over 7d yields ~169 hourly buckets instead of daily buckets
  const hourlyWeek = computeAnalytics(
    agentsState,
    runsState,
    [{ id: "p1", name: "Core" }],
    { window: "7d" },
    NOW,
    "hour",
  );
  assert.ok(hourlyWeek.activityBuckets.length >= 168);
  assert.equal(hourlyWeek.activityBucketsTruncated, false);
  assert.equal(
    hourlyWeek.activityBuckets.reduce((sum, b) => sum + b.runs, 0),
    3,
  );
});

test("buildActivityBuckets aligns daily buckets to local midnight and reports truncation", () => {
  const lateLocalMs = new Date(2026, 11, 11, 23, 30, 0).getTime();
  const runsState: AllAgentRuns = {
    agents: [
      {
        name: "coder",
        runs: [
          {
            run_id: "late-run",
            started_at: lateLocalMs,
            running: false,
            outcome: { is_error: false, cost_micro_usd: 100_000 },
          },
        ],
      },
    ],
  };

  const daily = computeAnalytics(
    undefined,
    runsState,
    undefined,
    { window: "7d" },
    lateLocalMs,
    "day",
  );
  assert.equal(daily.activityBucketsTruncated, false);
  for (const bucket of daily.activityBuckets) {
    const d = new Date(Number(bucket.key));
    assert.equal(d.getHours(), 0);
    assert.equal(d.getMinutes(), 0);
    assert.equal(d.getSeconds(), 0);
  }
  // Run at 23:30 local time lands in the last (Dec 11) local day bucket
  const lastBucket = daily.activityBuckets[daily.activityBuckets.length - 1];
  assert.equal(new Date(Number(lastBucket.key)).getDate(), 11);
  assert.equal(lastBucket.runs, 1);

  // 30d in hourly mode exceeds 14-day (336-bucket) cap -> truncated = true
  const hourlyMonth = computeAnalytics(
    undefined,
    runsState,
    undefined,
    { window: "30d" },
    lateLocalMs,
    "hour",
  );
  assert.equal(hourlyMonth.activityBuckets.length, 24 * 14);
  assert.equal(hourlyMonth.activityBucketsTruncated, true);

  // 120d custom range in daily mode exceeds 90-bucket cap -> truncated = true
  const longDaily = computeAnalytics(
    undefined,
    runsState,
    undefined,
    { window: "custom", since: lateLocalMs - 120 * DAY_MS, until: lateLocalMs },
    lateLocalMs,
    "day",
  );
  assert.equal(longDaily.activityBuckets.length, 90);
  assert.equal(longDaily.activityBucketsTruncated, true);
});

import assert from "node:assert/strict";
import { test } from "node:test";

import type { AgentsState, AllAgentRuns, SettingsProject } from "./analytics";
import type { TaskBodies, TaskRow } from "./tasks";
import {
  analyticsTabCodec,
  buildTimelineChartBuckets,
  computeWeekTimeline,
  defaultTimelinePeriod,
  extractMentionedTaskIds,
  formatDurationMs,
  formatLocalDateKey,
  parseLocalDateKey,
  resolveTimelineBounds,
  startOfIsoWeek,
  timelineActivityCodec,
  timelineDivisionCodec,
  timelinePresetCodec,
  timelineTasksStore,
  toUnixMs,
  type TimelineFilters,
} from "./week-timeline";

// Saturday, Dec 19, 2026 at 14:30 local time (week is Mon Dec 14 – Sun Dec 20, 2026)
const NOW = new Date(2026, 11, 19, 14, 30, 0).getTime();

function localSec(year: number, monthIndex: number, day: number, hour = 10, min = 0): number {
  return Math.floor(new Date(year, monthIndex, day, hour, min, 0).getTime() / 1000);
}

function localMs(year: number, monthIndex: number, day: number, hour = 10, min = 0): number {
  return new Date(year, monthIndex, day, hour, min, 0).getTime();
}

const DEFAULT_FILTERS: TimelineFilters = {
  project: "all",
  agent: "all",
  activity: "all",
  search: "",
  selectedDayKey: null,
};

test("toUnixMs normalizes seconds and milliseconds safely", () => {
  assert.equal(toUnixMs(0), 0);
  assert.equal(toUnixMs(null), 0);
  assert.equal(toUnixMs(1_700_000_000), 1_700_000_000_000);
  assert.equal(toUnixMs(1_700_000_000_123), 1_700_000_000_123);
});

test("startOfIsoWeek resolves Monday for weekdays and Sundays alike", () => {
  // Saturday Dec 19, 2026 -> Monday Dec 14, 2026
  assert.equal(formatLocalDateKey(startOfIsoWeek(NOW)), "2026-12-14");
  // Sunday Dec 20, 2026 -> Monday Dec 14, 2026
  const sunday = localMs(2026, 11, 20, 22, 0);
  assert.equal(formatLocalDateKey(startOfIsoWeek(sunday)), "2026-12-14");
  // Monday Dec 14, 2026 -> Monday Dec 14, 2026
  const monday = localMs(2026, 11, 14, 0, 5);
  assert.equal(formatLocalDateKey(startOfIsoWeek(monday)), "2026-12-14");
});

test("resolveTimelineBounds handles week, previous week, 2weeks, month, and custom", () => {
  const thisWeek = resolveTimelineBounds(defaultTimelinePeriod(NOW), NOW);
  assert.equal(thisWeek.dayCount, 7);
  assert.equal(thisWeek.isCurrent, true);
  assert.equal(thisWeek.canStepForward, false);
  assert.equal(thisWeek.sublabel, "This week");
  assert.equal(formatLocalDateKey(thisWeek.startMs), "2026-12-14");
  assert.equal(formatLocalDateKey(thisWeek.endMs), "2026-12-20");

  const lastWeek = resolveTimelineBounds({ ...defaultTimelinePeriod(NOW), offset: -1 }, NOW);
  assert.equal(lastWeek.sublabel, "Last week");
  assert.equal(lastWeek.canStepForward, true);
  assert.equal(formatLocalDateKey(lastWeek.startMs), "2026-12-07");
  assert.equal(formatLocalDateKey(lastWeek.endMs), "2026-12-13");

  const month = resolveTimelineBounds(
    { ...defaultTimelinePeriod(NOW), preset: "month", offset: 0 },
    NOW,
  );
  assert.equal(month.dayCount, 31);
  assert.equal(formatLocalDateKey(month.startMs), "2026-12-01");
  assert.equal(formatLocalDateKey(month.endMs), "2026-12-31");

  const custom = resolveTimelineBounds(
    { preset: "custom", offset: 0, customFrom: "2026-12-15", customTo: "2026-12-17" },
    NOW,
  );
  assert.equal(custom.dayCount, 3);
  assert.equal(formatLocalDateKey(custom.startMs), "2026-12-15");
  assert.equal(formatLocalDateKey(custom.endMs), "2026-12-17");

  assert.equal(parseLocalDateKey("2026-02-30"), null);
  assert.notEqual(parseLocalDateKey("2026-12-15"), null);
});

test("extractMentionedTaskIds matches exact known task IDs on word boundaries", () => {
  const known = new Set(["t1", "t12", "ADI-42"]);
  assert.deepEqual(
    extractMentionedTaskIds("Working on ADI-42 and (t12), ignoring t123 and foo_t1", known),
    ["ADI-42", "t12"],
  );
  assert.deepEqual(extractMentionedTaskIds("Completed t1: ship timeline", known), ["t1"]);
});

test("formatDurationMs formats durations cleanly", () => {
  assert.equal(formatDurationMs(0), "0s");
  assert.equal(formatDurationMs(45_000), "45s");
  assert.equal(formatDurationMs(125_000), "2m 5s");
  assert.equal(formatDurationMs(3_720_000), "1h 2m");
});

test("storage codecs fall back safely on invalid values", () => {
  assert.equal(analyticsTabCodec.parse('"timeline"'), "timeline");
  assert.equal(analyticsTabCodec.parse('"invalid"'), "overview");
  assert.equal(timelinePresetCodec.parse('"month"'), "month");
  assert.equal(timelinePresetCodec.parse('"bad"'), "week");
  assert.equal(timelineActivityCodec.parse('"completed"'), "completed");
  assert.equal(timelineActivityCodec.parse('"nope"'), "all");
  assert.equal(timelineDivisionCodec.parse('"hour"'), "hour");
  assert.equal(timelineDivisionCodec.parse('"4h"'), "4h");
  assert.equal(timelineDivisionCodec.parse('"week"'), "week");
  assert.equal(timelineDivisionCodec.parse('"invalid"'), "day");
});

test("computeWeekTimeline aggregates weekly tasks, sessions, comparisons, and filters", () => {
  const projects: SettingsProject[] = [
    { id: "p-core", name: "Core" },
    { id: "p-ui", name: "UI", parent: "p-core" },
    { id: "p-ops", name: "Ops" },
  ];

  const tasks: TaskRow[] = [
    // Created Mon Dec 14, completed Thu Dec 17 -> appears Created on Mon, Completed on Thu
    {
      id: "t1",
      title: "Build timeline engine",
      status: "done",
      effective: "done",
      project: "p-ui",
      assignee: "coder",
      children_total: 1,
      children_open: 0,
      created_at: localSec(2026, 11, 14, 9, 0),
      updated_at: localSec(2026, 11, 17, 16, 0),
    },
    // Subtask created & completed same day (Wed Dec 16) -> single Completed event with createdSameDay=true
    {
      id: "t2",
      title: "Write timeline tests",
      status: "done",
      effective: "done",
      project: "p-ui",
      parent: "t1",
      assignee: "coder",
      children_total: 0,
      children_open: 0,
      created_at: localSec(2026, 11, 16, 11, 0),
      updated_at: localSec(2026, 11, 16, 15, 0),
    },
    // Still open task created Fri Dec 18
    {
      id: "t3",
      title: "Deploy metrics collector",
      status: "open",
      effective: "ready",
      project: "p-ops",
      assignee: "ops-bot",
      children_total: 0,
      children_open: 0,
      created_at: localSec(2026, 11, 18, 10, 0),
      updated_at: localSec(2026, 11, 18, 10, 0),
    },
    // Completed last week (Dec 10) -> counted in comparison.prevTasksCompleted
    {
      id: "t4",
      title: "Previous week task",
      status: "done",
      effective: "done",
      project: "p-core",
      assignee: "coder",
      children_total: 0,
      children_open: 0,
      created_at: localSec(2026, 11, 8, 9, 0),
      updated_at: localSec(2026, 11, 10, 17, 0),
    },
  ];

  const agentsState: AgentsState = {
    agents: [
      {
        name: "coder",
        backend: "harness:claude-sdk",
        executor: "harness",
        project: "p-ui",
        created_at: 1,
        updated_at: 1,
      },
      {
        name: "ops-bot",
        backend: "harness:adi",
        executor: "harness",
        project: "p-ops",
        created_at: 1,
        updated_at: 1,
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
            run_id: "r-thu",
            started_at: localMs(2026, 11, 17, 14, 0),
            last_activity: localMs(2026, 11, 17, 14, 30),
            title: "Finish t1 timeline engine",
            running: false,
            outcome: {
              terminal_reason: "completed",
              is_error: false,
              num_turns: 8,
              active_ms: 120_000,
              cost_micro_usd: 400_000,
            },
          },
          {
            run_id: "r-prev",
            started_at: localMs(2026, 11, 10, 15, 0),
            last_activity: localMs(2026, 11, 10, 15, 10),
            title: "Work on t4",
            running: false,
            outcome: {
              terminal_reason: "completed",
              is_error: false,
              num_turns: 3,
              cost_micro_usd: 150_000,
            },
          },
        ],
      },
      {
        name: "ops-bot",
        runs: [
          {
            run_id: "r-fri",
            started_at: localMs(2026, 11, 18, 11, 0),
            last_activity: localMs(2026, 11, 18, 11, 5),
            message: "Deploy check for t3",
            running: true,
            outcome: {
              is_error: false,
              num_turns: 2,
              active_ms: 30_000,
              cost_micro_usd: 50_000,
            },
          },
        ],
      },
    ],
  };

  const summary = computeWeekTimeline({
    tasks,
    taskChatCounts: { t1: 2, t3: 1 },
    projects,
    agentsState,
    runsState,
    period: defaultTimelinePeriod(NOW),
    filters: DEFAULT_FILTERS,
    nowMs: NOW,
  });

  // Current week KPIs
  assert.equal(summary.days.length, 7);
  assert.equal(summary.tasksCompleted, 2); // t1 + t2
  assert.equal(summary.tasksCompletedRoot, 1); // t1
  assert.equal(summary.tasksCompletedSubtasks, 1); // t2
  assert.equal(summary.tasksCreated, 3); // t1, t2, t3
  assert.equal(summary.tasksOpenTotal, 1); // t3
  assert.equal(summary.sessionsTotal, 2); // r-thu, r-fri
  assert.equal(summary.sessionsRunning, 1); // r-fri
  assert.equal(summary.sessionsLinkedToTasks, 2);
  assert.equal(summary.activeAgentsCount, 2);
  assert.equal(summary.totalTurns, 10);
  assert.equal(summary.totalDurationMs, 150_000);
  assert.equal(summary.totalCostMicroUsd, 450_000);

  // Previous week comparison
  assert.equal(summary.comparison.prevTasksCompleted, 1); // t4
  assert.equal(summary.comparison.prevSessionsCount, 1); // r-prev
  assert.equal(summary.comparison.prevCostMicroUsd, 150_000);

  // Verify day placement & same-day deduplication (and tasksCreated parity with top KPI)
  const mon = summary.days.find((d) => d.dayKey === "2026-12-14")!;
  assert.equal(mon.tasks.length, 1);
  assert.equal(mon.tasks[0].task.row.id, "t1");
  assert.equal(mon.tasks[0].eventKind, "created");

  const wed = summary.days.find((d) => d.dayKey === "2026-12-16")!;
  assert.equal(wed.tasks.length, 1);
  assert.equal(wed.tasks[0].task.row.id, "t2");
  assert.equal(wed.tasks[0].eventKind, "completed");
  assert.equal(wed.tasks[0].createdSameDay, true);
  assert.equal(wed.tasksCreated, 1);
  assert.equal(
    summary.days.reduce((sum, d) => sum + d.tasksCreated, 0),
    summary.tasksCreated,
  );
  assert.equal(
    summary.byProject.reduce((sum, p) => sum + p.tasksCreated, 0),
    summary.tasksCreated,
  );

  const thu = summary.days.find((d) => d.dayKey === "2026-12-17")!;
  assert.equal(thu.tasksCompleted, 1);
  assert.equal(thu.tasks[0].task.row.id, "t1");
  assert.equal(thu.tasks[0].periodSessionCount, 1);
  assert.equal(thu.sessions.length, 1);
  assert.deepEqual(thu.sessions[0].linkedTaskIds, ["t1"]);

  // Future day (Sun Dec 20) is hidden from visibleDays when empty
  assert.equal(
    summary.visibleDays.some((d) => d.dayKey === "2026-12-20"),
    false,
  );

  // Project hierarchy filter: filtering by parent "p-core" includes child "p-ui" and excludes "p-ops"
  const coreOnly = computeWeekTimeline({
    tasks,
    taskChatCounts: { t1: 2, t3: 1 },
    projects,
    agentsState,
    runsState,
    period: defaultTimelinePeriod(NOW),
    filters: { ...DEFAULT_FILTERS, project: "p-core" },
    nowMs: NOW,
  });
  assert.equal(coreOnly.tasksCompleted, 2);
  assert.equal(coreOnly.sessionsTotal, 1);
  assert.equal(coreOnly.byProject.length, 1);
  assert.equal(coreOnly.byProject[0].projectId, "p-ui");

  // Day filter + activity filter recomputes day header counters from filtered items
  const thuCompletedOnly = computeWeekTimeline({
    tasks,
    taskChatCounts: { t1: 2 },
    projects,
    agentsState,
    runsState,
    period: defaultTimelinePeriod(NOW),
    filters: { ...DEFAULT_FILTERS, selectedDayKey: "2026-12-17", activity: "completed" },
    nowMs: NOW,
  });
  assert.equal(thuCompletedOnly.visibleDays.length, 1);
  assert.equal(thuCompletedOnly.visibleDays[0].tasks.length, 1);
  assert.equal(thuCompletedOnly.visibleDays[0].tasksCompleted, 1);
  assert.equal(thuCompletedOnly.visibleDays[0].sessions.length, 0);
  assert.equal(thuCompletedOnly.visibleDays[0].sessionsCount, 0);
  assert.equal(thuCompletedOnly.visibleDays[0].turns, 0);
  assert.equal(thuCompletedOnly.visibleDays[0].durationMs, 0);
  assert.equal(thuCompletedOnly.visibleDays[0].costMicroUsd, 0);

  // Hourly bucketing across whole week = 7 * 24 = 168 buckets, with exact hour placement
  const hourlyAll = buildTimelineChartBuckets(summary.days, "hour", NOW, null);
  assert.equal(hourlyAll.length, 168);
  const thu16 = hourlyAll.find((b) => b.key === "2026-12-17T16");
  assert.equal(thu16?.tasksCompleted, 1);
  assert.equal(thu16?.sessionsCount, 0);
  const thu14 = hourlyAll.find((b) => b.key === "2026-12-17T14");
  assert.equal(thu14?.sessionsCount, 1);
  assert.equal(thu14?.costMicroUsd, 400_000);
  // Same-day created+done task t2 records creation at 11:00 and completion at 15:00
  const wed11 = hourlyAll.find((b) => b.key === "2026-12-16T11");
  const wed15 = hourlyAll.find((b) => b.key === "2026-12-16T15");
  assert.equal(wed11?.tasksCreated, 1);
  assert.equal(wed15?.tasksCompleted, 1);

  // Hourly bucketing zoomed into one day = 24 buckets
  const hourlyThu = buildTimelineChartBuckets(summary.days, "hour", NOW, "2026-12-17");
  assert.equal(hourlyThu.length, 24);
  assert.equal(hourlyThu[16].tasksCompleted, 1);
  assert.equal(hourlyThu[14].sessionsCount, 1);

  // 4-hour bucketing across week = 7 * 6 = 42 buckets
  const fourHourAll = buildTimelineChartBuckets(summary.days, "4h", NOW, null);
  assert.equal(fourHourAll.length, 42);
  const thu16to20 = fourHourAll.find((b) => b.key === "2026-12-17T16-20");
  assert.equal(thu16to20?.tasksCompleted, 1);

  // Weekly rollup bucket
  const weekly = buildTimelineChartBuckets(summary.days, "week", NOW, null);
  assert.equal(weekly.length, 1);
  assert.equal(weekly[0].tasksCompleted, 2);
  assert.equal(weekly[0].tasksCreated, 3);
  assert.equal(weekly[0].sessionsCount, 2);

  // Selecting an exact hourly bucket filters visibleDays and recomputes day header counters
  const hourFiltered = computeWeekTimeline({
    tasks,
    taskChatCounts: { t1: 2, t3: 1 },
    projects,
    agentsState,
    runsState,
    period: defaultTimelinePeriod(NOW),
    filters: {
      ...DEFAULT_FILTERS,
      selectedBucket: {
        key: thu14!.key,
        startMs: thu14!.startMs,
        endMs: thu14!.endMs,
        label: thu14!.label,
      },
    },
    nowMs: NOW,
  });
  assert.equal(hourFiltered.visibleDays.length, 1);
  assert.equal(hourFiltered.visibleDays[0].tasks.length, 0);
  assert.equal(hourFiltered.visibleDays[0].tasksCompleted, 0);
  assert.equal(hourFiltered.visibleDays[0].sessions.length, 1);
  assert.equal(hourFiltered.visibleDays[0].sessionsCount, 1);
  assert.equal(hourFiltered.visibleDays[0].costMicroUsd, 400_000);
  assert.equal(hourFiltered.visibleDays[0].sessions[0].runId, "r-thu");
});

test("cross-period sessions are assigned cleanly to one period without double-counting", () => {
  // Week is Mon Dec 14 – Sun Dec 20; prev week is Mon Dec 7 – Sun Dec 13.
  // Session starts Sun Dec 13 at 23:50 and finishes Mon Dec 14 at 00:10.
  const runsState: AllAgentRuns = {
    agents: [
      {
        name: "night-owl",
        runs: [
          {
            run_id: "r-cross",
            started_at: localMs(2026, 11, 13, 23, 50),
            last_activity: localMs(2026, 11, 14, 0, 10),
            title: "Overnight migration",
            running: false,
            outcome: {
              is_error: false,
              num_turns: 5,
              cost_micro_usd: 300_000,
            },
          },
        ],
      },
    ],
  };

  const summary = computeWeekTimeline({
    tasks: [],
    taskChatCounts: {},
    projects: [],
    agentsState: undefined,
    runsState,
    period: defaultTimelinePeriod(NOW),
    filters: DEFAULT_FILTERS,
    nowMs: NOW,
  });

  // Counted in previous week (where it started), NOT double-counted in current week
  assert.equal(summary.sessionsTotal, 0);
  assert.equal(summary.totalCostMicroUsd, 0);
  assert.equal(summary.comparison.prevSessionsCount, 1);
  assert.equal(summary.comparison.prevCostMicroUsd, 300_000);
});

test("custom range over 90 days sets clamped flag and archived/active tasks appear in byProject", () => {
  const clampedBounds = resolveTimelineBounds(
    { preset: "custom", offset: 0, customFrom: "2026-01-01", customTo: "2026-06-30" },
    NOW,
  );
  assert.equal(clampedBounds.clamped, true);
  assert.equal(clampedBounds.dayCount, 90);

  const unclampedBounds = resolveTimelineBounds(
    { preset: "custom", offset: 0, customFrom: "2026-12-01", customTo: "2026-12-15" },
    NOW,
  );
  assert.equal(unclampedBounds.clamped, false);
  assert.equal(unclampedBounds.dayCount, 15);

  const tasks: TaskRow[] = [
    {
      id: "t-arch",
      title: "Old spike",
      status: "archived",
      effective: "archived",
      project: "p-lab",
      children_total: 0,
      children_open: 0,
      created_at: localSec(2026, 11, 16, 9, 0),
      updated_at: localSec(2026, 11, 16, 10, 0),
    },
  ];
  const summary = computeWeekTimeline({
    tasks,
    taskChatCounts: {},
    projects: [{ id: "p-lab", name: "Lab" }],
    agentsState: undefined,
    runsState: undefined,
    period: defaultTimelinePeriod(NOW),
    filters: DEFAULT_FILTERS,
    nowMs: NOW,
  });
  assert.equal(summary.tasksCreated, 1);
  assert.equal(summary.byProject.length, 1);
  assert.equal(summary.byProject[0].tasksArchived, 1);
  assert.equal(summary.byProject[0].tasksCreated, 1);
});

test("hourly buckets never invert endMs < startMs across DST transitions", () => {
  // Check across March and November (covers US & EU DST spring-forward/fall-back dates)
  for (const [monthIndex, day] of [
    [2, 8], // 2026-03-08 (US spring forward)
    [2, 29], // 2026-03-29 (EU spring forward)
    [9, 25], // 2026-10-25 (EU fall back)
    [10, 1], // 2026-11-01 (US fall back)
  ] as const) {
    const dateMs = localMs(2026, monthIndex, day, 12, 0);
    const key = formatLocalDateKey(dateMs);
    const summary = computeWeekTimeline({
      tasks: [],
      taskChatCounts: {},
      projects: [],
      agentsState: undefined,
      runsState: undefined,
      period: { preset: "custom", offset: 0, customFrom: key, customTo: key },
      filters: DEFAULT_FILTERS,
      nowMs: dateMs,
    });
    const hourly = buildTimelineChartBuckets(summary.days, "hour", dateMs, key);
    assert.equal(hourly.length, 24);
    for (const bucket of hourly) {
      assert.ok(
        bucket.endMs >= bucket.startMs,
        `inverted bucket ${bucket.key}: ${bucket.startMs} > ${bucket.endMs}`,
      );
    }
  }
});

test("the timeline's search looks through the details its tasks were listed without", () => {
  const task: TaskRow = {
    id: "t-relay",
    title: "Rotate the relay key",
    status: "open",
    effective: "ready",
    children_total: 0,
    children_open: 0,
    created_at: localSec(2026, 11, 16, 9, 0),
    updated_at: localSec(2026, 11, 16, 10, 0),
  };
  const found = (taskBodies?: TaskBodies) =>
    computeWeekTimeline({
      tasks: [task],
      taskBodies,
      taskChatCounts: {},
      projects: [],
      agentsState: undefined,
      runsState: undefined,
      period: defaultTimelinePeriod(NOW),
      filters: { ...DEFAULT_FILTERS, search: "lighthouse" },
      nowMs: NOW,
    }).tasksCreated;
  assert.equal(found(), 0);
  assert.equal(found({ "t-relay": "Ask at the Lighthouse" }), 1);
});

test("stored tasks keep details that were not loaded apart from none", (context) => {
  const listed = {
    id: "T-1",
    title: "Rotate the relay key",
    status: "open",
    effective: "ready",
    project: null,
    cwd: null,
    parent: null,
    tag: null,
    assignee: null,
    children_total: 0,
    children_open: 0,
    created_at: 1_700_000_000,
    updated_at: 1_700_000_000,
    output_schema: null,
    give_up_reason: null,
    workflow_run: null,
  };
  const rows: TaskRow[] = [
    listed,
    { ...listed, id: "T-2", details: null, input: null, result: null },
    { ...listed, id: "T-3", details: "The blue ones", input: null, result: { counted: 417 } },
  ];
  const stored = JSON.stringify({ savedAt: NOW, payload: rows });
  const localStorage = {
    getItem: (key: string) => (key.endsWith(":stored") ? stored : null),
    setItem() {},
  };
  (globalThis as { window?: unknown }).window = { localStorage };
  context.after(() => {
    delete (globalThis as { window?: unknown }).window;
  });

  const read = timelineTasksStore.read("stored")!.data;
  assert.deepEqual(read, rows);
  // A list that says the same must not draw the timeline again.
  assert.equal(timelineTasksStore.replace("stored", structuredClone(rows)), read);
});

import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  computeBarGeometry,
  computeDependencyEdges,
  computeTimeTicks,
  flattenTraceRows,
  formatTraceCost,
  formatTraceDuration,
  formatTraceOffset,
  type RunTrace,
} from "./run-trace";

const SAMPLE_TRACE: RunTrace = {
  focus_agent: "worker",
  focus_run_id: "r2",
  root_agent: "orchestrator",
  root_run_id: "r1",
  start_ms: 1_700_000_000_000,
  end_ms: 1_700_000_030_000,
  now_ms: 1_700_000_030_000,
  live: false,
  truncated: false,
  summary: {
    total_nodes: 2,
    total_turns: 3,
    total_tools: 2,
    total_awaits: 1,
    total_asks: 0,
    error_count: 1,
    warning_count: 0,
    wall_ms: 30_000,
    active_ms: 19_000,
    wait_ms: 21_000,
    idle_ms: 0,
    cost_micro_usd: 12_500,
    input_tokens: 4_000,
    output_tokens: 1_000,
  },
  nodes: [
    {
      id: "orchestrator/r1",
      agent: "orchestrator",
      run_id: "r1",
      title: "Ship feature",
      backend: "harness:adi",
      launched_by: "human",
      parent_id: null,
      depth: 0,
      is_focus: false,
      start_ms: 1_700_000_000_000,
      end_ms: 1_700_000_030_000,
      duration_ms: 30_000,
      active_ms: 9_000,
      wait_ms: 21_000,
      idle_ms: 0,
      status: "completed",
      running: false,
      turn_count: 2,
      tool_count: 1,
      error_count: 0,
      child_count: 1,
      spans: [
        {
          id: "orchestrator/r1:turn:0",
          kind: "turn",
          label: "Turn 1 · Launch",
          status: "completed",
          start_ms: 1_700_000_000_000,
          end_ms: 1_700_000_004_000,
          duration_ms: 4_000,
          tools: [
            {
              id: "orchestrator/r1:turn:0:tool:0",
              index: 0,
              name: "Bash",
              input: "adi-mono agents run worker",
              status: "ok",
              start_ms: 1_700_000_000_000,
              end_ms: 1_700_000_004_000,
              estimated: true,
            },
          ],
          events: [],
        },
        {
          id: "orchestrator/r1:await:aw1",
          kind: "await",
          label: "Wait for worker",
          status: "completed",
          start_ms: 1_700_000_004_000,
          end_ms: 1_700_000_025_000,
          duration_ms: 21_000,
          target_node_id: "worker/r2",
          tools: [],
          events: [],
        },
        {
          id: "orchestrator/r1:turn:1",
          kind: "turn",
          label: "Turn 2 · Woken by await",
          status: "completed",
          start_ms: 1_700_000_025_000,
          end_ms: 1_700_000_030_000,
          duration_ms: 5_000,
          tools: [],
          events: [],
        },
      ],
    },
    {
      id: "worker/r2",
      agent: "worker",
      run_id: "r2",
      title: "Run tests",
      backend: "harness:adi",
      launched_by: "agent:orchestrator",
      parent_id: "orchestrator/r1",
      depth: 1,
      is_focus: true,
      start_ms: 1_700_000_002_000,
      end_ms: 1_700_000_024_000,
      duration_ms: 22_000,
      active_ms: 10_000,
      wait_ms: 0,
      idle_ms: 0,
      status: "error",
      running: false,
      turn_count: 1,
      tool_count: 1,
      error_count: 1,
      child_count: 0,
      spans: [
        {
          id: "worker/r2:turn:0",
          kind: "turn",
          label: "Turn 1 · Launch",
          status: "error",
          start_ms: 1_700_000_002_000,
          end_ms: 1_700_000_024_000,
          duration_ms: 22_000,
          error: "tests failed",
          tools: [
            {
              id: "worker/r2:turn:0:tool:0",
              index: 0,
              name: "Bash",
              input: "cargo test",
              status: "error",
              output_preview: "exit code 101",
              start_ms: 1_700_000_002_000,
              end_ms: 1_700_000_024_000,
              estimated: true,
            },
          ],
          events: [],
        },
      ],
    },
  ],
  links: [
    {
      kind: "spawn",
      from_node_id: "orchestrator/r1",
      from_span_id: "orchestrator/r1:turn:0",
      to_node_id: "worker/r2",
      to_span_id: null,
      at_ms: 1_700_000_002_000,
      label: "orchestrator spawned worker",
    },
    {
      kind: "wake",
      from_node_id: "worker/r2",
      from_span_id: null,
      to_node_id: "orchestrator/r1",
      to_span_id: "orchestrator/r1:turn:1",
      at_ms: 1_700_000_025_000,
      label: "worker woke orchestrator",
    },
  ],
  problems: [
    {
      id: "prob:worker/r2:turn:0:tool:0",
      severity: "error",
      kind: "tool_error",
      node_id: "worker/r2",
      span_id: "worker/r2:turn:0",
      agent: "worker",
      run_id: "r2",
      at_ms: 1_700_000_024_000,
      title: "Tool failed: Bash",
      detail: "exit code 101",
    },
  ],
};

describe("run-trace helpers", () => {
  test("formats durations, offsets, and costs cleanly", () => {
    assert.equal(formatTraceDuration(0), "0ms");
    assert.equal(formatTraceDuration(420), "420ms");
    assert.equal(formatTraceDuration(4_250), "4.25s");
    assert.equal(formatTraceDuration(34_600), "34.6s");
    assert.equal(formatTraceDuration(125_000), "2m 5s");
    assert.equal(formatTraceDuration(3_720_000), "1h 2m");
    assert.equal(formatTraceOffset(0), "0s");
    assert.equal(formatTraceOffset(5_000), "+5.00s");
    assert.equal(formatTraceCost(500), "<$0.001");
    assert.equal(formatTraceCost(12_500), "$0.013");
    assert.equal(formatTraceCost(2_500_000), "$2.50");
  });

  test("computes evenly spaced ticks and bar geometry", () => {
    const ticks = computeTimeTicks(1_700_000_000_000, 30_000, 600, "relative");
    assert.ok(ticks.length >= 4);
    assert.equal(ticks[0].offsetMs, 0);
    assert.equal(ticks[0].label, "0s");

    const bar = computeBarGeometry(
      1_700_000_015_000,
      1_700_000_030_000,
      1_700_000_000_000,
      30_000,
      600,
    );
    assert.equal(bar.leftPx, 300);
    assert.equal(bar.widthPx, 300);
  });

  test("flattens expanded nodes, turns, tools, and respects problemsOnly filter", () => {
    const allRows = flattenTraceRows(SAMPLE_TRACE, {
      expandedNodes: new Set(["orchestrator/r1", "worker/r2"]),
      expandedTurns: new Set(["worker/r2:turn:0"]),
      showTurns: true,
      showWaits: true,
      showIdle: true,
      problemsOnly: false,
      searchQuery: "",
    });
    assert.deepEqual(
      allRows.map((r) => `${r.rowType}:${r.id}`),
      [
        "node:orchestrator/r1",
        "span:orchestrator/r1:turn:0",
        "span:orchestrator/r1:await:aw1",
        "span:orchestrator/r1:turn:1",
        "node:worker/r2",
        "span:worker/r2:turn:0",
        "tool:worker/r2:turn:0:tool:0",
      ],
    );

    // Problems-only keeps ancestor orchestrator/r1 so hierarchy is preserved, plus failing worker
    const probRows = flattenTraceRows(SAMPLE_TRACE, {
      expandedNodes: new Set(),
      expandedTurns: new Set(),
      showTurns: true,
      showWaits: true,
      showIdle: true,
      problemsOnly: true,
      searchQuery: "",
    });
    assert.deepEqual(
      probRows.map((r) => `${r.rowType}:${r.id}`),
      [
        "node:orchestrator/r1",
        "node:worker/r2",
        "span:worker/r2:turn:0",
        "tool:worker/r2:turn:0:tool:0",
      ],
    );

    const edges = computeDependencyEdges(SAMPLE_TRACE, allRows, 36, 600);
    assert.equal(edges.length, 2);
    assert.equal(edges[0].kind, "spawn");
    assert.equal(edges[1].kind, "wake");
  });
});

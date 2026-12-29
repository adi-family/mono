/// <reference types="node" />
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  buildGanttRows,
  buildTaskIndex,
  collectDependencyChain,
  computeBarDragResult,
  computeGanttEdgePath,
  computeGanttLayout,
  DAY_SECONDS,
  defaultTaskFilters,
  startOfLocalDaySec,
  type TaskRow,
} from "../tasks";

function makeTask(overrides: Partial<TaskRow> & Pick<TaskRow, "id" | "title">): TaskRow {
  return {
    status: "open",
    effective: "ready",
    children_total: 0,
    children_open: 0,
    blocked_by: [],
    blocks: [],
    blocked_by_open: 0,
    start_at: null,
    due_at: null,
    created_at: 1_767_000_000,
    updated_at: 1_767_000_000,
    ...overrides,
  };
}

const ALL_STATUS_FILTERS = { ...defaultTaskFilters, statuses: [] };

test("buildGanttRows flattens hierarchy, respects collapse state, and avoids duplicates", () => {
  const tasks: TaskRow[] = [
    makeTask({ id: "P-1", title: "Epic", effective: "blocked", created_at: 100 }),
    makeTask({ id: "C-1", title: "Child 1", parent: "P-1", created_at: 200 }),
    makeTask({ id: "G-1", title: "Grandchild", parent: "C-1", created_at: 300 }),
    makeTask({
      id: "C-2",
      title: "Child 2",
      parent: "P-1",
      status: "done",
      effective: "done",
      created_at: 400,
    }),
    makeTask({ id: "R-2", title: "Standalone", created_at: 500 }),
  ];
  const index = buildTaskIndex(tasks);
  const roots = [index.enrichedById.get("P-1")!, index.enrichedById.get("R-2")!];

  // Expanded by default
  const expanded = buildGanttRows(roots, index, new Set(), ALL_STATUS_FILTERS);
  assert.deepEqual(
    expanded.map((r) => [r.task.row.id, r.depth, r.hasChildren, r.expanded]),
    [
      ["P-1", 0, true, true],
      ["C-1", 1, true, true],
      ["G-1", 2, false, false],
      ["C-2", 1, false, false],
      ["R-2", 0, false, false],
    ],
  );

  // Collapsing P-1 hides all its descendants
  const collapsed = buildGanttRows(roots, index, new Set(["P-1"]), ALL_STATUS_FILTERS);
  assert.deepEqual(
    collapsed.map((r) => [r.task.row.id, r.depth, r.expanded]),
    [
      ["P-1", 0, false],
      ["R-2", 0, false],
    ],
  );

  // Status filter applies to children as well
  const openOnly = buildGanttRows(roots, index, new Set(), {
    ...defaultTaskFilters,
    statuses: ["open", "blocked"],
  });
  assert.deepEqual(
    openOnly.map((r) => r.task.row.id),
    ["P-1", "C-1", "G-1", "R-2"],
  );
});

test("computeGanttLayout places planned, partial-date, auto-chained, and summary bars accurately", () => {
  const nowSec = 1_767_000_000;
  const day0 = startOfLocalDaySec(nowSec);
  const day2 = day0 + 2 * DAY_SECONDS;
  const day5 = day0 + 5 * DAY_SECONDS;
  const day7 = day0 + 7 * DAY_SECONDS;

  const tasks: TaskRow[] = [
    makeTask({
      id: "EPIC",
      title: "Unplanned parent",
      effective: "blocked",
      created_at: day0,
    }),
    makeTask({
      id: "A",
      title: "Planned foundation",
      parent: "EPIC",
      start_at: day0,
      due_at: day2,
      created_at: day0,
    }),
    makeTask({
      id: "B",
      title: "Auto-chained dependent",
      parent: "EPIC",
      effective: "blocked",
      blocked_by: ["A"],
      created_at: day0,
    }),
    makeTask({
      id: "C",
      title: "Second hop dependent",
      parent: "EPIC",
      effective: "blocked",
      blocked_by: ["B"],
      created_at: day0,
    }),
    makeTask({
      id: "START-ONLY",
      title: "Start date only",
      start_at: day5,
      due_at: null,
      created_at: day0,
    }),
    makeTask({
      id: "DUE-ONLY",
      title: "Due date only",
      start_at: null,
      due_at: day7,
      created_at: day0,
    }),
    makeTask({
      id: "DONE-BLOCKER",
      title: "Resolved prereq",
      status: "done",
      effective: "done",
      start_at: day0 - 3 * DAY_SECONDS,
      due_at: day0 - DAY_SECONDS,
      created_at: day0 - 3 * DAY_SECONDS,
    }),
    makeTask({
      id: "AFTER-DONE",
      title: "Depends on done",
      blocked_by: ["DONE-BLOCKER"],
      start_at: day0,
      due_at: day2,
      created_at: day0,
    }),
  ];

  const index = buildTaskIndex(tasks);
  const roots = (index.childrenByParent.get(null) ?? []).map((t) => index.enrichedById.get(t.id)!);
  const rows = buildGanttRows(roots, index, new Set(), ALL_STATUS_FILTERS, { nowSec });
  const layout = computeGanttLayout(rows, index, "week", { nowSec });

  const barA = layout.barsByKey.get("A")!;
  const barB = layout.barsByKey.get("B")!;
  const barC = layout.barsByKey.get("C")!;
  const barEpic = layout.barsByKey.get("EPIC")!;
  const barStartOnly = layout.barsByKey.get("START-ONLY")!;
  const barDueOnly = layout.barsByKey.get("DUE-ONLY")!;

  // Explicit planned bar
  assert.equal(barA.isPlanned, true);
  assert.equal(barA.scheduleKind, "planned");
  assert.equal(barA.startSec, day0);
  assert.equal(barA.endSec, day2);

  // Auto-placed chain respects topological blocked_by order: A -> B -> C
  assert.equal(barB.isPlanned, false);
  assert.equal(barB.scheduleKind, "auto");
  assert.equal(barB.startSec, barA.endSec);
  assert.ok(barB.endSec > barB.startSec);
  assert.equal(barC.startSec, barB.endSec);
  assert.ok(barC.x >= barB.x + barB.width - 0.01);

  // Unplanned parent rolls up its children's full span [A.start, C.end]
  assert.equal(barEpic.isSummary, true);
  assert.equal(barEpic.scheduleKind, "summary");
  assert.equal(barEpic.startSec, barA.startSec);
  assert.equal(barEpic.endSec, barC.endSec);

  // Partial dates
  assert.equal(barStartOnly.isPlanned, true);
  assert.equal(barStartOnly.scheduleKind, "start-only");
  assert.equal(barStartOnly.startSec, day5);
  assert.equal(barStartOnly.endSec, day5 + DAY_SECONDS);

  assert.equal(barDueOnly.isPlanned, true);
  assert.equal(barDueOnly.scheduleKind, "due-only");
  assert.equal(barDueOnly.startSec, day7 - DAY_SECONDS);
  assert.equal(barDueOnly.endSec, day7);

  // Edges distinguish active open blockers from resolved done blockers
  const edgeAB = layout.edges.find((e) => e.blockerId === "A" && e.dependentId === "B");
  const edgeBC = layout.edges.find((e) => e.blockerId === "B" && e.dependentId === "C");
  const edgeDone = layout.edges.find(
    (e) => e.blockerId === "DONE-BLOCKER" && e.dependentId === "AFTER-DONE",
  );
  assert.ok(edgeAB);
  assert.equal(edgeAB.resolved, false);
  assert.ok(edgeBC);
  assert.equal(edgeBC.resolved, false);
  assert.ok(edgeDone);
  assert.equal(edgeDone.resolved, true);

  // Transitive dependency chain highlighting
  const chainB = collectDependencyChain("B", layout.edges);
  assert.deepEqual([...chainB.upstreamKeys], ["A"]);
  assert.deepEqual([...chainB.downstreamKeys], ["C"]);
  assert.equal(chainB.edgeIds.has(edgeAB.id), true);
  assert.equal(chainB.edgeIds.has(edgeBC.id), true);
  assert.equal(chainB.edgeIds.has(edgeDone.id), false);
});

test("computeGanttLayout isolates multi-machine dependencies and guards cycles", () => {
  const nowSec = 1_767_000_000;
  const tasks: TaskRow[] = [
    makeTask({ id: "T-1", title: "Local T-1", blocked_by: ["T-2"] }),
    makeTask({ id: "T-2", title: "Local T-2", blocked_by: ["T-1"] }),
    makeTask({ id: "T-1", title: "Studio T-1", source: "studio" }),
    makeTask({ id: "T-2", title: "Studio T-2", source: "studio", blocked_by: ["T-1"] }),
  ];
  const index = buildTaskIndex(tasks);
  const roots = Array.from(index.enrichedById.values());
  const rows = buildGanttRows(roots, index, new Set(), ALL_STATUS_FILTERS, { nowSec });
  const layout = computeGanttLayout(rows, index, "day", { nowSec });

  // No infinite recursion on local cycle, and studio edge stays on studio
  assert.equal(layout.bars.length, 4);
  const studioEdges = layout.edges.filter((e) => e.source === "studio");
  assert.equal(studioEdges.length, 1);
  assert.equal(studioEdges[0]?.blockerKey, "studio\0T-1");
  assert.equal(studioEdges[0]?.dependentKey, "studio\0T-2");
});

test("computeBarDragResult snaps moves and resizes while enforcing start_at <= due_at", () => {
  const timelineStartSec = 1_766_966_400; // aligned anchor
  const origStart = timelineStartSec + 5 * DAY_SECONDS;
  const origEnd = timelineStartSec + 8 * DAY_SECONDS;

  // Move on week zoom (24px/day, 1-day snap): +48px = +2 days
  const moved = computeBarDragResult({
    row: { id: "T-1", start_at: origStart, due_at: origEnd },
    mode: "move",
    original: { startSec: origStart, endSec: origEnd },
    deltaPx: 48,
    zoom: "week",
    timelineStartSec,
  });
  assert.equal(moved.changed, true);
  assert.deepEqual(moved.payload, {
    id: "T-1",
    start_at: origStart + 2 * DAY_SECONDS,
    due_at: origEnd + 2 * DAY_SECONDS,
  });

  // Zero movement does not trigger a write
  const noMove = computeBarDragResult({
    row: { id: "T-1", start_at: null, due_at: null },
    mode: "move",
    original: { startSec: origStart, endSec: origEnd },
    deltaPx: 0,
    zoom: "week",
    timelineStartSec,
  });
  assert.equal(noMove.changed, false);

  // Day zoom (48px/day, 12h snap): resize end by +24px = +12h
  const resizedDay = computeBarDragResult({
    row: { id: "T-1", start_at: origStart, due_at: origEnd },
    mode: "resize-end",
    original: { startSec: origStart, endSec: origEnd },
    deltaPx: 24,
    zoom: "day",
    timelineStartSec,
  });
  assert.equal(resizedDay.changed, true);
  assert.equal(resizedDay.payload.start_at, origStart);
  assert.equal(resizedDay.payload.due_at, origEnd + DAY_SECONDS / 2);

  // Over-dragging start past end clamps to keep start_at <= due_at
  const clampedStart = computeBarDragResult({
    row: { id: "T-1", start_at: origStart, due_at: origEnd },
    mode: "resize-start",
    original: { startSec: origStart, endSec: origEnd },
    deltaPx: 500,
    zoom: "week",
    timelineStartSec,
  });
  assert.equal(clampedStart.changed, true);
  assert.ok(clampedStart.payload.start_at! <= clampedStart.payload.due_at!);
  assert.equal(clampedStart.payload.start_at, origEnd - DAY_SECONDS);
});

test("computeGanttEdgePath routes both forward and wrap-around connectors cleanly", () => {
  const forward = computeGanttEdgePath({ startX: 100, startY: 20, endX: 200, endY: 60 });
  assert.match(forward.d, /^M 100 20 /);
  assert.match(forward.d, /L 200 60$/);
  assert.ok(forward.arrowPoints.startsWith("200,60 "));

  const wrapAround = computeGanttEdgePath({ startX: 220, startY: 20, endX: 120, endY: 60 });
  assert.match(wrapAround.d, /^M 220 20 /);
  assert.match(wrapAround.d, /L 120 60$/);
  assert.equal(wrapAround.midY, 40);
});

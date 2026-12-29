import { isHiddenByDefaultAge, taskLastActivitySec } from "./filters";
import { parseAssignees, taskKey } from "./tree";
import {
  UNASSIGNED_VALUE,
  type EnrichedTask,
  type TaskFilterState,
  type TaskIndex,
  type TaskRow,
  type UpdateTaskInput,
} from "./types";

export type GanttZoom = "day" | "week" | "month";
export type GanttScheduleKind = "planned" | "start-only" | "due-only" | "summary" | "auto";
export type GanttDragMode = "move" | "resize-start" | "resize-end";

export const GANTT_ZOOM_STORAGE_KEY = "adi:tasks:gantt-zoom";
export const GANTT_ROW_HEIGHT = 40;
export const DAY_SECONDS = 86_400;
const HALF_DAY_SECONDS = 43_200;
const DEFAULT_AUTO_DURATION_SECONDS = 2 * DAY_SECONDS;
const MAX_AUTO_SPAN_DAYS = 5;

export interface GanttZoomConfig {
  zoom: GanttZoom;
  label: string;
  pxPerDay: number;
  snapSeconds: number;
  padDays: number;
  minDays: number;
}

export const GANTT_ZOOM_CONFIGS: Record<GanttZoom, GanttZoomConfig> = {
  day: {
    zoom: "day",
    label: "Day",
    pxPerDay: 48,
    snapSeconds: HALF_DAY_SECONDS,
    padDays: 6,
    minDays: 28,
  },
  week: {
    zoom: "week",
    label: "Week",
    pxPerDay: 24,
    snapSeconds: DAY_SECONDS,
    padDays: 12,
    minDays: 56,
  },
  month: {
    zoom: "month",
    label: "Month",
    pxPerDay: 10,
    snapSeconds: DAY_SECONDS,
    padDays: 24,
    minDays: 120,
  },
};

export function loadGanttZoom(): GanttZoom {
  try {
    if (typeof window !== "undefined" && window.localStorage) {
      const stored = window.localStorage.getItem(GANTT_ZOOM_STORAGE_KEY);
      if (stored === "day" || stored === "week" || stored === "month") return stored;
    }
  } catch {
    // Ignore storage access errors.
  }
  return "week";
}

export function saveGanttZoom(zoom: GanttZoom): void {
  try {
    if (typeof window !== "undefined" && window.localStorage) {
      window.localStorage.setItem(GANTT_ZOOM_STORAGE_KEY, zoom);
    }
  } catch {
    // Ignore storage access errors.
  }
}

export interface GanttTreeRow {
  key: string;
  task: EnrichedTask;
  depth: number;
  hasChildren: boolean;
  expanded: boolean;
  parentKey: string | null;
}

export interface GanttBarLayout {
  key: string;
  rowIndex: number;
  task: EnrichedTask;
  startSec: number;
  endSec: number;
  x: number;
  width: number;
  isPlanned: boolean;
  isSummary: boolean;
  scheduleKind: GanttScheduleKind;
  /** Rollup range of descendants when the task has subtasks. */
  rollup: { startSec: number; endSec: number; x: number; width: number } | null;
}

export interface GanttEdge {
  id: string;
  blockerKey: string;
  dependentKey: string;
  blockerId: string;
  dependentId: string;
  source?: string;
  blockerRowIndex: number;
  dependentRowIndex: number;
  startX: number;
  startY: number;
  endX: number;
  endY: number;
  resolved: boolean;
}

export interface GanttHeaderTick {
  key: string;
  label: string;
  subLabel?: string;
  x: number;
  width: number;
  isToday?: boolean;
  isWeekend?: boolean;
}

export interface GanttBand {
  key: string;
  x: number;
  width: number;
}

export interface GanttLayout {
  zoom: GanttZoom;
  pxPerDay: number;
  timelineStartSec: number;
  timelineEndSec: number;
  timelineWidthPx: number;
  todaySec: number;
  todayX: number;
  bars: GanttBarLayout[];
  barsByKey: Map<string, GanttBarLayout>;
  edges: GanttEdge[];
  primaryTicks: GanttHeaderTick[];
  secondaryTicks: GanttHeaderTick[];
  weekendBands: GanttBand[];
  contentMinX: number;
  contentMaxX: number;
}

export interface GanttIntervalOverride {
  startSec: number;
  endSec: number;
}

/** Local start-of-day (00:00:00 local time) in Unix seconds. */
export function startOfLocalDaySec(unixSec: number): number {
  const date = new Date(unixSec * 1000);
  return Math.floor(
    new Date(date.getFullYear(), date.getMonth(), date.getDate(), 0, 0, 0, 0).getTime() / 1000,
  );
}

function addLocalDaysSec(dayStartSec: number, deltaDays: number): number {
  const date = new Date(dayStartSec * 1000);
  return Math.floor(
    new Date(
      date.getFullYear(),
      date.getMonth(),
      date.getDate() + deltaDays,
      0,
      0,
      0,
      0,
    ).getTime() / 1000,
  );
}

function childMatchesFilters(
  item: EnrichedTask,
  filters: TaskFilterState,
  nowSec: number,
): boolean {
  const { row } = item;
  if (!filters.showOlderClosed && isHiddenByDefaultAge(row, nowSec, item.uiStatus)) {
    return false;
  }
  if (filters.statuses.length > 0 && !filters.statuses.includes(item.uiStatus)) {
    return false;
  }
  if (filters.assignee !== "all") {
    const assignees = parseAssignees(row.assignee);
    if (filters.assignee === UNASSIGNED_VALUE) {
      if (assignees.length > 0) return false;
    } else if (!assignees.includes(filters.assignee)) {
      return false;
    }
  }
  if (filters.updated !== "all") {
    const windowSecs: Record<Exclude<TaskFilterState["updated"], "all">, number> = {
      "1h": 3600,
      "24h": 86400,
      "7d": 7 * 86400,
      "30d": 30 * 86400,
    };
    const updated = taskLastActivitySec(row);
    if (updated <= 0 || nowSec - updated > windowSecs[filters.updated]) return false;
  }
  if (filters.hasSubtasks === "yes" && !item.hasSubs) return false;
  if (filters.hasSubtasks === "no" && item.hasSubs) return false;
  if (filters.hasConversations === "yes" && item.chats === 0) return false;
  if (filters.hasConversations === "no" && item.chats > 0) return false;
  if (filters.tag !== "all" && (row.tag?.trim() || "") !== filters.tag) return false;
  if (filters.extra === "needs_input" && !(row.status === "open" && row.output_schema != null)) {
    return false;
  }
  if (filters.extra === "gave_up" && !row.give_up_reason) return false;
  return true;
}

function compareGanttSiblings(a: EnrichedTask, b: EnrichedTask): number {
  const aAnchor = a.row.start_at ?? a.row.due_at ?? Number.MAX_SAFE_INTEGER;
  const bAnchor = b.row.start_at ?? b.row.due_at ?? Number.MAX_SAFE_INTEGER;
  if (aAnchor !== bAnchor) return aAnchor - bAnchor;
  if (a.row.created_at !== b.row.created_at) return a.row.created_at - b.row.created_at;
  return a.row.id.localeCompare(b.row.id);
}

/**
 * Flatten filtered top-level (or focused) tasks into an expandable hierarchy for the Gantt tree.
 * Parents are expanded by default unless their key is in `collapsedKeys`.
 */
export function buildGanttRows(
  roots: readonly EnrichedTask[],
  index: TaskIndex,
  collapsedKeys: ReadonlySet<string>,
  filters: TaskFilterState,
  options: { searchingAllLevels?: boolean; nowSec?: number } = {},
): GanttTreeRow[] {
  const { searchingAllLevels = false, nowSec = Math.floor(Date.now() / 1000) } = options;
  const out: GanttTreeRow[] = [];
  const seen = new Set<string>();

  function visibleChildrenOf(parentKey: string): EnrichedTask[] {
    const rawChildren = index.childrenByParent.get(parentKey) ?? [];
    const list: EnrichedTask[] = [];
    for (const childRow of rawChildren) {
      const childKey = taskKey(childRow.source, childRow.id);
      if (seen.has(childKey)) continue;
      const enriched = index.enrichedById.get(childKey);
      if (!enriched) continue;
      if (childMatchesFilters(enriched, filters, nowSec)) {
        list.push(enriched);
      }
    }
    list.sort(compareGanttSiblings);
    return list;
  }

  function walk(item: EnrichedTask, depth: number, parentKey: string | null) {
    if (seen.has(item.key)) return;
    seen.add(item.key);

    const children = searchingAllLevels ? [] : visibleChildrenOf(item.key);
    const hasChildren = children.length > 0;
    const expanded = hasChildren && !collapsedKeys.has(item.key);

    out.push({
      key: item.key,
      task: item,
      depth,
      hasChildren,
      expanded,
      parentKey,
    });

    if (expanded) {
      for (const child of children) {
        walk(child, depth + 1, item.key);
      }
    }
  }

  for (const root of roots) {
    walk(root, 0, null);
  }
  return out;
}

interface RawInterval {
  startSec: number;
  endSec: number;
  isPlanned: boolean;
  scheduleKind: GanttScheduleKind;
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

function buildHeaderTicks(
  zoom: GanttZoom,
  timelineStartSec: number,
  timelineEndSec: number,
  pxPerDay: number,
  todayDayStartSec: number,
): {
  primaryTicks: GanttHeaderTick[];
  secondaryTicks: GanttHeaderTick[];
  weekendBands: GanttBand[];
} {
  const secToX = (sec: number) => ((sec - timelineStartSec) / DAY_SECONDS) * pxPerDay;
  const primaryTicks: GanttHeaderTick[] = [];
  const secondaryTicks: GanttHeaderTick[] = [];
  const weekendBands: GanttBand[] = [];

  // Weekend bands (shown in day & week zoom)
  if (zoom === "day" || zoom === "week") {
    let cursor = timelineStartSec;
    while (cursor < timelineEndSec) {
      const next = addLocalDaysSec(cursor, 1);
      const dayOfWeek = new Date(cursor * 1000).getDay();
      if (dayOfWeek === 0 || dayOfWeek === 6) {
        const x = secToX(cursor);
        const width = secToX(Math.min(next, timelineEndSec)) - x;
        weekendBands.push({ key: `wknd-${cursor}`, x, width });
      }
      cursor = next;
    }
  }

  if (zoom === "day") {
    // Primary: Months, Secondary: Individual days
    let cursor = timelineStartSec;
    let currentMonthKey = "";
    let currentMonthStartX = 0;
    let currentMonthLabel = "";

    while (cursor < timelineEndSec) {
      const next = addLocalDaysSec(cursor, 1);
      const d = new Date(cursor * 1000);
      const x = secToX(cursor);
      const width = secToX(next) - x;
      const monthKey = `${d.getFullYear()}-${d.getMonth()}`;
      if (monthKey !== currentMonthKey) {
        if (currentMonthKey) {
          primaryTicks.push({
            key: `m-${currentMonthKey}`,
            label: currentMonthLabel,
            x: currentMonthStartX,
            width: x - currentMonthStartX,
          });
        }
        currentMonthKey = monthKey;
        currentMonthStartX = x;
        currentMonthLabel = d.toLocaleDateString([], { month: "long", year: "numeric" });
      }
      const dayOfWeek = d.getDay();
      secondaryTicks.push({
        key: `d-${cursor}`,
        label: String(d.getDate()),
        subLabel: d.toLocaleDateString([], { weekday: "short" }).slice(0, 2),
        x,
        width,
        isToday: cursor === todayDayStartSec,
        isWeekend: dayOfWeek === 0 || dayOfWeek === 6,
      });
      cursor = next;
    }
    if (currentMonthKey) {
      primaryTicks.push({
        key: `m-${currentMonthKey}`,
        label: currentMonthLabel,
        x: currentMonthStartX,
        width: secToX(timelineEndSec) - currentMonthStartX,
      });
    }
  } else if (zoom === "week") {
    // Primary: Months, Secondary: Weeks starting Monday
    let cursor = timelineStartSec;
    let currentMonthKey = "";
    let currentMonthStartX = 0;
    let currentMonthLabel = "";

    while (cursor < timelineEndSec) {
      const next = addLocalDaysSec(cursor, 1);
      const d = new Date(cursor * 1000);
      const x = secToX(cursor);
      const monthKey = `${d.getFullYear()}-${d.getMonth()}`;
      if (monthKey !== currentMonthKey) {
        if (currentMonthKey) {
          primaryTicks.push({
            key: `m-${currentMonthKey}`,
            label: currentMonthLabel,
            x: currentMonthStartX,
            width: x - currentMonthStartX,
          });
        }
        currentMonthKey = monthKey;
        currentMonthStartX = x;
        currentMonthLabel = d.toLocaleDateString([], { month: "short", year: "numeric" });
      }
      cursor = next;
    }
    if (currentMonthKey) {
      primaryTicks.push({
        key: `m-${currentMonthKey}`,
        label: currentMonthLabel,
        x: currentMonthStartX,
        width: secToX(timelineEndSec) - currentMonthStartX,
      });
    }

    // Align first week tick to Monday <= timelineStartSec
    const startDate = new Date(timelineStartSec * 1000);
    const offsetToMonday = (startDate.getDay() + 6) % 7;
    let weekCursor = addLocalDaysSec(timelineStartSec, -offsetToMonday);
    while (weekCursor < timelineEndSec) {
      const nextWeek = addLocalDaysSec(weekCursor, 7);
      const clampedStart = Math.max(weekCursor, timelineStartSec);
      const clampedEnd = Math.min(nextWeek, timelineEndSec);
      if (clampedEnd > clampedStart) {
        const d = new Date(weekCursor * 1000);
        const x = secToX(clampedStart);
        const width = secToX(clampedEnd) - x;
        secondaryTicks.push({
          key: `w-${weekCursor}`,
          label: d.toLocaleDateString([], { month: "short", day: "numeric" }),
          x,
          width,
          isToday: todayDayStartSec >= weekCursor && todayDayStartSec < nextWeek,
        });
      }
      weekCursor = nextWeek;
    }
  } else {
    // Month zoom: Primary: Years, Secondary: Months
    const startDate = new Date(timelineStartSec * 1000);
    let year = startDate.getFullYear();
    let month = startDate.getMonth();
    let currentYear = -1;
    let currentYearStartX = 0;

    while (true) {
      const monthStartSec = Math.floor(new Date(year, month, 1, 0, 0, 0, 0).getTime() / 1000);
      if (monthStartSec >= timelineEndSec) break;
      const nextMonth = month === 11 ? 0 : month + 1;
      const nextYear = month === 11 ? year + 1 : year;
      const monthEndSec = Math.floor(new Date(nextYear, nextMonth, 1, 0, 0, 0, 0).getTime() / 1000);

      const clampedStart = Math.max(monthStartSec, timelineStartSec);
      const clampedEnd = Math.min(monthEndSec, timelineEndSec);
      const x = secToX(clampedStart);
      const width = secToX(clampedEnd) - x;

      if (year !== currentYear) {
        if (currentYear !== -1) {
          primaryTicks.push({
            key: `y-${currentYear}`,
            label: String(currentYear),
            x: currentYearStartX,
            width: x - currentYearStartX,
          });
        }
        currentYear = year;
        currentYearStartX = x;
      }

      const d = new Date(year, month, 1);
      secondaryTicks.push({
        key: `mo-${year}-${month}`,
        label: d.toLocaleDateString([], { month: "short" }),
        x,
        width,
        isToday: todayDayStartSec >= monthStartSec && todayDayStartSec < monthEndSec,
      });

      year = nextYear;
      month = nextMonth;
    }
    if (currentYear !== -1) {
      primaryTicks.push({
        key: `y-${currentYear}`,
        label: String(currentYear),
        x: currentYearStartX,
        width: secToX(timelineEndSec) - currentYearStartX,
      });
    }
  }

  return { primaryTicks, secondaryTicks, weekendBands };
}

/**
 * Compute full Gantt bar geometry, auto-layout for unscheduled tasks, parent summary rollups,
 * timeline bounds, scale ticks, and dependency edges.
 */
export function computeGanttLayout(
  rows: readonly GanttTreeRow[],
  index: TaskIndex,
  zoom: GanttZoom,
  options: {
    nowSec?: number;
    overrides?: ReadonlyMap<string, GanttIntervalOverride>;
    filters?: TaskFilterState;
  } = {},
): GanttLayout {
  const config = GANTT_ZOOM_CONFIGS[zoom];
  const nowSec = options.nowSec ?? Math.floor(Date.now() / 1000);
  const todayDayStartSec = startOfLocalDaySec(nowSec);
  const overrides = options.overrides;
  const hideOlderClosed = options.filters ? !options.filters.showOlderClosed : false;

  const baseMemo = new Map<string, RawInterval>();
  const visiting = new Set<string>();

  function resolveBaseInterval(key: string): RawInterval {
    const cached = baseMemo.get(key);
    if (cached) return cached;

    const row = index.byId.get(key);
    if (!row) {
      const fallback: RawInterval = {
        startSec: todayDayStartSec,
        endSec: todayDayStartSec + DEFAULT_AUTO_DURATION_SECONDS,
        isPlanned: false,
        scheduleKind: "auto",
      };
      baseMemo.set(key, fallback);
      return fallback;
    }

    const hasStart = typeof row.start_at === "number" && row.start_at > 0;
    const hasDue = typeof row.due_at === "number" && row.due_at > 0;

    if (hasStart && hasDue) {
      const startSec = row.start_at!;
      const endSec = Math.max(startSec + DAY_SECONDS, row.due_at!);
      const resolved: RawInterval = {
        startSec,
        endSec,
        isPlanned: true,
        scheduleKind: "planned",
      };
      baseMemo.set(key, resolved);
      return resolved;
    }
    if (hasStart) {
      const startSec = row.start_at!;
      const resolved: RawInterval = {
        startSec,
        endSec: startSec + DAY_SECONDS,
        isPlanned: true,
        scheduleKind: "start-only",
      };
      baseMemo.set(key, resolved);
      return resolved;
    }
    if (hasDue) {
      const endSec = row.due_at!;
      const resolved: RawInterval = {
        startSec: endSec - DAY_SECONDS,
        endSec,
        isPlanned: true,
        scheduleKind: "due-only",
      };
      baseMemo.set(key, resolved);
      return resolved;
    }

    // Cycle guard for topological blocked_by resolution.
    if (visiting.has(key)) {
      return {
        startSec: todayDayStartSec,
        endSec: todayDayStartSec + DEFAULT_AUTO_DURATION_SECONDS,
        isPlanned: false,
        scheduleKind: "auto",
      };
    }
    visiting.add(key);

    let maxBlockerEnd: number | null = null;
    for (const blockerId of row.blocked_by ?? []) {
      const bKey = taskKey(row.source, blockerId);
      if (!index.byId.has(bKey)) continue;
      const bInterval = resolveBaseInterval(bKey);
      if (maxBlockerEnd === null || bInterval.endSec > maxBlockerEnd) {
        maxBlockerEnd = bInterval.endSec;
      }
    }

    visiting.delete(key);

    let startSec: number;
    let endSec: number;

    if (maxBlockerEnd !== null) {
      startSec = maxBlockerEnd;
      endSec = startSec + DEFAULT_AUTO_DURATION_SECONDS;
    } else if (row.status === "done" || row.status === "archived") {
      const updated = row.updated_at > 0 ? row.updated_at : row.created_at;
      const created = row.created_at > 0 ? row.created_at : updated;
      if (updated > 0) {
        const endDay = addLocalDaysSec(startOfLocalDaySec(updated), 1);
        const spanDays = clamp(
          Math.ceil(Math.max(DAY_SECONDS, updated - created) / DAY_SECONDS),
          1,
          MAX_AUTO_SPAN_DAYS,
        );
        startSec = addLocalDaysSec(endDay, -spanDays);
        endSec = endDay;
      } else {
        startSec = todayDayStartSec;
        endSec = todayDayStartSec + DEFAULT_AUTO_DURATION_SECONDS;
      }
    } else {
      const created = row.created_at > 0 ? startOfLocalDaySec(row.created_at) : todayDayStartSec;
      const ageDays = (todayDayStartSec - created) / DAY_SECONDS;
      if (ageDays >= 0 && ageDays <= 14) {
        startSec = created;
        const spanDays = clamp(Math.ceil(ageDays) + 1, 2, MAX_AUTO_SPAN_DAYS);
        endSec = addLocalDaysSec(startSec, spanDays);
      } else {
        startSec = todayDayStartSec;
        endSec = addLocalDaysSec(todayDayStartSec, 2);
      }
    }

    const resolved: RawInterval = {
      startSec,
      endSec,
      isPlanned: false,
      scheduleKind: "auto",
    };
    baseMemo.set(key, resolved);
    return resolved;
  }

  // Compute descendant rollup ranges (with cycle guard)
  const rollupMemo = new Map<string, { startSec: number; endSec: number } | null>();
  const rollupVisiting = new Set<string>();

  function resolveRollup(key: string): { startSec: number; endSec: number } | null {
    if (rollupMemo.has(key)) return rollupMemo.get(key)!;
    const kids = index.childrenByParent.get(key) ?? [];
    if (kids.length === 0 || rollupVisiting.has(key)) {
      rollupMemo.set(key, null);
      return null;
    }
    rollupVisiting.add(key);

    let minStart = Number.POSITIVE_INFINITY;
    let maxEnd = Number.NEGATIVE_INFINITY;

    for (const child of kids) {
      if (hideOlderClosed && isHiddenByDefaultAge(child, nowSec)) continue;
      const childKey = taskKey(child.source, child.id);
      const override = overrides?.get(childKey);
      const childRollup = resolveRollup(childKey);
      const childBase = resolveBaseInterval(childKey);

      const childStart = override
        ? override.startSec
        : !childBase.isPlanned && childRollup
          ? childRollup.startSec
          : childBase.startSec;
      const childEnd = override
        ? override.endSec
        : !childBase.isPlanned && childRollup
          ? childRollup.endSec
          : childBase.endSec;

      if (childStart < minStart) minStart = childStart;
      if (childEnd > maxEnd) maxEnd = childEnd;
    }

    rollupVisiting.delete(key);
    const result =
      Number.isFinite(minStart) && Number.isFinite(maxEnd)
        ? { startSec: minStart, endSec: maxEnd }
        : null;
    rollupMemo.set(key, result);
    return result;
  }

  // Resolve final intervals for visible rows
  const resolvedRows = rows.map((treeRow, rowIndex) => {
    const base = resolveBaseInterval(treeRow.key);
    const rollup = resolveRollup(treeRow.key);
    const override = overrides?.get(treeRow.key);

    let startSec: number;
    let endSec: number;
    let isSummary = false;
    let scheduleKind = base.scheduleKind;

    if (override) {
      startSec = override.startSec;
      endSec = Math.max(override.startSec + HALF_DAY_SECONDS, override.endSec);
    } else if (!base.isPlanned && rollup) {
      startSec = rollup.startSec;
      endSec = Math.max(rollup.startSec + DAY_SECONDS, rollup.endSec);
      isSummary = true;
      scheduleKind = "summary";
    } else {
      startSec = base.startSec;
      endSec = base.endSec;
    }

    return {
      key: treeRow.key,
      rowIndex,
      task: treeRow.task,
      startSec,
      endSec,
      isPlanned: base.isPlanned || Boolean(override),
      isSummary,
      scheduleKind,
      rollup,
    };
  });

  // Compute timeline bounds covering all visible bars + today
  let minSec = todayDayStartSec;
  let maxSec = addLocalDaysSec(todayDayStartSec, 1);
  for (const item of resolvedRows) {
    if (item.startSec < minSec) minSec = item.startSec;
    if (item.endSec > maxSec) maxSec = item.endSec;
    if (item.rollup) {
      if (item.rollup.startSec < minSec) minSec = item.rollup.startSec;
      if (item.rollup.endSec > maxSec) maxSec = item.rollup.endSec;
    }
  }

  const timelineStartSec = addLocalDaysSec(startOfLocalDaySec(minSec), -config.padDays);
  let timelineEndSec = addLocalDaysSec(startOfLocalDaySec(maxSec), config.padDays + 1);
  const currentDays = Math.round((timelineEndSec - timelineStartSec) / DAY_SECONDS);
  if (currentDays < config.minDays) {
    timelineEndSec = addLocalDaysSec(timelineStartSec, config.minDays);
  }

  const totalDays = (timelineEndSec - timelineStartSec) / DAY_SECONDS;
  const timelineWidthPx = Math.max(600, Math.round(totalDays * config.pxPerDay));
  const secToX = (sec: number) => ((sec - timelineStartSec) / DAY_SECONDS) * config.pxPerDay;

  const todayX = secToX(nowSec);

  const bars: GanttBarLayout[] = [];
  const barsByKey = new Map<string, GanttBarLayout>();
  let contentMinX = Number.POSITIVE_INFINITY;
  let contentMaxX = Number.NEGATIVE_INFINITY;

  for (const item of resolvedRows) {
    const x = secToX(item.startSec);
    const width = Math.max(12, secToX(item.endSec) - x);
    if (x < contentMinX) contentMinX = x;
    if (x + width > contentMaxX) contentMaxX = x + width;

    const rollupBox = item.rollup
      ? {
          startSec: item.rollup.startSec,
          endSec: item.rollup.endSec,
          x: secToX(item.rollup.startSec),
          width: Math.max(12, secToX(item.rollup.endSec) - secToX(item.rollup.startSec)),
        }
      : null;

    const bar: GanttBarLayout = {
      key: item.key,
      rowIndex: item.rowIndex,
      task: item.task,
      startSec: item.startSec,
      endSec: item.endSec,
      x,
      width,
      isPlanned: item.isPlanned,
      isSummary: item.isSummary,
      scheduleKind: item.scheduleKind,
      rollup: rollupBox,
    };
    bars.push(bar);
    barsByKey.set(bar.key, bar);
  }

  if (!Number.isFinite(contentMinX)) {
    contentMinX = Math.max(0, todayX - 120);
    contentMaxX = todayX + 240;
  }

  // Compute blocked_by dependency edges between visible rows
  const edges: GanttEdge[] = [];
  for (const bar of bars) {
    const dependentRow = bar.task.row;
    for (const blockerId of dependentRow.blocked_by ?? []) {
      const bKey = taskKey(dependentRow.source, blockerId);
      const blockerBar = barsByKey.get(bKey);
      if (!blockerBar || blockerBar.key === bar.key) continue;

      const resolved =
        blockerBar.task.uiStatus === "done" || blockerBar.task.uiStatus === "archived";
      edges.push({
        id: `${blockerBar.key}->${bar.key}`,
        blockerKey: blockerBar.key,
        dependentKey: bar.key,
        blockerId: blockerBar.task.row.id,
        dependentId: dependentRow.id,
        source: dependentRow.source,
        blockerRowIndex: blockerBar.rowIndex,
        dependentRowIndex: bar.rowIndex,
        startX: blockerBar.x + blockerBar.width,
        startY: blockerBar.rowIndex * GANTT_ROW_HEIGHT + GANTT_ROW_HEIGHT / 2,
        endX: bar.x,
        endY: bar.rowIndex * GANTT_ROW_HEIGHT + GANTT_ROW_HEIGHT / 2,
        resolved,
      });
    }
  }

  const { primaryTicks, secondaryTicks, weekendBands } = buildHeaderTicks(
    zoom,
    timelineStartSec,
    timelineEndSec,
    config.pxPerDay,
    todayDayStartSec,
  );

  return {
    zoom,
    pxPerDay: config.pxPerDay,
    timelineStartSec,
    timelineEndSec,
    timelineWidthPx,
    todaySec: nowSec,
    todayX,
    bars,
    barsByKey,
    edges,
    primaryTicks,
    secondaryTicks,
    weekendBands,
    contentMinX,
    contentMaxX,
  };
}

/** Snap a Unix timestamp to the zoom level's grid step anchored at `timelineStartSec`. */
export function snapGanttSeconds(sec: number, timelineStartSec: number, zoom: GanttZoom): number {
  const step = GANTT_ZOOM_CONFIGS[zoom].snapSeconds;
  return timelineStartSec + Math.round((sec - timelineStartSec) / step) * step;
}

/**
 * Compute live preview bounds and commit payload for dragging or resizing a task bar.
 * Always guarantees `start_at <= due_at` and snaps to day / half-day depending on zoom.
 */
export function computeBarDragResult(params: {
  row: Pick<TaskRow, "id" | "start_at" | "due_at">;
  mode: GanttDragMode;
  original: { startSec: number; endSec: number };
  deltaPx: number;
  zoom: GanttZoom;
  timelineStartSec: number;
}): {
  preview: GanttIntervalOverride;
  payload: Pick<UpdateTaskInput, "id" | "start_at" | "due_at">;
  changed: boolean;
} {
  const { row, mode, original, deltaPx, zoom, timelineStartSec } = params;
  const config = GANTT_ZOOM_CONFIGS[zoom];
  const rawDeltaSec = (deltaPx / config.pxPerDay) * DAY_SECONDS;
  const snappedDeltaSec = Math.round(rawDeltaSec / config.snapSeconds) * config.snapSeconds;

  let nextStart = original.startSec;
  let nextEnd = original.endSec;

  if (mode === "move") {
    nextStart = snapGanttSeconds(original.startSec + snappedDeltaSec, timelineStartSec, zoom);
    const duration = Math.max(config.snapSeconds, original.endSec - original.startSec);
    nextEnd = nextStart + duration;
  } else if (mode === "resize-start") {
    const candidate = snapGanttSeconds(original.startSec + rawDeltaSec, timelineStartSec, zoom);
    nextStart = Math.min(candidate, original.endSec - config.snapSeconds);
    nextEnd = original.endSec;
  } else {
    const candidate = snapGanttSeconds(original.endSec + rawDeltaSec, timelineStartSec, zoom);
    nextStart = original.startSec;
    nextEnd = Math.max(candidate, original.startSec + config.snapSeconds);
  }

  // Enforce backend invariant start_at <= due_at
  if (nextStart > nextEnd) {
    nextStart = nextEnd;
  }

  const changed =
    nextStart !== original.startSec ||
    nextEnd !== original.endSec ||
    row.start_at == null ||
    row.due_at == null;

  return {
    preview: { startSec: nextStart, endSec: nextEnd },
    payload: {
      id: row.id,
      start_at: nextStart,
      due_at: nextEnd,
    },
    changed:
      snappedDeltaSec !== 0 ||
      (mode !== "move" && (nextStart !== original.startSec || nextEnd !== original.endSec))
        ? changed
        : false,
  };
}

/** Orthogonal SVG path with crisp rounded corners from blocker right edge to dependent left edge. */
export function computeGanttEdgePath(edge: {
  startX: number;
  startY: number;
  endX: number;
  endY: number;
}): { d: string; arrowPoints: string; midX: number; midY: number } {
  const { startX, startY, endX, endY } = edge;
  const stub = 14;
  const r = 4;
  const dy = endY - startY;
  const dirY = dy >= 0 ? 1 : -1;

  let d: string;
  let midX: number;
  let midY: number;

  if (Math.abs(dy) < 1 && endX >= startX + 8) {
    // Same row, straight line
    d = `M ${startX} ${startY} L ${endX} ${endY}`;
    midX = (startX + endX) / 2;
    midY = startY;
  } else if (endX >= startX + stub * 2) {
    // Standard forward Z-connector
    const bendX = startX + Math.min(stub + 12, (endX - startX) / 2);
    const cr = Math.min(r, Math.abs(dy) / 2, (bendX - startX) / 2, (endX - bendX) / 2);
    d = [
      `M ${startX} ${startY}`,
      `L ${bendX - cr} ${startY}`,
      `Q ${bendX} ${startY} ${bendX} ${startY + dirY * cr}`,
      `L ${bendX} ${endY - dirY * cr}`,
      `Q ${bendX} ${endY} ${bendX + cr} ${endY}`,
      `L ${endX} ${endY}`,
    ].join(" ");
    midX = bendX;
    midY = (startY + endY) / 2;
  } else {
    // Wrap-around orthogonal connector through the inter-row gutter
    const rightX = startX + stub;
    const leftX = endX - stub;
    const gutterY =
      Math.abs(dy) < GANTT_ROW_HEIGHT
        ? startY + GANTT_ROW_HEIGHT / 2
        : startY + dirY * (GANTT_ROW_HEIGHT / 2);
    const dy1 = gutterY - startY;
    const dir1 = dy1 >= 0 ? 1 : -1;
    const dy2 = endY - gutterY;
    const dir2 = dy2 >= 0 ? 1 : -1;
    const cr1 = Math.min(r, Math.abs(dy1) / 2, stub / 2);
    const cr2 = Math.min(r, Math.abs(dy2) / 2, stub / 2);

    d = [
      `M ${startX} ${startY}`,
      `L ${rightX - cr1} ${startY}`,
      `Q ${rightX} ${startY} ${rightX} ${startY + dir1 * cr1}`,
      `L ${rightX} ${gutterY - dir1 * cr1}`,
      `Q ${rightX} ${gutterY} ${rightX - cr1} ${gutterY}`,
      `L ${leftX + cr2} ${gutterY}`,
      `Q ${leftX} ${gutterY} ${leftX} ${gutterY + dir2 * cr2}`,
      `L ${leftX} ${endY - dir2 * cr2}`,
      `Q ${leftX} ${endY} ${leftX + cr2} ${endY}`,
      `L ${endX} ${endY}`,
    ].join(" ");
    midX = (rightX + leftX) / 2;
    midY = gutterY;
  }

  const arrowSize = 5;
  const arrowPoints = `${endX},${endY} ${endX - arrowSize - 1},${endY - arrowSize + 1} ${endX - arrowSize - 1},${endY + arrowSize - 1}`;

  return { d, arrowPoints, midX, midY };
}

/** Collect all upstream (transitive blockers) and downstream (transitive blocked) keys and edges for a task. */
export function collectDependencyChain(
  focusKey: string,
  edges: readonly GanttEdge[],
): {
  upstreamKeys: Set<string>;
  downstreamKeys: Set<string>;
  edgeIds: Set<string>;
} {
  const upstreamByKey = new Map<string, GanttEdge[]>();
  const downstreamByKey = new Map<string, GanttEdge[]>();

  for (const edge of edges) {
    const up = upstreamByKey.get(edge.dependentKey);
    if (up) up.push(edge);
    else upstreamByKey.set(edge.dependentKey, [edge]);

    const down = downstreamByKey.get(edge.blockerKey);
    if (down) down.push(edge);
    else downstreamByKey.set(edge.blockerKey, [edge]);
  }

  const upstreamKeys = new Set<string>();
  const downstreamKeys = new Set<string>();
  const edgeIds = new Set<string>();

  const upStack = [focusKey];
  const seenUp = new Set<string>([focusKey]);
  while (upStack.length > 0) {
    const current = upStack.pop()!;
    for (const edge of upstreamByKey.get(current) ?? []) {
      edgeIds.add(edge.id);
      if (!seenUp.has(edge.blockerKey)) {
        seenUp.add(edge.blockerKey);
        upstreamKeys.add(edge.blockerKey);
        upStack.push(edge.blockerKey);
      }
    }
  }

  const downStack = [focusKey];
  const seenDown = new Set<string>([focusKey]);
  while (downStack.length > 0) {
    const current = downStack.pop()!;
    for (const edge of downstreamByKey.get(current) ?? []) {
      edgeIds.add(edge.id);
      if (!seenDown.has(edge.dependentKey)) {
        seenDown.add(edge.dependentKey);
        downstreamKeys.add(edge.dependentKey);
        downStack.push(edge.dependentKey);
      }
    }
  }

  return { upstreamKeys, downstreamKeys, edgeIds };
}

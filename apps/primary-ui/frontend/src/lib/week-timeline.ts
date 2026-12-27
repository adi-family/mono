import { jsonStorageCodec, type LocalStorageCodec } from "@design-system/ui";

import { formatAdiRefsAsText } from "./adi-refs";
import {
  projectLabel,
  runDisplayTitle,
  type AgentDto,
  type AgentRunInfo,
  type AgentsState,
  type AllAgentRuns,
  type SettingsProject,
} from "./analytics";
import { createLocalListStore } from "./local-model-store";
import {
  buildTaskIndex,
  collectProjectOptions,
  NO_PROJECT_VALUE,
  projectSubtreeIds,
  searchableDetails,
  uiStatusOf,
  type EnrichedTask,
  type ProjectOption,
  type TaskBodies,
  type TaskRow,
  type TaskUiStatus,
} from "./tasks";

export type AnalyticsTab = "overview" | "timeline";
export type TimelinePeriodPreset = "week" | "2weeks" | "month" | "custom";
export type TimelineChartDivision = "hour" | "4h" | "day" | "week";
export type TimelineActivityFilter = "all" | "completed" | "tasks" | "sessions";
export type TimelineTaskEventKind = "completed" | "created" | "updated" | "archived" | "gave_up";

export interface TimelineBucketSelection {
  key: string;
  startMs: number;
  endMs: number;
  label: string;
}

export interface TimelineChartBucket {
  key: string;
  startMs: number;
  endMs: number;
  dayKey: string;
  label: string;
  shortLabel: string;
  subLabel?: string;
  dayBoundaryLabel?: string;
  isToday: boolean;
  isCurrentBucket: boolean;
  isFuture: boolean;
  tasksCompleted: number;
  tasksCreated: number;
  tasksUpdated: number;
  sessionsCount: number;
  sessionsErrored: number;
  costMicroUsd: number;
  durationMs: number;
}

export interface TimelinePeriod {
  preset: TimelinePeriodPreset;
  /** Offset in weeks/months relative to current period (0 = current, -1 = previous, etc.). */
  offset: number;
  /** YYYY-MM-DD local date string when `preset === "custom"`. */
  customFrom: string;
  /** YYYY-MM-DD local date string when `preset === "custom"`. */
  customTo: string;
}

export interface TimelineBounds {
  startMs: number;
  endMs: number;
  label: string;
  sublabel: string;
  isCurrent: boolean;
  canStepForward: boolean;
  dayCount: number;
  clamped: boolean;
}

export interface TimelineFilters {
  project: string;
  agent: string;
  activity: TimelineActivityFilter;
  search: string;
  selectedDayKey: string | null;
  selectedBucket?: TimelineBucketSelection | null;
}

export interface TimelineTaskItem {
  key: string;
  task: EnrichedTask;
  eventKind: TimelineTaskEventKind;
  eventAtMs: number;
  createdAtMs: number;
  updatedAtMs: number;
  createdSameDay: boolean;
  dayKey: string;
  projectId: string | null;
  projectName: string;
  parentTitle: string | null;
  linkedSessionCount: number;
  periodSessionCount: number;
  periodCostMicroUsd: number;
}

export interface TimelineSessionItem {
  key: string;
  agent: string;
  runId: string;
  title: string;
  preview: string;
  startedAtMs: number;
  lastActivityMs: number;
  eventAtMs: number;
  dayKey: string;
  running: boolean;
  waiting: boolean;
  isError: boolean;
  terminalReason: string;
  turns: number;
  durationMs: number;
  costMicroUsd: number;
  projectId: string | null;
  projectName: string;
  linkedTaskIds: string[];
}

export interface TimelineDayBucket {
  dayKey: string;
  dateMs: number;
  weekdayShort: string;
  weekdayLong: string;
  dayNumber: number;
  monthShort: string;
  fullLabel: string;
  isToday: boolean;
  isFuture: boolean;
  tasksCompleted: number;
  tasksCreated: number;
  tasksUpdated: number;
  tasksArchived: number;
  tasksGaveUp: number;
  sessionsCount: number;
  sessionsRunning: number;
  sessionsErrored: number;
  turns: number;
  durationMs: number;
  costMicroUsd: number;
  tasks: TimelineTaskItem[];
  sessions: TimelineSessionItem[];
}

export interface TimelineProjectBreakdown {
  projectId: string;
  projectName: string;
  tasksCompleted: number;
  tasksCreated: number;
  tasksActive: number;
  tasksArchived: number;
  sessionsCount: number;
  turns: number;
  durationMs: number;
  costMicroUsd: number;
}

export interface TimelineAgentBreakdown {
  agent: string;
  projectName: string;
  sessionsCount: number;
  runningCount: number;
  errorCount: number;
  linkedTasksCount: number;
  turns: number;
  durationMs: number;
  costMicroUsd: number;
}

export interface TimelineComparison {
  prevTasksCompleted: number;
  prevTasksCreated: number;
  prevSessionsCount: number;
  prevCostMicroUsd: number;
  prevLabel: string;
}

export interface WeekTimelineSummary {
  bounds: TimelineBounds;
  days: TimelineDayBucket[];
  /** Non-future days in reverse chronological order (or matching selectedDayKey). */
  visibleDays: TimelineDayBucket[];
  tasksCompleted: number;
  tasksCompletedRoot: number;
  tasksCompletedSubtasks: number;
  tasksCreated: number;
  tasksTouched: number;
  tasksArchived: number;
  tasksGaveUp: number;
  tasksOpenTotal: number;
  tasksBlockedTotal: number;
  sessionsTotal: number;
  sessionsRunning: number;
  sessionsWaiting: number;
  sessionsErrored: number;
  sessionsLinkedToTasks: number;
  activeAgentsCount: number;
  totalTurns: number;
  totalDurationMs: number;
  totalCostMicroUsd: number;
  comparison: TimelineComparison;
  byProject: TimelineProjectBreakdown[];
  byAgent: TimelineAgentBreakdown[];
  projectOptions: ProjectOption[];
  agentOptions: string[];
  /** All tasks indexed by ID for quick detail lookup. */
  enrichedById: Map<string, EnrichedTask>;
  childrenByParent: Map<string | null, TaskRow[]>;
  projectPathById: Map<string, string>;
}

const MS_PER_DAY = 86_400_000;
const MAX_CUSTOM_DAYS = 90;

// MARK: Local storage keys & codecs

export const ANALYTICS_TAB_KEY = "adi.analytics.tab.v1";
export const TIMELINE_PRESET_KEY = "adi.analytics.timeline.preset.v1";
export const TIMELINE_DIVISION_KEY = "adi.analytics.timeline.division.v1";
export const TIMELINE_PROJECT_KEY = "adi.analytics.timeline.project.v1";
export const TIMELINE_AGENT_KEY = "adi.analytics.timeline.agent.v1";
export const TIMELINE_ACTIVITY_KEY = "adi.analytics.timeline.activity.v1";

export function normalizeAnalyticsTab(value: unknown): AnalyticsTab {
  return value === "timeline" ? "timeline" : "overview";
}

export function normalizeTimelinePreset(value: unknown): TimelinePeriodPreset {
  if (value === "week" || value === "2weeks" || value === "month" || value === "custom") {
    return value;
  }
  return "week";
}

export function normalizeTimelineDivision(value: unknown): TimelineChartDivision {
  if (value === "hour" || value === "4h" || value === "day" || value === "week") {
    return value;
  }
  return "day";
}

export function normalizeTimelineActivity(value: unknown): TimelineActivityFilter {
  if (value === "all" || value === "completed" || value === "tasks" || value === "sessions") {
    return value;
  }
  return "all";
}

function normalizeFilterString(value: unknown): string {
  return typeof value === "string" && value.trim().length > 0 ? value : "all";
}

export const analyticsTabCodec: LocalStorageCodec<AnalyticsTab> = {
  parse: (stored) => normalizeAnalyticsTab(jsonStorageCodec.parse(stored)),
  serialize: (value) => JSON.stringify(normalizeAnalyticsTab(value)),
};

export const timelinePresetCodec: LocalStorageCodec<TimelinePeriodPreset> = {
  parse: (stored) => normalizeTimelinePreset(jsonStorageCodec.parse(stored)),
  serialize: (value) => JSON.stringify(normalizeTimelinePreset(value)),
};

export const timelineDivisionCodec: LocalStorageCodec<TimelineChartDivision> = {
  parse: (stored) => normalizeTimelineDivision(jsonStorageCodec.parse(stored)),
  serialize: (value) => JSON.stringify(normalizeTimelineDivision(value)),
};

export const timelineActivityCodec: LocalStorageCodec<TimelineActivityFilter> = {
  parse: (stored) => normalizeTimelineActivity(jsonStorageCodec.parse(stored)),
  serialize: (value) => JSON.stringify(normalizeTimelineActivity(value)),
};

export const timelineFilterStringCodec: LocalStorageCodec<string> = {
  parse: (stored) => normalizeFilterString(jsonStorageCodec.parse(stored)),
  serialize: (value) => JSON.stringify(normalizeFilterString(value)),
};

// MARK: Local persisted task list store (SWR instant first paint)

function parseStoredTaskRows(payload: unknown): TaskRow[] {
  if (!Array.isArray(payload)) return [];
  const rows: TaskRow[] = [];
  for (const entry of payload) {
    if (!entry || typeof entry !== "object") continue;
    const row = entry as Partial<TaskRow>;
    if (
      typeof row.id !== "string" ||
      typeof row.title !== "string" ||
      typeof row.status !== "string" ||
      typeof row.effective !== "string"
    ) {
      continue;
    }
    rows.push({
      id: row.id,
      title: row.title,
      status: row.status,
      effective: row.effective,
      project: typeof row.project === "string" ? row.project : null,
      cwd: typeof row.cwd === "string" ? row.cwd : null,
      parent: typeof row.parent === "string" ? row.parent : null,
      tag: typeof row.tag === "string" ? row.tag : null,
      assignee: typeof row.assignee === "string" ? row.assignee : null,
      children_total: typeof row.children_total === "number" ? row.children_total : 0,
      children_open: typeof row.children_open === "number" ? row.children_open : 0,
      created_at: typeof row.created_at === "number" ? row.created_at : 0,
      updated_at: typeof row.updated_at === "number" ? row.updated_at : 0,
      output_schema: row.output_schema,
      give_up_reason: typeof row.give_up_reason === "string" ? row.give_up_reason : null,
      workflow_run: typeof row.workflow_run === "string" ? row.workflow_run : null,
      // Without details the row is one that never had them loaded, and not a task that has none.
      ...(row.details !== undefined && {
        details: typeof row.details === "string" ? row.details : null,
        input: row.input,
        result: row.result,
      }),
    });
  }
  return rows;
}

export const timelineTasksStore = createLocalListStore<TaskRow>({
  family: { prefix: "adi:analytics-timeline:tasks:", keep: 4 },
  getKey: (item) => item.id,
  parse: parseStoredTaskRows,
});

// MARK: Date & period helpers

export function toUnixMs(ts: number | null | undefined): number {
  if (typeof ts !== "number" || !Number.isFinite(ts) || ts <= 0) return 0;
  return ts > 10_000_000_000 ? ts : ts * 1000;
}

export function startOfLocalDay(ms: number): number {
  const d = new Date(ms);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate(), 0, 0, 0, 0).getTime();
}

export function endOfLocalDay(ms: number): number {
  const d = new Date(ms);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate(), 23, 59, 59, 999).getTime();
}

/** Monday 00:00:00.000 local time for the week containing `ms`. */
export function startOfIsoWeek(ms: number): number {
  const d = new Date(ms);
  const day = d.getDay(); // 0 = Sun, 1 = Mon, ...
  const diffToMonday = day === 0 ? -6 : 1 - day;
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() + diffToMonday, 0, 0, 0, 0).getTime();
}

export function formatLocalDateKey(ms: number): string {
  const d = new Date(ms);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

export function parseLocalDateKey(value: string): number | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value.trim());
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const d = new Date(year, month - 1, day, 0, 0, 0, 0);
  if (d.getFullYear() !== year || d.getMonth() !== month - 1 || d.getDate() !== day) {
    return null;
  }
  return d.getTime();
}

function formatDateRangeLabel(startMs: number, endMs: number): string {
  const start = new Date(startMs);
  const end = new Date(endMs);
  const sameYear = start.getFullYear() === end.getFullYear();
  const sameMonth = sameYear && start.getMonth() === end.getMonth();
  const startMonth = start.toLocaleDateString(undefined, { month: "short" });
  const endMonth = end.toLocaleDateString(undefined, { month: "short" });
  if (sameMonth) {
    return `${startMonth} ${start.getDate()}–${end.getDate()}, ${end.getFullYear()}`;
  }
  if (sameYear) {
    return `${startMonth} ${start.getDate()} – ${endMonth} ${end.getDate()}, ${end.getFullYear()}`;
  }
  return `${startMonth} ${start.getDate()}, ${start.getFullYear()} – ${endMonth} ${end.getDate()}, ${end.getFullYear()}`;
}

export function defaultTimelinePeriod(nowMs = Date.now()): TimelinePeriod {
  const weekStart = startOfIsoWeek(nowMs);
  return {
    preset: "week",
    offset: 0,
    customFrom: formatLocalDateKey(weekStart),
    customTo: formatLocalDateKey(nowMs),
  };
}

export function resolveTimelineBounds(period: TimelinePeriod, nowMs = Date.now()): TimelineBounds {
  const todayStart = startOfLocalDay(nowMs);
  const currentWeekStart = startOfIsoWeek(nowMs);

  if (period.preset === "week") {
    const start = new Date(currentWeekStart);
    start.setDate(start.getDate() + period.offset * 7);
    const startMs = start.getTime();
    const end = new Date(startMs);
    end.setDate(end.getDate() + 6);
    const endMs = endOfLocalDay(end.getTime());
    const sublabel =
      period.offset === 0
        ? "This week"
        : period.offset === -1
          ? "Last week"
          : period.offset < -1
            ? `${Math.abs(period.offset)} weeks ago`
            : `In ${period.offset} week${period.offset === 1 ? "" : "s"}`;
    return {
      startMs,
      endMs,
      label: formatDateRangeLabel(startMs, endMs),
      sublabel,
      isCurrent: period.offset === 0,
      canStepForward: period.offset < 0,
      dayCount: 7,
      clamped: false,
    };
  }

  if (period.preset === "2weeks") {
    const start = new Date(currentWeekStart);
    start.setDate(start.getDate() + period.offset * 14 - 7);
    const startMs = start.getTime();
    const end = new Date(startMs);
    end.setDate(end.getDate() + 13);
    const endMs = endOfLocalDay(end.getTime());
    const sublabel =
      period.offset === 0
        ? "Current 2 weeks"
        : period.offset === -1
          ? "Previous 2 weeks"
          : `${Math.abs(period.offset) * 2} weeks earlier`;
    return {
      startMs,
      endMs,
      label: formatDateRangeLabel(startMs, endMs),
      sublabel,
      isCurrent: period.offset === 0,
      canStepForward: period.offset < 0,
      dayCount: 14,
      clamped: false,
    };
  }

  if (period.preset === "month") {
    const now = new Date(nowMs);
    const start = new Date(now.getFullYear(), now.getMonth() + period.offset, 1, 0, 0, 0, 0);
    const end = new Date(now.getFullYear(), now.getMonth() + period.offset + 1, 0, 23, 59, 59, 999);
    const startMs = start.getTime();
    const endMs = end.getTime();
    const dayCount = end.getDate();
    const label = start.toLocaleDateString(undefined, { month: "long", year: "numeric" });
    const sublabel =
      period.offset === 0
        ? "This month"
        : period.offset === -1
          ? "Last month"
          : `${Math.abs(period.offset)} months ago`;
    return {
      startMs,
      endMs,
      label,
      sublabel,
      isCurrent: period.offset === 0,
      canStepForward: period.offset < 0,
      dayCount,
      clamped: false,
    };
  }

  // Custom date range
  const parsedFrom = parseLocalDateKey(period.customFrom) ?? currentWeekStart;
  const parsedTo = parseLocalDateKey(period.customTo) ?? todayStart;
  const startMs = Math.min(parsedFrom, parsedTo);
  const rawEndDay = Math.max(parsedFrom, parsedTo);
  const rawDays = Math.max(1, Math.round((rawEndDay - startMs) / MS_PER_DAY) + 1);
  const clamped = rawDays > MAX_CUSTOM_DAYS;
  const clampedDays = Math.min(MAX_CUSTOM_DAYS, rawDays);
  const endDate = new Date(startMs);
  endDate.setDate(endDate.getDate() + clampedDays - 1);
  const endMs = endOfLocalDay(endDate.getTime());
  return {
    startMs,
    endMs,
    label: formatDateRangeLabel(startMs, endMs),
    sublabel: clamped
      ? `${clampedDays} days (max ${MAX_CUSTOM_DAYS}d)`
      : `${clampedDays} ${clampedDays === 1 ? "day" : "days"}`,
    isCurrent: startMs <= todayStart && endMs >= todayStart,
    canStepForward: false,
    dayCount: clampedDays,
    clamped,
  };
}

function previousPeriodBounds(
  period: TimelinePeriod,
  bounds: TimelineBounds,
  nowMs: number,
): { startMs: number; endMs: number; label: string } {
  if (period.preset !== "custom") {
    const prev = resolveTimelineBounds({ ...period, offset: period.offset - 1 }, nowMs);
    const label =
      period.preset === "week"
        ? "prev week"
        : period.preset === "2weeks"
          ? "prev 2w"
          : "prev month";
    return { startMs: prev.startMs, endMs: prev.endMs, label };
  }
  const spanDays = bounds.dayCount;
  const prevStart = new Date(bounds.startMs);
  prevStart.setDate(prevStart.getDate() - spanDays);
  const prevEnd = new Date(bounds.startMs);
  prevEnd.setDate(prevEnd.getDate() - 1);
  return {
    startMs: prevStart.getTime(),
    endMs: endOfLocalDay(prevEnd.getTime()),
    label: `prev ${spanDays}d`,
  };
}

// MARK: Task <-> Session linking

/**
 * Matches the backend `collect_task_id_mentions` tokenizer in `crates/adi-agents/src/lib.rs`:
 * splits on characters other than `[A-Za-z0-9-_]` and collects exact known task IDs.
 */
export function extractMentionedTaskIds(
  text: string | null | undefined,
  knownTaskIds: ReadonlySet<string>,
): string[] {
  if (!text || knownTaskIds.size === 0) return [];
  const found: string[] = [];
  const seen = new Set<string>();
  const tokens = text.split(/[^A-Za-z0-9_-]+/);
  for (const token of tokens) {
    if (!token || seen.has(token)) continue;
    if (knownTaskIds.has(token)) {
      seen.add(token);
      found.push(token);
    }
  }
  return found;
}

export function formatDurationMs(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "0s";
  const totalSecs = Math.floor(ms / 1000);
  if (totalSecs < 60) return `${totalSecs}s`;
  const mins = Math.floor(totalSecs / 60);
  if (mins < 60) return `${mins}m ${totalSecs % 60}s`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ${mins % 60}m`;
  const days = Math.floor(hours / 24);
  return `${days}d ${hours % 24}h`;
}

export function formatClockTime(ms: number): string {
  if (!ms) return "";
  return new Date(ms).toLocaleTimeString(undefined, {
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
}

// MARK: Main timeline computation

interface TaskPeriodEvent {
  task: EnrichedTask;
  eventKind: TimelineTaskEventKind;
  eventAtMs: number;
  createdAtMs: number;
  updatedAtMs: number;
  createdSameDay: boolean;
  dayKey: string;
}

function collectTaskEventsInBounds(
  tasks: readonly EnrichedTask[],
  startMs: number,
  endMs: number,
): {
  events: TaskPeriodEvent[];
  completedCount: number;
  completedRoot: number;
  completedSubtasks: number;
  createdCount: number;
  archivedCount: number;
  gaveUpCount: number;
  touchedTaskIds: Set<string>;
} {
  const events: TaskPeriodEvent[] = [];
  let completedCount = 0;
  let completedRoot = 0;
  let completedSubtasks = 0;
  let createdCount = 0;
  let archivedCount = 0;
  let gaveUpCount = 0;
  const touchedTaskIds = new Set<string>();

  for (const item of tasks) {
    const createdAtMs = toUnixMs(item.row.created_at);
    const updatedAtMs = toUnixMs(item.row.updated_at) || createdAtMs;
    const createdIn = createdAtMs >= startMs && createdAtMs <= endMs;
    const updatedIn = updatedAtMs >= startMs && updatedAtMs <= endMs;
    const status: TaskUiStatus = item.uiStatus;

    if (createdIn) {
      createdCount += 1;
      touchedTaskIds.add(item.row.id);
    }

    const createdDay = createdIn ? formatLocalDateKey(createdAtMs) : null;
    const updatedDay = updatedIn ? formatLocalDateKey(updatedAtMs) : null;
    const sameDay = Boolean(createdDay && updatedDay && createdDay === updatedDay);

    if (status === "done" && updatedIn) {
      completedCount += 1;
      if (item.row.parent) completedSubtasks += 1;
      else completedRoot += 1;
      touchedTaskIds.add(item.row.id);

      events.push({
        task: item,
        eventKind: "completed",
        eventAtMs: updatedAtMs,
        createdAtMs,
        updatedAtMs,
        createdSameDay: sameDay,
        dayKey: updatedDay!,
      });
      if (createdIn && !sameDay && createdDay) {
        events.push({
          task: item,
          eventKind: "created",
          eventAtMs: createdAtMs,
          createdAtMs,
          updatedAtMs,
          createdSameDay: false,
          dayKey: createdDay,
        });
      }
      continue;
    }

    if (status === "archived" && updatedIn) {
      archivedCount += 1;
      touchedTaskIds.add(item.row.id);
      events.push({
        task: item,
        eventKind: "archived",
        eventAtMs: updatedAtMs,
        createdAtMs,
        updatedAtMs,
        createdSameDay: sameDay,
        dayKey: updatedDay!,
      });
      if (createdIn && !sameDay && createdDay) {
        events.push({
          task: item,
          eventKind: "created",
          eventAtMs: createdAtMs,
          createdAtMs,
          updatedAtMs,
          createdSameDay: false,
          dayKey: createdDay,
        });
      }
      continue;
    }

    if (item.row.give_up_reason && updatedIn) {
      gaveUpCount += 1;
      touchedTaskIds.add(item.row.id);
      events.push({
        task: item,
        eventKind: "gave_up",
        eventAtMs: updatedAtMs,
        createdAtMs,
        updatedAtMs,
        createdSameDay: sameDay,
        dayKey: updatedDay!,
      });
      if (createdIn && !sameDay && createdDay) {
        events.push({
          task: item,
          eventKind: "created",
          eventAtMs: createdAtMs,
          createdAtMs,
          updatedAtMs,
          createdSameDay: false,
          dayKey: createdDay,
        });
      }
      continue;
    }

    if (createdIn && createdDay) {
      events.push({
        task: item,
        eventKind: "created",
        eventAtMs: createdAtMs,
        createdAtMs,
        updatedAtMs,
        createdSameDay: sameDay,
        dayKey: createdDay,
      });
      if (updatedIn && !sameDay && updatedDay) {
        events.push({
          task: item,
          eventKind: "updated",
          eventAtMs: updatedAtMs,
          createdAtMs,
          updatedAtMs,
          createdSameDay: false,
          dayKey: updatedDay,
        });
      }
      continue;
    }

    if (updatedIn && updatedDay) {
      touchedTaskIds.add(item.row.id);
      events.push({
        task: item,
        eventKind: "updated",
        eventAtMs: updatedAtMs,
        createdAtMs,
        updatedAtMs,
        createdSameDay: false,
        dayKey: updatedDay,
      });
    }
  }

  return {
    events,
    completedCount,
    completedRoot,
    completedSubtasks,
    createdCount,
    archivedCount,
    gaveUpCount,
    touchedTaskIds,
  };
}

function runDurationMs(run: AgentRunInfo, startedAtMs: number, lastActivityMs: number): number {
  if (run.outcome?.active_ms && run.outcome.active_ms > 0) return run.outcome.active_ms;
  if (run.outcome?.duration_ms && run.outcome.duration_ms > 0) return run.outcome.duration_ms;
  if (lastActivityMs > startedAtMs) return lastActivityMs - startedAtMs;
  return 0;
}

export function computeWeekTimeline(params: {
  tasks: readonly TaskRow[] | undefined;
  /** The details that `filters.search` looks through and `tasks` do not hold. */
  taskBodies?: TaskBodies;
  taskChatCounts: Record<string, number> | undefined;
  projects: SettingsProject[] | undefined;
  agentsState: AgentsState | undefined;
  runsState: AllAgentRuns | undefined;
  period: TimelinePeriod;
  filters: TimelineFilters;
  nowMs?: number;
}): WeekTimelineSummary {
  const nowMs = params.nowMs ?? Date.now();
  const rawTasks = params.tasks ?? [];
  const chatCounts = params.taskChatCounts ?? {};
  const projects = params.projects ?? [];
  const definedAgents = params.agentsState?.agents ?? [];
  const runGroups = params.runsState?.agents ?? [];
  const { period, filters } = params;

  const bounds = resolveTimelineBounds(period, nowMs);
  const prevBounds = previousPeriodBounds(period, bounds, nowMs);

  const index = buildTaskIndex(rawTasks, chatCounts);
  const projectOptions = collectProjectOptions(rawTasks, projects);
  const projectPathById = new Map<string, string>();
  for (const option of projectOptions) {
    if (option.value !== "all" && option.value !== NO_PROJECT_VALUE) {
      projectPathById.set(option.value, option.pathLabel);
    }
  }

  const definedByName = new Map<string, AgentDto>();
  for (const a of definedAgents) definedByName.set(a.name, a);

  const matchingProjects =
    filters.project !== "all" && filters.project !== NO_PROJECT_VALUE
      ? projectSubtreeIds(filters.project, projects)
      : null;

  const matchesProject = (projectId: string | null | undefined): boolean => {
    if (filters.project === "all") return true;
    const trimmed = projectId?.trim() || "";
    if (filters.project === NO_PROJECT_VALUE) return trimmed === "";
    return Boolean(matchingProjects?.has(trimmed));
  };

  const resolveProjectName = (projectId: string | null | undefined): string => {
    if (!projectId) return "";
    return projectPathById.get(projectId) ?? projectLabel(projectId, projects);
  };

  const knownTaskIds = new Set<string>(index.byId.keys());
  const searchNeedle = filters.search.trim().toLowerCase();

  // Collect all agent options (from agents + task assignees + run groups)
  const agentOptionSet = new Set<string>();
  for (const a of definedAgents) agentOptionSet.add(a.name);
  for (const g of runGroups) agentOptionSet.add(g.name);
  for (const t of rawTasks) {
    const assignee = t.assignee?.trim();
    if (assignee) agentOptionSet.add(assignee);
  }
  const agentOptions = Array.from(agentOptionSet).sort((a, b) => a.localeCompare(b));

  // Filter tasks by project/agent/search
  const scopedTasks: EnrichedTask[] = [];
  let tasksOpenTotal = 0;
  let tasksBlockedTotal = 0;

  for (const row of rawTasks) {
    const item = index.enrichedById.get(row.id);
    if (!item) continue;
    if (!matchesProject(row.project)) continue;
    if (filters.agent !== "all" && (row.assignee?.trim() || "") !== filters.agent) continue;
    if (searchNeedle) {
      const pName = resolveProjectName(row.project);
      const haystack =
        `${row.id} ${row.title} ${searchableDetails(row, params.taskBodies)} ${row.tag ?? ""} ${row.assignee ?? ""} ${pName}`.toLowerCase();
      if (!haystack.includes(searchNeedle)) continue;
    }
    scopedTasks.push(item);
    const st = uiStatusOf(row);
    if (st === "open") tasksOpenTotal += 1;
    else if (st === "blocked") tasksBlockedTotal += 1;
  }

  // Filter sessions in period (and previous period for comparison)
  const periodSessions: TimelineSessionItem[] = [];
  let prevSessionsCount = 0;
  let prevCostMicroUsd = 0;

  // Map taskId -> { count, cost } for sessions within the selected period
  const periodTaskSessions = new Map<string, { count: number; costMicroUsd: number }>();

  for (const group of runGroups) {
    const def = definedByName.get(group.name);
    const agentProjectId = def?.project ?? null;
    const agentProjectName = resolveProjectName(agentProjectId);

    for (const run of group.runs) {
      const startedAtMs = toUnixMs(run.started_at);
      const lastActivityMs = toUnixMs(run.last_activity) || startedAtMs;
      // Assign each session cleanly to one period using its start timestamp (falling back to
      // last activity if start is absent) so cross-boundary sessions and spend are never
      // double-counted across current and previous periods.
      const anchorMs = startedAtMs > 0 ? startedAtMs : lastActivityMs;
      const inCurrent = anchorMs >= bounds.startMs && anchorMs <= bounds.endMs;
      const inPrev = anchorMs >= prevBounds.startMs && anchorMs <= prevBounds.endMs;

      if (!inCurrent && !inPrev) continue;

      const title = runDisplayTitle(run);
      const rawPreview = run.message?.trim() || "";
      const preview = formatAdiRefsAsText(rawPreview).trim().replace(/\s+/g, " ");
      const linkedTaskIds = extractMentionedTaskIds(`${title}\n${rawPreview}`, knownTaskIds);

      // Determine project from linked task if agent has no project
      let effectiveProjectId = agentProjectId;
      let effectiveProjectName = agentProjectName;
      if (!effectiveProjectId && linkedTaskIds.length > 0) {
        const firstTask = index.byId.get(linkedTaskIds[0]);
        if (firstTask?.project) {
          effectiveProjectId = firstTask.project;
          effectiveProjectName = resolveProjectName(firstTask.project);
        }
      }

      if (!matchesProject(effectiveProjectId)) continue;
      if (filters.agent !== "all" && group.name !== filters.agent) continue;

      if (searchNeedle) {
        const haystack =
          `${group.name} ${run.run_id} ${title} ${preview} ${effectiveProjectName} ${linkedTaskIds.join(" ")}`.toLowerCase();
        if (!haystack.includes(searchNeedle)) continue;
      }

      const costMicroUsd = run.outcome?.cost_micro_usd ?? 0;

      if (inPrev) {
        prevSessionsCount += 1;
        prevCostMicroUsd += costMicroUsd;
      }
      if (!inCurrent) continue;

      const eventAtMs = anchorMs;
      const dayKey = formatLocalDateKey(eventAtMs);
      const durationMs = runDurationMs(run, startedAtMs, lastActivityMs);
      const turns = run.outcome?.num_turns ?? 0;
      const isError = Boolean(run.outcome?.is_error);
      const terminalReason =
        run.outcome?.terminal_reason?.trim() ||
        (run.running ? "running" : isError ? "error" : "completed");

      periodSessions.push({
        key: `${group.name}:${run.run_id}`,
        agent: group.name,
        runId: run.run_id,
        title: title || "Untitled session",
        preview,
        startedAtMs,
        lastActivityMs,
        eventAtMs,
        dayKey,
        running: Boolean(run.running),
        waiting: Boolean(run.pending_question),
        isError,
        terminalReason,
        turns,
        durationMs,
        costMicroUsd,
        projectId: effectiveProjectId,
        projectName: effectiveProjectName,
        linkedTaskIds,
      });

      for (const taskId of linkedTaskIds) {
        const current = periodTaskSessions.get(taskId);
        if (current) {
          current.count += 1;
          current.costMicroUsd += costMicroUsd;
        } else {
          periodTaskSessions.set(taskId, { count: 1, costMicroUsd });
        }
      }
    }
  }

  // Collect task events for current & previous periods
  const currentTaskStats = collectTaskEventsInBounds(scopedTasks, bounds.startMs, bounds.endMs);
  const prevTaskStats = collectTaskEventsInBounds(
    scopedTasks,
    prevBounds.startMs,
    prevBounds.endMs,
  );

  // Build day buckets covering every calendar day in [startMs, endMs]
  const todayKey = formatLocalDateKey(nowMs);
  const todayStart = startOfLocalDay(nowMs);
  const days: TimelineDayBucket[] = [];
  const dayByKey = new Map<string, TimelineDayBucket>();

  const cursor = new Date(bounds.startMs);
  for (let i = 0; i < bounds.dayCount; i += 1) {
    const dateMs = cursor.getTime();
    const dayKey = formatLocalDateKey(dateMs);
    const bucket: TimelineDayBucket = {
      dayKey,
      dateMs,
      weekdayShort: cursor.toLocaleDateString(undefined, { weekday: "short" }),
      weekdayLong: cursor.toLocaleDateString(undefined, { weekday: "long" }),
      dayNumber: cursor.getDate(),
      monthShort: cursor.toLocaleDateString(undefined, { month: "short" }),
      fullLabel: cursor.toLocaleDateString(undefined, {
        weekday: "long",
        month: "short",
        day: "numeric",
      }),
      isToday: dayKey === todayKey,
      isFuture: dateMs > todayStart,
      tasksCompleted: 0,
      tasksCreated: 0,
      tasksUpdated: 0,
      tasksArchived: 0,
      tasksGaveUp: 0,
      sessionsCount: 0,
      sessionsRunning: 0,
      sessionsErrored: 0,
      turns: 0,
      durationMs: 0,
      costMicroUsd: 0,
      tasks: [],
      sessions: [],
    };
    days.push(bucket);
    dayByKey.set(dayKey, bucket);
    cursor.setDate(cursor.getDate() + 1);
  }

  // Populate tasks into day buckets
  for (const ev of currentTaskStats.events) {
    const bucket = dayByKey.get(ev.dayKey);
    if (!bucket) continue;

    switch (ev.eventKind) {
      case "completed":
        bucket.tasksCompleted += 1;
        if (ev.createdSameDay) bucket.tasksCreated += 1;
        break;
      case "created":
        bucket.tasksCreated += 1;
        break;
      case "updated":
        bucket.tasksUpdated += 1;
        break;
      case "archived":
        bucket.tasksArchived += 1;
        if (ev.createdSameDay) bucket.tasksCreated += 1;
        break;
      case "gave_up":
        bucket.tasksGaveUp += 1;
        if (ev.createdSameDay) bucket.tasksCreated += 1;
        break;
    }

    const parentRow = ev.task.row.parent ? index.byId.get(ev.task.row.parent) : undefined;
    const pSession = periodTaskSessions.get(ev.task.row.id);

    const item: TimelineTaskItem = {
      key: `${ev.dayKey}:${ev.eventKind}:${ev.task.row.id}`,
      task: ev.task,
      eventKind: ev.eventKind,
      eventAtMs: ev.eventAtMs,
      createdAtMs: ev.createdAtMs,
      updatedAtMs: ev.updatedAtMs,
      createdSameDay: ev.createdSameDay,
      dayKey: ev.dayKey,
      projectId: ev.task.row.project ?? null,
      projectName: resolveProjectName(ev.task.row.project),
      parentTitle: parentRow?.title ?? null,
      linkedSessionCount: ev.task.chats,
      periodSessionCount: pSession?.count ?? 0,
      periodCostMicroUsd: pSession?.costMicroUsd ?? 0,
    };
    bucket.tasks.push(item);
  }

  // Populate sessions into day buckets
  let sessionsRunning = 0;
  let sessionsWaiting = 0;
  let sessionsErrored = 0;
  let sessionsLinkedToTasks = 0;
  let totalTurns = 0;
  let totalDurationMs = 0;
  let totalCostMicroUsd = 0;
  const activeAgents = new Set<string>();

  for (const session of periodSessions) {
    const bucket = dayByKey.get(session.dayKey);
    if (!bucket) continue;
    bucket.sessions.push(session);
    bucket.sessionsCount += 1;
    if (session.running) {
      bucket.sessionsRunning += 1;
      sessionsRunning += 1;
    }
    if (session.waiting) sessionsWaiting += 1;
    if (session.isError) {
      bucket.sessionsErrored += 1;
      sessionsErrored += 1;
    }
    if (session.linkedTaskIds.length > 0) sessionsLinkedToTasks += 1;
    bucket.turns += session.turns;
    bucket.durationMs += session.durationMs;
    bucket.costMicroUsd += session.costMicroUsd;

    totalTurns += session.turns;
    totalDurationMs += session.durationMs;
    totalCostMicroUsd += session.costMicroUsd;
    activeAgents.add(session.agent);
  }

  // Sort items within each day: completed tasks first then newest event; sessions newest first
  const KIND_PRIORITY: Record<TimelineTaskEventKind, number> = {
    completed: 0,
    gave_up: 1,
    created: 2,
    updated: 3,
    archived: 4,
  };
  for (const bucket of days) {
    bucket.tasks.sort(
      (a, b) =>
        KIND_PRIORITY[a.eventKind] - KIND_PRIORITY[b.eventKind] ||
        b.eventAtMs - a.eventAtMs ||
        a.task.row.id.localeCompare(b.task.row.id),
    );
    bucket.sessions.sort(
      (a, b) =>
        Number(b.running) - Number(a.running) ||
        b.eventAtMs - a.eventAtMs ||
        a.runId.localeCompare(b.runId),
    );
  }

  // Project breakdown
  const projectMap = new Map<string, TimelineProjectBreakdown>();
  const ensureProject = (
    projectId: string | null,
    projectName: string,
  ): TimelineProjectBreakdown => {
    const id = projectId || NO_PROJECT_VALUE;
    const existing = projectMap.get(id);
    if (existing) return existing;
    const created: TimelineProjectBreakdown = {
      projectId: id,
      projectName: projectName || "No project",
      tasksCompleted: 0,
      tasksCreated: 0,
      tasksActive: 0,
      tasksArchived: 0,
      sessionsCount: 0,
      turns: 0,
      durationMs: 0,
      costMicroUsd: 0,
    };
    projectMap.set(id, created);
    return created;
  };

  for (const ev of currentTaskStats.events) {
    const entry = ensureProject(
      ev.task.row.project ?? null,
      resolveProjectName(ev.task.row.project),
    );
    if (ev.eventKind === "completed") {
      entry.tasksCompleted += 1;
      if (ev.createdSameDay) entry.tasksCreated += 1;
    } else if (ev.eventKind === "created") {
      entry.tasksCreated += 1;
    } else if (ev.eventKind === "archived") {
      entry.tasksArchived += 1;
      if (ev.createdSameDay) entry.tasksCreated += 1;
    } else if (ev.eventKind === "gave_up") {
      entry.tasksActive += 1;
      if (ev.createdSameDay) entry.tasksCreated += 1;
    } else if (ev.eventKind === "updated") {
      entry.tasksActive += 1;
    }
  }
  for (const s of periodSessions) {
    const entry = ensureProject(s.projectId, s.projectName);
    entry.sessionsCount += 1;
    entry.turns += s.turns;
    entry.durationMs += s.durationMs;
    entry.costMicroUsd += s.costMicroUsd;
  }

  const byProject = Array.from(projectMap.values()).sort(
    (a, b) =>
      b.tasksCompleted - a.tasksCompleted ||
      b.sessionsCount - a.sessionsCount ||
      b.tasksCreated +
        b.tasksActive +
        b.tasksArchived -
        (a.tasksCreated + a.tasksActive + a.tasksArchived) ||
      b.costMicroUsd - a.costMicroUsd ||
      a.projectName.localeCompare(b.projectName),
  );

  // Agent breakdown
  const agentMap = new Map<string, { row: TimelineAgentBreakdown; taskIds: Set<string> }>();
  const ensureAgent = (agentName: string, projectName: string) => {
    const existing = agentMap.get(agentName);
    if (existing) return existing;
    const created = {
      row: {
        agent: agentName,
        projectName: projectName || "Global",
        sessionsCount: 0,
        runningCount: 0,
        errorCount: 0,
        linkedTasksCount: 0,
        turns: 0,
        durationMs: 0,
        costMicroUsd: 0,
      },
      taskIds: new Set<string>(),
    };
    agentMap.set(agentName, created);
    return created;
  };

  for (const s of periodSessions) {
    const entry = ensureAgent(s.agent, s.projectName);
    entry.row.sessionsCount += 1;
    if (s.running) entry.row.runningCount += 1;
    if (s.isError) entry.row.errorCount += 1;
    entry.row.turns += s.turns;
    entry.row.durationMs += s.durationMs;
    entry.row.costMicroUsd += s.costMicroUsd;
    for (const tid of s.linkedTaskIds) entry.taskIds.add(tid);
  }
  for (const ev of currentTaskStats.events) {
    const assignee = ev.task.row.assignee?.trim();
    if (!assignee) continue;
    const def = definedByName.get(assignee);
    const entry = ensureAgent(assignee, resolveProjectName(def?.project ?? ev.task.row.project));
    entry.taskIds.add(ev.task.row.id);
  }

  const byAgent = Array.from(agentMap.values())
    .map((entry) => ({
      ...entry.row,
      linkedTasksCount: entry.taskIds.size,
    }))
    .sort(
      (a, b) =>
        b.sessionsCount - a.sessionsCount ||
        b.linkedTasksCount - a.linkedTasksCount ||
        b.costMicroUsd - a.costMicroUsd ||
        a.agent.localeCompare(b.agent),
    );

  // Filter days for display based on selectedBucket, selectedDayKey, and activity filter
  const selectedBucket = filters.selectedBucket ?? null;

  const filterDayItems = (day: TimelineDayBucket): TimelineDayBucket => {
    let tasks = day.tasks;
    let sessions = day.sessions;
    if (selectedBucket) {
      tasks = tasks.filter(
        (t) => t.eventAtMs >= selectedBucket.startMs && t.eventAtMs <= selectedBucket.endMs,
      );
      sessions = sessions.filter(
        (s) => s.eventAtMs >= selectedBucket.startMs && s.eventAtMs <= selectedBucket.endMs,
      );
    }
    if (filters.activity === "completed") {
      tasks = tasks.filter((t) => t.eventKind === "completed");
      sessions = [];
    } else if (filters.activity === "tasks") {
      sessions = [];
    } else if (filters.activity === "sessions") {
      tasks = [];
    }

    let tasksCompleted = 0;
    let tasksCreated = 0;
    let tasksUpdated = 0;
    let tasksArchived = 0;
    let tasksGaveUp = 0;
    for (const t of tasks) {
      const createdInSlice =
        t.createdSameDay &&
        filters.activity !== "completed" &&
        (!selectedBucket ||
          (t.createdAtMs >= selectedBucket.startMs && t.createdAtMs <= selectedBucket.endMs));
      switch (t.eventKind) {
        case "completed":
          tasksCompleted += 1;
          if (createdInSlice) tasksCreated += 1;
          break;
        case "created":
          tasksCreated += 1;
          break;
        case "updated":
          tasksUpdated += 1;
          break;
        case "archived":
          tasksArchived += 1;
          if (createdInSlice) tasksCreated += 1;
          break;
        case "gave_up":
          tasksGaveUp += 1;
          if (createdInSlice) tasksCreated += 1;
          break;
      }
    }

    let sessionsRunning = 0;
    let sessionsErrored = 0;
    let turns = 0;
    let durationMs = 0;
    let costMicroUsd = 0;
    for (const s of sessions) {
      if (s.running) sessionsRunning += 1;
      if (s.isError) sessionsErrored += 1;
      turns += s.turns;
      durationMs += s.durationMs;
      costMicroUsd += s.costMicroUsd;
    }

    return {
      ...day,
      tasksCompleted,
      tasksCreated,
      tasksUpdated,
      tasksArchived,
      tasksGaveUp,
      sessionsCount: sessions.length,
      sessionsRunning,
      sessionsErrored,
      turns,
      durationMs,
      costMicroUsd,
      tasks,
      sessions,
    };
  };

  const visibleDays = days
    .filter((d) => {
      if (selectedBucket) {
        const dayEnd = endOfLocalDay(d.dateMs);
        return dayEnd >= selectedBucket.startMs && d.dateMs <= selectedBucket.endMs;
      }
      if (filters.selectedDayKey) return d.dayKey === filters.selectedDayKey;
      return !d.isFuture || d.tasks.length > 0 || d.sessions.length > 0;
    })
    .map(filterDayItems)
    .reverse();

  return {
    bounds,
    days,
    visibleDays,
    tasksCompleted: currentTaskStats.completedCount,
    tasksCompletedRoot: currentTaskStats.completedRoot,
    tasksCompletedSubtasks: currentTaskStats.completedSubtasks,
    tasksCreated: currentTaskStats.createdCount,
    tasksTouched: currentTaskStats.touchedTaskIds.size,
    tasksArchived: currentTaskStats.archivedCount,
    tasksGaveUp: currentTaskStats.gaveUpCount,
    tasksOpenTotal,
    tasksBlockedTotal,
    sessionsTotal: periodSessions.length,
    sessionsRunning,
    sessionsWaiting,
    sessionsErrored,
    sessionsLinkedToTasks,
    activeAgentsCount: activeAgents.size,
    totalTurns,
    totalDurationMs,
    totalCostMicroUsd,
    comparison: {
      prevTasksCompleted: prevTaskStats.completedCount,
      prevTasksCreated: prevTaskStats.createdCount,
      prevSessionsCount,
      prevCostMicroUsd,
      prevLabel: prevBounds.label,
    },
    byProject,
    byAgent,
    projectOptions,
    agentOptions,
    enrichedById: index.enrichedById,
    childrenByParent: index.childrenByParent,
    projectPathById,
  };
}

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

/**
 * Slices already-computed `TimelineDayBucket[]` into chart buckets at the chosen division:
 * - `"hour"`: 24 hourly buckets per day (or for `focusDayKey` when zoomed into one day).
 * - `"4h"`: 6 four-hour blocks per day (`00–04`, `04–08`, ..., `20–24`).
 * - `"day"`: 1 bucket per calendar day.
 * - `"week"`: ISO Monday–Sunday weekly rollups across the period.
 */
export function buildTimelineChartBuckets(
  days: readonly TimelineDayBucket[],
  division: TimelineChartDivision,
  nowMs = Date.now(),
  focusDayKey: string | null = null,
): TimelineChartBucket[] {
  if (days.length === 0) return [];

  if (division === "day") {
    return days.map((day) => {
      const startMs = day.dateMs;
      const endMs = endOfLocalDay(startMs);
      return {
        key: day.dayKey,
        startMs,
        endMs,
        dayKey: day.dayKey,
        label: day.fullLabel,
        shortLabel: day.weekdayShort,
        subLabel: String(day.dayNumber),
        isToday: day.isToday,
        isCurrentBucket: day.isToday,
        isFuture: day.isFuture,
        tasksCompleted: day.tasksCompleted,
        tasksCreated: day.tasksCreated,
        tasksUpdated: day.tasksUpdated,
        sessionsCount: day.sessionsCount,
        sessionsErrored: day.sessionsErrored,
        costMicroUsd: day.costMicroUsd,
        durationMs: day.durationMs,
      };
    });
  }

  if (division === "week") {
    const groups = new Map<
      string,
      {
        weekKey: string;
        days: TimelineDayBucket[];
      }
    >();
    for (const day of days) {
      const weekStart = startOfIsoWeek(day.dateMs);
      const weekKey = `W:${formatLocalDateKey(weekStart)}`;
      const existing = groups.get(weekKey);
      if (existing) existing.days.push(day);
      else groups.set(weekKey, { weekKey, days: [day] });
    }
    const buckets: TimelineChartBucket[] = [];
    for (const group of groups.values()) {
      const first = group.days[0];
      const last = group.days[group.days.length - 1];
      const startMs = first.dateMs;
      const endMs = endOfLocalDay(last.dateMs);
      let tasksCompleted = 0;
      let tasksCreated = 0;
      let tasksUpdated = 0;
      let sessionsCount = 0;
      let sessionsErrored = 0;
      let costMicroUsd = 0;
      let durationMs = 0;
      for (const d of group.days) {
        tasksCompleted += d.tasksCompleted;
        tasksCreated += d.tasksCreated;
        tasksUpdated += d.tasksUpdated;
        sessionsCount += d.sessionsCount;
        sessionsErrored += d.sessionsErrored;
        costMicroUsd += d.costMicroUsd;
        durationMs += d.durationMs;
      }
      const sameMonth = first.monthShort === last.monthShort;
      const shortRange = sameMonth
        ? `${first.monthShort} ${first.dayNumber}–${last.dayNumber}`
        : `${first.monthShort} ${first.dayNumber}–${last.monthShort} ${last.dayNumber}`;
      buckets.push({
        key: group.weekKey,
        startMs,
        endMs,
        dayKey: first.dayKey,
        label: `Week of ${shortRange}`,
        shortLabel: shortRange,
        isToday: group.days.some((d) => d.isToday),
        isCurrentBucket: nowMs >= startMs && nowMs <= endMs,
        isFuture: startMs > nowMs,
        tasksCompleted,
        tasksCreated,
        tasksUpdated,
        sessionsCount,
        sessionsErrored,
        costMicroUsd,
        durationMs,
      });
    }
    return buckets;
  }

  // Sub-day divisions: "hour" (stepHours = 1) or "4h" (stepHours = 4)
  const stepHours = division === "hour" ? 1 : 4;
  const scopedDays = focusDayKey ? days.filter((d) => d.dayKey === focusDayKey) : days;
  const targetDays = scopedDays.length > 0 ? scopedDays : days;
  const buckets: TimelineChartBucket[] = [];

  for (const day of targetDays) {
    const base = new Date(day.dateMs);
    const y = base.getFullYear();
    const m = base.getMonth();
    const dd = base.getDate();

    const dayBuckets: TimelineChartBucket[] = [];
    const slotCount = 24 / stepHours;

    for (let slot = 0; slot < slotCount; slot += 1) {
      const startHour = slot * stepHours;
      const endHour = startHour + stepHours;
      const rawStartMs = new Date(y, m, dd, startHour, 0, 0, 0).getTime();
      const rawEndMs =
        endHour >= 24
          ? new Date(y, m, dd, 23, 59, 59, 999).getTime()
          : new Date(y, m, dd, endHour, 0, 0, 0).getTime() - 1;
      // Guard against DST spring-forward where a nonexistent wall-clock hour (e.g. 02:00)
      // would otherwise yield rawEndMs < rawStartMs.
      const skippedDstSlot = rawEndMs < rawStartMs;
      const startMs = rawStartMs;
      const endMs = skippedDstSlot ? startMs : rawEndMs;
      const timeRangeLabel = `${pad2(startHour)}:00–${pad2(endHour)}:00`;
      const shortLabel = stepHours === 1 ? pad2(startHour) : `${pad2(startHour)}–${pad2(endHour)}`;

      dayBuckets.push({
        key: `${day.dayKey}T${pad2(startHour)}${stepHours > 1 ? `-${pad2(endHour)}` : ""}`,
        startMs,
        endMs,
        dayKey: day.dayKey,
        label: `${day.weekdayShort}, ${day.monthShort} ${day.dayNumber} · ${timeRangeLabel}`,
        shortLabel,
        dayBoundaryLabel: slot === 0 ? `${day.weekdayShort} ${day.dayNumber}` : undefined,
        isToday: day.isToday,
        isCurrentBucket: !skippedDstSlot && nowMs >= startMs && nowMs <= endMs,
        isFuture: startMs > nowMs,
        tasksCompleted: 0,
        tasksCreated: 0,
        tasksUpdated: 0,
        sessionsCount: 0,
        sessionsErrored: 0,
        costMicroUsd: 0,
        durationMs: 0,
      });
    }

    for (const item of day.tasks) {
      const h = new Date(item.eventAtMs).getHours();
      const slot = Math.min(slotCount - 1, Math.floor(h / stepHours));
      const b = dayBuckets[slot];
      if (b) {
        if (item.eventKind === "completed") b.tasksCompleted += 1;
        else if (item.eventKind === "created") b.tasksCreated += 1;
        else if (item.eventKind === "updated") b.tasksUpdated += 1;
      }
      if (item.createdSameDay && item.eventKind !== "created") {
        const ch = new Date(item.createdAtMs).getHours();
        const cSlot = Math.min(slotCount - 1, Math.floor(ch / stepHours));
        const cb = dayBuckets[cSlot];
        if (cb) cb.tasksCreated += 1;
      }
    }

    for (const session of day.sessions) {
      const h = new Date(session.eventAtMs).getHours();
      const slot = Math.min(slotCount - 1, Math.floor(h / stepHours));
      const b = dayBuckets[slot];
      if (!b) continue;
      b.sessionsCount += 1;
      if (session.isError) b.sessionsErrored += 1;
      b.costMicroUsd += session.costMicroUsd;
      b.durationMs += session.durationMs;
    }

    for (const b of dayBuckets) buckets.push(b);
  }

  return buckets;
}

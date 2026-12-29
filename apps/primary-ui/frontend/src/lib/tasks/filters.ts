import type { SettingsProject } from "../settings-api";
import { uiStatusOf } from "./format";
import { parseAssignees, projectSubtreeIds, taskKey } from "./tree";
import {
  NO_PROJECT_VALUE,
  UNASSIGNED_VALUE,
  type EnrichedTask,
  type FilteredTasksResult,
  type TaskBodies,
  type TaskFilterState,
  type TaskIndex,
  type TaskRow,
  type TaskSort,
  type TaskSortColumn,
  type TaskUiStatus,
  type TaskViewMode,
  type UpdatedWindow,
} from "./types";

export const TASK_VIEW_MODE_STORAGE_KEY = "adi:tasks:view-mode";

export function loadTaskViewMode(): TaskViewMode {
  try {
    if (typeof window !== "undefined" && window.localStorage) {
      const stored = window.localStorage.getItem(TASK_VIEW_MODE_STORAGE_KEY);
      if (stored === "list" || stored === "board" || stored === "gantt") return stored;
    }
  } catch {
    // Ignore storage access errors (private browsing / sandbox).
  }
  return "list";
}

/** Views where showing all statuses (including blocked) by default gives the full picture. */
export function isWideStatusViewMode(mode: TaskViewMode): boolean {
  return mode === "board" || mode === "gantt";
}

export function saveTaskViewMode(mode: TaskViewMode): void {
  try {
    if (typeof window !== "undefined" && window.localStorage) {
      window.localStorage.setItem(TASK_VIEW_MODE_STORAGE_KEY, mode);
    }
  } catch {
    // Ignore storage access errors.
  }
}

export const defaultTaskSort: TaskSort = { column: "updated", direction: "desc" };

export function toggleTaskSort(current: TaskSort, column: TaskSortColumn): TaskSort {
  if (current.column === column) {
    return { column, direction: current.direction === "asc" ? "desc" : "asc" };
  }
  return { column, direction: column === "task" ? "asc" : "desc" };
}

export const DEFAULT_DONE_MAX_AGE_DAYS = 30;
export const DEFAULT_ARCHIVED_MAX_AGE_DAYS = 7;
export const DEFAULT_DONE_MAX_AGE_SECS = DEFAULT_DONE_MAX_AGE_DAYS * 86_400;
export const DEFAULT_ARCHIVED_MAX_AGE_SECS = DEFAULT_ARCHIVED_MAX_AGE_DAYS * 86_400;

/** Last activity timestamp in Unix seconds (`updated_at` falling back to `created_at`). */
export function taskLastActivitySec(row: Pick<TaskRow, "updated_at" | "created_at">): number {
  return row.updated_at || row.created_at;
}

/**
 * Returns `true` when a task should be hidden by the default closed-task age filter:
 * - `done` tasks with last activity older than 30 days (or missing/invalid timestamp <= 0)
 * - `archived` tasks with last activity older than 7 days (or missing/invalid timestamp <= 0)
 * - `open` and `blocked` tasks are never hidden.
 */
export function isHiddenByDefaultAge(
  row: Pick<TaskRow, "status" | "effective" | "updated_at" | "created_at">,
  nowSec = Math.floor(Date.now() / 1000),
  uiStatus?: TaskUiStatus,
): boolean {
  const status = uiStatus ?? uiStatusOf(row);
  if (status !== "done" && status !== "archived") return false;
  const lastActivity = taskLastActivitySec(row);
  if (!Number.isFinite(lastActivity) || lastActivity <= 0) return true;
  const maxAgeSecs =
    status === "archived" ? DEFAULT_ARCHIVED_MAX_AGE_SECS : DEFAULT_DONE_MAX_AGE_SECS;
  return nowSec - lastActivity > maxAgeSecs;
}

/**
 * Filters a list of tasks using the default closed-task age rule (`done` > 30d, `archived` > 7d),
 * returning both the visible subset and how many older closed tasks were hidden.
 */
export function filterTasksByDefaultAge<
  T extends Pick<TaskRow, "status" | "effective" | "updated_at" | "created_at">,
>(
  tasks: readonly T[],
  options: { showOlderClosed?: boolean; nowSec?: number } = {},
): { visible: T[]; hiddenCount: number } {
  const { showOlderClosed = false, nowSec = Math.floor(Date.now() / 1000) } = options;
  if (showOlderClosed) {
    return { visible: [...tasks], hiddenCount: 0 };
  }
  const visible: T[] = [];
  let hiddenCount = 0;
  for (const task of tasks) {
    if (isHiddenByDefaultAge(task, nowSec)) {
      hiddenCount += 1;
    } else {
      visible.push(task);
    }
  }
  return { visible, hiddenCount };
}

export const defaultTaskFilters: TaskFilterState = {
  project: "all",
  statuses: ["open"],
  assignee: "all",
  updated: "all",
  hasSubtasks: "all",
  hasConversations: "all",
  tag: "all",
  extra: "all",
  search: "",
  showOlderClosed: false,
};

export function isDefaultStatusFilter(statuses: readonly TaskUiStatus[]): boolean {
  return statuses.length === 1 && statuses[0] === "open";
}

export function toggleStatusFilter(
  current: readonly TaskUiStatus[],
  status: TaskUiStatus,
): TaskUiStatus[] {
  return current.includes(status)
    ? current.filter((item) => item !== status)
    : [...current, status];
}

const UPDATED_WINDOW_SECS: Record<Exclude<UpdatedWindow, "all">, number> = {
  "1h": 3600,
  "24h": 86400,
  "7d": 7 * 86400,
  "30d": 30 * 86400,
};

export function hasActiveExtraFilters(filters: TaskFilterState): boolean {
  return (
    filters.project !== "all" ||
    !isDefaultStatusFilter(filters.statuses) ||
    filters.assignee !== "all" ||
    filters.updated !== "all" ||
    filters.hasSubtasks !== "all" ||
    filters.hasConversations !== "all" ||
    filters.tag !== "all" ||
    filters.extra !== "all" ||
    filters.search.trim().length > 0 ||
    filters.showOlderClosed
  );
}

/**
 * A task's details as far as they are loaded, to look for something in. `bodies` are read once and
 * can be older than the task, so they stay apart from the rows, which are shown and edited.
 */
export function searchableDetails(row: TaskRow, bodies?: TaskBodies): string {
  return (row.details === undefined ? bodies?.[taskKey(row.source, row.id)] : row.details) ?? "";
}

export function filterTasks(
  index: TaskIndex,
  focusId: string | null,
  filters: TaskFilterState,
  nowSec = Math.floor(Date.now() / 1000),
  sort: TaskSort = defaultTaskSort,
  projects: readonly SettingsProject[] = [],
  bodies?: TaskBodies,
): FilteredTasksResult {
  const search = filters.search.trim().toLowerCase();
  // When searching at the top level, search across all tasks so deep subtasks are reachable by ID/title.
  const searchingAllLevels = !focusId && search.length > 0;
  const rawScope = searchingAllLevels
    ? Array.from(index.byId.values())
    : (index.childrenByParent.get(focusId) ?? []);
  const matchingProjects =
    !focusId && filters.project !== "all" && filters.project !== NO_PROJECT_VALUE
      ? projectSubtreeIds(filters.project, projects)
      : null;

  const scoped: EnrichedTask[] = [];
  const hiddenOlderCounts = { all: 0, done: 0, archived: 0 };
  for (const row of rawScope) {
    const item = index.enrichedById.get(taskKey(row.source, row.id));
    if (!item) continue;

    if (!focusId && filters.project !== "all") {
      const taskProject = row.project?.trim() || "";
      if (filters.project === NO_PROJECT_VALUE) {
        if (taskProject !== "") continue;
      } else if (!matchingProjects?.has(taskProject)) {
        continue;
      }
    }

    if (filters.assignee !== "all") {
      const assignees = parseAssignees(row.assignee);
      if (filters.assignee === UNASSIGNED_VALUE) {
        if (assignees.length > 0) continue;
      } else if (!assignees.includes(filters.assignee)) {
        continue;
      }
    }

    if (filters.updated !== "all") {
      const windowSecs = UPDATED_WINDOW_SECS[filters.updated];
      const updated = taskLastActivitySec(row);
      if (updated <= 0 || nowSec - updated > windowSecs) continue;
    }

    if (filters.hasSubtasks === "yes" && !item.hasSubs) continue;
    if (filters.hasSubtasks === "no" && item.hasSubs) continue;

    if (filters.hasConversations === "yes" && item.chats === 0) continue;
    if (filters.hasConversations === "no" && item.chats > 0) continue;

    if (filters.tag !== "all") {
      if ((row.tag?.trim() || "") !== filters.tag) continue;
    }

    if (filters.extra === "needs_input" && !(row.status === "open" && row.output_schema != null)) {
      continue;
    }
    if (filters.extra === "gave_up" && !row.give_up_reason) {
      continue;
    }

    if (search) {
      const haystack =
        `${row.id} ${row.title} ${row.project ?? ""} ${row.tag ?? ""} ${row.assignee ?? ""} ${row.source ?? ""} ${searchableDetails(row, bodies)}`.toLowerCase();
      if (!haystack.includes(search)) continue;
    }

    if (!filters.showOlderClosed && isHiddenByDefaultAge(row, nowSec, item.uiStatus)) {
      if (item.uiStatus === "done") hiddenOlderCounts.done += 1;
      else if (item.uiStatus === "archived") hiddenOlderCounts.archived += 1;
      hiddenOlderCounts.all += 1;
      continue;
    }

    scoped.push(item);
  }

  const counts = { all: 0, open: 0, blocked: 0, done: 0, archived: 0 };
  for (const item of scoped) {
    counts[item.uiStatus] += 1;
    // Keep `All` focused on active + done work when archived isn't specifically selected,
    // unless the user filters to archived. Actually count non-archived in All when archived exists,
    // or include everything so tab counts sum cleanly — summing all statuses matches Main.dc.html.
    counts.all += 1;
  }

  const matched =
    filters.statuses.length === 0
      ? scoped
      : scoped.filter((item) => filters.statuses.includes(item.uiStatus));

  const dir = sort.direction === "asc" ? 1 : -1;
  matched.sort((a, b) => {
    let cmp = 0;
    switch (sort.column) {
      case "task":
        cmp = a.row.title.localeCompare(b.row.title, undefined, { sensitivity: "base" });
        break;
      case "subtasks":
        cmp = a.subsTotal - b.subsTotal || a.subsDone - b.subsDone;
        break;
      case "chats":
        cmp = a.chats - b.chats;
        break;
      case "updated": {
        const aTime = a.row.updated_at || a.row.created_at;
        const bTime = b.row.updated_at || b.row.created_at;
        cmp = aTime - bTime || a.row.created_at - b.row.created_at;
        break;
      }
    }
    if (cmp !== 0) return cmp * dir;
    const aTime = a.row.updated_at || a.row.created_at;
    const bTime = b.row.updated_at || b.row.created_at;
    if (bTime !== aTime) return bTime - aTime;
    return a.row.id.localeCompare(b.row.id);
  });

  return { tasks: matched, counts, hiddenOlderCounts, searchingAllLevels };
}

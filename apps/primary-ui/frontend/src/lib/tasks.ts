import {
  ArchiveTaskDocument,
  CompleteTaskDocument,
  CreateTaskDocument,
  DeleteTaskDocument,
  GiveUpTaskDocument,
  ProjectsDocument,
  ReopenTaskDocument,
  TaskConversationsDocument,
  TaskDetailDocument,
  TasksDocument,
  TasksWorkspaceDocument,
  UpdateTaskDocument,
  type ProjectFieldsFragment,
  type TaskDetailQuery,
  type TaskFieldsFragment,
  type TasksWorkspaceQuery,
} from "../graphql/generated/graphql";
import { appApiBase } from "./app-api";
import { graphqlRequest, isRemoteGraphqlUnavailable } from "./graphql-client";
import { loadSettingsProjects, type SettingsProject } from "./settings-api";

export type TaskStoredStatus = "open" | "done" | "archived";
export type TaskEffectiveStatus = "ready" | "blocked" | "done" | "archived";
export type TaskUiStatus = "open" | "blocked" | "done" | "archived";

export interface TaskRow {
  id: string;
  title: string;
  details?: string | null;
  status: string;
  effective: string;
  project?: string | null;
  cwd?: string | null;
  parent?: string | null;
  tag?: string | null;
  assignee?: string | null;
  children_total: number;
  children_open: number;
  created_at: number;
  updated_at: number;
  input?: unknown;
  output_schema?: unknown;
  result?: unknown;
  give_up_reason?: string | null;
  workflow_run?: string | null;
}

export interface TasksState {
  tasks: TaskRow[];
}

export interface TasksWorkspaceState {
  tasks: TaskRow[];
  counts: Record<string, number>;
  projects: SettingsProject[];
}

export interface NewTaskInput {
  title: string;
  details?: string | null;
  project?: string | null;
  tag?: string | null;
  parent?: string | null;
  cwd?: string | null;
  assignee?: string | null;
}

export interface UpdateTaskInput {
  id: string;
  title?: string;
  details?: string;
  tag?: string;
  assignee?: string;
  cwd?: string;
  parent?: string;
}

export interface TaskConversationsState {
  counts: Record<string, number>;
}

export interface TaskConversation {
  agent: string;
  run_id: string;
  title: string;
  preview: string;
  turn_count: number;
  last_activity: number;
  running: boolean;
}

export interface TaskActivity {
  kind: "created" | "subtask" | "message" | "status" | "updated" | string;
  what: string;
  at: number;
  related_task_id?: string | null;
  agent?: string | null;
  run_id?: string | null;
}

export interface TaskDetailState {
  id: string;
  conversations: TaskConversation[];
  activity: TaskActivity[];
}

export interface EnrichedTask {
  row: TaskRow;
  uiStatus: TaskUiStatus;
  subsTotal: number;
  subsDone: number;
  subsOpen: number;
  subsPct: number;
  subsLabel: string;
  hasSubs: boolean;
  chats: number;
}

export interface TaskIndex {
  byId: Map<string, TaskRow>;
  enrichedById: Map<string, EnrichedTask>;
  childrenByParent: Map<string | null, TaskRow[]>;
}

export type UpdatedWindow = "all" | "1h" | "24h" | "7d" | "30d";
export type TriFilter = "all" | "yes" | "no";
export type ExtraFilter = "all" | "needs_input" | "gave_up";
export type OptionalTaskFilterKey =
  "updated" | "hasSubtasks" | "hasConversations" | "tag" | "extra";
export type TaskSortColumn = "task" | "subtasks" | "chats" | "updated";
export type SortDirection = "asc" | "desc";
export type TaskViewMode = "list" | "board";

export const TASK_VIEW_MODE_STORAGE_KEY = "adi:tasks:view-mode";

export function loadTaskViewMode(): TaskViewMode {
  try {
    if (typeof window !== "undefined" && window.localStorage) {
      const stored = window.localStorage.getItem(TASK_VIEW_MODE_STORAGE_KEY);
      if (stored === "list" || stored === "board") return stored;
    }
  } catch {
    // Ignore storage access errors (private browsing / sandbox).
  }
  return "list";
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

export interface ProjectOption {
  value: string;
  label: string;
  /** Full hierarchy path, e.g. "ADI / ADI Design". */
  pathLabel: string;
  depth: number;
  parent?: string | null;
  hasChildren?: boolean;
}

export interface TaskSort {
  column: TaskSortColumn;
  direction: SortDirection;
}

export const defaultTaskSort: TaskSort = { column: "updated", direction: "desc" };

export function toggleTaskSort(current: TaskSort, column: TaskSortColumn): TaskSort {
  if (current.column === column) {
    return { column, direction: current.direction === "asc" ? "desc" : "asc" };
  }
  return { column, direction: column === "task" ? "asc" : "desc" };
}

export interface TaskFilterState {
  project: string;
  /** Empty means all statuses; otherwise any task matching one of the selected statuses is shown. */
  statuses: TaskUiStatus[];
  assignee: string;
  updated: UpdatedWindow;
  hasSubtasks: TriFilter;
  hasConversations: TriFilter;
  tag: string;
  extra: ExtraFilter;
  search: string;
}

export const NO_PROJECT_VALUE = "__none__";
export const UNASSIGNED_VALUE = "__unassigned__";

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

export function uiStatusOf(task: Pick<TaskRow, "effective" | "status">): TaskUiStatus {
  switch (task.effective) {
    case "blocked":
      return "blocked";
    case "done":
      return "done";
    case "archived":
      return "archived";
    case "ready":
      return "open";
    default:
      if (task.status === "done") return "done";
      if (task.status === "archived") return "archived";
      return "open";
  }
}

export function statusLabel(status: TaskUiStatus): string {
  switch (status) {
    case "open":
      return "Open";
    case "blocked":
      return "Blocked";
    case "done":
      return "Done";
    case "archived":
      return "Archived";
  }
}

export function buildTaskIndex(
  tasks: readonly TaskRow[],
  chatCounts: Record<string, number> = {},
): TaskIndex {
  const byId = new Map<string, TaskRow>();
  for (const task of tasks) {
    byId.set(task.id, task);
  }

  const childrenByParent = new Map<string | null, TaskRow[]>();
  for (const task of tasks) {
    const parentKey = task.parent && byId.has(task.parent) ? task.parent : null;
    const list = childrenByParent.get(parentKey);
    if (list) list.push(task);
    else childrenByParent.set(parentKey, [task]);
  }

  const enrichedById = new Map<string, EnrichedTask>();
  for (const task of tasks) {
    const kids = childrenByParent.get(task.id) ?? [];
    const subsTotal = kids.length;
    let subsDone = 0;
    let subsOpen = 0;
    for (const child of kids) {
      const childStatus = uiStatusOf(child);
      if (childStatus === "done") subsDone += 1;
      else if (childStatus === "open" || childStatus === "blocked") subsOpen += 1;
    }
    const uiStatus = uiStatusOf(task);
    enrichedById.set(task.id, {
      row: task,
      uiStatus,
      subsTotal,
      subsDone,
      subsOpen,
      subsPct: subsTotal > 0 ? Math.round((subsDone / subsTotal) * 100) : 0,
      subsLabel: subsTotal > 0 ? `${subsDone}/${subsTotal}` : "",
      hasSubs: subsTotal > 0,
      chats: chatCounts[task.id] ?? 0,
    });
  }

  return { byId, enrichedById, childrenByParent };
}

/** Breadcrumb path from top-level ancestor down to `focusId`, guarded against cycles. */
export function focusBreadcrumbs(
  focusId: string | null,
  byId: ReadonlyMap<string, TaskRow>,
): TaskRow[] {
  const path: TaskRow[] = [];
  const seen = new Set<string>();
  let cursor = focusId;
  while (cursor && !seen.has(cursor)) {
    seen.add(cursor);
    const task = byId.get(cursor);
    if (!task) break;
    path.unshift(task);
    cursor = task.parent ?? null;
  }
  return path;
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
    filters.search.trim().length > 0
  );
}

export const BOARD_STATUS_ORDER: readonly TaskUiStatus[] = ["open", "blocked", "done", "archived"];

export function boardColumnsFor(
  selectedStatuses: readonly TaskUiStatus[],
  archivedCount: number,
): TaskUiStatus[] {
  if (selectedStatuses.length > 0) {
    return BOARD_STATUS_ORDER.filter((status) => selectedStatuses.includes(status));
  }
  return archivedCount > 0 ? ["open", "blocked", "done", "archived"] : ["open", "blocked", "done"];
}

export function groupTasksByStatus(
  tasks: readonly EnrichedTask[],
): Record<TaskUiStatus, EnrichedTask[]> {
  const groups: Record<TaskUiStatus, EnrichedTask[]> = {
    open: [],
    blocked: [],
    done: [],
    archived: [],
  };
  for (const item of tasks) {
    groups[item.uiStatus].push(item);
  }
  return groups;
}

export function canDropTaskInStatus(fromStatus: TaskUiStatus, targetStatus: TaskUiStatus): boolean {
  if (fromStatus === targetStatus) return false;
  // Blocked is computed from open subtasks/dependencies, not set directly.
  return targetStatus === "open" || targetStatus === "done" || targetStatus === "archived";
}

export interface FilteredTasksResult {
  tasks: EnrichedTask[];
  counts: {
    all: number;
    open: number;
    blocked: number;
    done: number;
    archived: number;
  };
  searchingAllLevels: boolean;
}

export function filterTasks(
  index: TaskIndex,
  focusId: string | null,
  filters: TaskFilterState,
  nowSec = Math.floor(Date.now() / 1000),
  sort: TaskSort = defaultTaskSort,
  projects: readonly SettingsProject[] = [],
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
  for (const row of rawScope) {
    const item = index.enrichedById.get(row.id);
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
      const assignee = row.assignee?.trim() || "";
      if (filters.assignee === UNASSIGNED_VALUE) {
        if (assignee !== "") continue;
      } else if (assignee !== filters.assignee) {
        continue;
      }
    }

    if (filters.updated !== "all") {
      const windowSecs = UPDATED_WINDOW_SECS[filters.updated];
      const updated = row.updated_at || row.created_at;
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
        `${row.id} ${row.title} ${row.project ?? ""} ${row.tag ?? ""} ${row.assignee ?? ""} ${row.details ?? ""}`.toLowerCase();
      if (!haystack.includes(search)) continue;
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

  return { tasks: matched, counts, searchingAllLevels };
}

/** Returns `projectId` and every descendant subproject ID under it, guarded against cycles. */
export function projectSubtreeIds(
  projectId: string,
  projects: readonly SettingsProject[],
): Set<string> {
  const childrenByParent = new Map<string, string[]>();
  for (const project of projects) {
    const parent = project.parent?.trim();
    if (!parent) continue;
    const list = childrenByParent.get(parent);
    if (list) list.push(project.id);
    else childrenByParent.set(parent, [project.id]);
  }
  const result = new Set<string>([projectId]);
  const stack = [projectId];
  while (stack.length > 0) {
    const current = stack.pop()!;
    for (const child of childrenByParent.get(current) ?? []) {
      if (!result.has(child)) {
        result.add(child);
        stack.push(child);
      }
    }
  }
  return result;
}

/** Builds hierarchical project options in DFS tree order (parent followed by sorted subprojects). */
export function collectProjectOptions(
  tasks: readonly TaskRow[],
  projects: readonly SettingsProject[],
): ProjectOption[] {
  const nodes = new Map<string, { id: string; name: string; parent: string | null }>();
  for (const project of projects) {
    nodes.set(project.id, {
      id: project.id,
      name: project.name || project.id,
      parent: project.parent?.trim() || null,
    });
  }
  let hasUnassignedProject = false;
  for (const task of tasks) {
    const id = task.project?.trim();
    if (!id) {
      hasUnassignedProject = true;
    } else if (!nodes.has(id)) {
      nodes.set(id, { id, name: id, parent: null });
    }
  }

  const childrenByParent = new Map<
    string | null,
    { id: string; name: string; parent: string | null }[]
  >();
  for (const node of nodes.values()) {
    // Treat an unknown parent or self-parent as top-level so no project disappears.
    const parentKey =
      node.parent && node.parent !== node.id && nodes.has(node.parent) ? node.parent : null;
    const list = childrenByParent.get(parentKey);
    if (list) list.push(node);
    else childrenByParent.set(parentKey, [node]);
  }
  for (const list of childrenByParent.values()) {
    list.sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
  }

  const options: ProjectOption[] = [
    { value: "all", label: "All projects", pathLabel: "All projects", depth: 0 },
  ];
  const visited = new Set<string>();

  function walk(parentKey: string | null, depth: number, prefix: string[]) {
    for (const node of childrenByParent.get(parentKey) ?? []) {
      if (visited.has(node.id)) continue;
      visited.add(node.id);
      const children = childrenByParent.get(node.id) ?? [];
      const path = [...prefix, node.name];
      options.push({
        value: node.id,
        label: node.name,
        pathLabel: path.join(" / "),
        depth,
        parent: parentKey,
        hasChildren: children.length > 0,
      });
      walk(node.id, depth + 1, path);
    }
  }

  walk(null, 0, []);
  // Guard against a disconnected cycle in project parent links.
  for (const node of Array.from(nodes.values()).sort((a, b) => a.name.localeCompare(b.name))) {
    if (!visited.has(node.id)) {
      visited.add(node.id);
      options.push({
        value: node.id,
        label: node.name,
        pathLabel: node.name,
        depth: 0,
        parent: null,
        hasChildren: false,
      });
    }
  }

  if (hasUnassignedProject) {
    options.push({
      value: NO_PROJECT_VALUE,
      label: "No project",
      pathLabel: "No project",
      depth: 0,
    });
  }
  return options;
}

export function collectDistinctValues(
  tasks: readonly TaskRow[],
  field: "assignee" | "tag",
): string[] {
  const set = new Set<string>();
  for (const task of tasks) {
    const value = task[field]?.trim();
    if (value) set.add(value);
  }
  return Array.from(set).sort((a, b) => a.localeCompare(b));
}

function toMs(unixSecOrMs: number): number {
  if (!Number.isFinite(unixSecOrMs) || unixSecOrMs <= 0) return 0;
  return unixSecOrMs > 10_000_000_000 ? unixSecOrMs : unixSecOrMs * 1000;
}

export function formatRelativeAge(unixSecOrMs: number, nowMs = Date.now()): string {
  const ms = toMs(unixSecOrMs);
  if (!ms) return "—";
  const diffSec = Math.max(0, Math.floor((nowMs - ms) / 1000));
  if (diffSec < 60) return "now";
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return `${mins}m`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h`;
  const days = Math.floor(hours / 24);
  if (days < 30) return `${days}d`;
  const months = Math.floor(days / 30);
  if (months < 12) return `${months}mo`;
  return `${Math.floor(months / 12)}y`;
}

export function formatTimelineStamp(unixSecOrMs: number, nowMs = Date.now()): string {
  const ms = toMs(unixSecOrMs);
  if (!ms) return "";
  const date = new Date(ms);
  const now = new Date(nowMs);
  const sameDay =
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate();
  if (sameDay) {
    return date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hour12: false });
  }
  return date.toLocaleDateString([], { month: "short", day: "numeric" });
}

export function formatFullTimestamp(unixSecOrMs: number): string {
  const ms = toMs(unixSecOrMs);
  if (!ms) return "";
  return new Date(ms).toLocaleString();
}

export class TasksApiError extends Error {
  readonly status: number;

  constructor(message: string, status: number) {
    super(message);
    this.name = "TasksApiError";
    this.status = status;
  }
}

export async function tasksRequest<T>(
  source: string | undefined,
  path: string,
  body?: unknown,
  signal?: AbortSignal,
): Promise<T> {
  const response = await fetch(`${appApiBase(source)}${path}`, {
    method: body === undefined ? "GET" : "POST",
    signal,
    ...(body === undefined
      ? {}
      : { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
  });
  let data: unknown;
  try {
    data = await response.json();
  } catch {
    data = null;
  }
  const error =
    data && typeof data === "object" && typeof (data as { error?: unknown }).error === "string"
      ? (data as { error: string }).error
      : null;
  if (!response.ok || data === null) {
    throw new TasksApiError(error ?? "The tasks request failed. Try again.", response.status);
  }
  return data as T;
}

export const tasksWorkspaceKey = (source?: string) => ["tasks-workspace", source ?? ""] as const;
export const tasksKey = (source?: string) => ["tasks", source ?? ""] as const;
export const taskConversationsKey = (source?: string) =>
  ["tasks-conversations", source ?? ""] as const;
export const taskDetailKey = (source: string | undefined, id: string | null) =>
  ["tasks-detail", source ?? "", id ?? ""] as const;
export const taskProjectsKey = (source?: string) => ["tasks-projects", source ?? ""] as const;

function mapTaskFragment(task: TaskFieldsFragment): TaskRow {
  return {
    id: task.id,
    title: task.title,
    details: task.details,
    status: task.status,
    effective: task.effective,
    project: task.project,
    cwd: task.cwd,
    parent: task.parent,
    tag: task.tag,
    assignee: task.assignee,
    children_total: task.childrenTotal,
    children_open: task.childrenOpen,
    created_at: task.createdAt,
    updated_at: task.updatedAt,
    input: task.input,
    output_schema: task.outputSchema,
    result: task.result,
    give_up_reason: task.giveUpReason,
    workflow_run: task.workflowRun,
  };
}

function mapProjectFragment(project: ProjectFieldsFragment): SettingsProject {
  return {
    id: project.id,
    name: project.name,
    parent: project.parent,
    archived_at: project.archivedAt,
  };
}

/** Map a `TasksWorkspace` GraphQL response into the UI workspace state. */
export function mapTasksWorkspace(data: TasksWorkspaceQuery): TasksWorkspaceState {
  const counts: Record<string, number> = {};
  for (const entry of data.taskConversations) {
    counts[entry.taskId] = entry.count;
  }
  return {
    tasks: data.tasks.map(mapTaskFragment),
    counts,
    projects: data.projects.map(mapProjectFragment),
  };
}

/** Map a `TaskDetail` GraphQL response into the UI detail state. */
export function mapTaskDetail(data: TaskDetailQuery): TaskDetailState {
  const { taskDetail } = data;
  return {
    id: taskDetail.id,
    conversations: taskDetail.conversations.map((c) => ({
      agent: c.agent,
      run_id: c.runId,
      title: c.title,
      preview: c.preview,
      turn_count: c.turnCount,
      last_activity: c.lastActivity,
      running: c.running,
    })),
    activity: taskDetail.activity.map((a) => ({
      kind: a.kind,
      what: a.what,
      at: a.at,
      related_task_id: a.relatedTaskId,
      agent: a.agent,
      run_id: a.runId,
    })),
  };
}

/** Load tasks, linked conversation counts, and projects in a single GraphQL request. */
export const loadTasksWorkspace =
  (source?: string) =>
  async ({ signal }: { signal: AbortSignal }): Promise<TasksWorkspaceState> => {
    try {
      const data = await graphqlRequest(source, TasksWorkspaceDocument, undefined, signal);
      return mapTasksWorkspace(data);
    } catch (cause) {
      if (isRemoteGraphqlUnavailable(source, cause)) {
        const [tasksRes, conversationsRes, projects] = await Promise.all([
          tasksRequest<TasksState>(source, "/tasks", undefined, signal),
          loadTaskConversations(source)({ signal }),
          loadSettingsProjects(source)({ signal }),
        ]);
        return {
          tasks: tasksRes.tasks,
          counts: conversationsRes.counts,
          projects,
        };
      }
      throw cause;
    }
  };

export const loadTasks =
  (source?: string) =>
  async ({ signal }: { signal: AbortSignal }): Promise<TasksState> => {
    try {
      const data = await graphqlRequest(source, TasksDocument, undefined, signal);
      return { tasks: data.tasks.map(mapTaskFragment) };
    } catch (cause) {
      // Older paired machines may not expose /api/graphql yet.
      if (isRemoteGraphqlUnavailable(source, cause)) {
        return tasksRequest<TasksState>(source, "/tasks", undefined, signal);
      }
      throw cause;
    }
  };

export const loadTaskConversations =
  (source?: string) =>
  async ({ signal }: { signal: AbortSignal }): Promise<TaskConversationsState> => {
    try {
      const data = await graphqlRequest(source, TaskConversationsDocument, undefined, signal);
      const counts: Record<string, number> = {};
      for (const entry of data.taskConversations) {
        counts[entry.taskId] = entry.count;
      }
      return { counts };
    } catch (cause) {
      if (isRemoteGraphqlUnavailable(source, cause)) {
        try {
          return await tasksRequest<TaskConversationsState>(
            source,
            "/tasks/conversations",
            undefined,
            signal,
          );
        } catch (restCause) {
          if (restCause instanceof TasksApiError && restCause.status === 404) return { counts: {} };
          throw restCause;
        }
      }
      throw cause;
    }
  };

export const loadTaskDetail =
  (source: string | undefined, id: string) =>
  async ({ signal }: { signal: AbortSignal }): Promise<TaskDetailState> => {
    try {
      const data = await graphqlRequest(source, TaskDetailDocument, { id }, signal);
      return mapTaskDetail(data);
    } catch (cause) {
      if (isRemoteGraphqlUnavailable(source, cause)) {
        try {
          return await tasksRequest<TaskDetailState>(
            source,
            `/tasks/detail?id=${encodeURIComponent(id)}`,
            undefined,
            signal,
          );
        } catch (restCause) {
          if (restCause instanceof TasksApiError && restCause.status === 404) {
            return { id, conversations: [], activity: [] };
          }
          throw restCause;
        }
      }
      throw cause;
    }
  };

export async function createTask(
  source: string | undefined,
  input: NewTaskInput,
): Promise<TasksState> {
  try {
    const data = await graphqlRequest(source, CreateTaskDocument, { input });
    return { tasks: data.createTask.map(mapTaskFragment) };
  } catch (cause) {
    if (isRemoteGraphqlUnavailable(source, cause)) {
      return tasksRequest<TasksState>(source, "/tasks/create", input);
    }
    throw cause;
  }
}

export async function updateTask(
  source: string | undefined,
  input: UpdateTaskInput,
): Promise<TasksState> {
  try {
    const data = await graphqlRequest(source, UpdateTaskDocument, { input });
    return { tasks: data.updateTask.map(mapTaskFragment) };
  } catch (cause) {
    if (isRemoteGraphqlUnavailable(source, cause)) {
      return tasksRequest<TasksState>(source, "/tasks/update", input);
    }
    throw cause;
  }
}

export async function completeTask(
  source: string | undefined,
  id: string,
  result?: unknown,
): Promise<TasksState> {
  try {
    const data = await graphqlRequest(
      source,
      CompleteTaskDocument,
      result === undefined ? { id } : { id, result },
    );
    return { tasks: data.completeTask.map(mapTaskFragment) };
  } catch (cause) {
    if (isRemoteGraphqlUnavailable(source, cause)) {
      return tasksRequest<TasksState>(
        source,
        "/tasks/complete",
        result === undefined ? { id } : { id, result },
      );
    }
    throw cause;
  }
}

export async function reopenTask(source: string | undefined, id: string): Promise<TasksState> {
  try {
    const data = await graphqlRequest(source, ReopenTaskDocument, { id });
    return { tasks: data.reopenTask.map(mapTaskFragment) };
  } catch (cause) {
    if (isRemoteGraphqlUnavailable(source, cause)) {
      return tasksRequest<TasksState>(source, "/tasks/reopen", { id });
    }
    throw cause;
  }
}

export async function archiveTask(
  source: string | undefined,
  id: string,
  cascade = false,
): Promise<TasksState> {
  try {
    const data = await graphqlRequest(source, ArchiveTaskDocument, { id, cascade });
    return { tasks: data.archiveTask.map(mapTaskFragment) };
  } catch (cause) {
    if (isRemoteGraphqlUnavailable(source, cause)) {
      return tasksRequest<TasksState>(source, "/tasks/archive", { id, cascade });
    }
    throw cause;
  }
}

export async function giveUpTask(
  source: string | undefined,
  id: string,
  reason: string,
): Promise<TasksState> {
  try {
    const data = await graphqlRequest(source, GiveUpTaskDocument, { id, reason });
    return { tasks: data.giveUpTask.map(mapTaskFragment) };
  } catch (cause) {
    if (isRemoteGraphqlUnavailable(source, cause)) {
      return tasksRequest<TasksState>(source, "/tasks/give-up", { id, reason });
    }
    throw cause;
  }
}

export async function deleteTask(source: string | undefined, id: string): Promise<TasksState> {
  try {
    const data = await graphqlRequest(source, DeleteTaskDocument, { id });
    return { tasks: data.deleteTask.map(mapTaskFragment) };
  } catch (cause) {
    if (isRemoteGraphqlUnavailable(source, cause)) {
      return tasksRequest<TasksState>(source, "/tasks/delete", { id });
    }
    throw cause;
  }
}

export const loadTaskProjects =
  (source?: string) =>
  async ({ signal }: { signal: AbortSignal }): Promise<SettingsProject[]> => {
    try {
      const data = await graphqlRequest(source, ProjectsDocument, undefined, signal);
      return data.projects.map(mapProjectFragment);
    } catch (cause) {
      if (isRemoteGraphqlUnavailable(source, cause)) {
        return loadSettingsProjects(source)({ signal });
      }
      throw cause;
    }
  };

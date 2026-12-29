import type { SettingsProject } from "../settings-api";

export type TaskStoredStatus = "open" | "done" | "archived";
export type TaskEffectiveStatus = "ready" | "blocked" | "done" | "archived";
export type TaskUiStatus = "open" | "blocked" | "done" | "archived";

export interface TaskRow {
  id: string;
  /** Fleet node petname when loaded from a paired machine; `undefined` means this machine. */
  source?: string;
  title: string;
  /**
   * Null when the task has none. Undefined, like `input` and `result`, on a row whose list left them
   * out: what the task holds is not known then, so it must be shown and edited from a `WholeTaskRow`.
   */
  details?: string | null;
  status: string;
  effective: string;
  project?: string | null;
  cwd?: string | null;
  parent?: string | null;
  blocked_by?: string[];
  blocks?: string[];
  tag?: string | null;
  assignee?: string | null;
  children_total: number;
  children_open: number;
  blocked_by_open?: number;
  start_at?: number | null;
  due_at?: number | null;
  created_at: number;
  updated_at: number;
  input?: unknown;
  output_schema?: unknown;
  result?: unknown;
  give_up_reason?: string | null;
  workflow_run?: string | null;
}

/** A task with everything it holds, as a node without GraphQL lists it and `loadTask` reads one. */
export interface WholeTaskRow extends TaskRow {
  details: string | null;
}

/** Each task's details by its id, `""` for one without: a list to search through, not to show. */
export type TaskBodies = Record<string, string>;

export interface TasksState {
  tasks: TaskRow[];
}

export interface TasksWorkspaceState {
  tasks: TaskRow[];
  counts: Record<string, number>;
  runningAgents: Record<string, string[]>;
  projects: SettingsProject[];
}

export interface NewTaskInput {
  title: string;
  details?: string | null;
  project?: string | null;
  tag?: string | null;
  parent?: string | null;
  blocked_by?: string[];
  cwd?: string | null;
  assignee?: string | null;
  start_at?: number | null;
  due_at?: number | null;
}

export interface UpdateTaskInput {
  id: string;
  title?: string;
  details?: string;
  tag?: string;
  assignee?: string;
  cwd?: string;
  parent?: string;
  blocked_by?: string[];
  start_at?: number | null;
  due_at?: number | null;
}

export interface TaskConversationsState {
  counts: Record<string, number>;
  running_agents?: Record<string, string[]>;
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

export interface TaskComment {
  id: string;
  task_id: string;
  author?: string | null;
  body: string;
  created_at: number;
}

export interface TaskCommentsState {
  id: string;
  comments: TaskComment[];
}

export interface TaskDetailState {
  id: string;
  conversations: TaskConversation[];
  activity: TaskActivity[];
  comments: TaskComment[];
}

export interface EnrichedTask {
  /** Globally unique key across machines (`taskKey(row.source, row.id)`). */
  key: string;
  row: TaskRow;
  uiStatus: TaskUiStatus;
  subsTotal: number;
  subsDone: number;
  subsOpen: number;
  subsPct: number;
  subsLabel: string;
  hasSubs: boolean;
  blockedByCount: number;
  blockedByOpen: number;
  blocksCount: number;
  chats: number;
  runningAgents: string[];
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
export type TaskViewMode = "list" | "board" | "gantt";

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
  /**
   * When false (default), done tasks older than 30 days and archived tasks older than 7 days
   * are hidden. When true, older done and archived tasks are included.
   */
  showOlderClosed: boolean;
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
  /** Count of done (>30d) and archived (>7d) tasks hidden by the default age rule in the current scope. */
  hiddenOlderCounts: {
    all: number;
    done: number;
    archived: number;
  };
  searchingAllLevels: boolean;
}

export const NO_PROJECT_VALUE = "__none__";
export const UNASSIGNED_VALUE = "__unassigned__";

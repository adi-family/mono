import {
  AddTaskBlockerDocument,
  AddTaskCommentDocument,
  ArchiveTaskDocument,
  CompleteTaskDocument,
  CreateTaskDocument,
  DeleteTaskCommentDocument,
  DeleteTaskDocument,
  GiveUpTaskDocument,
  LegacyTasksWorkspaceDocument,
  ProjectsDocument,
  RemoveTaskBlockerDocument,
  ReopenTaskDocument,
  TaskBodiesDocument,
  TaskByIdDocument,
  TaskConversationsDocument,
  TaskDetailDocument,
  TasksDocument,
  TasksWorkspaceDocument,
  UpdateTaskDocument,
  type LegacyTasksWorkspaceQuery,
  type ProjectFieldsFragment,
  type TaskByIdQuery,
  type TaskDetailQuery,
  type TaskListFieldsFragment,
  type TasksWorkspaceQuery,
} from "../../graphql/generated/graphql";
import { formatAdiRefsAsText } from "../adi-refs";
import { appApiBase } from "../app-api";
import { GraphqlApiError, graphqlRequest, isRemoteGraphqlUnavailable } from "../graphql-client";
import { loadSettingsProjects, type SettingsProject } from "../settings-api";
import type {
  NewTaskInput,
  TaskBodies,
  TaskComment,
  TaskCommentsState,
  TaskConversationsState,
  TaskDetailState,
  TaskRow,
  TasksState,
  TasksWorkspaceState,
  UpdateTaskInput,
  WholeTaskRow,
} from "./types";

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
/** A `WholeTaskRow`. An action refreshes it with the other `tasks-detail` reads. */
export const wholeTaskKey = (source: string | undefined, id: string | null) =>
  ["tasks-detail", source ?? "", "whole", id ?? ""] as const;
export const taskBodiesKey = (source?: string) => ["tasks-bodies", source ?? ""] as const;
export const taskProjectsKey = (source?: string) => ["tasks-projects", source ?? ""] as const;

function normalizeTaskRow<T extends TaskRow>(task: T): T {
  return {
    ...task,
    blocked_by: Array.isArray(task.blocked_by) ? task.blocked_by : [],
    blocks: Array.isArray(task.blocks) ? task.blocks : [],
    blocked_by_open: typeof task.blocked_by_open === "number" ? task.blocked_by_open : 0,
    start_at: typeof task.start_at === "number" ? task.start_at : null,
    due_at: typeof task.due_at === "number" ? task.due_at : null,
  };
}

function normalizeTasksState(state: TasksState): TasksState {
  return { tasks: state.tasks.map(normalizeTaskRow) };
}

/** Leaves the keys of what a list does not ask for out, so that they read as not loaded. */
function mapTaskFragment(task: TaskListFieldsFragment): TaskRow {
  return {
    id: task.id,
    title: task.title,
    status: task.status,
    effective: task.effective,
    project: task.project,
    cwd: task.cwd,
    parent: task.parent,
    blocked_by: Array.isArray(task.blockedBy) ? task.blockedBy : [],
    blocks: Array.isArray(task.blocks) ? task.blocks : [],
    tag: task.tag,
    assignee: task.assignee,
    children_total: task.childrenTotal,
    children_open: task.childrenOpen,
    blocked_by_open: typeof task.blockedByOpen === "number" ? task.blockedByOpen : 0,
    start_at: typeof task.startAt === "number" ? task.startAt : null,
    due_at: typeof task.dueAt === "number" ? task.dueAt : null,
    created_at: task.createdAt,
    updated_at: task.updatedAt,
    output_schema: task.outputSchema,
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

function isUnknownRunningAgentsField(cause: unknown): boolean {
  return (
    cause instanceof GraphqlApiError &&
    /unknown field.*runningAgents|cannot query field.*runningAgents/i.test(cause.message)
  );
}

/** Map a `TasksWorkspace` GraphQL response into the UI workspace state. */
export function mapTasksWorkspace(
  data: TasksWorkspaceQuery | LegacyTasksWorkspaceQuery,
): TasksWorkspaceState {
  const counts: Record<string, number> = {};
  const runningAgents: Record<string, string[]> = {};
  for (const entry of data.taskConversations) {
    counts[entry.taskId] = entry.count;
    const running = "runningAgents" in entry ? entry.runningAgents : undefined;
    if (Array.isArray(running) && running.length > 0) {
      runningAgents[entry.taskId] = running;
    }
  }
  return {
    tasks: data.tasks.map(mapTaskFragment),
    counts,
    runningAgents,
    projects: data.projects.map(mapProjectFragment),
  };
}

/** Map a `TaskById` GraphQL response into the task, or null if the node has no such task. */
export function mapWholeTask({ task }: TaskByIdQuery): WholeTaskRow | null {
  if (!task) return null;
  return {
    ...mapTaskFragment(task),
    details: task.details,
    input: task.input,
    result: task.result,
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
      title: formatAdiRefsAsText(c.title).trim().replace(/\s+/g, " "),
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
    comments: (taskDetail.comments ?? []).map((c) => ({
      id: c.id,
      task_id: c.taskId,
      author: c.author,
      body: c.body,
      created_at: c.createdAt,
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
      if (isUnknownRunningAgentsField(cause)) {
        const data = await graphqlRequest(source, LegacyTasksWorkspaceDocument, undefined, signal);
        return mapTasksWorkspace(data);
      }
      if (isRemoteGraphqlUnavailable(source, cause)) {
        const [tasksRes, conversationsRes, projects] = await Promise.all([
          tasksRequest<TasksState>(source, "/tasks", undefined, signal),
          loadTaskConversations(source)({ signal }),
          loadSettingsProjects(source)({ signal }),
        ]);
        return {
          tasks: tasksRes.tasks.map(normalizeTaskRow),
          counts: conversationsRes.counts,
          runningAgents: conversationsRes.running_agents ?? {},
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
        return normalizeTasksState(
          await tasksRequest<TasksState>(source, "/tasks", undefined, signal),
        );
      }
      throw cause;
    }
  };

/** Reads one task with its details, input and result, or null if the node has no such task. */
export const loadTask =
  (source: string | undefined, id: string) =>
  async ({ signal }: { signal: AbortSignal }): Promise<WholeTaskRow | null> => {
    try {
      return mapWholeTask(await graphqlRequest(source, TaskByIdDocument, { id }, signal));
    } catch (cause) {
      if (isRemoteGraphqlUnavailable(source, cause)) {
        const { tasks } = await tasksRequest<TasksState>(source, "/tasks", undefined, signal);
        const task = tasks.find((candidate) => candidate.id === id);
        return task ? normalizeTaskRow({ ...task, details: task.details ?? null }) : null;
      }
      throw cause;
    }
  };

/** Reads the details of every task, several times the size of the list, to search through. */
export const loadTaskBodies =
  (source?: string) =>
  async ({ signal }: { signal: AbortSignal }): Promise<TaskBodies> => {
    const byId = (tasks: readonly Pick<TaskRow, "id" | "details">[]): TaskBodies =>
      Object.fromEntries(tasks.map((task) => [task.id, task.details ?? ""]));
    try {
      return byId((await graphqlRequest(source, TaskBodiesDocument, undefined, signal)).tasks);
    } catch (cause) {
      if (isRemoteGraphqlUnavailable(source, cause)) {
        return byId((await tasksRequest<TasksState>(source, "/tasks", undefined, signal)).tasks);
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
      const running_agents: Record<string, string[]> = {};
      for (const entry of data.taskConversations) {
        counts[entry.taskId] = entry.count;
        if (Array.isArray(entry.runningAgents) && entry.runningAgents.length > 0) {
          running_agents[entry.taskId] = entry.runningAgents;
        }
      }
      return { counts, running_agents };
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
          const rest = await tasksRequest<Partial<TaskDetailState> & { id: string }>(
            source,
            `/tasks/detail?id=${encodeURIComponent(id)}`,
            undefined,
            signal,
          );
          return {
            id: rest.id,
            conversations: (rest.conversations ?? []).map((c) => ({
              ...c,
              title: formatAdiRefsAsText(c.title).trim().replace(/\s+/g, " "),
            })),
            activity: rest.activity ?? [],
            comments: rest.comments ?? [],
          };
        } catch (restCause) {
          if (restCause instanceof TasksApiError && restCause.status === 404) {
            return { id, conversations: [], activity: [], comments: [] };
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
    const { blocked_by, start_at, due_at, ...rest } = input;
    const gqlInput = {
      ...rest,
      ...(blocked_by !== undefined ? { blockedBy: blocked_by } : {}),
      ...(start_at !== undefined ? { startAt: start_at } : {}),
      ...(due_at !== undefined ? { dueAt: due_at } : {}),
    };
    const data = await graphqlRequest(source, CreateTaskDocument, { input: gqlInput });
    return { tasks: data.createTask.map(mapTaskFragment) };
  } catch (cause) {
    if (isRemoteGraphqlUnavailable(source, cause)) {
      return normalizeTasksState(await tasksRequest<TasksState>(source, "/tasks/create", input));
    }
    throw cause;
  }
}

export async function updateTask(
  source: string | undefined,
  input: UpdateTaskInput,
): Promise<TasksState> {
  try {
    const { blocked_by, start_at, due_at, ...rest } = input;
    const gqlInput = {
      ...rest,
      ...(blocked_by !== undefined ? { blockedBy: blocked_by } : {}),
      ...(start_at !== undefined ? { startAt: start_at } : {}),
      ...(due_at !== undefined ? { dueAt: due_at } : {}),
    };
    const data = await graphqlRequest(source, UpdateTaskDocument, { input: gqlInput });
    return { tasks: data.updateTask.map(mapTaskFragment) };
  } catch (cause) {
    if (isRemoteGraphqlUnavailable(source, cause)) {
      return normalizeTasksState(await tasksRequest<TasksState>(source, "/tasks/update", input));
    }
    throw cause;
  }
}

export async function addTaskBlocker(
  source: string | undefined,
  id: string,
  blockerId: string,
): Promise<TasksState> {
  try {
    const data = await graphqlRequest(source, AddTaskBlockerDocument, { id, blockerId });
    return { tasks: data.addTaskBlocker.map(mapTaskFragment) };
  } catch (cause) {
    if (isRemoteGraphqlUnavailable(source, cause)) {
      return normalizeTasksState(
        await tasksRequest<TasksState>(source, "/tasks/blockers/add", {
          id,
          blocker_id: blockerId,
        }),
      );
    }
    throw cause;
  }
}

export async function removeTaskBlocker(
  source: string | undefined,
  id: string,
  blockerId: string,
): Promise<TasksState> {
  try {
    const data = await graphqlRequest(source, RemoveTaskBlockerDocument, { id, blockerId });
    return { tasks: data.removeTaskBlocker.map(mapTaskFragment) };
  } catch (cause) {
    if (isRemoteGraphqlUnavailable(source, cause)) {
      return normalizeTasksState(
        await tasksRequest<TasksState>(source, "/tasks/blockers/remove", {
          id,
          blocker_id: blockerId,
        }),
      );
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
      return normalizeTasksState(
        await tasksRequest<TasksState>(
          source,
          "/tasks/complete",
          result === undefined ? { id } : { id, result },
        ),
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
      return normalizeTasksState(await tasksRequest<TasksState>(source, "/tasks/reopen", { id }));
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
      return normalizeTasksState(
        await tasksRequest<TasksState>(source, "/tasks/archive", { id, cascade }),
      );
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
      return normalizeTasksState(
        await tasksRequest<TasksState>(source, "/tasks/give-up", { id, reason }),
      );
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
      return normalizeTasksState(await tasksRequest<TasksState>(source, "/tasks/delete", { id }));
    }
    throw cause;
  }
}

export async function addTaskComment(
  source: string | undefined,
  id: string,
  body: string,
  author?: string,
): Promise<TaskComment[]> {
  try {
    const data = await graphqlRequest(
      source,
      AddTaskCommentDocument,
      author ? { id, body, author } : { id, body },
    );
    return data.addTaskComment.map((c) => ({
      id: c.id,
      task_id: c.taskId,
      author: c.author,
      body: c.body,
      created_at: c.createdAt,
    }));
  } catch (cause) {
    if (isRemoteGraphqlUnavailable(source, cause)) {
      const res = await tasksRequest<TaskCommentsState>(source, "/tasks/comments/add", {
        id,
        body,
        ...(author ? { author } : {}),
      });
      return res.comments;
    }
    throw cause;
  }
}

export async function deleteTaskComment(
  source: string | undefined,
  id: string,
  commentId: string,
): Promise<TaskComment[]> {
  try {
    const data = await graphqlRequest(source, DeleteTaskCommentDocument, { id, commentId });
    return data.deleteTaskComment.map((c) => ({
      id: c.id,
      task_id: c.taskId,
      author: c.author,
      body: c.body,
      created_at: c.createdAt,
    }));
  } catch (cause) {
    if (isRemoteGraphqlUnavailable(source, cause)) {
      const res = await tasksRequest<TaskCommentsState>(source, "/tasks/comments/delete", {
        id,
        comment_id: commentId,
      });
      return res.comments;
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

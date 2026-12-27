import { useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";

import {
  archiveTask,
  completeTask,
  createTask,
  deleteTask,
  giveUpTask,
  reopenTask,
  taskBodiesKey,
  tasksWorkspaceKey,
  updateTask,
  wholeTaskKey,
  type NewTaskInput,
  type TasksState,
  type TasksWorkspaceState,
  type UpdateTaskInput,
  type WholeTaskRow,
} from "../../lib/tasks";

export function useTaskActions(source?: string) {
  const cache = useQueryClient();
  const key = tasksWorkspaceKey(source);
  const pending = useRef(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function runAction(action: () => Promise<TasksState>): Promise<TasksState | null> {
    if (pending.current) return null;
    pending.current = true;
    setBusy(true);
    setError(null);
    try {
      const next = await action();
      await cache.cancelQueries({ queryKey: key });
      cache.setQueryData<TasksWorkspaceState>(key, (prev) => ({
        tasks: next.tasks,
        counts: prev?.counts ?? {},
        runningAgents: prev?.runningAgents ?? {},
        projects: prev?.projects ?? [],
      }));
      void cache.invalidateQueries({ queryKey: ["tasks-detail", source ?? ""] });
      void cache.invalidateQueries({ queryKey: key });
      return next;
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "The task action failed. Try again.");
      return null;
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }

  async function create(input: NewTaskInput) {
    const next = await runAction(() => createTask(source, input));
    if (next && input.details) void cache.invalidateQueries({ queryKey: taskBodiesKey(source) });
    return next;
  }

  async function update(input: UpdateTaskInput) {
    const { id, details } = input;
    const next = await runAction(() => updateTask(source, input));
    if (next && details !== undefined) {
      // The list in the answer lacks them, so the pane would show the old ones until its next read.
      cache.setQueryData<WholeTaskRow | null>(
        wholeTaskKey(source, id),
        (read) => read && { ...read, details },
      );
      void cache.invalidateQueries({ queryKey: taskBodiesKey(source) });
    }
    return next;
  }

  return {
    busy,
    error,
    clearError: () => setError(null),
    create,
    update,
    complete: (id: string, result?: unknown) => runAction(() => completeTask(source, id, result)),
    reopen: (id: string) => runAction(() => reopenTask(source, id)),
    archive: (id: string, cascade = false) => runAction(() => archiveTask(source, id, cascade)),
    giveUp: (id: string, reason: string) => runAction(() => giveUpTask(source, id, reason)),
    remove: (id: string) => runAction(() => deleteTask(source, id)),
  };
}

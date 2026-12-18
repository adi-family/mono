import { useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";

import {
  archiveTask,
  completeTask,
  createTask,
  deleteTask,
  giveUpTask,
  reopenTask,
  tasksWorkspaceKey,
  updateTask,
  type NewTaskInput,
  type TasksState,
  type TasksWorkspaceState,
  type UpdateTaskInput,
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

  return {
    busy,
    error,
    clearError: () => setError(null),
    create: (input: NewTaskInput) => runAction(() => createTask(source, input)),
    update: (input: UpdateTaskInput) => runAction(() => updateTask(source, input)),
    complete: (id: string, result?: unknown) => runAction(() => completeTask(source, id, result)),
    reopen: (id: string) => runAction(() => reopenTask(source, id)),
    archive: (id: string, cascade = false) => runAction(() => archiveTask(source, id, cascade)),
    giveUp: (id: string, reason: string) => runAction(() => giveUpTask(source, id, reason)),
    remove: (id: string) => runAction(() => deleteTask(source, id)),
  };
}

import { useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";

import {
  addTaskBlocker,
  archiveTask,
  completeTask,
  createTask,
  deleteTask,
  giveUpTask,
  removeTaskBlocker,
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

export function useTaskActions() {
  const cache = useQueryClient();
  const pending = useRef(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [blockerError, setBlockerError] = useState<string | null>(null);

  async function runAction(
    source: string | undefined,
    action: () => Promise<TasksState>,
    errorTarget: "general" | "blocker" = "general",
  ): Promise<TasksState | null> {
    if (pending.current) return null;
    pending.current = true;
    setBusy(true);
    if (errorTarget === "blocker") {
      setBlockerError(null);
    } else {
      setError(null);
    }
    const key = tasksWorkspaceKey(source);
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
      const message = cause instanceof Error ? cause.message : "The task action failed. Try again.";
      if (errorTarget === "blocker") {
        setBlockerError(message);
      } else {
        setError(message);
      }
      return null;
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }

  async function create(source: string | undefined, input: NewTaskInput) {
    const next = await runAction(source, () => createTask(source, input));
    if (next && input.details) void cache.invalidateQueries({ queryKey: taskBodiesKey(source) });
    return next;
  }

  async function update(source: string | undefined, input: UpdateTaskInput) {
    const { id, details } = input;
    const next = await runAction(source, () => updateTask(source, input));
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
    blockerError,
    clearError: () => {
      setError(null);
      setBlockerError(null);
    },
    clearBlockerError: () => setBlockerError(null),
    create,
    update,
    addBlocker: (source: string | undefined, id: string, blockerId: string) =>
      runAction(source, () => addTaskBlocker(source, id, blockerId), "blocker"),
    removeBlocker: (source: string | undefined, id: string, blockerId: string) =>
      runAction(source, () => removeTaskBlocker(source, id, blockerId), "blocker"),
    complete: (source: string | undefined, id: string, result?: unknown) =>
      runAction(source, () => completeTask(source, id, result)),
    reopen: (source: string | undefined, id: string) =>
      runAction(source, () => reopenTask(source, id)),
    archive: (source: string | undefined, id: string, cascade = false) =>
      runAction(source, () => archiveTask(source, id, cascade)),
    giveUp: (source: string | undefined, id: string, reason: string) =>
      runAction(source, () => giveUpTask(source, id, reason)),
    remove: (source: string | undefined, id: string) =>
      runAction(source, () => deleteTask(source, id)),
  };
}

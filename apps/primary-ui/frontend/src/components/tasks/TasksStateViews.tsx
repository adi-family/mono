import { LoaderCircle, Plus } from "lucide-react";

import { Button } from "@design-system/ui";

import { hasActiveExtraFilters, type TaskFilterState } from "../../lib/tasks";

export function TasksLoadingState({ machine }: { machine: string }) {
  return (
    <div
      role="status"
      className="text-muted-foreground flex flex-1 items-center justify-center gap-2 p-10 text-sm"
    >
      <LoaderCircle aria-hidden="true" className="size-4 motion-safe:animate-spin" />
      Loading tasks on {machine}…
    </div>
  );
}

export function TasksErrorState({
  machine,
  error,
  onRetry,
}: {
  machine: string;
  error: unknown;
  onRetry: () => void;
}) {
  return (
    <div className="flex flex-1 items-center justify-center p-8">
      <div role="alert" className="max-w-md rounded-xl border p-6">
        <p className="font-medium">Couldn’t load the tasks on {machine}.</p>
        <p className="text-muted-foreground mt-1 text-sm">
          {error instanceof Error ? error.message : "The request failed."}
        </p>
        <Button type="button" variant="outline" className="mt-4" onClick={onRetry}>
          Try again
        </Button>
      </div>
    </div>
  );
}

export function TasksEmptyState({
  machine,
  hasAnyTasks,
  filters,
  onResetFilters,
  onShowAllStatuses,
  onNewTask,
}: {
  machine: string;
  hasAnyTasks: boolean;
  filters: TaskFilterState;
  onResetFilters: () => void;
  onShowAllStatuses: () => void;
  onNewTask: () => void;
}) {
  return (
    <div
      data-slot="tasks-empty"
      className="text-muted-foreground flex flex-col items-start gap-3 px-7 py-10 text-[13px]"
    >
      <p>{!hasAnyTasks ? `No tasks on ${machine} yet.` : "No tasks match these filters"}</p>
      {hasActiveExtraFilters(filters) ? (
        <Button type="button" variant="outline" size="sm" onClick={onResetFilters}>
          Reset filters
        </Button>
      ) : hasAnyTasks && filters.statuses.length > 0 ? (
        <div className="flex flex-wrap items-center gap-2">
          <Button type="button" variant="outline" size="sm" onClick={onShowAllStatuses}>
            Show all statuses
          </Button>
          <Button type="button" size="sm" onClick={onNewTask}>
            <Plus aria-hidden="true" className="size-3.5" />
            New task
          </Button>
        </div>
      ) : (
        <Button type="button" size="sm" onClick={onNewTask}>
          <Plus aria-hidden="true" className="size-3.5" />
          New task
        </Button>
      )}
    </div>
  );
}

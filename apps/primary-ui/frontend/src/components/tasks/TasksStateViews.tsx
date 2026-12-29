import { LoaderCircle, Plus } from "lucide-react";

import { Button } from "@design-system/ui";

import { hasActiveExtraFilters, type TaskFilterState } from "../../lib/tasks";
import { PageLoader } from "../PageLoader";

export function TasksLoadingState({ machine }: { machine: string }) {
  return <PageLoader label={`Loading tasks on ${machine}…`} />;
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

/** Stands in for task details that are not loaded. */
export function TaskBodyState({
  loading = false,
  error,
  onRetry,
}: {
  loading?: boolean;
  error: Error | null;
  onRetry: () => void;
}) {
  if (error) {
    return (
      <p role="alert" className="text-destructive text-xs">
        Couldn’t load the task details: {error.message}{" "}
        <button
          type="button"
          onClick={onRetry}
          className="hover:text-foreground font-medium underline underline-offset-2"
        >
          Try again
        </button>
      </p>
    );
  }
  if (!loading) return null;
  return (
    <p role="status" className="text-muted-foreground flex items-center gap-2 text-xs">
      <LoaderCircle aria-hidden="true" className="size-3.5 motion-safe:animate-spin" />
      Loading details…
    </p>
  );
}

/** Says that a search did not get the details to look through, so its list can lack tasks. */
export function TasksSearchErrorBar({ error, onRetry }: { error: Error; onRetry: () => void }) {
  return (
    <div
      role="alert"
      className="border-destructive/30 bg-destructive/10 text-destructive flex shrink-0 items-center justify-between gap-3 border-b px-5 py-2 text-xs lg:px-7"
    >
      <span className="min-w-0 truncate">
        Couldn’t load the task details to search: {error.message}
      </span>
      <Button
        type="button"
        variant="outline"
        size="sm"
        className="h-6 shrink-0 px-2 text-[11px]"
        onClick={onRetry}
      >
        Try again
      </Button>
    </div>
  );
}

/** Shown when at least one selected machine loaded while one or more other machines failed. */
export function TasksSourceErrorBar({
  failures,
  onRetry,
}: {
  failures: ReadonlyArray<{ machine: string; message: string }>;
  onRetry: () => void;
}) {
  if (failures.length === 0) return null;
  const summary =
    failures.length === 1
      ? `Couldn’t load tasks from ${failures[0].machine}: ${failures[0].message}`
      : `Couldn’t load tasks from ${failures.map((f) => f.machine).join(", ")}.`;
  return (
    <div
      role="alert"
      data-slot="tasks-source-error"
      className="border-destructive/30 bg-destructive/10 text-destructive flex shrink-0 items-center justify-between gap-3 border-b px-5 py-2 text-xs lg:px-7"
    >
      <span className="min-w-0 truncate">{summary}</span>
      <Button
        type="button"
        variant="outline"
        size="sm"
        className="h-6 shrink-0 px-2 text-[11px]"
        onClick={onRetry}
      >
        Try again
      </Button>
    </div>
  );
}

export function TasksEmptyState({
  machine,
  hasAnyTasks,
  searchPending,
  filters,
  hiddenOlderCount = 0,
  onShowOlderClosed,
  onResetFilters,
  onShowAllStatuses,
  onNewTask,
}: {
  machine: string;
  hasAnyTasks: boolean;
  /** The details are still being read, so a task can yet turn up. */
  searchPending: boolean;
  filters: TaskFilterState;
  hiddenOlderCount?: number;
  onShowOlderClosed?: () => void;
  onResetFilters: () => void;
  onShowAllStatuses: () => void;
  onNewTask: () => void;
}) {
  const canRevealOlder =
    !filters.showOlderClosed && hiddenOlderCount > 0 && Boolean(onShowOlderClosed);
  return (
    <div
      data-slot="tasks-empty"
      className="text-muted-foreground flex flex-col items-start gap-3 px-7 py-10 text-[13px]"
    >
      <p>
        {!hasAnyTasks
          ? `No tasks on ${machine} yet.`
          : searchPending
            ? "Searching the task details…"
            : "No tasks match these filters"}
      </p>
      {hasActiveExtraFilters(filters) ? (
        <div className="flex flex-wrap items-center gap-2">
          <Button type="button" variant="outline" size="sm" onClick={onResetFilters}>
            Reset filters
          </Button>
          {canRevealOlder && (
            <Button type="button" variant="outline" size="sm" onClick={onShowOlderClosed}>
              Show older tasks ({hiddenOlderCount.toLocaleString()})
            </Button>
          )}
        </div>
      ) : hasAnyTasks && filters.statuses.length > 0 ? (
        <div className="flex flex-wrap items-center gap-2">
          <Button type="button" variant="outline" size="sm" onClick={onShowAllStatuses}>
            Show all statuses
          </Button>
          {canRevealOlder && (
            <Button type="button" variant="outline" size="sm" onClick={onShowOlderClosed}>
              Show older tasks ({hiddenOlderCount.toLocaleString()})
            </Button>
          )}
          <Button type="button" size="sm" onClick={onNewTask}>
            <Plus aria-hidden="true" className="size-3.5" />
            New task
          </Button>
        </div>
      ) : (
        <div className="flex flex-wrap items-center gap-2">
          {canRevealOlder && (
            <Button type="button" variant="outline" size="sm" onClick={onShowOlderClosed}>
              Show older tasks ({hiddenOlderCount.toLocaleString()})
            </Button>
          )}
          <Button type="button" size="sm" onClick={onNewTask}>
            <Plus aria-hidden="true" className="size-3.5" />
            New task
          </Button>
        </div>
      )}
    </div>
  );
}

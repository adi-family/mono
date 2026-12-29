import { cn } from "@design-system/ui";

import type {
  EnrichedTask,
  TaskFilterState,
  TaskIndex,
  TaskRow,
  UpdateTaskInput,
} from "../../lib/tasks";
import { TaskFocusBreadcrumb } from "./TaskFocusBreadcrumb";
import { TaskGanttView } from "./TaskGanttView";

export function TasksGanttPane({
  machine,
  multiSource = false,
  hasAnyTasks,
  searchPending,
  filters,
  hiddenOlderCount,
  searchingAllLevels,
  activeFocusId,
  crumbs,
  tasks,
  index,
  selectedId,
  detailOpen,
  mobileDetailOpen,
  hasSelected,
  busy,
  blockerError,
  actionError,
  onClearErrors,
  onSelectCrumb,
  onExitFocus,
  onSelectTask,
  onFocusTask,
  onUpdateSchedule,
  onAddBlocker,
  onRemoveBlocker,
  onShowOlderClosed,
  onResetFilters,
  onShowAllStatuses,
  onNewTask,
}: {
  machine: string;
  multiSource?: boolean;
  hasAnyTasks: boolean;
  searchPending: boolean;
  filters: TaskFilterState;
  hiddenOlderCount?: number;
  searchingAllLevels: boolean;
  activeFocusId: string | null;
  crumbs: TaskRow[];
  tasks: readonly EnrichedTask[];
  index: TaskIndex;
  selectedId: string | null;
  detailOpen: boolean;
  mobileDetailOpen: boolean;
  hasSelected: boolean;
  busy: boolean;
  blockerError?: string | null;
  actionError?: string | null;
  onClearErrors?: () => void;
  onSelectCrumb: (crumb: TaskRow) => void;
  onExitFocus: () => void;
  onSelectTask: (key: string) => void;
  onFocusTask: (key: string) => void;
  onUpdateSchedule: (
    source: string | undefined,
    input: Pick<UpdateTaskInput, "id" | "start_at" | "due_at">,
  ) => Promise<boolean>;
  onAddBlocker: (source: string | undefined, id: string, blockerId: string) => Promise<boolean>;
  onRemoveBlocker: (source: string | undefined, id: string, blockerId: string) => Promise<boolean>;
  onShowOlderClosed?: () => void;
  onResetFilters: () => void;
  onShowAllStatuses: () => void;
  onNewTask: () => void;
}) {
  return (
    <section
      data-region="task-gantt-pane"
      aria-label="Task Gantt chart"
      className={cn(
        "min-h-0 min-w-0 flex-1 flex-col overflow-hidden lg:flex",
        mobileDetailOpen && detailOpen && hasSelected ? "hidden" : "flex",
        detailOpen && hasSelected && "border-border lg:border-r",
      )}
    >
      {activeFocusId && (
        <TaskFocusBreadcrumb
          crumbs={crumbs}
          onSelectCrumb={onSelectCrumb}
          onExitFocus={onExitFocus}
        />
      )}

      <TaskGanttView
        machine={machine}
        multiSource={multiSource}
        hasAnyTasks={hasAnyTasks}
        searchPending={searchPending}
        filters={filters}
        hiddenOlderCount={hiddenOlderCount}
        searchingAllLevels={searchingAllLevels}
        roots={tasks}
        index={index}
        selectedId={detailOpen ? selectedId : null}
        busy={busy}
        blockerError={blockerError}
        actionError={actionError}
        onClearErrors={onClearErrors}
        onSelectTask={onSelectTask}
        onFocusTask={onFocusTask}
        onUpdateSchedule={onUpdateSchedule}
        onAddBlocker={onAddBlocker}
        onRemoveBlocker={onRemoveBlocker}
        onShowOlderClosed={onShowOlderClosed}
        onResetFilters={onResetFilters}
        onShowAllStatuses={onShowAllStatuses}
        onNewTask={onNewTask}
      />
    </section>
  );
}

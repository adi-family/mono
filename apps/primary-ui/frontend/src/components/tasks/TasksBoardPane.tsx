import { cn } from "@design-system/ui";

import type { EnrichedTask, TaskRow, TaskUiStatus } from "../../lib/tasks";
import { TaskBoardView } from "./TaskBoardView";
import { TaskFocusBreadcrumb } from "./TaskFocusBreadcrumb";

export function TasksBoardPane({
  multiSource = false,
  activeFocusId,
  crumbs,
  tasks,
  selectedStatuses,
  archivedCount,
  selectedId,
  detailOpen,
  mobileDetailOpen,
  hasSelected,
  busy,
  projectLabelOf,
  onSelectCrumb,
  onExitFocus,
  onSelectTask,
  onFocusTask,
  onMoveStatus,
  onNewTask,
}: {
  multiSource?: boolean;
  activeFocusId: string | null;
  crumbs: TaskRow[];
  tasks: EnrichedTask[];
  selectedStatuses: TaskUiStatus[];
  archivedCount: number;
  selectedId: string | null;
  detailOpen: boolean;
  mobileDetailOpen: boolean;
  hasSelected: boolean;
  busy: boolean;
  projectLabelOf: (id?: string | null) => string | null;
  onSelectCrumb: (crumb: TaskRow) => void;
  onExitFocus: () => void;
  onSelectTask: (id: string) => void;
  onFocusTask: (id: string) => void;
  onMoveStatus: (task: EnrichedTask, targetStatus: TaskUiStatus) => void;
  onNewTask: () => void;
}) {
  return (
    <section
      data-region="task-board-pane"
      aria-label="Task board"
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

      <TaskBoardView
        multiSource={multiSource}
        tasks={tasks}
        selectedStatuses={selectedStatuses}
        archivedCount={archivedCount}
        selectedId={selectedId}
        detailOpen={detailOpen}
        busy={busy}
        projectLabelOf={projectLabelOf}
        onSelectTask={onSelectTask}
        onFocusTask={onFocusTask}
        onMoveStatus={onMoveStatus}
        onNewTask={onNewTask}
      />
    </section>
  );
}

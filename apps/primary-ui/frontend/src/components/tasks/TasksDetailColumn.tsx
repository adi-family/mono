import { cn } from "@design-system/ui";

import type {
  EnrichedTask,
  TaskDetailState,
  TaskRow,
  TaskViewMode,
  UpdateTaskInput,
  WholeTaskRow,
} from "../../lib/tasks";
import { TaskDetailPane } from "./TaskDetailPane";

export function TasksDetailColumn({
  viewMode,
  multiSource = false,
  mobileDetailOpen,
  selected,
  allTasks = [],
  subtasks,
  projectLabel,
  detail,
  detailLoading,
  source,
  busy,
  actionError,
  blockerError = null,
  onClearBlockerError,
  onBackToList,
  onClose,
  onFocus,
  onSelectParent,
  onSelectRelatedTask,
  onOpenSubtask,
  onAddSubtask,
  onAddBlocker,
  onRemoveBlocker,
  onUpdateSchedule,
  onEdit,
  onComplete,
  onReopen,
  onArchive,
  onGiveUp,
  onDelete,
}: {
  viewMode: TaskViewMode;
  multiSource?: boolean;
  mobileDetailOpen: boolean;
  selected: EnrichedTask | undefined;
  allTasks?: readonly TaskRow[];
  subtasks: EnrichedTask[];
  projectLabel: string | null;
  detail: TaskDetailState | undefined;
  detailLoading: boolean;
  source?: string;
  busy: boolean;
  actionError: string | null;
  blockerError?: string | null;
  onClearBlockerError?: () => void;
  onBackToList: () => void;
  onClose?: () => void;
  onFocus: () => void;
  onSelectParent: (parentId: string) => void;
  onSelectRelatedTask?: (taskId: string) => void;
  onOpenSubtask: (subtaskId: string) => void;
  onAddSubtask: () => void;
  onAddBlocker?: (id: string, blockerId: string) => Promise<boolean>;
  onRemoveBlocker?: (id: string, blockerId: string) => Promise<boolean>;
  onUpdateSchedule?: (
    input: Pick<UpdateTaskInput, "id" | "start_at" | "due_at">,
  ) => Promise<boolean>;
  onEdit: (task: WholeTaskRow) => void;
  onComplete: (id: string, result?: unknown) => Promise<boolean>;
  onReopen: (id: string) => Promise<boolean>;
  onArchive: (id: string, cascade?: boolean) => Promise<boolean>;
  onGiveUp: () => void;
  onDelete: () => void;
}) {
  return (
    <div
      className={cn(
        "min-h-0 min-w-0 flex-col",
        viewMode === "board" || viewMode === "gantt"
          ? "flex w-full lg:w-[440px] lg:shrink-0"
          : cn(
              "flex-[2] lg:flex lg:min-w-[360px] lg:max-w-[580px]",
              mobileDetailOpen && selected ? "flex" : "hidden",
            ),
      )}
    >
      {selected ? (
        <TaskDetailPane
          task={selected}
          multiSource={multiSource}
          allTasks={allTasks}
          subtasks={subtasks}
          projectLabel={projectLabel}
          detail={detail}
          detailLoading={detailLoading}
          source={source}
          busy={busy}
          actionError={actionError}
          blockerError={blockerError}
          onClearBlockerError={onClearBlockerError}
          onBackToList={onBackToList}
          onClose={onClose}
          onFocus={onFocus}
          onSelectParent={onSelectParent}
          onSelectRelatedTask={onSelectRelatedTask}
          onOpenSubtask={onOpenSubtask}
          onAddSubtask={onAddSubtask}
          onAddBlocker={onAddBlocker}
          onRemoveBlocker={onRemoveBlocker}
          onUpdateSchedule={onUpdateSchedule}
          onEdit={onEdit}
          onComplete={onComplete}
          onReopen={onReopen}
          onArchive={onArchive}
          onGiveUp={onGiveUp}
          onDelete={onDelete}
        />
      ) : (
        <div className="text-muted-foreground flex flex-1 items-center justify-center p-8 text-[13px]">
          Select a task to see its details
        </div>
      )}
    </div>
  );
}

import { cn } from "@design-system/ui";

import type { EnrichedTask, TaskDetailState, TaskViewMode, WholeTaskRow } from "../../lib/tasks";
import { TaskDetailPane } from "./TaskDetailPane";

export function TasksDetailColumn({
  viewMode,
  multiSource = false,
  mobileDetailOpen,
  selected,
  subtasks,
  projectLabel,
  detail,
  detailLoading,
  source,
  busy,
  actionError,
  onBackToList,
  onClose,
  onFocus,
  onSelectParent,
  onOpenSubtask,
  onAddSubtask,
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
  subtasks: EnrichedTask[];
  projectLabel: string | null;
  detail: TaskDetailState | undefined;
  detailLoading: boolean;
  source?: string;
  busy: boolean;
  actionError: string | null;
  onBackToList: () => void;
  onClose?: () => void;
  onFocus: () => void;
  onSelectParent: (parentId: string) => void;
  onOpenSubtask: (subtaskId: string) => void;
  onAddSubtask: () => void;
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
        viewMode === "board"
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
          subtasks={subtasks}
          projectLabel={projectLabel}
          detail={detail}
          detailLoading={detailLoading}
          source={source}
          busy={busy}
          actionError={actionError}
          onBackToList={onBackToList}
          onClose={onClose}
          onFocus={onFocus}
          onSelectParent={onSelectParent}
          onOpenSubtask={onOpenSubtask}
          onAddSubtask={onAddSubtask}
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

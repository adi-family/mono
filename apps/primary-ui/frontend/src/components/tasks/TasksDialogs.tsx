import { ConfirmDialog } from "../settings/ConfirmDialog";
import type {
  NewTaskInput,
  ProjectOption,
  TaskRow,
  UpdateTaskInput,
  WholeTaskRow,
} from "../../lib/tasks";
import { GiveUpDialog, TaskFormDialog } from "./TaskFormDialog";

export type TaskFormDialogState =
  | { mode: "create"; defaultParent?: string | null; defaultProject?: string | null }
  // The row and not its id: the task can be deleted while it is edited.
  | { mode: "edit"; task: WholeTaskRow }
  | null;

export function TasksDialogs({
  source,
  formDialog,
  givingUpTask,
  deletingTask,
  projectOptions,
  rawTasks,
  busy,
  error,
  onClearError,
  onCloseForm,
  onCreate,
  onUpdate,
  onGiveUp,
  onCloseGiveUp,
  onConfirmDelete,
  onCloseDelete,
}: {
  source?: string;
  formDialog: TaskFormDialogState;
  givingUpTask: TaskRow | undefined;
  deletingTask: TaskRow | undefined;
  projectOptions: ProjectOption[];
  rawTasks: TaskRow[];
  busy: boolean;
  error: string | null;
  onClearError: () => void;
  onCloseForm: () => void;
  onCreate: (input: NewTaskInput) => Promise<boolean>;
  onUpdate: (input: UpdateTaskInput) => Promise<boolean>;
  onGiveUp: (taskId: string, reason: string) => Promise<boolean>;
  onCloseGiveUp: () => void;
  onConfirmDelete: (task: TaskRow) => Promise<void>;
  onCloseDelete: () => void;
}) {
  return (
    <>
      {formDialog && (
        <TaskFormDialog
          source={source}
          mode={formDialog.mode}
          task={formDialog.mode === "edit" ? formDialog.task : undefined}
          defaultParent={formDialog.mode === "create" ? formDialog.defaultParent : undefined}
          defaultProject={formDialog.mode === "create" ? formDialog.defaultProject : undefined}
          projects={projectOptions}
          allTasks={rawTasks}
          busy={busy}
          error={error}
          onCreate={onCreate}
          onUpdate={onUpdate}
          onClose={() => {
            onClearError();
            onCloseForm();
          }}
        />
      )}

      {givingUpTask && (
        <GiveUpDialog
          task={givingUpTask}
          busy={busy}
          error={error}
          onSubmitReason={(reason) => onGiveUp(givingUpTask.id, reason)}
          onClose={() => {
            onClearError();
            onCloseGiveUp();
          }}
        />
      )}

      {deletingTask && (
        <ConfirmDialog
          title={`Delete ${deletingTask.id}`}
          confirmLabel="Delete task"
          busy={busy}
          error={error}
          onClose={() => {
            onClearError();
            onCloseDelete();
          }}
          onConfirm={() => onConfirmDelete(deletingTask)}
        >
          <p>
            Permanently delete “{deletingTask.title}”? Any direct subtasks will be moved up to{" "}
            {deletingTask.parent ? deletingTask.parent : "the top level"}. This cannot be undone.
          </p>
        </ConfirmDialog>
      )}
    </>
  );
}

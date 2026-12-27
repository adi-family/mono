import { ConfirmDialog } from "../settings/ConfirmDialog";
import { sourceKey } from "../../lib/app-chat-sources";
import type {
  NewTaskInput,
  ProjectOption,
  TaskRow,
  UpdateTaskInput,
  WholeTaskRow,
} from "../../lib/tasks";
import { GiveUpDialog, TaskFormDialog } from "./TaskFormDialog";

export type TaskFormDialogState =
  | {
      mode: "create";
      source?: string;
      defaultParent?: string | null;
      defaultProject?: string | null;
    }
  // The row and not its id: the task can be deleted while it is edited.
  | { mode: "edit"; task: WholeTaskRow }
  | null;

export function TasksDialogs({
  availableSources,
  formDialog,
  givingUpTask,
  deletingTask,
  projectOptionsBySource,
  rawTasksBySource,
  busy,
  error,
  onClearError,
  onChangeFormSource,
  onCloseForm,
  onCreate,
  onUpdate,
  onGiveUp,
  onCloseGiveUp,
  onConfirmDelete,
  onCloseDelete,
}: {
  availableSources: readonly (string | undefined)[];
  formDialog: TaskFormDialogState;
  givingUpTask: TaskRow | undefined;
  deletingTask: TaskRow | undefined;
  projectOptionsBySource: ReadonlyMap<string, ProjectOption[]>;
  rawTasksBySource: ReadonlyMap<string, TaskRow[]>;
  busy: boolean;
  error: string | null;
  onClearError: () => void;
  onChangeFormSource: (source?: string) => void;
  onCloseForm: () => void;
  onCreate: (source: string | undefined, input: NewTaskInput) => Promise<boolean>;
  onUpdate: (source: string | undefined, input: UpdateTaskInput) => Promise<boolean>;
  onGiveUp: (source: string | undefined, taskId: string, reason: string) => Promise<boolean>;
  onCloseGiveUp: () => void;
  onConfirmDelete: (task: TaskRow) => Promise<void>;
  onCloseDelete: () => void;
}) {
  const formSource = formDialog?.mode === "edit" ? formDialog.task.source : formDialog?.source;
  const formSourceKey = sourceKey(formSource);

  return (
    <>
      {formDialog && (
        <TaskFormDialog
          source={formSource}
          availableSources={availableSources}
          onSourceChange={formDialog.mode === "create" ? onChangeFormSource : undefined}
          mode={formDialog.mode}
          task={formDialog.mode === "edit" ? formDialog.task : undefined}
          defaultParent={formDialog.mode === "create" ? formDialog.defaultParent : undefined}
          defaultProject={formDialog.mode === "create" ? formDialog.defaultProject : undefined}
          projects={projectOptionsBySource.get(formSourceKey) ?? []}
          allTasks={rawTasksBySource.get(formSourceKey) ?? []}
          busy={busy}
          error={error}
          onCreate={(input) => onCreate(formSource, input)}
          onUpdate={(input) => onUpdate(formSource, input)}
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
          onSubmitReason={(reason) => onGiveUp(givingUpTask.source, givingUpTask.id, reason)}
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

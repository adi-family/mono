import { useEffect, useRef } from "react";
import { useForm } from "react-hook-form";
import { Button } from "@design-system/ui";
import { smartPasteAdiTextIntoTextarea } from "../../lib/adi-refs";
import type { NewTaskInput, ProjectOption, TaskRow, UpdateTaskInput } from "../../lib/tasks";

interface TaskFormValues {
  title: string;
  project: string;
  parent: string;
  assignee: string;
  tag: string;
  cwd: string;
  details: string;
}

export function TaskFormDialog({
  mode,
  task,
  defaultParent,
  defaultProject,
  projects,
  allTasks,
  busy,
  error,
  onCreate,
  onUpdate,
  onClose,
}: {
  mode: "create" | "edit";
  task?: TaskRow;
  defaultParent?: string | null;
  defaultProject?: string | null;
  projects: readonly ProjectOption[];
  allTasks: readonly TaskRow[];
  busy: boolean;
  error?: string | null;
  onCreate: (input: NewTaskInput) => Promise<boolean>;
  onUpdate: (input: UpdateTaskInput) => Promise<boolean>;
  onClose: () => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const {
    register,
    handleSubmit,
    setValue,
    formState: { errors },
  } = useForm<TaskFormValues>({
    defaultValues:
      mode === "edit" && task
        ? {
            title: task.title,
            project: task.project ?? "",
            parent: task.parent ?? "",
            assignee: task.assignee ?? "",
            tag: task.tag ?? "",
            cwd: task.cwd ?? "",
            details: task.details ?? "",
          }
        : {
            title: "",
            project: defaultProject ?? "",
            parent: defaultParent ?? "",
            assignee: "",
            tag: "",
            cwd: "",
            details: "",
          },
  });

  useEffect(() => {
    const dialog = ref.current;
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    dialog?.showModal();
    return () => {
      dialog?.close();
      if (previous?.isConnected) previous.focus({ preventScroll: true });
    };
  }, []);

  const title =
    mode === "edit"
      ? `Edit ${task?.id ?? "task"}`
      : defaultParent
        ? `New subtask of ${defaultParent}`
        : "New task";

  const onSubmit = handleSubmit(async (values) => {
    const clean = (v: string) => {
      const trimmed = v.trim();
      return trimmed.length > 0 ? trimmed : undefined;
    };
    const ok =
      mode === "edit" && task
        ? await onUpdate({
            id: task.id,
            title: values.title.trim(),
            details: values.details.trim(),
            assignee: values.assignee.trim(),
            tag: values.tag.trim(),
            cwd: values.cwd.trim(),
            parent: values.parent.trim(),
          })
        : await onCreate({
            title: values.title.trim(),
            project: clean(values.project),
            parent: clean(values.parent),
            assignee: clean(values.assignee),
            tag: clean(values.tag),
            cwd: clean(values.cwd),
            details: clean(values.details),
          });
    if (ok) onClose();
  });

  const parentChoices = allTasks.filter((candidate) => candidate.id !== task?.id).slice(0, 200);
  const inputClass =
    "border-input bg-background focus-visible:ring-ring/50 w-full rounded-md border px-3 py-2 text-sm outline-none focus-visible:ring-2";

  return (
    <dialog
      ref={ref}
      data-slot="task-form-dialog"
      aria-label={title}
      onCancel={(event) => {
        event.preventDefault();
        if (!busy) onClose();
      }}
      className="bg-popover text-popover-foreground fixed top-1/2 left-1/2 m-0 max-h-[90dvh] w-[calc(100vw-2rem)] max-w-lg -translate-x-1/2 -translate-y-1/2 overflow-y-auto rounded-xl border p-6 shadow-xl backdrop:bg-black/50"
    >
      <h2 className="mb-4 text-lg font-semibold">{title}</h2>
      <form onSubmit={onSubmit} className="space-y-4">
        <label className="block space-y-1.5 text-xs">
          <span className="text-muted-foreground font-medium">Title</span>
          <input
            autoFocus
            type="text"
            placeholder="What needs doing?"
            className={inputClass}
            {...register("title", {
              validate: (value) => value.trim().length > 0 || "Title is required.",
            })}
          />
          {errors.title && (
            <span role="alert" className="text-destructive block text-xs">
              {errors.title.message}
            </span>
          )}
        </label>

        <div className="grid gap-3 sm:grid-cols-2">
          {mode === "create" && (
            <label className="block space-y-1.5 text-xs">
              <span className="text-muted-foreground font-medium">Project</span>
              <select className={inputClass} {...register("project")}>
                <option value="">No project</option>
                {projects
                  .filter((p) => p.value !== "all" && p.value !== "__none__")
                  .map((p) => (
                    <option key={p.value} value={p.value}>
                      {p.depth > 0 ? `${"\u00A0\u00A0".repeat(p.depth)}↳ ${p.label}` : p.label}
                    </option>
                  ))}
              </select>
            </label>
          )}
          <label className="block space-y-1.5 text-xs">
            <span className="text-muted-foreground font-medium">Parent task</span>
            <input
              type="text"
              list="task-parent-options"
              placeholder="None (top-level)"
              className={`${inputClass} font-mono`}
              {...register("parent")}
            />
            <datalist id="task-parent-options">
              {parentChoices.map((candidate) => (
                <option key={candidate.id} value={candidate.id}>
                  {candidate.title}
                </option>
              ))}
            </datalist>
          </label>
          <label className="block space-y-1.5 text-xs">
            <span className="text-muted-foreground font-medium">Assignee</span>
            <input
              type="text"
              placeholder="Agent or person name"
              className={inputClass}
              {...register("assignee")}
            />
          </label>
          <label className="block space-y-1.5 text-xs">
            <span className="text-muted-foreground font-medium">Tag</span>
            <input
              type="text"
              placeholder="Optional tag"
              className={`${inputClass} font-mono`}
              {...register("tag")}
            />
          </label>
        </div>

        <label className="block space-y-1.5 text-xs">
          <span className="text-muted-foreground font-medium">Working directory</span>
          <input
            type="text"
            placeholder="/path/to/repo (optional)"
            className={`${inputClass} font-mono`}
            {...register("cwd")}
          />
        </label>

        <label className="block space-y-1.5 text-xs">
          <span className="text-muted-foreground font-medium">Details</span>
          <textarea
            rows={4}
            placeholder="Instructions, context, or acceptance notes (Markdown & pasted ADI links supported)"
            className={`${inputClass} resize-y`}
            {...register("details")}
            onPaste={(event) => {
              const next = smartPasteAdiTextIntoTextarea(event.clipboardData, event.currentTarget);
              if (next !== null) {
                event.preventDefault();
                setValue("details", next, { shouldDirty: true });
              }
            }}
          />
        </label>

        {error && (
          <p role="alert" className="text-destructive text-sm">
            {error}
          </p>
        )}

        <div className="flex justify-end gap-2 pt-2">
          <Button
            type="button"
            variant="outline"
            disabled={busy}
            disabledReason="Wait for the task to finish saving."
            onClick={onClose}
          >
            Cancel
          </Button>
          <Button
            type="submit"
            disabled={busy}
            disabledReason="Saving the task."
            data-slot="task-form-submit"
          >
            {busy ? "Saving…" : mode === "edit" ? "Save changes" : "Create task"}
          </Button>
        </div>
      </form>
    </dialog>
  );
}

export function GiveUpDialog({
  task,
  busy,
  error,
  onSubmitReason,
  onClose,
}: {
  task: TaskRow;
  busy: boolean;
  error?: string | null;
  onSubmitReason: (reason: string) => Promise<boolean>;
  onClose: () => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const {
    register,
    handleSubmit,
    formState: { errors },
  } = useForm<{ reason: string }>({
    defaultValues: { reason: task.give_up_reason ?? "" },
  });

  useEffect(() => {
    const dialog = ref.current;
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    dialog?.showModal();
    return () => {
      dialog?.close();
      if (previous?.isConnected) previous.focus({ preventScroll: true });
    };
  }, []);

  const submit = handleSubmit(async (values) => {
    if (await onSubmitReason(values.reason.trim())) onClose();
  });

  return (
    <dialog
      ref={ref}
      data-slot="task-give-up-dialog"
      aria-label={`Give up on ${task.id}`}
      onCancel={(event) => {
        event.preventDefault();
        if (!busy) onClose();
      }}
      className="bg-popover text-popover-foreground fixed top-1/2 left-1/2 m-0 max-h-[90dvh] w-[calc(100vw-2rem)] max-w-md -translate-x-1/2 -translate-y-1/2 overflow-y-auto rounded-xl border p-6 shadow-xl backdrop:bg-black/50"
    >
      <h2 className="mb-2 text-lg font-semibold">Give up on {task.id}</h2>
      <p className="text-muted-foreground mb-4 text-sm leading-relaxed">
        Record why this task cannot proceed. Its status stays open so a dispatcher or reviewer can
        decide what to do next.
      </p>
      <form onSubmit={submit} className="space-y-4">
        <label className="block space-y-1.5 text-xs">
          <span className="text-muted-foreground font-medium">Reason</span>
          <textarea
            autoFocus
            rows={3}
            placeholder="Missing credentials, blocked on upstream change…"
            className="border-input bg-background focus-visible:ring-ring/50 w-full rounded-md border px-3 py-2 text-sm outline-none focus-visible:ring-2"
            {...register("reason", {
              validate: (value) => value.trim().length > 0 || "Please provide a reason.",
            })}
          />
          {errors.reason && (
            <span role="alert" className="text-destructive block text-xs">
              {errors.reason.message}
            </span>
          )}
        </label>
        {error && (
          <p role="alert" className="text-destructive text-sm">
            {error}
          </p>
        )}
        <div className="flex justify-end gap-2">
          <Button
            type="button"
            variant="outline"
            disabled={busy}
            disabledReason="Wait for the request to finish."
            onClick={onClose}
          >
            Cancel
          </Button>
          <Button type="submit" disabled={busy} disabledReason="Recording give-up reason.">
            {busy ? "Saving…" : "Record give-up"}
          </Button>
        </div>
      </form>
    </dialog>
  );
}

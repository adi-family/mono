import { useEffect, useMemo, useRef, useState } from "react";
import { useForm } from "react-hook-form";
import {
  Bold,
  Calendar,
  Check,
  CheckSquare,
  CircleMinus,
  Code,
  CornerDownRight,
  Eye,
  FileCode2,
  Folder,
  Italic,
  List,
  ListChecks,
  ListTree,
  Network,
  Pencil,
  Tag,
  Terminal,
  User,
  X,
} from "lucide-react";

import { Button, cn } from "@design-system/ui";

import { smartPasteAdiTextIntoTextarea } from "../../lib/adi-refs";
import { sourceKey, sourceName } from "../../lib/app-chat-sources";
import {
  changedTaskFields,
  dateInputToUnixSec,
  formatAssignees,
  parseAssignees,
  unixSecToDateInput,
  type NewTaskInput,
  type ProjectOption,
  type TaskRow,
  type UpdateTaskInput,
  type WholeTaskRow,
} from "../../lib/tasks";
import { useBackdropClose } from "../../lib/use-backdrop-close";
import { ChatMarkdown } from "../ChatMarkdown";
import { AssigneeMultiSelect } from "./AssigneeMultiSelect";
import { TaskBlockerMultiSelect } from "./TaskBlockerMultiSelect";

interface TaskFormValues {
  title: string;
  project: string;
  parent: string;
  assignee: string;
  tag: string;
  cwd: string;
  details: string;
  start_at: string;
  due_at: string;
}

type MarkdownFormat = "bold" | "italic" | "code" | "list" | "checklist" | "codeblock";

function applyMarkdownFormat(
  textarea: HTMLTextAreaElement,
  format: MarkdownFormat,
): { nextValue: string; selectionStart: number; selectionEnd: number } {
  const { value, selectionStart: start, selectionEnd: end } = textarea;
  const selected = value.slice(start, end);
  const before = value.slice(0, start);
  const after = value.slice(end);

  if (format === "bold" || format === "italic" || format === "code") {
    const token = format === "bold" ? "**" : format === "italic" ? "_" : "`";
    const placeholder = format === "bold" ? "bold text" : format === "italic" ? "italic" : "code";
    const inner = selected || placeholder;
    const inserted = `${token}${inner}${token}`;
    return {
      nextValue: `${before}${inserted}${after}`,
      selectionStart: start + token.length,
      selectionEnd: start + token.length + inner.length,
    };
  }

  if (format === "codeblock") {
    const inner = selected || "code";
    const prefix = before.length > 0 && !before.endsWith("\n") ? "\n" : "";
    const inserted = `${prefix}\`\`\`\n${inner}\n\`\`\`\n`;
    const innerStart = start + prefix.length + 4;
    return {
      nextValue: `${before}${inserted}${after}`,
      selectionStart: innerStart,
      selectionEnd: innerStart + inner.length,
    };
  }

  const bullet = format === "checklist" ? "- [ ] " : "- ";
  const lineStart = before.lastIndexOf("\n") + 1;
  const linePrefix = value.slice(lineStart, start);
  if (selected.includes("\n")) {
    const formatted = selected
      .split("\n")
      .map((line) => `${bullet}${line}`)
      .join("\n");
    return {
      nextValue: `${before}${formatted}${after}`,
      selectionStart: start,
      selectionEnd: start + formatted.length,
    };
  }
  const needsNewline = linePrefix.trim().length > 0;
  const prefix = needsNewline ? `\n${bullet}` : bullet;
  const inner = selected || (format === "checklist" ? "Checklist item" : "List item");
  const inserted = `${prefix}${inner}`;
  return {
    nextValue: `${before}${inserted}${after}`,
    selectionStart: start + prefix.length,
    selectionEnd: start + inserted.length,
  };
}

export function TaskFormDialog({
  source,
  availableSources,
  onSourceChange,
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
  source?: string;
  /** When creating a top-level task with multiple machines selected, lets the user pick which machine owns it. */
  availableSources?: readonly (string | undefined)[];
  onSourceChange?: (source?: string) => void;
  mode: "create" | "edit";
  /**
   * The task to edit, as it was when the dialog opened: what a save is compared with. A row of a
   * list lacks the details; the form would show none, and what is typed there replaces the text.
   */
  task?: WholeTaskRow;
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
  const dialogRef = useRef<HTMLDialogElement>(null);
  const backdrop = useBackdropClose(dialogRef, () => {
    if (!busy) onClose();
  });
  const titleInputRef = useRef<HTMLInputElement | null>(null);
  const detailsTextareaRef = useRef<HTMLTextAreaElement | null>(null);

  const [createAnother, setCreateAnother] = useState(false);
  const [createdCount, setCreatedCount] = useState(0);
  const [descriptionTab, setDescriptionTab] = useState<"write" | "preview">("write");
  const [selectedAssignees, setSelectedAssignees] = useState<string[]>(() =>
    mode === "edit" && task ? parseAssignees(task.assignee) : [],
  );
  const [assigneeDraft, setAssigneeDraft] = useState("");
  const [selectedBlockedBy, setSelectedBlockedBy] = useState<string[]>(() =>
    mode === "edit" && task ? [...(task.blocked_by ?? [])] : [],
  );

  const {
    register,
    handleSubmit,
    setValue,
    setError,
    clearErrors,
    watch,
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
            start_at: unixSecToDateInput(task.start_at),
            due_at: unixSecToDateInput(task.due_at),
          }
        : {
            title: "",
            project: defaultProject ?? "",
            parent: defaultParent ?? "",
            assignee: "",
            tag: "",
            cwd: "",
            details: "",
            start_at: "",
            due_at: "",
          },
  });

  const watchedParent = watch("parent");
  const watchedDetails = watch("details");
  const watchedStartAt = watch("start_at");
  const watchedDueAt = watch("due_at");

  useEffect(() => {
    const dialog = dialogRef.current;
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    dialog?.showModal();
    return () => {
      dialog?.close();
      if (previous?.isConnected) previous.focus({ preventScroll: true });
    };
  }, []);

  const parentChoices = useMemo(
    () => allTasks.filter((candidate) => candidate.id !== task?.id).slice(0, 200),
    [allTasks, task?.id],
  );

  const matchedParent = useMemo(() => {
    const trimmed = watchedParent.trim();
    if (!trimmed) return null;
    return allTasks.find((candidate) => candidate.id === trimmed) ?? null;
  }, [allTasks, watchedParent]);

  const tagSuggestions = useMemo(() => {
    const set = new Set<string>();
    for (const row of allTasks) {
      const t = row.tag?.trim();
      if (t) set.add(t);
    }
    return [...set].sort((a, b) => a.localeCompare(b));
  }, [allTasks]);

  const isSubtask = mode === "create" ? Boolean(watchedParent.trim()) : Boolean(task?.parent);

  const headingTitle =
    mode === "edit"
      ? `Edit ${task?.id ?? "task"}`
      : defaultParent
        ? `New subtask of ${defaultParent}`
        : isSubtask
          ? `New subtask of ${watchedParent.trim()}`
          : "Create task";

  const ariaLabel =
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
    const parsedStartAt = dateInputToUnixSec(values.start_at);
    const parsedDueAt = dateInputToUnixSec(values.due_at);
    if (parsedStartAt !== null && parsedDueAt !== null && parsedStartAt > parsedDueAt) {
      setError("due_at", {
        type: "validate",
        message: "Due date cannot be before start date.",
      });
      return;
    }
    clearErrors("due_at");

    const mergedAssignees = assigneeDraft.trim()
      ? [...selectedAssignees, ...parseAssignees(assigneeDraft)]
      : selectedAssignees;
    const serializedAssignee = formatAssignees(mergedAssignees);
    if (assigneeDraft.trim()) {
      setSelectedAssignees(parseAssignees(serializedAssignee));
      setAssigneeDraft("");
    }
    let ok: boolean;
    if (task) {
      const changed = changedTaskFields(task, {
        title: values.title,
        details: values.details,
        tag: values.tag,
        cwd: values.cwd,
        parent: values.parent,
        assignee: serializedAssignee,
        blocked_by: selectedBlockedBy,
        start_at: parsedStartAt,
        due_at: parsedDueAt,
      });
      ok = Object.keys(changed).length === 0 || (await onUpdate({ id: task.id, ...changed }));
    } else {
      ok = await onCreate({
        title: values.title.trim(),
        project: clean(values.project),
        parent: clean(values.parent),
        blocked_by: selectedBlockedBy.length > 0 ? selectedBlockedBy : undefined,
        assignee: clean(serializedAssignee),
        tag: clean(values.tag),
        cwd: clean(values.cwd),
        details: clean(values.details),
        ...(parsedStartAt !== null ? { start_at: parsedStartAt } : {}),
        ...(parsedDueAt !== null ? { due_at: parsedDueAt } : {}),
      });
    }
    if (!ok) return;

    if (mode === "create" && createAnother) {
      setCreatedCount((n) => n + 1);
      setValue("title", "", { shouldDirty: false });
      setValue("details", "", { shouldDirty: false });
      setValue("start_at", "", { shouldDirty: false });
      setValue("due_at", "", { shouldDirty: false });
      setSelectedBlockedBy([]);
      setDescriptionTab("write");
      window.requestAnimationFrame(() => titleInputRef.current?.focus());
    } else {
      onClose();
    }
  });

  function handleFormatClick(format: MarkdownFormat) {
    setDescriptionTab("write");
    const textarea = detailsTextareaRef.current;
    if (!textarea) return;
    const { nextValue, selectionStart, selectionEnd } = applyMarkdownFormat(textarea, format);
    setValue("details", nextValue, { shouldDirty: true });
    window.requestAnimationFrame(() => {
      textarea.focus();
      textarea.setSelectionRange(selectionStart, selectionEnd);
    });
  }

  const titleField = register("title", {
    validate: (value) => value.trim().length > 0 || "Summary is required.",
  });
  const detailsField = register("details");

  const jiraFieldClass =
    "border-input/90 bg-muted/30 hover:bg-muted/50 focus:bg-background focus-visible:border-ring focus-visible:ring-ring/40 h-9 w-full rounded-md border px-3 text-sm text-foreground transition-colors outline-none focus-visible:ring-2";
  const labelTitleClass = "text-foreground/80 flex items-center gap-1.5 text-xs font-semibold";
  const toolbarButtonClass =
    "text-muted-foreground hover:bg-foreground/8 hover:text-foreground focus-visible:ring-ring inline-flex size-7 items-center justify-center rounded transition-colors outline-none focus-visible:ring-2";

  const projectChoices = projects.filter((p) => p.value !== "all" && p.value !== "__none__");
  const editProjectLabel =
    mode === "edit" && task?.project
      ? (projectChoices.find((p) => p.value === task.project)?.pathLabel ?? task.project)
      : null;

  return (
    <dialog
      ref={dialogRef}
      data-slot="task-form-dialog"
      aria-label={ariaLabel}
      onCancel={(event) => {
        event.preventDefault();
        if (!busy) onClose();
      }}
      {...backdrop}
      onKeyDown={(event) => {
        if ((event.metaKey || event.ctrlKey) && event.key === "Enter" && !busy) {
          event.preventDefault();
          void onSubmit();
        }
      }}
      className="bg-popover text-popover-foreground border-border fixed top-1/2 left-1/2 m-0 max-h-[88dvh] w-[calc(100vw-2rem)] max-w-2xl -translate-x-1/2 -translate-y-1/2 flex-col overflow-hidden rounded-xl border p-0 shadow-2xl open:flex backdrop:bg-black/50 backdrop:backdrop-blur-[2px]"
    >
      {/* Jira-style sticky header */}
      <div className="border-border flex shrink-0 items-center justify-between gap-3 border-b px-6 py-4">
        <div className="flex min-w-0 items-center gap-2.5">
          <span
            aria-hidden="true"
            className={cn(
              "flex size-7 shrink-0 items-center justify-center rounded-md border",
              mode === "edit"
                ? "border-amber-500/30 bg-amber-500/12 text-amber-600 dark:text-amber-400"
                : isSubtask
                  ? "border-sky-500/30 bg-sky-500/12 text-sky-600 dark:text-sky-400"
                  : "border-brand/30 bg-brand/12 text-brand",
            )}
          >
            {mode === "edit" ? (
              <Pencil className="size-3.5" strokeWidth={2} />
            ) : isSubtask ? (
              <CornerDownRight className="size-3.5" strokeWidth={2} />
            ) : (
              <CheckSquare className="size-3.5" strokeWidth={2} />
            )}
          </span>
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <h2 className="truncate text-base font-semibold tracking-tight">{headingTitle}</h2>
              {mode === "edit" && task && (
                <span className="bg-muted text-muted-foreground shrink-0 rounded px-1.5 py-0.5 font-mono text-[11px] font-medium">
                  {task.id}
                </span>
              )}
            </div>
            {matchedParent && (
              <p className="text-muted-foreground truncate text-xs">
                Parent: <span className="font-mono">{matchedParent.id}</span> ·{" "}
                {matchedParent.title}
              </p>
            )}
          </div>
        </div>

        <button
          type="button"
          aria-label="Close"
          disabled={busy}
          onClick={onClose}
          className="text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:ring-ring inline-flex size-8 shrink-0 items-center justify-center rounded-md transition-colors outline-none focus-visible:ring-2 disabled:opacity-50"
        >
          <X aria-hidden="true" className="size-4" />
        </button>
      </div>

      <form onSubmit={onSubmit} className="flex min-h-0 flex-1 flex-col">
        {/* Scrollable Jira issue body */}
        <div className="min-h-0 flex-1 space-y-5 overflow-y-auto px-6 py-5">
          <div className="flex flex-wrap items-center justify-between gap-2 text-[11px]">
            <p className="text-muted-foreground">
              Required fields are marked with an asterisk{" "}
              <span className="text-destructive font-semibold">*</span>
            </p>
            {createdCount > 0 && (
              <span
                role="status"
                data-slot="task-created-another-badge"
                className="inline-flex items-center gap-1 rounded-full bg-emerald-500/12 px-2 py-0.5 font-medium text-emerald-700 dark:text-emerald-300"
              >
                <Check aria-hidden="true" className="size-3" />
                {createdCount === 1 ? "Task created" : `${createdCount} tasks created`}
              </span>
            )}
          </div>

          {/* Section 1: Machine (when creating across multiple machines), Project & Parent */}
          {mode === "create" &&
            availableSources &&
            availableSources.length > 1 &&
            onSourceChange &&
            !defaultParent && (
              <label className="block space-y-1.5">
                <span className={labelTitleClass}>
                  <Network aria-hidden="true" className="text-muted-foreground size-3.5" />
                  Machine
                </span>
                <select
                  aria-label="Machine"
                  data-slot="task-form-source"
                  className={jiraFieldClass}
                  value={sourceKey(source)}
                  onChange={(event) => {
                    const next = event.target.value || undefined;
                    onSourceChange(next);
                    setValue("project", "");
                    setValue("parent", "");
                    setSelectedBlockedBy([]);
                  }}
                >
                  {availableSources.map((candidate) => (
                    <option key={sourceKey(candidate)} value={sourceKey(candidate)}>
                      {sourceName(candidate)}
                    </option>
                  ))}
                </select>
              </label>
            )}
          <div className="border-border/80 grid gap-4 border-b pb-5 sm:grid-cols-2">
            {mode === "create" ? (
              <label className="block space-y-1.5">
                <span className={labelTitleClass}>
                  <Folder aria-hidden="true" className="text-muted-foreground size-3.5" />
                  Project
                </span>
                <select className={jiraFieldClass} {...register("project")}>
                  <option value="">No project</option>
                  {projectChoices.map((p) => (
                    <option key={p.value} value={p.value}>
                      {p.depth > 0 ? `${"\u00A0\u00A0".repeat(p.depth)}↳ ${p.label}` : p.label}
                    </option>
                  ))}
                </select>
              </label>
            ) : (
              <div className="space-y-1.5">
                <span className={labelTitleClass}>
                  <Folder aria-hidden="true" className="text-muted-foreground size-3.5" />
                  Project
                </span>
                <div className="border-border/70 bg-muted/25 text-muted-foreground flex h-9 items-center rounded-md border px-3 text-sm">
                  {editProjectLabel ?? "No project"}
                </div>
              </div>
            )}

            <label className="block space-y-1.5">
              <span className={labelTitleClass}>
                <ListTree aria-hidden="true" className="text-muted-foreground size-3.5" />
                Parent task
              </span>
              <input
                type="text"
                list="task-parent-options"
                placeholder="None (top-level)"
                className={cn(jiraFieldClass, "font-mono")}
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
          </div>

          {/* Section 2: Summary (Title) */}
          <label className="block space-y-1.5">
            <span className={labelTitleClass}>
              Summary
              <span aria-hidden="true" className="text-destructive">
                *
              </span>
            </span>
            <input
              autoFocus
              type="text"
              placeholder="What needs doing?"
              className={cn(jiraFieldClass, "h-10 font-medium")}
              {...titleField}
              ref={(node) => {
                titleField.ref(node);
                titleInputRef.current = node;
              }}
            />
            {errors.title && (
              <span role="alert" className="text-destructive block text-xs">
                {errors.title.message}
              </span>
            )}
          </label>

          {/* Section 3: Description with Jira-style Markdown formatting toolbar + Preview */}
          <div className="space-y-1.5">
            <span className={labelTitleClass}>Description</span>
            <div className="border-input/90 bg-background focus-within:border-ring focus-within:ring-ring/40 overflow-hidden rounded-lg border transition-colors focus-within:ring-2">
              <div className="border-border/80 bg-muted/30 flex flex-wrap items-center justify-between gap-2 border-b px-2 py-1.5">
                <div
                  role="toolbar"
                  aria-label="Description formatting"
                  className="flex items-center gap-0.5"
                >
                  <button
                    type="button"
                    aria-label="Bold"
                    title="Bold"
                    className={toolbarButtonClass}
                    onClick={() => handleFormatClick("bold")}
                  >
                    <Bold aria-hidden="true" className="size-3.5" />
                  </button>
                  <button
                    type="button"
                    aria-label="Italic"
                    title="Italic"
                    className={toolbarButtonClass}
                    onClick={() => handleFormatClick("italic")}
                  >
                    <Italic aria-hidden="true" className="size-3.5" />
                  </button>
                  <button
                    type="button"
                    aria-label="Inline code"
                    title="Inline code"
                    className={toolbarButtonClass}
                    onClick={() => handleFormatClick("code")}
                  >
                    <Code aria-hidden="true" className="size-3.5" />
                  </button>
                  <span aria-hidden="true" className="bg-border mx-1 h-4 w-px" />
                  <button
                    type="button"
                    aria-label="Bullet list"
                    title="Bullet list"
                    className={toolbarButtonClass}
                    onClick={() => handleFormatClick("list")}
                  >
                    <List aria-hidden="true" className="size-3.5" />
                  </button>
                  <button
                    type="button"
                    aria-label="Checklist"
                    title="Checklist"
                    className={toolbarButtonClass}
                    onClick={() => handleFormatClick("checklist")}
                  >
                    <ListChecks aria-hidden="true" className="size-3.5" />
                  </button>
                  <button
                    type="button"
                    aria-label="Code block"
                    title="Code block"
                    className={toolbarButtonClass}
                    onClick={() => handleFormatClick("codeblock")}
                  >
                    <FileCode2 aria-hidden="true" className="size-3.5" />
                  </button>
                </div>

                <div
                  role="tablist"
                  aria-label="Description mode"
                  data-slot="task-description-mode"
                  className="bg-muted inline-flex items-center rounded-md p-0.5 text-[11px]"
                >
                  <button
                    type="button"
                    role="tab"
                    aria-selected={descriptionTab === "write"}
                    onClick={() => setDescriptionTab("write")}
                    className={cn(
                      "rounded px-2 py-0.5 font-medium transition-colors",
                      descriptionTab === "write"
                        ? "bg-background text-foreground shadow-xs"
                        : "text-muted-foreground hover:text-foreground",
                    )}
                  >
                    Write
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={descriptionTab === "preview"}
                    onClick={() => setDescriptionTab("preview")}
                    className={cn(
                      "inline-flex items-center gap-1 rounded px-2 py-0.5 font-medium transition-colors",
                      descriptionTab === "preview"
                        ? "bg-background text-foreground shadow-xs"
                        : "text-muted-foreground hover:text-foreground",
                    )}
                  >
                    <Eye aria-hidden="true" className="size-3" />
                    Preview
                  </button>
                </div>
              </div>

              {descriptionTab === "preview" ? (
                <div
                  data-slot="task-description-preview"
                  className="min-h-[124px] px-3.5 py-2.5 text-sm leading-relaxed"
                >
                  {watchedDetails.trim() ? (
                    <ChatMarkdown source={source}>{watchedDetails}</ChatMarkdown>
                  ) : (
                    <p className="text-muted-foreground text-xs italic">Nothing to preview yet.</p>
                  )}
                </div>
              ) : (
                <textarea
                  rows={5}
                  aria-label="Description"
                  placeholder="Instructions, context, or acceptance notes (Markdown & pasted ADI links supported)"
                  className="placeholder:text-muted-foreground block min-h-[124px] w-full resize-y border-0 bg-transparent px-3.5 py-2.5 text-sm leading-relaxed outline-none"
                  {...detailsField}
                  ref={(node) => {
                    detailsField.ref(node);
                    detailsTextareaRef.current = node;
                  }}
                  onPaste={(event) => {
                    const next = smartPasteAdiTextIntoTextarea(
                      event.clipboardData,
                      event.currentTarget,
                    );
                    if (next !== null) {
                      event.preventDefault();
                      setValue("details", next, { shouldDirty: true });
                    }
                  }}
                />
              )}
            </div>
          </div>

          {/* Section 4: Schedule, Dependencies, People, Labels & Environment metadata */}
          <div className="border-border/80 grid gap-4 border-t pt-5 sm:grid-cols-2">
            <label className="block space-y-1.5">
              <span className={labelTitleClass}>
                <Calendar
                  aria-hidden="true"
                  strokeWidth={1.5}
                  className="text-muted-foreground size-3.5"
                />
                Start date
              </span>
              <div className="flex items-center gap-1.5">
                <input
                  type="date"
                  aria-label="Start date"
                  data-slot="task-form-start-at"
                  className={cn(jiraFieldClass, "tabular-nums")}
                  {...register("start_at", {
                    onChange: () => clearErrors("due_at"),
                  })}
                />
                {watchedStartAt && (
                  <button
                    type="button"
                    aria-label="Clear start date"
                    data-slot="task-form-clear-start-at"
                    disabled={busy}
                    onClick={() => {
                      setValue("start_at", "", { shouldDirty: true });
                      clearErrors("due_at");
                    }}
                    className="text-muted-foreground hover:text-foreground hover:bg-muted inline-flex size-9 shrink-0 items-center justify-center rounded-md transition-colors disabled:opacity-50"
                  >
                    <X aria-hidden="true" strokeWidth={1.5} className="size-3.5" />
                  </button>
                )}
              </div>
            </label>

            <label className="block space-y-1.5">
              <span className={labelTitleClass}>
                <Calendar
                  aria-hidden="true"
                  strokeWidth={1.5}
                  className="text-muted-foreground size-3.5"
                />
                Due date
              </span>
              <div className="flex items-center gap-1.5">
                <input
                  type="date"
                  aria-label="Due date"
                  data-slot="task-form-due-at"
                  className={cn(jiraFieldClass, "tabular-nums")}
                  {...register("due_at", {
                    onChange: () => clearErrors("due_at"),
                  })}
                />
                {watchedDueAt && (
                  <button
                    type="button"
                    aria-label="Clear due date"
                    data-slot="task-form-clear-due-at"
                    disabled={busy}
                    onClick={() => {
                      setValue("due_at", "", { shouldDirty: true });
                      clearErrors("due_at");
                    }}
                    className="text-muted-foreground hover:text-foreground hover:bg-muted inline-flex size-9 shrink-0 items-center justify-center rounded-md transition-colors disabled:opacity-50"
                  >
                    <X aria-hidden="true" strokeWidth={1.5} className="size-3.5" />
                  </button>
                )}
              </div>
              {errors.due_at && (
                <span role="alert" className="text-destructive block text-xs">
                  {errors.due_at.message}
                </span>
              )}
            </label>

            <div className="space-y-1.5 sm:col-span-2">
              <span className={labelTitleClass}>
                <CircleMinus
                  aria-hidden="true"
                  strokeWidth={1.5}
                  className="text-muted-foreground size-3.5"
                />
                Blocked by
              </span>
              <TaskBlockerMultiSelect
                allTasks={allTasks}
                excludeTaskId={task?.id}
                selected={selectedBlockedBy}
                disabled={busy}
                onSelectedChange={setSelectedBlockedBy}
              />
              <p className="text-muted-foreground text-xs">
                This task stays blocked while any selected blocker is open.
              </p>
            </div>

            <div className="space-y-1.5 sm:col-span-2">
              <span className={labelTitleClass}>
                <User aria-hidden="true" className="text-muted-foreground size-3.5" />
                Assignees
              </span>
              <AssigneeMultiSelect
                source={source}
                allTasks={allTasks}
                selected={selectedAssignees}
                draftText={assigneeDraft}
                disabled={busy}
                onSelectedChange={setSelectedAssignees}
                onDraftTextChange={setAssigneeDraft}
              />
            </div>

            <label className="block space-y-1.5">
              <span className={labelTitleClass}>
                <Tag aria-hidden="true" className="text-muted-foreground size-3.5" />
                Label
              </span>
              <input
                type="text"
                list="task-tag-options"
                placeholder="Optional tag"
                className={cn(jiraFieldClass, "font-mono")}
                {...register("tag")}
              />
              <datalist id="task-tag-options">
                {tagSuggestions.map((tag) => (
                  <option key={tag} value={tag} />
                ))}
              </datalist>
            </label>

            <label className="block space-y-1.5">
              <span className={labelTitleClass}>
                <Terminal aria-hidden="true" className="text-muted-foreground size-3.5" />
                Working directory
              </span>
              <input
                type="text"
                placeholder="/path/to/repo (optional)"
                className={cn(jiraFieldClass, "font-mono")}
                {...register("cwd")}
              />
            </label>
          </div>

          {error && (
            <p role="alert" className="text-destructive text-sm">
              {error}
            </p>
          )}
        </div>

        {/* Jira-style sticky footer */}
        <div className="border-border bg-muted/25 flex shrink-0 flex-wrap items-center justify-between gap-3 border-t px-6 py-3.5">
          {mode === "create" ? (
            <label className="text-muted-foreground hover:text-foreground inline-flex cursor-pointer items-center gap-2 text-xs select-none">
              <input
                type="checkbox"
                data-slot="task-create-another"
                checked={createAnother}
                onChange={(event) => setCreateAnother(event.target.checked)}
                className="accent-brand size-3.5 rounded"
              />
              <span>Create another</span>
            </label>
          ) : (
            <span className="text-muted-foreground hidden text-xs sm:inline">
              Press <kbd className="bg-muted rounded px-1 py-0.5 font-mono text-[10px]">⌘↵</kbd> to
              save
            </span>
          )}

          <div className="ml-auto flex items-center gap-2">
            <Button
              type="button"
              variant="ghost"
              disabled={busy}
              disabledReason="Wait for the task to finish saving."
              onClick={onClose}
            >
              Cancel
            </Button>
            <Button
              type="submit"
              variant="brand"
              disabled={busy}
              disabledReason="Saving the task."
              data-slot="task-form-submit"
            >
              {busy ? "Saving…" : mode === "edit" ? "Save changes" : "Create task"}
            </Button>
          </div>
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

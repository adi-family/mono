import { useEffect, useMemo, useRef, useState } from "react";
import { useForm } from "react-hook-form";
import {
  AlertTriangle,
  Archive,
  ArrowLeft,
  ArrowRight,
  Calendar,
  Check,
  CheckCircle2,
  CircleMinus,
  Clock,
  Copy,
  CornerUpLeft,
  Crosshair,
  Folder,
  ListTree,
  MoreHorizontal,
  Network,
  Pencil,
  Plus,
  RotateCcw,
  Search,
  Tag,
  Terminal,
  Trash2,
  User,
  X,
} from "lucide-react";
import { Button, cn } from "@design-system/ui";

import { ChatMarkdown } from "../ChatMarkdown";
import { copyAdiRef, formatAdiRef } from "../../lib/adi-refs";
import { copyText } from "../../lib/copy-text";
import { newChatHref } from "../../lib/app-chat-model";
import { sourceName } from "../../lib/app-chat-sources";
import {
  blockedReasonSummary,
  dateInputToUnixSec,
  formatFullTimestamp,
  formatRelativeAge,
  formatScheduleRange,
  parseAssignees,
  statusLabel,
  uiStatusOf,
  unixSecToDateInput,
  type EnrichedTask,
  type TaskActivity,
  type TaskDetailState,
  type TaskRow,
  type UpdateTaskInput,
  type WholeTaskRow,
} from "../../lib/tasks";
import { TaskActivityFeed } from "./TaskActivityFeed";
import { filterBlockerCandidates } from "./TaskBlockerMultiSelect";
import { TaskBodyState } from "./TasksStateViews";
import { TaskStatusIcon } from "./TaskStatusIcon";
import { useWholeTask } from "./useTaskBody";

function ResultCompletionForm({
  taskId,
  schema,
  busy,
  error,
  onComplete,
}: {
  taskId: string;
  schema: unknown;
  busy: boolean;
  error?: string | null;
  onComplete: (id: string, result: unknown) => Promise<boolean>;
}) {
  const {
    register,
    handleSubmit,
    setError,
    reset,
    formState: { errors },
  } = useForm<{ rawJson: string }>({
    defaultValues: { rawJson: "" },
  });

  const submit = handleSubmit(async ({ rawJson }) => {
    const trimmed = rawJson.trim();
    let parsed: unknown = undefined;
    if (trimmed) {
      try {
        parsed = JSON.parse(trimmed);
      } catch (cause) {
        setError("rawJson", {
          type: "validate",
          message: cause instanceof Error ? `Invalid JSON: ${cause.message}` : "Invalid JSON.",
        });
        return;
      }
    }
    const ok = await onComplete(taskId, parsed);
    if (ok) reset();
  });

  return (
    <form
      onSubmit={submit}
      data-slot="task-completion-form"
      className="border-border bg-muted/30 space-y-3 rounded-lg border p-3.5"
    >
      <div className="flex items-center justify-between gap-2">
        <span className="text-xs font-medium">Needs input to complete</span>
      </div>
      <details className="text-xs">
        <summary className="text-muted-foreground hover:text-foreground cursor-pointer select-none">
          Required result schema
        </summary>
        <pre className="bg-background mt-2 max-h-44 overflow-auto rounded-md border p-2.5 font-mono text-[11px] leading-relaxed">
          {JSON.stringify(schema, null, 2)}
        </pre>
      </details>
      <textarea
        rows={3}
        aria-label="Completion result JSON"
        placeholder="{} (result as JSON)"
        className="border-input bg-background focus-visible:ring-ring/50 w-full rounded-md border px-2.5 py-2 font-mono text-xs outline-none focus-visible:ring-2"
        {...register("rawJson")}
      />
      {(errors.rawJson?.message || error) && (
        <p role="alert" className="text-destructive text-xs">
          {errors.rawJson?.message ?? error}
        </p>
      )}
      <div className="flex justify-end">
        <Button
          type="submit"
          size="sm"
          disabled={busy}
          disabledReason="Submitting the task result."
        >
          {busy ? "Submitting…" : "Submit result"}
        </Button>
      </div>
    </form>
  );
}

export function TaskDetailPane({
  task,
  multiSource = false,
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
  task: EnrichedTask;
  multiSource?: boolean;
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
  onArchive: (id: string, cascade: boolean) => Promise<boolean>;
  onGiveUp: () => void;
  onDelete: () => void;
}) {
  const { body, editable, ...reading } = useWholeTask(source, task.row);
  const row = { ...task.row, ...body };
  const [menuOpen, setMenuOpen] = useState(false);
  const [copiedId, setCopiedId] = useState(false);
  const [detailsExpanded, setDetailsExpanded] = useState(false);
  const [blockerPickerOpen, setBlockerPickerOpen] = useState(false);
  const [blockerQuery, setBlockerQuery] = useState("");
  const [scheduleError, setScheduleError] = useState<string | null>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const blockerSearchRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    setMenuOpen(false);
    setDetailsExpanded(false);
    setBlockerPickerOpen(false);
    setBlockerQuery("");
    setScheduleError(null);
    onClearBlockerError?.();
  }, [row.id]);

  useEffect(() => {
    if (blockerPickerOpen) {
      blockerSearchRef.current?.focus();
    }
  }, [blockerPickerOpen]);

  const tasksById = useMemo(() => {
    const map = new Map<string, TaskRow>();
    for (const candidate of allTasks) map.set(candidate.id, candidate);
    return map;
  }, [allTasks]);

  const blockedByIds = row.blocked_by ?? [];
  const blocksIds = row.blocks ?? [];
  const excludedBlockerIds = useMemo(
    () => new Set([row.id, ...blockedByIds]),
    [row.id, blockedByIds],
  );
  const blockerCandidates = useMemo(
    () =>
      blockerPickerOpen ? filterBlockerCandidates(allTasks, blockerQuery, excludedBlockerIds) : [],
    [allTasks, blockerPickerOpen, blockerQuery, excludedBlockerIds],
  );
  const visibleBlockerCandidates = blockerCandidates.slice(0, 60);
  const hiddenBlockerCandidates = blockerCandidates.length - visibleBlockerCandidates.length;
  const blockedHint = blockedReasonSummary(task);
  const selectRelated = onSelectRelatedTask ?? onSelectParent;

  useEffect(() => {
    if (!menuOpen) return;
    const onPointerDown = (event: PointerEvent) => {
      if (event.target instanceof Node && !menuRef.current?.contains(event.target)) {
        setMenuOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setMenuOpen(false);
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [menuOpen]);

  const statusToneClass =
    task.uiStatus === "blocked"
      ? "text-[#D96B43] dark:text-[#F08A66]"
      : task.uiStatus === "done" || task.uiStatus === "archived"
        ? "text-muted-foreground"
        : "text-foreground";

  const updatedAge = formatRelativeAge(row.updated_at || row.created_at);
  const scheduleSummary = formatScheduleRange(row.start_at, row.due_at);
  const startDateValue = unixSecToDateInput(row.start_at);
  const dueDateValue = unixSecToDateInput(row.due_at);
  const detailsText = row.details?.trim() ?? "";
  const isLongDetails = detailsText.length > 480 || detailsText.split("\n").length > 8;

  const conversations = detail?.conversations ?? [];
  const comments = detail?.comments ?? [];
  const activity: TaskActivity[] =
    detail?.activity && detail.activity.length > 0
      ? detail.activity
      : row.created_at > 0
        ? [{ kind: "created", what: "Task created", at: row.created_at }]
        : [];

  const taskRef = {
    kind: "task" as const,
    id: row.id,
    ...(source ? { source } : {}),
    ...(row.title ? { label: row.title } : {}),
  };

  const assignees = parseAssignees(row.assignee);
  const newChatUrl = newChatHref(assignees[0] ?? "", source, `${formatAdiRef(taskRef)} `);

  async function handleCopyId() {
    if (await copyAdiRef(taskRef)) {
      setCopiedId(true);
      window.setTimeout(() => setCopiedId(false), 1500);
    }
  }

  return (
    <aside
      data-region="task-detail"
      data-task-id={row.id}
      aria-label="Task detail"
      className="flex min-h-0 min-w-0 flex-1 flex-col gap-7 overflow-y-auto px-6 py-5 lg:px-7 lg:py-6"
    >
      <div className="lg:hidden">
        <button
          type="button"
          onClick={onBackToList}
          className="text-muted-foreground hover:text-foreground inline-flex items-center gap-1.5 text-xs font-medium"
        >
          <ArrowLeft aria-hidden="true" className="size-3.5" />
          Back to task list
        </button>
      </div>

      {/* 3a. Summary + focus & more actions */}
      <div data-region="task-summary" className="flex flex-col gap-2.5">
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => void handleCopyId()}
            title={`Copy task reference: ${formatAdiRef(taskRef)}`}
            className="text-muted-foreground hover:text-foreground inline-flex items-center gap-1 rounded px-1 py-0.5 font-mono text-xs transition-colors"
          >
            {row.id}
            {copiedId ? (
              <Check aria-hidden="true" className="size-3 text-emerald-500" />
            ) : (
              <Copy aria-hidden="true" className="size-3 opacity-50" />
            )}
          </button>

          <span
            data-slot="task-detail-status"
            data-status={task.uiStatus}
            title={blockedHint ?? undefined}
            className={cn(
              "bg-muted inline-flex h-6 items-center gap-1.5 rounded-md px-2 text-xs font-medium",
              statusToneClass,
            )}
          >
            <TaskStatusIcon status={task.uiStatus} size="sm" />
            {statusLabel(task.uiStatus)}
          </span>

          {task.hasSubs && (
            <button
              type="button"
              data-slot="task-focus-button"
              onClick={onFocus}
              className="border-input text-foreground hover:bg-muted/60 focus-visible:ring-ring ml-auto inline-flex h-8 items-center gap-1.5 rounded-md border bg-transparent px-2.5 text-[13px] font-medium outline-none transition-colors focus-visible:ring-2"
            >
              <Crosshair aria-hidden="true" strokeWidth={1.75} className="size-3.5" />
              Focus
            </button>
          )}

          <div ref={menuRef} className={cn("relative", !task.hasSubs && "ml-auto")}>
            <button
              type="button"
              aria-label="More actions"
              aria-haspopup="menu"
              aria-expanded={menuOpen}
              data-slot="task-more-actions"
              onClick={() => setMenuOpen((prev) => !prev)}
              className="text-muted-foreground hover:bg-muted/60 hover:text-foreground focus-visible:ring-ring inline-flex size-8 items-center justify-center rounded-md outline-none transition-colors focus-visible:ring-2"
            >
              <MoreHorizontal aria-hidden="true" className="size-4" />
            </button>
            {menuOpen && (
              <div
                role="menu"
                aria-label="Task actions"
                className="bg-popover text-popover-foreground border-border absolute top-full right-0 z-40 mt-1 w-52 rounded-lg border p-1 shadow-md"
              >
                {row.status === "open" && row.output_schema == null && (
                  <button
                    type="button"
                    role="menuitem"
                    disabled={busy}
                    onClick={() => {
                      setMenuOpen(false);
                      void onComplete(row.id);
                    }}
                    className="hover:bg-accent focus:bg-accent flex w-full items-center gap-2 rounded-sm px-2 py-1.5 text-left text-xs outline-none disabled:opacity-50"
                  >
                    <CheckCircle2 aria-hidden="true" className="size-3.5" />
                    Mark done
                  </button>
                )}
                {row.status !== "open" && (
                  <button
                    type="button"
                    role="menuitem"
                    disabled={busy}
                    onClick={() => {
                      setMenuOpen(false);
                      void onReopen(row.id);
                    }}
                    className="hover:bg-accent focus:bg-accent flex w-full items-center gap-2 rounded-sm px-2 py-1.5 text-left text-xs outline-none disabled:opacity-50"
                  >
                    <RotateCcw aria-hidden="true" className="size-3.5" />
                    Reopen
                  </button>
                )}
                <button
                  type="button"
                  role="menuitem"
                  disabled={busy || !editable}
                  title={editable ? undefined : "Available once the details are loaded"}
                  onClick={() => {
                    setMenuOpen(false);
                    if (editable) onEdit(editable);
                  }}
                  className="hover:bg-accent focus:bg-accent flex w-full items-center gap-2 rounded-sm px-2 py-1.5 text-left text-xs outline-none disabled:opacity-50"
                >
                  <Pencil aria-hidden="true" className="size-3.5" />
                  Edit task…
                </button>
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setMenuOpen(false);
                    void copyText(row.id);
                  }}
                  className="hover:bg-accent focus:bg-accent flex w-full items-center gap-2 rounded-sm px-2 py-1.5 text-left text-xs outline-none"
                >
                  <Copy aria-hidden="true" className="size-3.5" />
                  Copy raw task ID
                </button>
                <button
                  type="button"
                  role="menuitem"
                  disabled={busy}
                  onClick={() => {
                    setMenuOpen(false);
                    onAddSubtask();
                  }}
                  className="hover:bg-accent focus:bg-accent flex w-full items-center gap-2 rounded-sm px-2 py-1.5 text-left text-xs outline-none disabled:opacity-50"
                >
                  <Plus aria-hidden="true" className="size-3.5" />
                  Add subtask…
                </button>
                {row.status === "open" && (
                  <>
                    <div role="separator" className="bg-border my-1 h-px" />
                    <button
                      type="button"
                      role="menuitem"
                      disabled={busy}
                      onClick={() => {
                        setMenuOpen(false);
                        onGiveUp();
                      }}
                      className="hover:bg-accent focus:bg-accent flex w-full items-center gap-2 rounded-sm px-2 py-1.5 text-left text-xs outline-none disabled:opacity-50"
                    >
                      <AlertTriangle aria-hidden="true" className="size-3.5" />
                      Give up…
                    </button>
                    <button
                      type="button"
                      role="menuitem"
                      disabled={busy}
                      onClick={() => {
                        setMenuOpen(false);
                        void onArchive(row.id, false);
                      }}
                      className="hover:bg-accent focus:bg-accent flex w-full items-center gap-2 rounded-sm px-2 py-1.5 text-left text-xs outline-none disabled:opacity-50"
                    >
                      <Archive aria-hidden="true" className="size-3.5" />
                      Archive
                    </button>
                    {task.subsOpen > 0 && (
                      <button
                        type="button"
                        role="menuitem"
                        disabled={busy}
                        onClick={() => {
                          setMenuOpen(false);
                          void onArchive(row.id, true);
                        }}
                        className="hover:bg-accent focus:bg-accent flex w-full items-center gap-2 rounded-sm px-2 py-1.5 text-left text-xs outline-none disabled:opacity-50"
                      >
                        <Archive aria-hidden="true" className="size-3.5" />
                        Archive with subtasks
                      </button>
                    )}
                  </>
                )}
                <div role="separator" className="bg-border my-1 h-px" />
                <button
                  type="button"
                  role="menuitem"
                  disabled={busy}
                  onClick={() => {
                    setMenuOpen(false);
                    onDelete();
                  }}
                  className="text-destructive hover:bg-destructive/10 focus:bg-destructive/10 flex w-full items-center gap-2 rounded-sm px-2 py-1.5 text-left text-xs outline-none disabled:opacity-50"
                >
                  <Trash2 aria-hidden="true" className="size-3.5" />
                  Delete…
                </button>
              </div>
            )}
          </div>

          {onClose && (
            <button
              type="button"
              aria-label="Close task detail"
              data-slot="task-detail-close"
              onClick={onClose}
              className="text-muted-foreground hover:bg-muted/60 hover:text-foreground focus-visible:ring-ring hidden size-8 items-center justify-center rounded-md outline-none transition-colors focus-visible:ring-2 lg:inline-flex"
            >
              <X aria-hidden="true" strokeWidth={1.75} className="size-4" />
            </button>
          )}
        </div>

        <h2 className="text-foreground text-lg leading-snug font-semibold wrap-anywhere">
          {row.title}
        </h2>

        <div className="text-muted-foreground flex flex-wrap items-center gap-x-4 gap-y-1.5 text-[13px]">
          {multiSource && (
            <span data-slot="task-detail-source" className="inline-flex items-center gap-1.5">
              <Network aria-hidden="true" strokeWidth={1.5} className="size-3.5" />
              {sourceName(source)}
            </span>
          )}
          {projectLabel && (
            <span className="inline-flex items-center gap-1.5">
              <Folder aria-hidden="true" strokeWidth={1.75} className="size-3.5" />
              {projectLabel}
            </span>
          )}
          {assignees.length > 0 && (
            <span className="inline-flex flex-wrap items-center gap-1.5">
              <User aria-hidden="true" strokeWidth={1.75} className="size-3.5 shrink-0" />
              {assignees.map((name) => (
                <span
                  key={name}
                  className="bg-muted/80 text-foreground/90 rounded-full px-2 py-0.5 text-xs font-medium"
                >
                  {name}
                </span>
              ))}
            </span>
          )}
          <span
            className="inline-flex items-center gap-1.5 tabular-nums"
            title={formatFullTimestamp(row.updated_at || row.created_at)}
          >
            <Clock aria-hidden="true" strokeWidth={1.75} className="size-3.5" />
            {updatedAge === "now" ? "Updated just now" : `Updated ${updatedAge} ago`}
          </span>
          {scheduleSummary && (
            <span
              data-slot="task-detail-schedule-summary"
              className="inline-flex items-center gap-1.5 tabular-nums"
            >
              <Calendar aria-hidden="true" strokeWidth={1.5} className="size-3.5" />
              {scheduleSummary}
            </span>
          )}
          {row.parent && (
            <button
              type="button"
              onClick={() => onSelectParent(row.parent!)}
              className="hover:text-foreground inline-flex items-center gap-1.5 transition-colors"
            >
              <CornerUpLeft aria-hidden="true" strokeWidth={1.75} className="size-3.5" />
              Part of <span className="font-mono text-xs">{row.parent}</span>
            </button>
          )}
          {row.tag && (
            <span className="inline-flex items-center gap-1.5">
              <Tag aria-hidden="true" strokeWidth={1.75} className="size-3.5" />
              <span className="font-mono text-xs">{row.tag}</span>
            </span>
          )}
        </div>

        {row.cwd && (
          <p
            title={row.cwd}
            className="text-muted-foreground inline-flex items-center gap-1.5 truncate font-mono text-xs"
          >
            <Terminal aria-hidden="true" strokeWidth={1.75} className="size-3.5 shrink-0" />
            <span className="truncate">{row.cwd}</span>
          </p>
        )}

        {row.give_up_reason && (
          <div
            role="status"
            className="border-warning/40 bg-warning/10 mt-1 flex items-start justify-between gap-3 rounded-lg border px-3 py-2.5 text-xs"
          >
            <div className="min-w-0">
              <p className="text-foreground font-medium">Gave up</p>
              <p className="text-muted-foreground mt-0.5 whitespace-pre-wrap wrap-anywhere">
                {row.give_up_reason}
              </p>
            </div>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={busy}
              disabledReason="Wait for the current action to finish."
              onClick={() => void onReopen(row.id)}
              className="h-7 shrink-0 px-2 text-xs"
            >
              Clear
            </Button>
          </div>
        )}

        {detailsText && (
          <div className="border-border mt-1 border-t pt-3">
            <div
              className={cn(
                "text-foreground/90 text-[13px] leading-relaxed",
                isLongDetails &&
                  !detailsExpanded &&
                  "max-h-48 overflow-hidden [mask-image:linear-gradient(to_bottom,black_65%,transparent)]",
              )}
            >
              <ChatMarkdown source={source}>{detailsText}</ChatMarkdown>
            </div>
            {isLongDetails && (
              <button
                type="button"
                onClick={() => setDetailsExpanded((prev) => !prev)}
                className="text-muted-foreground hover:text-foreground mt-1.5 text-xs font-medium"
              >
                {detailsExpanded ? "Show less" : "Show full details"}
              </button>
            )}
          </div>
        )}
        <TaskBodyState {...reading} />

        {row.status === "open" && row.output_schema != null && (
          <div className="mt-1">
            <ResultCompletionForm
              key={row.id}
              taskId={row.id}
              schema={row.output_schema}
              busy={busy}
              error={actionError}
              onComplete={onComplete}
            />
          </div>
        )}

        {row.result != null && (
          <details className="border-border mt-1 border-t pt-2.5 text-xs">
            <summary className="text-muted-foreground hover:text-foreground cursor-pointer font-medium select-none">
              Completed result
            </summary>
            <pre className="bg-muted/50 mt-2 max-h-56 overflow-auto rounded-md border p-2.5 font-mono text-[11px] leading-relaxed">
              {JSON.stringify(row.result, null, 2)}
            </pre>
          </details>
        )}

        {actionError && !(row.status === "open" && row.output_schema != null) && (
          <p role="alert" className="text-destructive text-xs">
            {actionError}
          </p>
        )}
      </div>

      {/* Schedule: Start date & Due date */}
      {onUpdateSchedule && (
        <div data-region="task-schedule" className="flex flex-col gap-2">
          <div className="text-muted-foreground flex items-center gap-2">
            <Calendar aria-hidden="true" strokeWidth={1.5} className="size-3.5" />
            <h3 className="text-[13px] font-medium">Schedule</h3>
          </div>
          <div className="border-border grid grid-cols-2 gap-2.5 border-t pt-2.5">
            <label className="block space-y-1">
              <span className="text-muted-foreground block text-xs">Start date</span>
              <div className="flex items-center gap-1">
                <input
                  type="date"
                  aria-label="Detail start date"
                  data-slot="task-detail-start-at"
                  value={startDateValue}
                  disabled={busy}
                  onChange={(event) => {
                    const nextStart = dateInputToUnixSec(event.target.value);
                    if (
                      nextStart !== null &&
                      typeof row.due_at === "number" &&
                      nextStart > row.due_at
                    ) {
                      setScheduleError("Start date cannot be after due date.");
                      return;
                    }
                    setScheduleError(null);
                    void onUpdateSchedule({ id: row.id, start_at: nextStart });
                  }}
                  className="border-input bg-muted/25 text-foreground focus-visible:ring-ring h-8 w-full min-w-0 rounded-md border px-2 text-xs tabular-nums outline-none focus-visible:ring-2 disabled:opacity-50"
                />
                {startDateValue && (
                  <button
                    type="button"
                    aria-label="Clear detail start date"
                    data-slot="task-detail-clear-start-at"
                    disabled={busy}
                    onClick={() => {
                      setScheduleError(null);
                      void onUpdateSchedule({ id: row.id, start_at: null });
                    }}
                    className="text-muted-foreground hover:text-foreground hover:bg-muted inline-flex size-7 shrink-0 items-center justify-center rounded-md transition-colors disabled:opacity-50"
                  >
                    <X aria-hidden="true" strokeWidth={1.5} className="size-3.5" />
                  </button>
                )}
              </div>
            </label>

            <label className="block space-y-1">
              <span className="text-muted-foreground block text-xs">Due date</span>
              <div className="flex items-center gap-1">
                <input
                  type="date"
                  aria-label="Detail due date"
                  data-slot="task-detail-due-at"
                  value={dueDateValue}
                  disabled={busy}
                  onChange={(event) => {
                    const nextDue = dateInputToUnixSec(event.target.value);
                    if (
                      nextDue !== null &&
                      typeof row.start_at === "number" &&
                      row.start_at > nextDue
                    ) {
                      setScheduleError("Due date cannot be before start date.");
                      return;
                    }
                    setScheduleError(null);
                    void onUpdateSchedule({ id: row.id, due_at: nextDue });
                  }}
                  className="border-input bg-muted/25 text-foreground focus-visible:ring-ring h-8 w-full min-w-0 rounded-md border px-2 text-xs tabular-nums outline-none focus-visible:ring-2 disabled:opacity-50"
                />
                {dueDateValue && (
                  <button
                    type="button"
                    aria-label="Clear detail due date"
                    data-slot="task-detail-clear-due-at"
                    disabled={busy}
                    onClick={() => {
                      setScheduleError(null);
                      void onUpdateSchedule({ id: row.id, due_at: null });
                    }}
                    className="text-muted-foreground hover:text-foreground hover:bg-muted inline-flex size-7 shrink-0 items-center justify-center rounded-md transition-colors disabled:opacity-50"
                  >
                    <X aria-hidden="true" strokeWidth={1.5} className="size-3.5" />
                  </button>
                )}
              </div>
            </label>
          </div>
          {scheduleError && (
            <p role="alert" data-slot="task-schedule-error" className="text-destructive text-xs">
              {scheduleError}
            </p>
          )}
        </div>
      )}

      {/* 3b. Dependencies: Blocked by + Blocks */}
      <div data-region="task-blocked-by" className="flex flex-col">
        <div className="text-muted-foreground mb-2 flex items-center gap-2">
          <CircleMinus aria-hidden="true" strokeWidth={1.5} className="size-3.5" />
          <h3 className="text-[13px] font-medium">Blocked by</h3>
          {blockedByIds.length > 0 && (
            <span className="text-muted-foreground/80 text-xs tabular-nums">
              {task.blockedByOpen > 0
                ? `${task.blockedByOpen} open`
                : `${blockedByIds.length} resolved`}
            </span>
          )}
          {onAddBlocker && (
            <button
              type="button"
              aria-label="Add blocker"
              aria-expanded={blockerPickerOpen}
              data-slot="task-add-blocker"
              disabled={busy}
              onClick={() => {
                onClearBlockerError?.();
                setBlockerPickerOpen((prev) => !prev);
                setBlockerQuery("");
              }}
              className="text-muted-foreground hover:text-foreground hover:bg-muted/60 ml-auto inline-flex h-7 items-center gap-1.5 rounded-md px-2 text-[13px] transition-colors disabled:opacity-50"
            >
              <Plus aria-hidden="true" strokeWidth={1.5} className="size-3.5" />
              Add
            </button>
          )}
        </div>

        {blockerError && (
          <p role="alert" data-slot="task-blocker-error" className="text-destructive mb-2 text-xs">
            {blockerError}
          </p>
        )}

        {blockerPickerOpen && onAddBlocker && (
          <div
            data-slot="task-blocker-picker"
            className="border-border bg-muted/20 mb-2 flex flex-col overflow-hidden rounded-md border"
          >
            <div className="border-border flex items-center gap-2 border-b px-2.5 py-1.5">
              <Search
                aria-hidden="true"
                strokeWidth={1.5}
                className="text-muted-foreground size-3.5 shrink-0"
              />
              <input
                ref={blockerSearchRef}
                type="text"
                aria-label="Search blocker tasks"
                data-slot="task-blocker-search"
                placeholder="Search tasks by ID or title…"
                value={blockerQuery}
                disabled={busy}
                onChange={(event) => setBlockerQuery(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Escape") {
                    event.preventDefault();
                    setBlockerPickerOpen(false);
                    setBlockerQuery("");
                    onClearBlockerError?.();
                  }
                }}
                className="text-foreground placeholder:text-muted-foreground min-w-0 flex-1 bg-transparent text-[13px] outline-none"
              />
              <button
                type="button"
                aria-label="Close blocker picker"
                onClick={() => {
                  setBlockerPickerOpen(false);
                  setBlockerQuery("");
                  onClearBlockerError?.();
                }}
                className="text-muted-foreground hover:text-foreground inline-flex size-6 items-center justify-center rounded transition-colors"
              >
                <X aria-hidden="true" strokeWidth={1.5} className="size-3.5" />
              </button>
            </div>
            <div
              role="listbox"
              aria-label="Available blocker tasks"
              className="max-h-48 overflow-y-auto p-1"
            >
              {visibleBlockerCandidates.length > 0 ? (
                <>
                  {visibleBlockerCandidates.map((candidate) => {
                    const candidateStatus = uiStatusOf(candidate);
                    return (
                      <button
                        key={candidate.id}
                        type="button"
                        role="option"
                        aria-selected={false}
                        data-slot="task-blocker-candidate"
                        data-task-id={candidate.id}
                        disabled={busy}
                        onClick={async () => {
                          const ok = await onAddBlocker(row.id, candidate.id);
                          if (ok) {
                            setBlockerPickerOpen(false);
                            setBlockerQuery("");
                          }
                        }}
                        className="hover:bg-muted/60 focus-visible:bg-muted/60 flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-xs transition-colors outline-none disabled:opacity-50"
                      >
                        <TaskStatusIcon status={candidateStatus} size="sm" />
                        <span
                          className={cn(
                            "min-w-0 flex-1 truncate",
                            candidateStatus === "done" || candidateStatus === "archived"
                              ? "text-muted-foreground line-through"
                              : "text-foreground",
                          )}
                        >
                          {candidate.title}
                        </span>
                        <span className="text-muted-foreground shrink-0 text-[11px]">
                          {statusLabel(candidateStatus)}
                        </span>
                        <span className="text-muted-foreground shrink-0 font-mono text-[11px]">
                          {candidate.id}
                        </span>
                      </button>
                    );
                  })}
                  {hiddenBlockerCandidates > 0 && (
                    <p className="text-muted-foreground px-2 py-1 text-center text-xs tabular-nums">
                      {hiddenBlockerCandidates} more tasks — refine your search
                    </p>
                  )}
                </>
              ) : (
                <p className="text-muted-foreground px-2 py-2.5 text-center text-xs">
                  {blockerQuery.trim() ? "No matching tasks" : "No eligible tasks to add"}
                </p>
              )}
            </div>
          </div>
        )}

        {blockedByIds.length > 0 ? (
          blockedByIds.map((blockerId) => {
            const blocker = tasksById.get(blockerId);
            const blockerStatus = blocker ? uiStatusOf(blocker) : null;
            const resolved = blockerStatus === "done" || blockerStatus === "archived";
            return (
              <div
                key={blockerId}
                data-slot="task-detail-blocker"
                data-blocker-id={blockerId}
                className="border-border hover:bg-muted/40 flex items-center gap-1 border-t transition-colors"
              >
                <button
                  type="button"
                  onClick={() => selectRelated(blockerId)}
                  disabled={!blocker}
                  className="flex min-w-0 flex-1 items-center gap-2.5 py-2 text-left text-[13px] disabled:cursor-default"
                >
                  {blockerStatus ? (
                    <TaskStatusIcon status={blockerStatus} size="sm" />
                  ) : (
                    <CircleMinus
                      aria-hidden="true"
                      strokeWidth={1.5}
                      className="text-muted-foreground size-3.5 shrink-0"
                    />
                  )}
                  <span
                    className={cn(
                      "min-w-0 flex-1 truncate",
                      resolved ? "text-muted-foreground line-through" : "text-foreground",
                    )}
                  >
                    {blocker ? blocker.title : blockerId}
                  </span>
                  <span className="text-muted-foreground ml-auto flex shrink-0 items-center gap-2 text-xs">
                    {blockerStatus && <span>{statusLabel(blockerStatus)}</span>}
                    <span className="font-mono">{blockerId}</span>
                  </span>
                </button>
                {onRemoveBlocker && (
                  <button
                    type="button"
                    aria-label={`Remove blocker ${blockerId}`}
                    title={`Remove blocker ${blockerId}`}
                    data-slot="task-remove-blocker"
                    disabled={busy}
                    onClick={() => void onRemoveBlocker(row.id, blockerId)}
                    className="text-muted-foreground hover:text-foreground hover:bg-muted inline-flex size-7 shrink-0 items-center justify-center rounded-md transition-colors disabled:opacity-50"
                  >
                    <X aria-hidden="true" strokeWidth={1.5} className="size-3.5" />
                  </button>
                )}
              </div>
            );
          })
        ) : !blockerPickerOpen ? (
          <div className="border-border text-muted-foreground border-t py-2 text-[13px]">
            No blockers
          </div>
        ) : null}
      </div>

      {blocksIds.length > 0 && (
        <div data-region="task-blocks" className="flex flex-col">
          <div className="text-muted-foreground mb-2 flex items-center gap-2">
            <ArrowRight aria-hidden="true" strokeWidth={1.5} className="size-3.5" />
            <h3 className="text-[13px] font-medium">Blocks</h3>
            <span className="text-muted-foreground/80 text-xs tabular-nums">
              {blocksIds.length}
            </span>
          </div>
          {blocksIds.map((blockedId) => {
            const blockedTask = tasksById.get(blockedId);
            const blockedStatus = blockedTask ? uiStatusOf(blockedTask) : null;
            const resolved = blockedStatus === "done" || blockedStatus === "archived";
            return (
              <button
                key={blockedId}
                type="button"
                data-slot="task-detail-blocks-item"
                data-blocked-id={blockedId}
                onClick={() => selectRelated(blockedId)}
                disabled={!blockedTask}
                className="border-border hover:bg-muted/40 flex w-full items-center gap-2.5 border-t py-2 text-left text-[13px] transition-colors disabled:cursor-default"
              >
                {blockedStatus ? (
                  <TaskStatusIcon status={blockedStatus} size="sm" />
                ) : (
                  <CircleMinus
                    aria-hidden="true"
                    strokeWidth={1.5}
                    className="text-muted-foreground size-3.5 shrink-0"
                  />
                )}
                <span
                  className={cn(
                    "min-w-0 flex-1 truncate",
                    resolved ? "text-muted-foreground line-through" : "text-foreground",
                  )}
                >
                  {blockedTask ? blockedTask.title : blockedId}
                </span>
                <span className="text-muted-foreground ml-auto flex shrink-0 items-center gap-2 text-xs">
                  {blockedStatus && <span>{statusLabel(blockedStatus)}</span>}
                  <span className="font-mono">{blockedId}</span>
                </span>
              </button>
            );
          })}
        </div>
      )}

      {/* 3c. Subtasks: click one to focus into parent & select it */}
      <div data-region="task-subtasks" className="flex flex-col">
        <div className="text-muted-foreground mb-2 flex items-center gap-2">
          <ListTree aria-hidden="true" strokeWidth={1.75} className="size-3.5" />
          <h3 className="text-[13px] font-medium">Subtasks</h3>
          {task.subsLabel && (
            <span className="text-muted-foreground/80 font-mono text-xs tabular-nums">
              {task.subsLabel}
            </span>
          )}
          <button
            type="button"
            data-slot="task-add-subtask"
            onClick={onAddSubtask}
            className="text-muted-foreground hover:text-foreground hover:bg-muted/60 ml-auto inline-flex h-7 items-center gap-1.5 rounded-md px-2 text-[13px] transition-colors"
          >
            <Plus aria-hidden="true" strokeWidth={2} className="size-3.5" />
            Add
          </button>
        </div>
        {subtasks.length > 0 ? (
          subtasks.map((sub) => (
            <button
              key={sub.row.id}
              type="button"
              data-slot="task-detail-subtask"
              onClick={() => onOpenSubtask(sub.row.id)}
              className="border-border hover:bg-muted/40 flex w-full items-center gap-2.5 border-t py-2 text-left text-[13px] transition-colors"
            >
              <TaskStatusIcon status={sub.uiStatus} size="sm" />
              <span
                className={cn(
                  "min-w-0 flex-1 truncate",
                  sub.uiStatus === "done" || sub.uiStatus === "archived"
                    ? "text-muted-foreground line-through"
                    : "text-foreground",
                )}
              >
                {sub.row.title}
              </span>
              <span className="text-muted-foreground ml-auto flex shrink-0 items-center gap-2 font-mono text-xs tabular-nums">
                {sub.subsLabel && <span>{sub.subsLabel}</span>}
                <span>{sub.row.id}</span>
              </span>
            </button>
          ))
        ) : (
          <div className="border-border text-muted-foreground border-t py-2 text-[13px]">
            No subtasks
          </div>
        )}
      </div>

      {/* 3c. Unified comment-style Activity & Conversations stream + inline @agent composer */}
      <TaskActivityFeed
        row={row}
        taskRef={taskRef}
        source={source}
        conversations={conversations}
        activity={activity}
        comments={comments}
        detailLoading={detailLoading}
        newChatUrl={newChatUrl}
        onOpenSubtask={onOpenSubtask}
      />
    </aside>
  );
}

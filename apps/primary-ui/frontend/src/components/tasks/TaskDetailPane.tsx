import { useEffect, useRef, useState } from "react";
import { useForm } from "react-hook-form";
import {
  Activity,
  AlertTriangle,
  Archive,
  ArrowLeft,
  Check,
  CheckCircle2,
  CircleMinus,
  Clock,
  Copy,
  CornerUpLeft,
  Crosshair,
  Folder,
  ListTree,
  LoaderCircle,
  MessageSquare,
  MoreHorizontal,
  Pencil,
  Plus,
  RotateCcw,
  Tag,
  Terminal,
  Trash2,
  User,
  X,
} from "lucide-react";
import { Link } from "react-router-dom";
import { Button, cn } from "@design-system/ui";

import { ChatMarkdown } from "../ChatMarkdown";
import { copyText } from "../../lib/copy-text";
import { newChatHref } from "../../lib/app-chat-model";
import { conversationHref } from "../../lib/app-chat-transcript";
import {
  formatFullTimestamp,
  formatRelativeAge,
  formatTimelineStamp,
  statusLabel,
  type EnrichedTask,
  type TaskActivity,
  type TaskDetailState,
} from "../../lib/tasks";
import { TaskStatusIcon } from "./TaskStatusIcon";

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

function ActivityIcon({ kind }: { kind: string }) {
  switch (kind) {
    case "created":
      return <Plus aria-hidden="true" strokeWidth={1.75} className="size-4" />;
    case "subtask":
      return <ListTree aria-hidden="true" strokeWidth={1.75} className="size-4" />;
    case "message":
      return <MessageSquare aria-hidden="true" strokeWidth={1.75} className="size-4" />;
    case "updated":
      return <Pencil aria-hidden="true" strokeWidth={1.75} className="size-4" />;
    default:
      return <CircleMinus aria-hidden="true" strokeWidth={1.75} className="size-4" />;
  }
}

export function TaskDetailPane({
  task,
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
  task: EnrichedTask;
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
  onEdit: () => void;
  onComplete: (id: string, result?: unknown) => Promise<boolean>;
  onReopen: (id: string) => Promise<boolean>;
  onArchive: (id: string, cascade: boolean) => Promise<boolean>;
  onGiveUp: () => void;
  onDelete: () => void;
}) {
  const { row } = task;
  const [menuOpen, setMenuOpen] = useState(false);
  const [copiedId, setCopiedId] = useState(false);
  const [detailsExpanded, setDetailsExpanded] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    setMenuOpen(false);
    setDetailsExpanded(false);
  }, [row.id]);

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
  const detailsText = row.details?.trim() ?? "";
  const isLongDetails = detailsText.length > 480 || detailsText.split("\n").length > 8;

  const conversations = detail?.conversations ?? [];
  const activity: TaskActivity[] =
    detail?.activity && detail.activity.length > 0
      ? detail.activity
      : row.created_at > 0
        ? [{ kind: "created", what: "Task created", at: row.created_at }]
        : [];

  const newChatUrl = newChatHref(row.assignee?.trim() || "", source);

  async function handleCopyId() {
    if (await copyText(row.id)) {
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
            title="Copy task ID"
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
                  disabled={busy}
                  onClick={() => {
                    setMenuOpen(false);
                    onEdit();
                  }}
                  className="hover:bg-accent focus:bg-accent flex w-full items-center gap-2 rounded-sm px-2 py-1.5 text-left text-xs outline-none disabled:opacity-50"
                >
                  <Pencil aria-hidden="true" className="size-3.5" />
                  Edit task…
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
          {projectLabel && (
            <span className="inline-flex items-center gap-1.5">
              <Folder aria-hidden="true" strokeWidth={1.75} className="size-3.5" />
              {projectLabel}
            </span>
          )}
          {row.assignee && (
            <span className="inline-flex items-center gap-1.5">
              <User aria-hidden="true" strokeWidth={1.75} className="size-3.5" />
              {row.assignee}
            </span>
          )}
          <span
            className="inline-flex items-center gap-1.5 tabular-nums"
            title={formatFullTimestamp(row.updated_at || row.created_at)}
          >
            <Clock aria-hidden="true" strokeWidth={1.75} className="size-3.5" />
            {updatedAge === "now" ? "Updated just now" : `Updated ${updatedAge} ago`}
          </span>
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
              <ChatMarkdown>{detailsText}</ChatMarkdown>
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

      {/* 3b. Subtasks: click one to focus into parent & select it */}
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

      {/* 3c. Conversations: every thread linked to this task */}
      <div data-region="task-conversations" className="flex flex-col">
        <div className="text-muted-foreground mb-2 flex items-center gap-2">
          <MessageSquare aria-hidden="true" strokeWidth={1.75} className="size-3.5" />
          <h3 className="text-[13px] font-medium">Conversations</h3>
          {conversations.length > 0 && (
            <span className="text-muted-foreground/80 font-mono text-xs tabular-nums">
              {conversations.length}
            </span>
          )}
          <Link
            to={newChatUrl}
            data-slot="task-new-conversation"
            className="text-muted-foreground hover:text-foreground hover:bg-muted/60 ml-auto inline-flex h-7 items-center gap-1.5 rounded-md px-2 text-[13px] transition-colors"
          >
            <Plus aria-hidden="true" strokeWidth={2} className="size-3.5" />
            New
          </Link>
        </div>
        {detailLoading && !detail ? (
          <div className="border-border text-muted-foreground flex items-center gap-2 border-t py-3 text-xs">
            <LoaderCircle aria-hidden="true" className="size-3.5 motion-safe:animate-spin" />
            Loading conversations…
          </div>
        ) : conversations.length > 0 ? (
          conversations.map((conv) => (
            <Link
              key={`${conv.agent}:${conv.run_id}`}
              to={conversationHref({ agent: conv.agent, runId: conv.run_id, source })}
              data-slot="task-conversation-link"
              className="border-border hover:bg-muted/40 grid w-full grid-cols-[16px_minmax(0,1fr)_auto] items-center gap-x-2.5 gap-y-1 border-t py-2.5 text-left text-[13px] transition-colors"
            >
              <span className="relative flex items-center justify-center">
                <MessageSquare
                  aria-hidden="true"
                  strokeWidth={1.75}
                  className="text-muted-foreground size-4"
                />
                {conv.running && (
                  <span
                    aria-label="Running"
                    className="absolute -top-0.5 -right-0.5 size-2 rounded-full bg-[#E8532A]"
                  />
                )}
              </span>
              <span className="text-foreground truncate font-medium">{conv.title}</span>
              <span
                className="text-muted-foreground font-mono text-xs tabular-nums"
                title={formatFullTimestamp(conv.last_activity)}
              >
                {formatTimelineStamp(conv.last_activity)}
              </span>
              <span />
              <span className="text-muted-foreground truncate text-xs">
                {conv.preview || conv.agent}
              </span>
              <span className="text-muted-foreground text-right font-mono text-xs tabular-nums">
                {conv.turn_count}
              </span>
            </Link>
          ))
        ) : (
          <div className="border-border text-muted-foreground border-t py-2 text-[13px]">
            No linked conversations yet
          </div>
        )}
      </div>

      {/* 3d. Activity timeline */}
      <div data-region="task-activity" className="flex flex-col">
        <div className="text-muted-foreground mb-2 flex items-center gap-2">
          <Activity aria-hidden="true" strokeWidth={1.75} className="size-3.5" />
          <h3 className="text-[13px] font-medium">Activity</h3>
        </div>
        {detailLoading && !detail ? (
          <div className="text-muted-foreground flex items-center gap-2 py-2 text-xs">
            <LoaderCircle aria-hidden="true" className="size-3.5 motion-safe:animate-spin" />
            Loading activity…
          </div>
        ) : activity.length > 0 ? (
          activity.map((item, idx) => (
            <div
              key={`${item.kind}-${item.at}-${idx}`}
              className="text-muted-foreground grid grid-cols-[16px_minmax(0,1fr)_auto] items-center gap-2.5 py-1.5 text-[13px]"
            >
              <ActivityIcon kind={item.kind} />
              {item.agent && item.run_id ? (
                <Link
                  to={conversationHref({ agent: item.agent, runId: item.run_id, source })}
                  className="hover:text-foreground truncate leading-snug underline-offset-2 hover:underline"
                >
                  {item.what}
                </Link>
              ) : item.related_task_id ? (
                <button
                  type="button"
                  onClick={() => onOpenSubtask(item.related_task_id!)}
                  className="hover:text-foreground truncate text-left leading-snug underline-offset-2 hover:underline"
                >
                  {item.what}
                </button>
              ) : (
                <span className="leading-snug">{item.what}</span>
              )}
              <span
                className="text-muted-foreground/80 font-mono text-xs tabular-nums"
                title={formatFullTimestamp(item.at)}
              >
                {formatTimelineStamp(item.at)}
              </span>
            </div>
          ))
        ) : (
          <p className="text-muted-foreground py-1.5 text-[13px]">No activity recorded</p>
        )}
      </div>
    </aside>
  );
}

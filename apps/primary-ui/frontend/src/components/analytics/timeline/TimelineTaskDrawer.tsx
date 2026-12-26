import { useEffect, useMemo, useRef } from "react";
import { useFocusTrap } from "../../../lib/focus";
import { useQuery } from "@tanstack/react-query";
import {
  Activity,
  AlertTriangle,
  Clock,
  ExternalLink,
  Folder,
  ListTree,
  LoaderCircle,
  MessageSquare,
  Tag,
  User,
  X,
} from "lucide-react";
import { Link } from "react-router-dom";

import { Badge, Button } from "@design-system/ui";

import { TaskDetailDocument } from "../../../graphql/generated/graphql";
import { conversationHref } from "../../../lib/app-chat-transcript";
import { useLiveGraphql } from "../../../lib/live-ws";
import {
  formatFullTimestamp,
  formatTimelineStamp,
  loadTaskDetail,
  mapTaskDetail,
  statusLabel,
  taskDetailKey,
  type EnrichedTask,
  type TaskRow,
} from "../../../lib/tasks";
import { setTasksSource } from "../../../lib/tasks-source";
import { ChatMarkdown } from "../../ChatMarkdown";
import { TaskBodyState } from "../../tasks/TasksStateViews";
import { TaskStatusIcon } from "../../tasks/TaskStatusIcon";
import { useWholeTask } from "../../tasks/useTaskBody";

export type TimelineTaskDrawerProps = {
  taskId: string | null;
  source?: string;
  enrichedById: ReadonlyMap<string, EnrichedTask>;
  childrenByParent: ReadonlyMap<string | null, TaskRow[]>;
  projectPathById: ReadonlyMap<string, string>;
  onSelectTask: (taskId: string) => void;
  onClose: () => void;
};

export function TimelineTaskDrawer({
  taskId,
  source,
  enrichedById,
  childrenByParent,
  projectPathById,
  onSelectTask,
  onClose,
}: TimelineTaskDrawerProps) {
  const selected = taskId ? enrichedById.get(taskId) : undefined;
  const { body, loading, error, onRetry } = useWholeTask(source, selected?.row);
  const panelRef = useRef<HTMLElement>(null);

  useFocusTrap(panelRef, Boolean(taskId && selected));

  useEffect(() => {
    if (!taskId) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [taskId, onClose]);

  const detailVars = useMemo(() => (taskId ? { id: taskId } : undefined), [taskId]);
  const liveDetail = useLiveGraphql({
    enabled: Boolean(taskId),
    source,
    document: TaskDetailDocument,
    variables: detailVars,
    queryKey: taskDetailKey(source, taskId),
    transform: mapTaskDetail,
  });

  const detailQuery = useQuery({
    queryKey: taskDetailKey(source, taskId),
    queryFn: ({ signal }) => loadTaskDetail(source, taskId!)({ signal }),
    enabled: Boolean(taskId),
    refetchInterval: liveDetail ? false : 15_000,
    retry: false,
  });

  if (!taskId || !selected) return null;

  const row = { ...selected.row, ...body };
  const projectLabel = row.project ? (projectPathById.get(row.project) ?? row.project) : null;
  const parentTask = row.parent ? enrichedById.get(row.parent) : undefined;
  const subtasks = (childrenByParent.get(row.id) ?? [])
    .map((child) => enrichedById.get(child.id))
    .filter((item): item is EnrichedTask => Boolean(item));

  const conversations = detailQuery.data?.conversations ?? [];
  const activity = detailQuery.data?.activity ?? [];

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={`Task details: ${row.title}`}
      data-slot="timeline-task-drawer"
      className="fixed inset-0 z-50 flex justify-end"
    >
      {/* Backdrop */}
      <div
        className="fixed inset-0 bg-black/40 backdrop-blur-[1px]"
        onClick={onClose}
        aria-hidden="true"
      />

      {/* Drawer panel */}
      <aside
        ref={panelRef}
        className="bg-background relative z-10 flex h-full w-full max-w-xl flex-col border-l shadow-xl"
      >
        {/* Header */}
        <div className="flex items-start justify-between gap-3 border-b px-5 py-4">
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <TaskStatusIcon status={selected.uiStatus} size="sm" />
              <Badge
                variant={
                  selected.uiStatus === "done"
                    ? "success"
                    : selected.uiStatus === "blocked"
                      ? "warning"
                      : "muted"
                }
              >
                {statusLabel(selected.uiStatus)}
              </Badge>
              <span className="text-muted-foreground font-mono text-xs">{row.id}</span>
            </div>
            <h2 className="mt-1.5 text-base font-semibold leading-snug">{row.title}</h2>
          </div>

          <div className="flex shrink-0 items-center gap-1.5">
            <Button asChild variant="outline" size="sm">
              <Link
                to={`/tasks/${encodeURIComponent(row.id)}`}
                {...setTasksSource.linkHandlers(source)}
              >
                Open in Tasks
                <ExternalLink className="size-3.5" aria-hidden="true" />
              </Link>
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              aria-label="Close task details"
              onClick={onClose}
              className="h-8 w-8 p-0"
            >
              <X className="size-4" aria-hidden="true" />
            </Button>
          </div>
        </div>

        {/* Scrollable body */}
        <div className="min-h-0 flex-1 space-y-5 overflow-y-auto px-5 py-4 text-sm">
          {/* Metadata pills */}
          <div className="grid grid-cols-2 gap-3 rounded-lg border bg-muted/20 p-3.5 text-xs">
            <div>
              <span className="text-muted-foreground flex items-center gap-1 text-[11px]">
                <Folder className="size-3" aria-hidden="true" /> Project
              </span>
              <p className="mt-0.5 font-medium">{projectLabel ?? "None"}</p>
            </div>
            <div>
              <span className="text-muted-foreground flex items-center gap-1 text-[11px]">
                <User className="size-3" aria-hidden="true" /> Assignee
              </span>
              <p className="mt-0.5 font-mono font-medium">{row.assignee ?? "Unassigned"}</p>
            </div>
            <div>
              <span className="text-muted-foreground flex items-center gap-1 text-[11px]">
                <Clock className="size-3" aria-hidden="true" /> Created
              </span>
              <p className="mt-0.5 tabular-nums">{formatFullTimestamp(row.created_at) || "—"}</p>
            </div>
            <div>
              <span className="text-muted-foreground flex items-center gap-1 text-[11px]">
                <Clock className="size-3" aria-hidden="true" /> Last updated
              </span>
              <p className="mt-0.5 tabular-nums">{formatFullTimestamp(row.updated_at) || "—"}</p>
            </div>
            {row.tag && (
              <div>
                <span className="text-muted-foreground flex items-center gap-1 text-[11px]">
                  <Tag className="size-3" aria-hidden="true" /> Tag
                </span>
                <p className="mt-0.5 font-medium">{row.tag}</p>
              </div>
            )}
            {parentTask && (
              <div className="col-span-2">
                <span className="text-muted-foreground flex items-center gap-1 text-[11px]">
                  <ListTree className="size-3" aria-hidden="true" /> Parent task
                </span>
                <button
                  type="button"
                  onClick={() => onSelectTask(parentTask.row.id)}
                  className="text-primary mt-0.5 cursor-pointer text-left font-medium underline-offset-4 hover:underline"
                >
                  <span className="font-mono text-[11px]">{parentTask.row.id}</span>{" "}
                  {parentTask.row.title}
                </button>
              </div>
            )}
          </div>

          {/* Give-up banner */}
          {row.give_up_reason && (
            <div className="flex items-start gap-2.5 rounded-lg border border-amber-500/30 bg-amber-500/10 p-3 text-xs">
              <AlertTriangle className="mt-0.5 size-4 shrink-0 text-amber-500" aria-hidden="true" />
              <div>
                <p className="font-medium text-amber-700 dark:text-amber-300">Agent gave up</p>
                <p className="text-muted-foreground mt-0.5">{row.give_up_reason}</p>
              </div>
            </div>
          )}

          {/* Description */}
          {row.details && row.details.trim().length > 0 && (
            <section className="space-y-1.5">
              <h3 className="text-muted-foreground text-xs font-medium uppercase tracking-wider">
                Details
              </h3>
              <div className="rounded-lg border p-3.5 text-xs">
                <ChatMarkdown source={source}>{row.details}</ChatMarkdown>
              </div>
            </section>
          )}
          <TaskBodyState loading={loading} error={error} onRetry={onRetry} />

          {/* Result payload if completed with structured result */}
          {row.result != null && (
            <section className="space-y-1.5">
              <h3 className="text-muted-foreground text-xs font-medium uppercase tracking-wider">
                Completion result
              </h3>
              <pre className="bg-muted/40 max-h-48 overflow-auto rounded-lg border p-3 font-mono text-[11px] leading-relaxed">
                {JSON.stringify(row.result, null, 2)}
              </pre>
            </section>
          )}

          {/* Subtasks */}
          {subtasks.length > 0 && (
            <section className="space-y-2">
              <h3 className="text-muted-foreground flex items-center gap-1.5 text-xs font-medium uppercase tracking-wider">
                <ListTree className="size-3.5" aria-hidden="true" />
                Subtasks ({selected.subsDone}/{selected.subsTotal} done)
              </h3>
              <ul className="divide-y rounded-lg border">
                {subtasks.map((sub) => (
                  <li key={sub.row.id}>
                    <button
                      type="button"
                      onClick={() => onSelectTask(sub.row.id)}
                      className="hover:bg-muted/40 flex w-full cursor-pointer items-center gap-2.5 px-3 py-2 text-left text-xs transition-colors"
                    >
                      <TaskStatusIcon status={sub.uiStatus} size="sm" />
                      <span className="text-muted-foreground font-mono text-[11px]">
                        {sub.row.id}
                      </span>
                      <span className="min-w-0 flex-1 truncate font-medium">{sub.row.title}</span>
                    </button>
                  </li>
                ))}
              </ul>
            </section>
          )}

          {/* Detail load error banner */}
          {detailQuery.isError && (
            <div
              role="alert"
              className="border-destructive/30 bg-destructive/10 text-destructive flex items-center justify-between gap-3 rounded-lg border px-3.5 py-2.5 text-xs"
            >
              <span className="min-w-0">
                Couldn’t load task sessions and activity:{" "}
                {detailQuery.error instanceof Error
                  ? detailQuery.error.message
                  : "The request failed."}
              </span>
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="h-7 shrink-0 px-2.5 text-xs"
                onClick={() => void detailQuery.refetch()}
              >
                Retry
              </Button>
            </div>
          )}

          {/* Linked conversations */}
          <section className="space-y-2">
            <h3 className="text-muted-foreground flex items-center gap-1.5 text-xs font-medium uppercase tracking-wider">
              <MessageSquare className="size-3.5" aria-hidden="true" />
              Linked sessions ({conversations.length})
            </h3>
            {detailQuery.isPending ? (
              <p className="text-muted-foreground flex items-center gap-2 text-xs">
                <LoaderCircle className="size-3.5 animate-spin" aria-hidden="true" />
                Loading task sessions & timeline…
              </p>
            ) : detailQuery.isError && !detailQuery.data ? (
              <p className="text-muted-foreground text-xs">
                Session list unavailable while task details failed to load.
              </p>
            ) : conversations.length === 0 ? (
              <p className="text-muted-foreground text-xs">
                No agent sessions linked to this task.
              </p>
            ) : (
              <ul className="divide-y rounded-lg border">
                {conversations.map((conv) => (
                  <li
                    key={`${conv.agent}:${conv.run_id}`}
                    className="flex items-start justify-between gap-3 px-3.5 py-2.5 text-xs"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="font-mono font-medium">{conv.agent}</span>
                        {conv.running && <Badge variant="success">Running</Badge>}
                        <span className="text-muted-foreground tabular-nums">
                          {conv.turn_count} {conv.turn_count === 1 ? "turn" : "turns"}
                        </span>
                      </div>
                      <p className="mt-0.5 truncate font-medium">{conv.title}</p>
                      {conv.preview && (
                        <p className="text-muted-foreground mt-0.5 line-clamp-1">{conv.preview}</p>
                      )}
                    </div>
                    <Button asChild variant="outline" size="sm">
                      <Link
                        to={conversationHref({
                          agent: conv.agent,
                          runId: conv.run_id,
                          source,
                        })}
                      >
                        Open
                      </Link>
                    </Button>
                  </li>
                ))}
              </ul>
            )}
          </section>

          {/* Activity log */}
          <section className="space-y-2">
            <h3 className="text-muted-foreground flex items-center gap-1.5 text-xs font-medium uppercase tracking-wider">
              <Activity className="size-3.5" aria-hidden="true" />
              Activity history ({activity.length})
            </h3>
            {detailQuery.isError && !detailQuery.data ? (
              <p className="text-muted-foreground text-xs">
                Activity history unavailable while task details failed to load.
              </p>
            ) : activity.length === 0 && !detailQuery.isPending ? (
              <p className="text-muted-foreground text-xs">No recorded activity events.</p>
            ) : (
              <ol className="space-y-2 border-l pl-3.5 text-xs">
                {activity.map((entry, idx) => (
                  <li key={`${entry.kind}-${entry.at}-${idx}`} className="relative">
                    <span
                      className="bg-muted-foreground/50 absolute top-1.5 -left-[18px] size-1.5 rounded-full"
                      aria-hidden="true"
                    />
                    <div className="flex items-baseline justify-between gap-2">
                      <span className="text-foreground">{entry.what}</span>
                      <span
                        title={formatFullTimestamp(entry.at)}
                        className="text-muted-foreground shrink-0 font-mono text-[11px] tabular-nums"
                      >
                        {formatTimelineStamp(entry.at)}
                      </span>
                    </div>
                  </li>
                ))}
              </ol>
            )}
          </section>
        </div>
      </aside>
    </div>
  );
}

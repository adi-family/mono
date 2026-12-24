import { memo, useCallback, useState } from "react";
import {
  AlertTriangle,
  Archive,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  ExternalLink,
  Folder,
  ListTree,
  MessageSquare,
  Pencil,
  Plus,
  Tag,
  User,
} from "lucide-react";
import { Link } from "react-router-dom";

import { Badge, Card, cn } from "@design-system/ui";

import { formatMoney } from "../../../lib/analytics";
import { conversationHref } from "../../../lib/app-chat-transcript";
import {
  formatClockTime,
  formatDurationMs,
  type TimelineDayBucket,
  type TimelineSessionItem,
  type TimelineTaskEventKind,
  type TimelineTaskItem,
} from "../../../lib/week-timeline";

const INITIAL_ITEMS_PER_GROUP = 12;

function taskEventMeta(
  kind: TimelineTaskEventKind,
  createdSameDay: boolean,
): {
  label: string;
  badgeVariant: "success" | "warning" | "muted" | "outline" | "default";
} {
  switch (kind) {
    case "completed":
      return {
        label: createdSameDay ? "Created & done" : "Done",
        badgeVariant: "success",
      };
    case "created":
      return { label: "Created", badgeVariant: "default" };
    case "updated":
      return { label: "Updated", badgeVariant: "muted" };
    case "archived":
      return { label: "Archived", badgeVariant: "outline" };
    case "gave_up":
      return { label: "Gave up", badgeVariant: "warning" };
  }
}

function TaskEventIcon({ kind }: { kind: TimelineTaskEventKind }) {
  switch (kind) {
    case "completed":
      return <CheckCircle2 className="size-4 shrink-0 text-emerald-500" aria-hidden="true" />;
    case "created":
      return <Plus className="size-4 shrink-0 text-sky-500" aria-hidden="true" />;
    case "updated":
      return <Pencil className="text-muted-foreground size-3.5 shrink-0" aria-hidden="true" />;
    case "archived":
      return <Archive className="text-muted-foreground size-3.5 shrink-0" aria-hidden="true" />;
    case "gave_up":
      return <AlertTriangle className="size-4 shrink-0 text-amber-500" aria-hidden="true" />;
  }
}

const TimelineTaskRow = memo(function TimelineTaskRow({
  item,
  selected,
  onSelectTask,
}: {
  item: TimelineTaskItem;
  selected: boolean;
  onSelectTask: (taskId: string) => void;
}) {
  const { task } = item;
  const meta = taskEventMeta(item.eventKind, item.createdSameDay);
  const handleClick = useCallback(() => onSelectTask(task.row.id), [onSelectTask, task.row.id]);

  return (
    <li>
      <button
        type="button"
        onClick={handleClick}
        data-slot="timeline-task-row"
        data-task-id={task.row.id}
        className={cn(
          "hover:bg-muted/40 group flex w-full cursor-pointer items-start gap-3 px-5 py-3 text-left transition-colors outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
          selected && "bg-primary/6",
        )}
      >
        <div className="mt-0.5">
          <TaskEventIcon kind={item.eventKind} />
        </div>

        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-1.5">
            <Badge variant={meta.badgeVariant}>{meta.label}</Badge>
            <span className="text-muted-foreground font-mono text-[11px]">{task.row.id}</span>
            <span className="text-foreground truncate text-sm font-medium">{task.row.title}</span>
          </div>

          <div className="text-muted-foreground mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px]">
            {item.projectName && (
              <span className="inline-flex items-center gap-1">
                <Folder className="size-3 shrink-0" aria-hidden="true" />
                {item.projectName}
              </span>
            )}
            {item.parentTitle && (
              <span className="inline-flex max-w-64 items-center gap-1 truncate">
                <ListTree className="size-3 shrink-0" aria-hidden="true" />
                <span className="truncate">{item.parentTitle}</span>
              </span>
            )}
            {task.row.assignee && (
              <span className="inline-flex items-center gap-1 font-mono">
                <User className="size-3 shrink-0" aria-hidden="true" />
                {task.row.assignee}
              </span>
            )}
            {task.row.tag && (
              <span className="inline-flex items-center gap-1">
                <Tag className="size-3 shrink-0" aria-hidden="true" />
                {task.row.tag}
              </span>
            )}
            {task.hasSubs && (
              <span className="tabular-nums">
                {task.subsDone}/{task.subsTotal} subtasks
              </span>
            )}
            {(item.linkedSessionCount > 0 || item.periodSessionCount > 0) && (
              <span className="inline-flex items-center gap-1 tabular-nums">
                <MessageSquare className="size-3 shrink-0" aria-hidden="true" />
                {Math.max(item.linkedSessionCount, item.periodSessionCount)}{" "}
                {Math.max(item.linkedSessionCount, item.periodSessionCount) === 1
                  ? "session"
                  : "sessions"}
              </span>
            )}
            {item.periodCostMicroUsd > 0 && (
              <span className="font-mono tabular-nums">{formatMoney(item.periodCostMicroUsd)}</span>
            )}
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-2 pt-0.5 text-xs text-muted-foreground">
          <span className="font-mono tabular-nums">{formatClockTime(item.eventAtMs)}</span>
          <ChevronRight
            className="size-3.5 opacity-40 transition-opacity group-hover:opacity-100"
            aria-hidden="true"
          />
        </div>
      </button>
    </li>
  );
});

const TimelineSessionRow = memo(function TimelineSessionRow({
  session,
  source,
  onSelectTask,
}: {
  session: TimelineSessionItem;
  source?: string;
  onSelectTask: (taskId: string) => void;
}) {
  const statusBadge = session.running
    ? { label: "Running", variant: "success" as const }
    : session.waiting
      ? { label: "Waiting", variant: "warning" as const }
      : session.isError
        ? { label: "Error", variant: "destructive" as const }
        : { label: "Completed", variant: "muted" as const };

  return (
    <li
      data-slot="timeline-session-row"
      className="hover:bg-muted/30 flex flex-wrap items-start justify-between gap-3 px-5 py-3 transition-colors"
    >
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-1.5">
          <Badge variant={statusBadge.variant}>{statusBadge.label}</Badge>
          <span className="font-mono text-xs font-medium">{session.agent}</span>
          {session.projectName && <Badge variant="outline">{session.projectName}</Badge>}
          {session.linkedTaskIds.map((taskId) => (
            <button
              key={taskId}
              type="button"
              onClick={() => onSelectTask(taskId)}
              title={`Inspect task ${taskId}`}
              className="bg-primary/10 text-primary hover:bg-primary/20 cursor-pointer rounded px-1.5 py-0.5 font-mono text-[11px] font-medium transition-colors"
            >
              {taskId}
            </button>
          ))}
        </div>

        <p className="text-foreground mt-1 truncate text-xs font-medium">{session.title}</p>
        {session.preview && session.preview !== session.title && (
          <p className="text-muted-foreground mt-0.5 line-clamp-1 text-xs">{session.preview}</p>
        )}

        <div className="text-muted-foreground mt-1 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-[11px] tabular-nums">
          {session.turns > 0 && (
            <span>
              {session.turns} {session.turns === 1 ? "turn" : "turns"}
            </span>
          )}
          {session.durationMs > 0 && <span>{formatDurationMs(session.durationMs)}</span>}
          {session.costMicroUsd > 0 && (
            <span className="font-mono">{formatMoney(session.costMicroUsd)}</span>
          )}
          {session.isError && session.terminalReason && (
            <span className="text-destructive">{session.terminalReason}</span>
          )}
        </div>
      </div>

      <div className="flex shrink-0 items-center gap-2.5 pt-0.5 text-xs text-muted-foreground">
        <span className="font-mono tabular-nums">{formatClockTime(session.eventAtMs)}</span>
        <Link
          to={conversationHref({ agent: session.agent, runId: session.runId, source })}
          className="border-input bg-background text-foreground hover:bg-accent inline-flex h-7 items-center gap-1 rounded-md border px-2 text-xs font-medium transition-colors"
        >
          <span>Chat</span>
          <ExternalLink className="size-3" aria-hidden="true" />
        </Link>
      </div>
    </li>
  );
});

const TimelineDaySection = memo(function TimelineDaySection({
  day,
  source,
  selectedTaskId,
  onSelectTask,
}: {
  day: TimelineDayBucket;
  source?: string;
  selectedTaskId: string | null;
  onSelectTask: (taskId: string) => void;
}) {
  const totalItems = day.tasks.length + day.sessions.length;
  const [collapsed, setCollapsed] = useState(false);
  const [showAllTasks, setShowAllTasks] = useState(false);
  const [showAllSessions, setShowAllSessions] = useState(false);

  const visibleTasks = showAllTasks ? day.tasks : day.tasks.slice(0, INITIAL_ITEMS_PER_GROUP);
  const visibleSessions = showAllSessions
    ? day.sessions
    : day.sessions.slice(0, INITIAL_ITEMS_PER_GROUP);

  if (totalItems === 0) {
    return (
      <div
        data-slot="timeline-day-empty"
        className="text-muted-foreground flex items-center justify-between rounded-xl border border-dashed px-5 py-2.5 text-xs"
      >
        <div className="flex items-center gap-2">
          <span className="text-foreground/80 font-medium">{day.fullLabel}</span>
          {day.isToday && <Badge variant="default">Today</Badge>}
        </div>
        <span>No matching activity</span>
      </div>
    );
  }

  return (
    <Card data-slot="timeline-day-card" data-day={day.dayKey} className="gap-0 overflow-hidden p-0">
      <button
        type="button"
        onClick={() => setCollapsed((c) => !c)}
        aria-expanded={!collapsed}
        className="hover:bg-muted/40 flex w-full cursor-pointer flex-wrap items-center justify-between gap-3 border-b bg-muted/20 px-5 py-3 text-left transition-colors"
      >
        <div className="flex items-center gap-2">
          {collapsed ? (
            <ChevronRight className="text-muted-foreground size-4" aria-hidden="true" />
          ) : (
            <ChevronDown className="text-muted-foreground size-4" aria-hidden="true" />
          )}
          <h3 className="text-sm font-semibold">{day.fullLabel}</h3>
          {day.isToday && <Badge variant="default">Today</Badge>}
        </div>

        <div className="flex flex-wrap items-center gap-2 text-xs tabular-nums">
          {day.tasksCompleted > 0 && (
            <Badge variant="success">
              {day.tasksCompleted} {day.tasksCompleted === 1 ? "task" : "tasks"} done
            </Badge>
          )}
          {day.tasksCreated > 0 && <Badge variant="muted">+{day.tasksCreated} created</Badge>}
          {day.sessionsCount > 0 && (
            <Badge variant="outline">
              {day.sessionsCount} {day.sessionsCount === 1 ? "session" : "sessions"}
            </Badge>
          )}
          {day.durationMs > 0 && (
            <span className="text-muted-foreground">{formatDurationMs(day.durationMs)}</span>
          )}
          {day.costMicroUsd > 0 && (
            <span className="text-muted-foreground font-mono">{formatMoney(day.costMicroUsd)}</span>
          )}
        </div>
      </button>

      {!collapsed && (
        <div className="divide-y">
          {/* Tasks sub-section */}
          {day.tasks.length > 0 && (
            <div>
              <div className="text-muted-foreground flex items-center justify-between border-b bg-muted/10 px-5 py-1.5 text-[11px] font-medium uppercase tracking-wider">
                <span>Tasks ({day.tasks.length})</span>
                <span>Click a task for full details</span>
              </div>
              <ul className="divide-y">
                {visibleTasks.map((item) => (
                  <TimelineTaskRow
                    key={item.key}
                    item={item}
                    selected={selectedTaskId === item.task.row.id}
                    onSelectTask={onSelectTask}
                  />
                ))}
              </ul>
              {day.tasks.length > INITIAL_ITEMS_PER_GROUP && (
                <div className="border-t px-5 py-2 text-center">
                  <button
                    type="button"
                    onClick={() => setShowAllTasks((v) => !v)}
                    className="text-muted-foreground hover:text-foreground cursor-pointer text-xs font-medium"
                  >
                    {showAllTasks
                      ? "Show fewer tasks"
                      : `Show all ${day.tasks.length} tasks for ${day.weekdayShort} ${day.dayNumber}`}
                  </button>
                </div>
              )}
            </div>
          )}

          {/* Sessions sub-section */}
          {day.sessions.length > 0 && (
            <div>
              <div className="text-muted-foreground flex items-center justify-between border-b bg-muted/10 px-5 py-1.5 text-[11px] font-medium uppercase tracking-wider">
                <span>Agent sessions ({day.sessions.length})</span>
                {day.turns > 0 && <span className="tabular-nums">{day.turns} turns</span>}
              </div>
              <ul className="divide-y">
                {visibleSessions.map((session) => (
                  <TimelineSessionRow
                    key={session.key}
                    session={session}
                    source={source}
                    onSelectTask={onSelectTask}
                  />
                ))}
              </ul>
              {day.sessions.length > INITIAL_ITEMS_PER_GROUP && (
                <div className="border-t px-5 py-2 text-center">
                  <button
                    type="button"
                    onClick={() => setShowAllSessions((v) => !v)}
                    className="text-muted-foreground hover:text-foreground cursor-pointer text-xs font-medium"
                  >
                    {showAllSessions
                      ? "Show fewer sessions"
                      : `Show all ${day.sessions.length} sessions for ${day.weekdayShort} ${day.dayNumber}`}
                  </button>
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </Card>
  );
});

export type TimelineDayFeedProps = {
  days: readonly TimelineDayBucket[];
  source?: string;
  selectedTaskId: string | null;
  hasActiveFilters: boolean;
  /** The task details are still being read, so a task can yet turn up. */
  searchPending: boolean;
  onSelectTask: (taskId: string) => void;
  onResetFilters: () => void;
};

export const TimelineDayFeed = memo(function TimelineDayFeed({
  days,
  source,
  selectedTaskId,
  hasActiveFilters,
  searchPending,
  onSelectTask,
  onResetFilters,
}: TimelineDayFeedProps) {
  const hasAnyContent = days.some((d) => d.tasks.length > 0 || d.sessions.length > 0);

  if (!hasAnyContent) {
    return (
      <Card data-slot="timeline-empty" className="p-8 text-center">
        <p className="text-sm font-medium">
          {searchPending ? "Searching the task details…" : "No activity found for this period."}
        </p>
        <p className="text-muted-foreground mt-1 text-xs">
          {hasActiveFilters
            ? "Try adjusting or clearing your filters to see tasks and sessions."
            : "Step to an earlier week or expand the period to inspect past progress."}
        </p>
        {hasActiveFilters && (
          <button
            type="button"
            onClick={onResetFilters}
            className="text-primary mt-3 cursor-pointer text-xs font-medium underline-offset-4 hover:underline"
          >
            Reset filters
          </button>
        )}
      </Card>
    );
  }

  return (
    <div data-slot="timeline-feed" className="space-y-4">
      {days.map((day) => (
        <TimelineDaySection
          key={day.dayKey}
          day={day}
          source={source}
          selectedTaskId={selectedTaskId}
          onSelectTask={onSelectTask}
        />
      ))}
    </div>
  );
});

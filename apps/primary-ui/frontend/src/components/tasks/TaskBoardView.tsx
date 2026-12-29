import { useMemo, useState, type DragEvent } from "react";
import {
  Bot,
  CircleMinus,
  Folder,
  ListTree,
  MessageSquare,
  Network,
  Plus,
  Tag,
  User,
} from "lucide-react";
import { Button, cn } from "@design-system/ui";

import { sourceName } from "../../lib/app-chat-sources";
import {
  blockedReasonSummary,
  boardColumnsFor,
  canDropTaskInStatus,
  formatFullTimestamp,
  formatRelativeAge,
  groupTasksByStatus,
  parseAssignees,
  statusLabel,
  type EnrichedTask,
  type TaskUiStatus,
} from "../../lib/tasks";
import { TaskStatusIcon } from "./TaskStatusIcon";

const COLUMN_PAGE_SIZE = 50;

export function TaskBoardView({
  multiSource = false,
  tasks,
  selectedStatuses,
  archivedCount,
  selectedId,
  detailOpen,
  busy,
  projectLabelOf,
  onSelectTask,
  onFocusTask,
  onMoveStatus,
  onNewTask,
}: {
  multiSource?: boolean;
  tasks: readonly EnrichedTask[];
  selectedStatuses: readonly TaskUiStatus[];
  archivedCount: number;
  selectedId: string | null;
  detailOpen: boolean;
  busy: boolean;
  projectLabelOf: (id?: string | null) => string | null;
  onSelectTask: (id: string) => void;
  onFocusTask: (id: string) => void;
  onMoveStatus: (task: EnrichedTask, targetStatus: TaskUiStatus) => void;
  onNewTask: () => void;
}) {
  const [dragging, setDragging] = useState<{ id: string; status: TaskUiStatus } | null>(null);
  const [dragOverColumn, setDragOverColumn] = useState<TaskUiStatus | null>(null);
  const [columnLimits, setColumnLimits] = useState<Partial<Record<TaskUiStatus, number>>>({});

  const columns = useMemo(
    () => boardColumnsFor(selectedStatuses, archivedCount),
    [selectedStatuses, archivedCount],
  );
  const grouped = useMemo(() => groupTasksByStatus(tasks), [tasks]);

  function handleDragStart(event: DragEvent<HTMLButtonElement>, item: EnrichedTask) {
    event.dataTransfer.effectAllowed = "move";
    event.dataTransfer.setData("text/plain", item.key);
    setDragging({ id: item.key, status: item.uiStatus });
  }

  function handleDragEnd() {
    setDragging(null);
    setDragOverColumn(null);
  }

  function handleColumnDragOver(event: DragEvent<HTMLDivElement>, column: TaskUiStatus) {
    if (!dragging || !canDropTaskInStatus(dragging.status, column)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "move";
    if (dragOverColumn !== column) setDragOverColumn(column);
  }

  function handleColumnDragLeave(event: DragEvent<HTMLDivElement>, column: TaskUiStatus) {
    if (event.currentTarget.contains(event.relatedTarget as Node | null)) return;
    if (dragOverColumn === column) setDragOverColumn(null);
  }

  function handleColumnDrop(event: DragEvent<HTMLDivElement>, column: TaskUiStatus) {
    event.preventDefault();
    const droppedKey = dragging?.id ?? event.dataTransfer.getData("text/plain");
    setDragging(null);
    setDragOverColumn(null);
    if (!droppedKey || busy) return;
    const item = tasks.find((t) => t.key === droppedKey);
    if (!item || !canDropTaskInStatus(item.uiStatus, column)) return;
    onMoveStatus(item, column);
  }

  function emptyColumnHint(column: TaskUiStatus): string {
    switch (column) {
      case "open":
        return "No open tasks";
      case "blocked":
        return "No blocked tasks";
      case "done":
        return "Drop a task here to mark done";
      case "archived":
        return "Drop a task here to archive";
    }
  }

  return (
    <div
      data-region="task-board"
      aria-label="Task board"
      className="flex min-h-0 flex-1 gap-3.5 overflow-x-auto px-4 py-4 lg:gap-4 lg:px-7 lg:py-5"
    >
      {columns.map((column) => {
        const items = grouped[column];
        const limit = columnLimits[column] ?? COLUMN_PAGE_SIZE;
        const visible = items.slice(0, limit);
        const remaining = items.length - visible.length;
        const isValidDrop = dragging ? canDropTaskInStatus(dragging.status, column) : false;
        const isDropActive = isValidDrop && dragOverColumn === column;

        return (
          <div
            key={column}
            data-slot="task-board-column"
            data-status={column}
            data-drop-active={isDropActive ? "true" : undefined}
            onDragOver={(event) => handleColumnDragOver(event, column)}
            onDragLeave={(event) => handleColumnDragLeave(event, column)}
            onDrop={(event) => handleColumnDrop(event, column)}
            className={cn(
              "bg-muted/30 border-border/80 flex h-full min-h-0 w-[300px] shrink-0 flex-col rounded-xl border transition-colors sm:w-[320px]",
              columns.length <= 3 && !detailOpen && "lg:flex-1 lg:min-w-[280px] lg:max-w-[420px]",
              isDropActive && "border-foreground/40 bg-muted/60 ring-ring/50 ring-2",
            )}
          >
            {/* Column header */}
            <div className="border-border/60 flex shrink-0 items-center gap-2 border-b px-3.5 py-2.5">
              <TaskStatusIcon status={column} size="sm" />
              <h2 className="text-foreground text-[13px] font-medium">{statusLabel(column)}</h2>
              <span className="bg-muted text-muted-foreground rounded-full px-2 py-0.5 font-mono text-[11px] tabular-nums">
                {items.length}
              </span>
              {column === "open" && (
                <button
                  type="button"
                  aria-label="New task"
                  title="New task"
                  onClick={onNewTask}
                  className="text-muted-foreground hover:text-foreground hover:bg-muted focus-visible:ring-ring ml-auto inline-flex size-6 items-center justify-center rounded-md outline-none transition-colors focus-visible:ring-2"
                >
                  <Plus aria-hidden="true" strokeWidth={2} className="size-3.5" />
                </button>
              )}
            </div>

            {/* Cards list */}
            <div
              role="list"
              aria-label={`${statusLabel(column)} tasks`}
              className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto p-2.5"
            >
              {visible.length > 0 ? (
                <>
                  {visible.map((item) => {
                    const isSelected = detailOpen && selectedId === item.key;
                    const isDraggingCard = dragging?.id === item.key;
                    const projLabel = projectLabelOf(item.row.project);
                    const updatedAge = formatRelativeAge(
                      item.row.updated_at || item.row.created_at,
                    );
                    const isRunning = item.runningAgents.length > 0;
                    const assigneeSet = new Set(
                      parseAssignees(item.row.assignee).map((name) => name.toLowerCase()),
                    );
                    const extraRunningAgents = item.runningAgents.filter(
                      (name) => !assigneeSet.has(name.toLowerCase()),
                    );
                    const runningSummary =
                      item.runningAgents.length === 1
                        ? `${item.runningAgents[0]} is working on this task`
                        : item.runningAgents.length > 1
                          ? `${item.runningAgents.join(", ")} are working on this task`
                          : "";
                    const hasMeta = Boolean(
                      multiSource ||
                      projLabel ||
                      item.row.assignee ||
                      extraRunningAgents.length > 0 ||
                      item.row.tag ||
                      item.blockedByOpen > 0,
                    );
                    const hasFooter = item.hasSubs || item.chats > 0;

                    return (
                      <button
                        key={item.key}
                        type="button"
                        role="listitem"
                        draggable={!busy}
                        data-slot="task-card"
                        data-task-id={item.row.id}
                        data-source={item.row.source ?? ""}
                        data-selected={isSelected ? "true" : undefined}
                        data-running={isRunning ? "true" : undefined}
                        onDragStart={(event) => handleDragStart(event, item)}
                        onDragEnd={handleDragEnd}
                        onClick={() => onSelectTask(item.key)}
                        onDoubleClick={() => onFocusTask(item.key)}
                        className={cn(
                          "bg-background border-border focus-visible:ring-ring flex w-full cursor-pointer flex-col gap-2 rounded-lg border p-3 text-left shadow-2xs outline-none transition-all focus-visible:ring-2",
                          isSelected
                            ? "border-foreground/35 bg-muted/40 ring-foreground/15 ring-1"
                            : "hover:border-foreground/20 hover:bg-muted/20",
                          isDraggingCard && "opacity-45",
                        )}
                      >
                        <div className="flex items-center justify-between gap-2">
                          <div className="flex min-w-0 items-center gap-2">
                            <span className="text-muted-foreground truncate font-mono text-[11px]">
                              {item.row.id}
                            </span>
                            {isRunning && (
                              <span
                                data-slot="task-card-running"
                                title={runningSummary}
                                aria-label={runningSummary}
                                className="bg-brand/12 text-brand inline-flex shrink-0 items-center gap-1.5 rounded-full px-1.5 py-0.5 text-[11px] leading-none font-medium"
                              >
                                <span
                                  aria-hidden="true"
                                  className="bg-brand size-1.5 shrink-0 rounded-full motion-safe:animate-pulse"
                                />
                                <span>
                                  {item.runningAgents.length > 1
                                    ? `${item.runningAgents.length} working`
                                    : "Working"}
                                </span>
                              </span>
                            )}
                          </div>
                          <span
                            className="text-muted-foreground shrink-0 font-mono text-[11px] tabular-nums"
                            title={formatFullTimestamp(item.row.updated_at || item.row.created_at)}
                          >
                            {updatedAge}
                          </span>
                        </div>

                        <p
                          className={cn(
                            "line-clamp-2 text-[13px] leading-snug font-medium",
                            item.uiStatus === "done" || item.uiStatus === "archived"
                              ? "text-muted-foreground"
                              : "text-foreground",
                          )}
                        >
                          {item.row.title}
                        </p>

                        {hasMeta && (
                          <div className="text-muted-foreground flex flex-wrap items-center gap-x-2.5 gap-y-1 text-[11px]">
                            {multiSource && (
                              <span
                                data-slot="task-card-source"
                                className="inline-flex max-w-full items-center gap-1"
                              >
                                <Network
                                  aria-hidden="true"
                                  strokeWidth={1.5}
                                  className="size-3 shrink-0"
                                />
                                <span className="truncate">{sourceName(item.row.source)}</span>
                              </span>
                            )}
                            {projLabel && (
                              <span className="inline-flex max-w-full items-center gap-1">
                                <Folder
                                  aria-hidden="true"
                                  strokeWidth={1.75}
                                  className="size-3 shrink-0"
                                />
                                <span className="truncate">{projLabel}</span>
                              </span>
                            )}
                            {item.row.assignee && (
                              <span className="inline-flex max-w-full items-center gap-1">
                                <User
                                  aria-hidden="true"
                                  strokeWidth={1.75}
                                  className="size-3 shrink-0"
                                />
                                <span className="truncate">{item.row.assignee}</span>
                              </span>
                            )}
                            {extraRunningAgents.map((agent) => (
                              <span
                                key={agent}
                                data-slot="task-card-running-agent"
                                className="text-foreground/85 inline-flex max-w-full items-center gap-1"
                              >
                                <Bot
                                  aria-hidden="true"
                                  strokeWidth={1.5}
                                  className="size-3 shrink-0"
                                />
                                <span className="truncate">{agent}</span>
                              </span>
                            ))}
                            {item.row.tag && (
                              <span className="bg-muted inline-flex max-w-full items-center gap-1 rounded px-1.5 py-0.5">
                                <Tag
                                  aria-hidden="true"
                                  strokeWidth={1.75}
                                  className="size-2.5 shrink-0"
                                />
                                <span className="truncate">{item.row.tag}</span>
                              </span>
                            )}
                            {item.blockedByOpen > 0 && (
                              <span
                                data-slot="task-card-blocked-by"
                                title={blockedReasonSummary(item) ?? undefined}
                                className="inline-flex shrink-0 items-center gap-1 text-[#D96B43] tabular-nums dark:text-[#F08A66]"
                              >
                                <CircleMinus
                                  aria-hidden="true"
                                  strokeWidth={1.5}
                                  className="size-3 shrink-0"
                                />
                                <span>
                                  {item.blockedByOpen === 1
                                    ? "1 blocker"
                                    : `${item.blockedByOpen} blockers`}
                                </span>
                              </span>
                            )}
                          </div>
                        )}

                        {hasFooter && (
                          <div className="border-border/60 text-muted-foreground flex items-center justify-between gap-2 border-t pt-2 font-mono text-[11px] tabular-nums">
                            {item.hasSubs ? (
                              <span className="flex items-center gap-1.5">
                                <ListTree
                                  aria-hidden="true"
                                  strokeWidth={1.75}
                                  className="size-3 shrink-0"
                                />
                                <span>{item.subsLabel}</span>
                                <span className="bg-border flex h-1 w-8 shrink-0 overflow-hidden rounded-full">
                                  <span
                                    className="bg-muted-foreground h-1"
                                    style={{ width: `${item.subsPct}%` }}
                                  />
                                </span>
                              </span>
                            ) : (
                              <span />
                            )}
                            {item.chats > 0 && (
                              <span className="text-foreground/80 flex items-center gap-1">
                                <MessageSquare
                                  aria-hidden="true"
                                  strokeWidth={1.75}
                                  className="size-3 shrink-0"
                                />
                                {item.chats}
                              </span>
                            )}
                          </div>
                        )}
                      </button>
                    );
                  })}
                  {remaining > 0 && (
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      className="mt-1 w-full text-xs"
                      onClick={() =>
                        setColumnLimits((prev) => ({
                          ...prev,
                          [column]: (prev[column] ?? COLUMN_PAGE_SIZE) + COLUMN_PAGE_SIZE,
                        }))
                      }
                    >
                      Show more ({remaining} remaining)
                    </Button>
                  )}
                </>
              ) : (
                <div
                  className={cn(
                    "border-border/70 text-muted-foreground/80 flex flex-1 items-center justify-center rounded-lg border border-dashed px-4 py-8 text-center text-xs",
                    isDropActive && "border-foreground/40 text-foreground",
                  )}
                >
                  {emptyColumnHint(column)}
                </div>
              )}
            </div>
          </div>
        );
      })}
    </div>
  );
}

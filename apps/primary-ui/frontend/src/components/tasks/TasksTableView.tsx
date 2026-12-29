import {
  ArrowDown,
  ArrowUp,
  CircleMinus,
  Folder,
  ListTree,
  MessageSquare,
  Network,
  User,
} from "lucide-react";

import { Button, cn } from "@design-system/ui";

import { sourceName } from "../../lib/app-chat-sources";
import {
  blockedReasonSummary,
  formatFullTimestamp,
  formatRelativeAge,
  type EnrichedTask,
  type TaskFilterState,
  type TaskRow,
  type TaskSort,
  type TaskSortColumn,
} from "../../lib/tasks";
import { TaskFocusBreadcrumb } from "./TaskFocusBreadcrumb";
import { TasksEmptyState } from "./TasksStateViews";
import { TaskStatusIcon } from "./TaskStatusIcon";

export function TasksTableView({
  machine,
  multiSource = false,
  hasAnyTasks,
  searchPending,
  filters,
  hiddenOlderCount,
  activeFocusId,
  crumbs,
  listHeading,
  sort,
  visibleTasks,
  remainingCount,
  selectedId,
  mobileHidden,
  projectLabelOf,
  onSelectCrumb,
  onExitFocus,
  onToggleSort,
  onSelectTask,
  onFocusTask,
  onShowMore,
  onShowOlderClosed,
  onResetFilters,
  onShowAllStatuses,
  onNewTask,
}: {
  machine: string;
  multiSource?: boolean;
  hasAnyTasks: boolean;
  searchPending: boolean;
  filters: TaskFilterState;
  hiddenOlderCount?: number;
  activeFocusId: string | null;
  crumbs: TaskRow[];
  listHeading: string;
  sort: TaskSort;
  visibleTasks: EnrichedTask[];
  remainingCount: number;
  selectedId: string | null;
  mobileHidden: boolean;
  projectLabelOf: (id?: string | null) => string | null;
  onSelectCrumb: (crumb: TaskRow) => void;
  onExitFocus: () => void;
  onToggleSort: (column: TaskSortColumn) => void;
  onSelectTask: (id: string) => void;
  onFocusTask: (id: string) => void;
  onShowMore: () => void;
  onShowOlderClosed?: () => void;
  onResetFilters: () => void;
  onShowAllStatuses: () => void;
  onNewTask: () => void;
}) {
  function renderSortButton(column: TaskSortColumn, label: string, alignRight = false) {
    const active = sort.column === column;
    return (
      <button
        type="button"
        data-slot="tasks-sort-column"
        data-column={column}
        aria-sort={active ? (sort.direction === "asc" ? "ascending" : "descending") : "none"}
        onClick={() => onToggleSort(column)}
        className={cn(
          "focus-visible:ring-ring inline-flex items-center gap-1 rounded-sm outline-none transition-colors focus-visible:ring-2",
          alignRight && "ml-auto justify-end",
          column === "task" && "pl-[30px]",
          active ? "text-foreground font-medium" : "text-muted-foreground hover:text-foreground",
        )}
      >
        <span>{label}</span>
        {active &&
          (sort.direction === "asc" ? (
            <ArrowUp aria-hidden="true" strokeWidth={2} className="size-3 shrink-0" />
          ) : (
            <ArrowDown aria-hidden="true" strokeWidth={2} className="size-3 shrink-0" />
          ))}
      </button>
    );
  }

  return (
    <section
      data-region="task-list"
      aria-label="Task list"
      className={cn(
        "border-border min-h-0 min-w-0 flex-[3] flex-col overflow-y-auto lg:flex lg:border-r",
        mobileHidden ? "hidden" : "flex",
      )}
    >
      {/* Focus breadcrumb */}
      {activeFocusId && (
        <TaskFocusBreadcrumb
          crumbs={crumbs}
          onSelectCrumb={onSelectCrumb}
          onExitFocus={onExitFocus}
        />
      )}

      {/* Column headers (clickable to sort) */}
      <div className="border-border bg-background/95 text-muted-foreground sticky top-0 z-10 grid grid-cols-[minmax(0,1fr)_88px_56px_64px] items-center gap-4 border-b px-5 py-2.5 text-xs backdrop-blur-xs lg:px-7">
        <div className="flex min-w-0">{renderSortButton("task", listHeading)}</div>
        <div className="flex">{renderSortButton("subtasks", "Subtasks")}</div>
        <div className="flex">{renderSortButton("chats", "Chats")}</div>
        <div className="flex justify-end">{renderSortButton("updated", "Updated", true)}</div>
      </div>

      {visibleTasks.length > 0 ? (
        <>
          <div role="list" aria-label="Tasks">
            {visibleTasks.map((item) => {
              const isSelected = selectedId === item.key;
              const projLabel = projectLabelOf(item.row.project);
              const updatedAge = formatRelativeAge(item.row.updated_at || item.row.created_at);
              return (
                <button
                  key={item.key}
                  type="button"
                  role="listitem"
                  data-slot="task-row"
                  data-task-id={item.row.id}
                  data-source={item.row.source ?? ""}
                  data-selected={isSelected ? "true" : undefined}
                  onClick={() => onSelectTask(item.key)}
                  onDoubleClick={() => onFocusTask(item.key)}
                  className={cn(
                    "border-border focus-visible:ring-ring relative grid w-full grid-cols-[minmax(0,1fr)_88px_56px_64px] items-center gap-4 border-b px-5 py-3.5 text-left text-sm outline-none transition-colors focus-visible:ring-2 focus-visible:ring-inset lg:px-7",
                    isSelected
                      ? "bg-accent/70 before:bg-brand before:absolute before:inset-y-0 before:left-0 before:w-[2px]"
                      : "hover:bg-accent/40 bg-transparent",
                  )}
                >
                  <span className="flex min-w-0 items-center gap-3">
                    <TaskStatusIcon status={item.uiStatus} />
                    <span className="flex min-w-0 flex-col gap-0.5">
                      <span
                        className={cn(
                          "truncate font-medium",
                          item.uiStatus === "done" || item.uiStatus === "archived"
                            ? "text-muted-foreground"
                            : "text-foreground",
                        )}
                      >
                        {item.row.title}
                      </span>
                      <span className="text-muted-foreground flex items-center gap-2 font-mono text-[11px]">
                        <span className="shrink-0 tracking-tight">{item.row.id}</span>
                        {multiSource && (
                          <span
                            data-slot="task-row-source"
                            className="inline-flex min-w-0 items-center gap-1 font-sans"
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
                          <span className="inline-flex min-w-0 items-center gap-1 font-sans">
                            <Folder
                              aria-hidden="true"
                              strokeWidth={1.75}
                              className="size-3 shrink-0"
                            />
                            <span className="truncate">{projLabel}</span>
                          </span>
                        )}
                        {item.row.assignee && (
                          <span className="hidden min-w-0 items-center gap-1 font-sans sm:inline-flex">
                            <User
                              aria-hidden="true"
                              strokeWidth={1.75}
                              className="size-3 shrink-0"
                            />
                            <span className="truncate">{item.row.assignee}</span>
                          </span>
                        )}
                        {item.blockedByOpen > 0 && (
                          <span
                            data-slot="task-row-blocked-by"
                            title={blockedReasonSummary(item) ?? undefined}
                            className="inline-flex shrink-0 items-center gap-1 font-sans text-[#D96B43] tabular-nums dark:text-[#F08A66]"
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
                      </span>
                    </span>
                  </span>

                  <span className="text-muted-foreground flex items-center gap-1.5 font-mono text-xs tabular-nums">
                    {item.hasSubs ? (
                      <>
                        <ListTree
                          aria-hidden="true"
                          strokeWidth={1.75}
                          className="size-3.5 shrink-0"
                        />
                        <span>{item.subsLabel}</span>
                        <span className="bg-border flex h-1 w-7 shrink-0 overflow-hidden rounded-full">
                          <span className="bg-brand/85 h-1" style={{ width: `${item.subsPct}%` }} />
                        </span>
                      </>
                    ) : (
                      <span className="text-muted-foreground/50">—</span>
                    )}
                  </span>

                  <span
                    className={cn(
                      "flex items-center gap-1.5 font-mono text-xs tabular-nums",
                      item.chats > 0 ? "text-foreground/80" : "text-muted-foreground/50",
                    )}
                  >
                    <MessageSquare
                      aria-hidden="true"
                      strokeWidth={1.75}
                      className="size-3.5 shrink-0"
                    />
                    {item.chats}
                  </span>

                  <span
                    className="text-muted-foreground text-right font-mono text-xs tabular-nums"
                    title={formatFullTimestamp(item.row.updated_at || item.row.created_at)}
                  >
                    {updatedAge}
                  </span>
                </button>
              );
            })}
          </div>
          {remainingCount > 0 && (
            <div className="flex justify-center py-4">
              <Button type="button" variant="ghost" size="sm" onClick={onShowMore}>
                Show more ({remainingCount} remaining)
              </Button>
            </div>
          )}
        </>
      ) : (
        <TasksEmptyState
          machine={machine}
          hasAnyTasks={hasAnyTasks}
          searchPending={searchPending}
          filters={filters}
          hiddenOlderCount={hiddenOlderCount}
          onShowOlderClosed={onShowOlderClosed}
          onResetFilters={onResetFilters}
          onShowAllStatuses={onShowAllStatuses}
          onNewTask={onNewTask}
        />
      )}
    </section>
  );
}

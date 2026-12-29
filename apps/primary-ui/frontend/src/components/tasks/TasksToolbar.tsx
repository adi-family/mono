import {
  ChartGantt,
  Check,
  Circle,
  Clock,
  Columns3,
  History,
  List,
  ListFilter,
  ListTree,
  LoaderCircle,
  MessageSquare,
  Plus,
  Search,
  Tag,
  User,
  X,
} from "lucide-react";

import { Button, cn } from "@design-system/ui";

import {
  DEFAULT_ARCHIVED_MAX_AGE_DAYS,
  DEFAULT_DONE_MAX_AGE_DAYS,
  type ExtraFilter,
  type FilteredTasksResult,
  type OptionalTaskFilterKey,
  type ProjectOption,
  type TaskFilterState,
  type TaskUiStatus,
  type TaskViewMode,
  type TriFilter,
  type UpdatedWindow,
} from "../../lib/tasks";
import {
  AddFilterMenu,
  FilterDropdown,
  MultiFilterDropdown,
  ProjectFilterDropdown,
  TaskStatusIcon,
} from "./TaskStatusIcon";

export function TasksToolbar({
  filters,
  counts,
  hiddenOlderCounts,
  viewMode,
  projectOptions,
  assigneeOptions,
  tagOptions,
  visibleOptionalFilters,
  autoOpenFilter,
  hasFiltersToClear,
  searchPending,
  onProjectChange,
  onToggleStatus,
  onClearStatuses,
  onToggleShowOlderClosed,
  onUpdateFilter,
  onAddOptionalFilter,
  onRemoveOptionalFilter,
  onClearAutoOpenFilter,
  onResetAllFilters,
  onSwitchViewMode,
  onNewTask,
}: {
  filters: TaskFilterState;
  counts: FilteredTasksResult["counts"];
  hiddenOlderCounts: FilteredTasksResult["hiddenOlderCounts"];
  viewMode: TaskViewMode;
  projectOptions: ProjectOption[];
  assigneeOptions: { value: string; label: string }[];
  tagOptions: { value: string; label: string }[];
  visibleOptionalFilters: OptionalTaskFilterKey[];
  autoOpenFilter: OptionalTaskFilterKey | null;
  hasFiltersToClear: boolean;
  searchPending: boolean;
  onProjectChange: (project: string) => void;
  onToggleStatus: (status: TaskUiStatus) => void;
  onClearStatuses: () => void;
  onToggleShowOlderClosed: () => void;
  onUpdateFilter: <K extends keyof TaskFilterState>(key: K, value: TaskFilterState[K]) => void;
  onAddOptionalFilter: (key: OptionalTaskFilterKey) => void;
  onRemoveOptionalFilter: (key: OptionalTaskFilterKey) => void;
  onClearAutoOpenFilter: (key: OptionalTaskFilterKey) => void;
  onResetAllFilters: () => void;
  onSwitchViewMode: (mode: TaskViewMode) => void;
  onNewTask: () => void;
}) {
  const availableOptionalFilters = (
    [
      {
        key: "updated" as const,
        label: "Updated",
        icon: <Clock aria-hidden="true" strokeWidth={1.75} className="size-3.5 shrink-0" />,
      },
      {
        key: "hasSubtasks" as const,
        label: "Has subtasks",
        icon: <ListTree aria-hidden="true" strokeWidth={1.75} className="size-3.5 shrink-0" />,
      },
      {
        key: "hasConversations" as const,
        label: "Has conversations",
        icon: <MessageSquare aria-hidden="true" strokeWidth={1.75} className="size-3.5 shrink-0" />,
      },
      ...(tagOptions.length > 1
        ? [
            {
              key: "tag" as const,
              label: "Tag",
              icon: <Tag aria-hidden="true" strokeWidth={1.75} className="size-3.5 shrink-0" />,
            },
          ]
        : []),
      {
        key: "extra" as const,
        label: "Condition",
        icon: <ListFilter aria-hidden="true" strokeWidth={1.75} className="size-3.5 shrink-0" />,
      },
    ] as const
  ).filter((item) => !visibleOptionalFilters.includes(item.key));

  const statusOptions = [
    {
      value: "open" as TaskUiStatus,
      label: "Open",
      count: counts.open,
      icon: <TaskStatusIcon status="open" size="sm" />,
    },
    {
      value: "blocked" as TaskUiStatus,
      label: "Blocked",
      count: counts.blocked,
      icon: <TaskStatusIcon status="blocked" size="sm" />,
    },
    {
      value: "done" as TaskUiStatus,
      label: "Done",
      count: counts.done,
      icon: <TaskStatusIcon status="done" size="sm" />,
    },
    ...(counts.archived > 0 ||
    hiddenOlderCounts.archived > 0 ||
    filters.statuses.includes("archived")
      ? [
          {
            value: "archived" as TaskUiStatus,
            label: "Archived",
            count: counts.archived,
            icon: <TaskStatusIcon status="archived" size="sm" />,
          },
        ]
      : []),
  ];

  const relevantHiddenOlderCount = filters.showOlderClosed
    ? 0
    : filters.statuses.length === 0
      ? hiddenOlderCounts.all
      : (filters.statuses.includes("done") ? hiddenOlderCounts.done : 0) +
        (filters.statuses.includes("archived") ? hiddenOlderCounts.archived : 0);

  const olderClosedHint = `Done > ${DEFAULT_DONE_MAX_AGE_DAYS}d and archived > ${DEFAULT_ARCHIVED_MAX_AGE_DAYS}d hidden by default`;

  const statusMenuFooter =
    hiddenOlderCounts.all > 0 || filters.showOlderClosed ? (
      <div className="flex flex-col gap-0.5">
        <button
          type="button"
          role="menuitemcheckbox"
          aria-checked={filters.showOlderClosed}
          data-slot="filter-older-closed-option"
          onClick={onToggleShowOlderClosed}
          className="hover:bg-accent focus:bg-accent flex w-full items-center gap-2 rounded-sm px-2 py-1.5 text-left text-xs outline-none"
        >
          <Check
            aria-hidden="true"
            className={cn("size-3.5 shrink-0", !filters.showOlderClosed && "invisible")}
          />
          <History
            aria-hidden="true"
            strokeWidth={1.5}
            className="text-muted-foreground size-3.5 shrink-0"
          />
          <span className="min-w-0 flex-1 truncate">Include older closed</span>
          {!filters.showOlderClosed && hiddenOlderCounts.all > 0 && (
            <span className="text-muted-foreground shrink-0 text-[11px] tabular-nums">
              +{hiddenOlderCounts.all.toLocaleString()}
            </span>
          )}
        </button>
        <p className="text-muted-foreground px-2 pb-1 text-[11px] leading-tight tabular-nums">
          {olderClosedHint}
        </p>
      </div>
    ) : undefined;

  return (
    <div
      data-region="filters"
      className="border-border flex shrink-0 flex-wrap items-center gap-2 border-b px-4 py-2.5 lg:px-7 lg:py-3"
    >
      {/* 1a. Project picker (hierarchical) */}
      <ProjectFilterDropdown
        value={filters.project}
        options={projectOptions}
        onChange={onProjectChange}
      />

      <span aria-hidden="true" className="bg-border mx-0.5 hidden h-5 w-px sm:block" />

      {/* 1b. Default filters (Status + Assignee) + dynamically added optional filters */}
      <div className="flex flex-wrap items-center gap-1.5">
        <MultiFilterDropdown
          label="Status"
          allLabel="All statuses"
          totalCount={counts.all}
          dataSlot="filter-status"
          icon={<Circle aria-hidden="true" strokeWidth={1.75} className="size-3.5 shrink-0" />}
          values={filters.statuses}
          options={statusOptions}
          onToggle={(value) => onToggleStatus(value as TaskUiStatus)}
          onClear={onClearStatuses}
          footer={statusMenuFooter}
        />
        <FilterDropdown
          label="Assignee"
          dataSlot="filter-assignee"
          icon={<User aria-hidden="true" strokeWidth={1.75} className="size-3.5 shrink-0" />}
          value={filters.assignee}
          options={assigneeOptions}
          onChange={(value) => onUpdateFilter("assignee", value)}
        />

        {visibleOptionalFilters.map((key) => {
          const defaultOpen = autoOpenFilter === key;
          const handleDismiss = () => {
            onClearAutoOpenFilter(key);
            if (filters[key] === "all") onRemoveOptionalFilter(key);
          };
          const handleOptionalChange = (value: string) => {
            onClearAutoOpenFilter(key);
            if (value === "all") {
              onRemoveOptionalFilter(key);
            } else {
              onUpdateFilter(key, value as never);
            }
          };
          switch (key) {
            case "updated":
              return (
                <FilterDropdown
                  key="updated"
                  label="Updated"
                  dataSlot="filter-updated"
                  defaultOpen={defaultOpen}
                  onDismiss={handleDismiss}
                  onRemove={() => onRemoveOptionalFilter("updated")}
                  icon={
                    <Clock aria-hidden="true" strokeWidth={1.75} className="size-3.5 shrink-0" />
                  }
                  value={filters.updated}
                  options={[
                    { value: "all", label: "Any time" },
                    { value: "1h", label: "Last hour" },
                    { value: "24h", label: "Last 24 hours" },
                    { value: "7d", label: "Last 7 days" },
                    { value: "30d", label: "Last 30 days" },
                  ]}
                  onChange={(value) => handleOptionalChange(value as UpdatedWindow)}
                />
              );
            case "hasSubtasks":
              return (
                <FilterDropdown
                  key="hasSubtasks"
                  label="Has subtasks"
                  dataSlot="filter-subtasks"
                  defaultOpen={defaultOpen}
                  onDismiss={handleDismiss}
                  onRemove={() => onRemoveOptionalFilter("hasSubtasks")}
                  icon={
                    <ListTree aria-hidden="true" strokeWidth={1.75} className="size-3.5 shrink-0" />
                  }
                  value={filters.hasSubtasks}
                  options={[
                    { value: "all", label: "Any subtasks" },
                    { value: "yes", label: "Has subtasks" },
                    { value: "no", label: "No subtasks" },
                  ]}
                  onChange={(value) => handleOptionalChange(value as TriFilter)}
                />
              );
            case "hasConversations":
              return (
                <FilterDropdown
                  key="hasConversations"
                  label="Has conversations"
                  dataSlot="filter-conversations"
                  defaultOpen={defaultOpen}
                  onDismiss={handleDismiss}
                  onRemove={() => onRemoveOptionalFilter("hasConversations")}
                  icon={
                    <MessageSquare
                      aria-hidden="true"
                      strokeWidth={1.75}
                      className="size-3.5 shrink-0"
                    />
                  }
                  value={filters.hasConversations}
                  options={[
                    { value: "all", label: "Any conversations" },
                    { value: "yes", label: "Has conversations" },
                    { value: "no", label: "No conversations" },
                  ]}
                  onChange={(value) => handleOptionalChange(value as TriFilter)}
                />
              );
            case "tag":
              return (
                <FilterDropdown
                  key="tag"
                  label="Tag"
                  dataSlot="filter-tag"
                  defaultOpen={defaultOpen}
                  onDismiss={handleDismiss}
                  onRemove={() => onRemoveOptionalFilter("tag")}
                  icon={<Tag aria-hidden="true" strokeWidth={1.75} className="size-3.5 shrink-0" />}
                  value={filters.tag}
                  options={tagOptions}
                  onChange={handleOptionalChange}
                />
              );
            case "extra":
              return (
                <FilterDropdown
                  key="extra"
                  label="Condition"
                  dataSlot="filter-extra"
                  defaultOpen={defaultOpen}
                  onDismiss={handleDismiss}
                  onRemove={() => onRemoveOptionalFilter("extra")}
                  icon={
                    <ListFilter
                      aria-hidden="true"
                      strokeWidth={1.75}
                      className="size-3.5 shrink-0"
                    />
                  }
                  value={filters.extra}
                  options={[
                    { value: "all", label: "Any condition" },
                    { value: "needs_input", label: "Needs input" },
                    { value: "gave_up", label: "Gave up" },
                  ]}
                  onChange={(value) => handleOptionalChange(value as ExtraFilter)}
                />
              );
          }
        })}

        <AddFilterMenu
          options={availableOptionalFilters}
          onAdd={(key) => onAddOptionalFilter(key as OptionalTaskFilterKey)}
        />

        {(filters.showOlderClosed || relevantHiddenOlderCount > 0) && (
          <button
            type="button"
            data-slot="tasks-older-closed-toggle"
            aria-pressed={filters.showOlderClosed}
            title={
              filters.showOlderClosed
                ? "Showing older done and archived tasks. Click to hide them again."
                : `${olderClosedHint}. Click to include them.`
            }
            onClick={onToggleShowOlderClosed}
            className={cn(
              "focus-visible:ring-ring inline-flex h-8 items-center gap-1.5 rounded-lg px-2.5 text-[13px] tabular-nums outline-none transition-colors focus-visible:ring-2",
              filters.showOlderClosed
                ? "border-foreground/20 bg-muted text-foreground border font-medium"
                : "text-muted-foreground hover:text-foreground hover:bg-muted/50",
            )}
          >
            <History aria-hidden="true" strokeWidth={1.5} className="size-3.5 shrink-0" />
            <span>
              {filters.showOlderClosed
                ? "Older closed"
                : `${relevantHiddenOlderCount.toLocaleString()} older hidden`}
            </span>
            {filters.showOlderClosed && (
              <X aria-hidden="true" strokeWidth={1.75} className="size-3" />
            )}
          </button>
        )}

        {hasFiltersToClear && (
          <button
            type="button"
            data-slot="tasks-clear-filters"
            onClick={onResetAllFilters}
            className="text-muted-foreground hover:text-foreground inline-flex h-8 items-center gap-1 rounded-md px-2 text-xs transition-colors"
          >
            <X aria-hidden="true" className="size-3" />
            Clear
          </button>
        )}
      </div>

      {/* Search + View switch + New task */}
      <div className="ml-auto flex items-center gap-2">
        <div
          role="radiogroup"
          aria-label="Task view"
          data-slot="tasks-view-switch"
          className="border-border bg-canvas/80 dark:bg-card/80 inline-flex h-8 items-center overflow-hidden rounded-lg border p-0.5 text-xs"
        >
          {(
            [
              { value: "list" as const, label: "List", icon: List },
              { value: "board" as const, label: "Board", icon: Columns3 },
              { value: "gantt" as const, label: "Gantt", icon: ChartGantt },
            ] as const
          ).map((opt) => {
            const Icon = opt.icon;
            const active = viewMode === opt.value;
            return (
              <button
                key={opt.value}
                type="button"
                role="radio"
                aria-checked={active}
                data-view={opt.value}
                onClick={() => onSwitchViewMode(opt.value)}
                className={cn(
                  "focus-visible:ring-ring inline-flex h-full cursor-pointer items-center gap-1.5 rounded-md px-2.5 transition-colors outline-none focus-visible:ring-2",
                  active
                    ? "bg-foreground text-background font-medium"
                    : "text-muted-foreground hover:text-foreground",
                )}
              >
                <Icon aria-hidden="true" strokeWidth={1.5} className="size-3.5 shrink-0" />
                <span className="hidden sm:inline">{opt.label}</span>
              </button>
            );
          })}
        </div>

        <label className="border-input bg-card/60 text-muted-foreground focus-within:border-foreground/30 focus-within:ring-ring flex h-8 min-w-44 items-center gap-2 rounded-lg border px-2.5 transition-colors focus-within:ring-2 sm:min-w-52">
          {searchPending ? (
            <LoaderCircle
              role="status"
              aria-label="Searching the task details"
              strokeWidth={1.5}
              className="size-3.5 shrink-0 motion-safe:animate-spin"
            />
          ) : (
            <Search aria-hidden="true" strokeWidth={1.5} className="size-3.5 shrink-0" />
          )}
          <input
            aria-label="Search tasks"
            placeholder="Search tasks"
            value={filters.search}
            onChange={(event) => onUpdateFilter("search", event.target.value)}
            className="text-foreground placeholder:text-muted-foreground w-full min-w-0 border-0 bg-transparent text-[13px] outline-none"
          />
          {filters.search && (
            <button
              type="button"
              aria-label="Clear search"
              onClick={() => onUpdateFilter("search", "")}
              className="text-muted-foreground hover:text-foreground"
            >
              <X aria-hidden="true" className="size-3.5" />
            </button>
          )}
        </label>

        <Button
          type="button"
          variant="brand"
          size="sm"
          data-slot="task-new"
          className="h-8 gap-1.5 px-3 text-[13px]"
          onClick={onNewTask}
        >
          <Plus aria-hidden="true" strokeWidth={1.75} className="size-3.5" />
          <span className="hidden sm:inline">New task</span>
        </Button>
      </div>
    </div>
  );
}

import { useEffect, useMemo, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  ArrowDown,
  ArrowUp,
  ChevronRight,
  Circle,
  Clock,
  Columns3,
  Crosshair,
  Folder,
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
import { useNavigate, useParams } from "react-router-dom";
import { Button, cn } from "@design-system/ui";

import { ConfirmDialog } from "../components/settings/ConfirmDialog";
import { TaskBoardView } from "../components/tasks/TaskBoardView";
import { TaskDetailPane } from "../components/tasks/TaskDetailPane";
import { GiveUpDialog, TaskFormDialog } from "../components/tasks/TaskFormDialog";
import {
  AddFilterMenu,
  FilterDropdown,
  MultiFilterDropdown,
  ProjectFilterDropdown,
  TaskStatusIcon,
} from "../components/tasks/TaskStatusIcon";
import { TaskDetailDocument, TasksWorkspaceDocument } from "../graphql/generated/graphql";
import { sourceName } from "../lib/app-chat-sources";
import { useLiveGraphql } from "../lib/live-ws";
import { useTasksSource } from "../lib/tasks-source";
import {
  buildTaskIndex,
  collectDistinctValues,
  collectProjectOptions,
  defaultTaskFilters,
  defaultTaskSort,
  filterTasks,
  focusBreadcrumbs,
  formatFullTimestamp,
  formatRelativeAge,
  hasActiveExtraFilters,
  archiveTask,
  completeTask,
  createTask,
  deleteTask,
  giveUpTask,
  isDefaultStatusFilter,
  loadTaskDetail,
  loadTasksWorkspace,
  loadTaskViewMode,
  mapTaskDetail,
  mapTasksWorkspace,
  reopenTask,
  saveTaskViewMode,
  taskDetailKey,
  tasksWorkspaceKey,
  toggleStatusFilter,
  toggleTaskSort,
  updateTask,
  UNASSIGNED_VALUE,
  type EnrichedTask,
  type ExtraFilter,
  type NewTaskInput,
  type OptionalTaskFilterKey,
  type TaskFilterState,
  type TaskSort,
  type TaskSortColumn,
  type TasksState,
  type TasksWorkspaceState,
  type TaskUiStatus,
  type TaskViewMode,
  type TriFilter,
  type UpdateTaskInput,
  type UpdatedWindow,
} from "../lib/tasks";

const PAGE_SIZE = 100;

function useTaskActions(source?: string) {
  const cache = useQueryClient();
  const key = tasksWorkspaceKey(source);
  const pending = useRef(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function runAction(action: () => Promise<TasksState>): Promise<TasksState | null> {
    if (pending.current) return null;
    pending.current = true;
    setBusy(true);
    setError(null);
    try {
      const next = await action();
      await cache.cancelQueries({ queryKey: key });
      cache.setQueryData<TasksWorkspaceState>(key, (prev) => ({
        tasks: next.tasks,
        counts: prev?.counts ?? {},
        projects: prev?.projects ?? [],
      }));
      void cache.invalidateQueries({ queryKey: ["tasks-detail", source ?? ""] });
      void cache.invalidateQueries({ queryKey: key });
      return next;
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "The task action failed. Try again.");
      return null;
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }

  return {
    busy,
    error,
    clearError: () => setError(null),
    create: (input: NewTaskInput) => runAction(() => createTask(source, input)),
    update: (input: UpdateTaskInput) => runAction(() => updateTask(source, input)),
    complete: (id: string, result?: unknown) => runAction(() => completeTask(source, id, result)),
    reopen: (id: string) => runAction(() => reopenTask(source, id)),
    archive: (id: string, cascade = false) => runAction(() => archiveTask(source, id, cascade)),
    giveUp: (id: string, reason: string) => runAction(() => giveUpTask(source, id, reason)),
    remove: (id: string) => runAction(() => deleteTask(source, id)),
  };
}

export function Tasks() {
  const [source] = useTasksSource();
  // Another machine has its own task tree: start afresh when switching machines.
  return <TasksWorkspace key={source ?? ""} source={source} />;
}

function TasksWorkspace({ source }: { source?: string }) {
  const { taskId: routeTaskId } = useParams();
  const navigate = useNavigate();
  const machine = source ? sourceName(source) : "this machine";

  const [viewMode, setViewMode] = useState<TaskViewMode>(loadTaskViewMode);
  const [filters, setFilters] = useState<TaskFilterState>(() =>
    loadTaskViewMode() === "board" ? { ...defaultTaskFilters, statuses: [] } : defaultTaskFilters,
  );
  const [visibleOptionalFilters, setVisibleOptionalFilters] = useState<OptionalTaskFilterKey[]>([]);
  const [autoOpenFilter, setAutoOpenFilter] = useState<OptionalTaskFilterKey | null>(null);
  const [sort, setSort] = useState<TaskSort>(defaultTaskSort);
  const [focusId, setFocusId] = useState<string | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(routeTaskId ?? null);
  const [mobileDetailOpen, setMobileDetailOpen] = useState(Boolean(routeTaskId));
  const [boardDetailOpen, setBoardDetailOpen] = useState(Boolean(routeTaskId));
  const [visibleLimit, setVisibleLimit] = useState(PAGE_SIZE);

  const [formDialog, setFormDialog] = useState<
    | { mode: "create"; defaultParent?: string | null; defaultProject?: string | null }
    | { mode: "edit"; taskId: string }
    | null
  >(null);
  const [giveUpTaskId, setGiveUpTaskId] = useState<string | null>(null);
  const [deleteTaskId, setDeleteTaskId] = useState<string | null>(null);

  useEffect(() => {
    document.title = "Tasks — ADI";
  }, []);

  useEffect(() => {
    if (routeTaskId && routeTaskId !== selectedId) {
      setSelectedId(routeTaskId);
      setMobileDetailOpen(true);
      setBoardDetailOpen(true);
    }
  }, [routeTaskId]);

  useEffect(() => {
    if (viewMode !== "board" || !boardDetailOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !formDialog && !giveUpTaskId && !deleteTaskId) {
        setBoardDetailOpen(false);
      }
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [viewMode, boardDetailOpen, formDialog, giveUpTaskId, deleteTaskId]);

  const liveWorkspace = useLiveGraphql({
    source,
    document: TasksWorkspaceDocument,
    queryKey: tasksWorkspaceKey(source),
    transform: mapTasksWorkspace,
  });

  const tasksQuery = useQuery({
    queryKey: tasksWorkspaceKey(source),
    queryFn: loadTasksWorkspace(source),
    refetchInterval: liveWorkspace ? false : source ? 15000 : 5000,
    retry: false,
  });

  const actions = useTaskActions(source);

  const rawTasks = tasksQuery.data?.tasks ?? [];
  const chatCounts = tasksQuery.data?.counts ?? {};
  const projects = tasksQuery.data?.projects ?? [];

  const projectOptions = useMemo(
    () => collectProjectOptions(rawTasks, projects),
    [rawTasks, projects],
  );
  const projectPathById = useMemo(() => {
    const map = new Map<string, string>();
    for (const option of projectOptions) {
      if (option.value !== "all" && option.value !== "__none__") {
        map.set(option.value, option.pathLabel);
      }
    }
    return map;
  }, [projectOptions]);

  const index = useMemo(() => buildTaskIndex(rawTasks, chatCounts), [rawTasks, chatCounts]);

  // Drop focus if the focused task was deleted or belongs to a different machine.
  const activeFocusId = focusId && index.byId.has(focusId) ? focusId : null;
  const crumbs = useMemo(
    () => focusBreadcrumbs(activeFocusId, index.byId),
    [activeFocusId, index.byId],
  );

  const filtered = useMemo(
    () => filterTasks(index, activeFocusId, filters, undefined, sort, projects),
    [index, activeFocusId, filters, sort, projects],
  );

  // Reset pagination slice when the list scope, filters, or sort order change.
  useEffect(() => {
    setVisibleLimit(PAGE_SIZE);
  }, [activeFocusId, filters, sort]);

  const selected = useMemo(() => {
    if (selectedId && index.enrichedById.has(selectedId)) {
      return index.enrichedById.get(selectedId)!;
    }
    return filtered.tasks[0] ?? (rawTasks[0] ? index.enrichedById.get(rawTasks[0].id) : undefined);
  }, [selectedId, index.enrichedById, filtered.tasks, rawTasks]);

  const selectedTaskId = selected?.row.id ?? null;
  const detailVars = useMemo(
    () => (selectedTaskId ? { id: selectedTaskId } : undefined),
    [selectedTaskId],
  );
  const liveDetail = useLiveGraphql({
    enabled: Boolean(selectedTaskId),
    source,
    document: TaskDetailDocument,
    variables: detailVars,
    queryKey: taskDetailKey(source, selectedTaskId),
    transform: mapTaskDetail,
  });

  const detailQuery = useQuery({
    queryKey: taskDetailKey(source, selectedTaskId),
    queryFn: ({ signal }) => loadTaskDetail(source, selectedTaskId!)({ signal }),
    enabled: Boolean(selectedTaskId),
    refetchInterval: liveDetail ? false : source ? 20000 : 10000,
    retry: false,
  });

  const assigneeOptions = useMemo(() => {
    const names = collectDistinctValues(rawTasks, "assignee");
    return [
      { value: "all", label: "Any assignee" },
      { value: UNASSIGNED_VALUE, label: "Unassigned" },
      ...names.map((name) => ({ value: name, label: name })),
    ];
  }, [rawTasks]);
  const tagOptions = useMemo(() => {
    const tags = collectDistinctValues(rawTasks, "tag");
    return [{ value: "all", label: "Any tag" }, ...tags.map((tag) => ({ value: tag, label: tag }))];
  }, [rawTasks]);

  const selectedSubtasks = useMemo(() => {
    if (!selected) return [];
    const kids = index.childrenByParent.get(selected.row.id) ?? [];
    return kids
      .map((child) => index.enrichedById.get(child.id))
      .filter((item): item is NonNullable<typeof item> => Boolean(item));
  }, [selected, index]);

  function selectTask(id: string, openMobile = true) {
    setSelectedId(id);
    if (openMobile) setMobileDetailOpen(true);
    setBoardDetailOpen(true);
    if (routeTaskId) navigate("/tasks", { replace: true });
  }

  function switchViewMode(next: TaskViewMode) {
    if (next === viewMode) return;
    setViewMode(next);
    saveTaskViewMode(next);
    if (next === "board") {
      setBoardDetailOpen(false);
      if (isDefaultStatusFilter(filters.statuses)) {
        setFilters((current) => ({ ...current, statuses: [] }));
      }
    }
  }

  function handleMoveTaskStatus(task: EnrichedTask, targetStatus: TaskUiStatus) {
    if (targetStatus === "done") {
      if (task.row.output_schema != null) {
        selectTask(task.row.id);
        return;
      }
      void actions.complete(task.row.id);
    } else if (targetStatus === "open") {
      void actions.reopen(task.row.id);
    } else if (targetStatus === "archived") {
      void actions.archive(task.row.id, false);
    }
  }

  function focusTask(id: string) {
    const kids = index.childrenByParent.get(id) ?? [];
    if (kids.length === 0) return;
    setFocusId(id);
    setSelectedId(kids[0].id);
  }

  function exitFocus() {
    setFocusId(null);
    if (crumbs[0]) setSelectedId(crumbs[0].id);
  }

  function updateFilter<K extends keyof TaskFilterState>(key: K, value: TaskFilterState[K]) {
    setFilters((current) => ({ ...current, [key]: value }));
  }

  function addOptionalFilter(key: OptionalTaskFilterKey) {
    setVisibleOptionalFilters((current) => (current.includes(key) ? current : [...current, key]));
    setAutoOpenFilter(key);
  }

  function removeOptionalFilter(key: OptionalTaskFilterKey) {
    setFilters((current) => ({ ...current, [key]: "all" }));
    setVisibleOptionalFilters((current) => current.filter((item) => item !== key));
    setAutoOpenFilter((current) => (current === key ? null : current));
  }

  function resetAllFilters() {
    setFilters(viewMode === "board" ? { ...defaultTaskFilters, statuses: [] } : defaultTaskFilters);
    setVisibleOptionalFilters([]);
    setAutoOpenFilter(null);
  }

  const hasFiltersToClear =
    viewMode === "board"
      ? filters.project !== "all" ||
        filters.statuses.length > 0 ||
        filters.assignee !== "all" ||
        filters.updated !== "all" ||
        filters.hasSubtasks !== "all" ||
        filters.hasConversations !== "all" ||
        filters.tag !== "all" ||
        filters.extra !== "all" ||
        filters.search.trim().length > 0 ||
        visibleOptionalFilters.length > 0
      : hasActiveExtraFilters(filters) || visibleOptionalFilters.length > 0;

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
      count: filtered.counts.open,
      icon: <TaskStatusIcon status="open" size="sm" />,
    },
    {
      value: "blocked" as TaskUiStatus,
      label: "Blocked",
      count: filtered.counts.blocked,
      icon: <TaskStatusIcon status="blocked" size="sm" />,
    },
    {
      value: "done" as TaskUiStatus,
      label: "Done",
      count: filtered.counts.done,
      icon: <TaskStatusIcon status="done" size="sm" />,
    },
    ...(filtered.counts.archived > 0 || filters.statuses.includes("archived")
      ? [
          {
            value: "archived" as TaskUiStatus,
            label: "Archived",
            count: filtered.counts.archived,
            icon: <TaskStatusIcon status="archived" size="sm" />,
          },
        ]
      : []),
  ];

  function renderSortButton(column: TaskSortColumn, label: string, alignRight = false) {
    const active = sort.column === column;
    return (
      <button
        type="button"
        data-slot="tasks-sort-column"
        data-column={column}
        aria-sort={active ? (sort.direction === "asc" ? "ascending" : "descending") : "none"}
        onClick={() => setSort((current) => toggleTaskSort(current, column))}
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

  const listHeading = activeFocusId
    ? `Subtasks of ${activeFocusId}`
    : filtered.searchingAllLevels
      ? "Matching tasks"
      : "Task";

  const visibleTasks = filtered.tasks.slice(0, visibleLimit);
  const remainingCount = filtered.tasks.length - visibleTasks.length;
  const projectLabelOf = (id?: string | null) => (id ? (projectPathById.get(id) ?? id) : null);

  const editingTask = formDialog?.mode === "edit" ? index.byId.get(formDialog.taskId) : undefined;
  const givingUpTask = giveUpTaskId ? index.byId.get(giveUpTaskId) : undefined;
  const deletingTask = deleteTaskId ? index.byId.get(deleteTaskId) : undefined;

  return (
    <main
      data-region="tasks-page"
      aria-label="Tasks"
      className="bg-background text-foreground flex h-full min-h-0 flex-1 flex-col overflow-hidden text-sm"
    >
      {/* 1. FILTER BAR: project (hierarchical), default Status + Assignee, Jira-style Add filter */}
      <div
        data-region="filters"
        className="border-border flex shrink-0 flex-wrap items-center gap-2 border-b px-4 py-2.5 lg:px-7 lg:py-3"
      >
        {/* 1a. Project picker (hierarchical) */}
        <ProjectFilterDropdown
          value={filters.project}
          options={projectOptions}
          onChange={(project) => {
            setFilters((current) => ({ ...current, project }));
            setFocusId(null);
          }}
        />

        <span aria-hidden="true" className="bg-border mx-0.5 hidden h-5 w-px sm:block" />

        {/* 1b. Default filters (Status + Assignee) + dynamically added optional filters */}
        <div className="flex flex-wrap items-center gap-1.5">
          <MultiFilterDropdown
            label="Status"
            allLabel="All statuses"
            totalCount={filtered.counts.all}
            dataSlot="filter-status"
            icon={<Circle aria-hidden="true" strokeWidth={1.75} className="size-3.5 shrink-0" />}
            values={filters.statuses}
            options={statusOptions}
            onToggle={(value) =>
              setFilters((current) => ({
                ...current,
                statuses: toggleStatusFilter(current.statuses, value as TaskUiStatus),
              }))
            }
            onClear={() => setFilters((current) => ({ ...current, statuses: [] }))}
          />
          <FilterDropdown
            label="Assignee"
            dataSlot="filter-assignee"
            icon={<User aria-hidden="true" strokeWidth={1.75} className="size-3.5 shrink-0" />}
            value={filters.assignee}
            options={assigneeOptions}
            onChange={(value) => updateFilter("assignee", value)}
          />

          {visibleOptionalFilters.map((key) => {
            const defaultOpen = autoOpenFilter === key;
            const handleDismiss = () => {
              setAutoOpenFilter((current) => (current === key ? null : current));
              if (filters[key] === "all") removeOptionalFilter(key);
            };
            const handleOptionalChange = (value: string) => {
              setAutoOpenFilter((current) => (current === key ? null : current));
              if (value === "all") {
                removeOptionalFilter(key);
              } else {
                updateFilter(key, value as never);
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
                    onRemove={() => removeOptionalFilter("updated")}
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
                    onRemove={() => removeOptionalFilter("hasSubtasks")}
                    icon={
                      <ListTree
                        aria-hidden="true"
                        strokeWidth={1.75}
                        className="size-3.5 shrink-0"
                      />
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
                    onRemove={() => removeOptionalFilter("hasConversations")}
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
                    onRemove={() => removeOptionalFilter("tag")}
                    icon={
                      <Tag aria-hidden="true" strokeWidth={1.75} className="size-3.5 shrink-0" />
                    }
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
                    onRemove={() => removeOptionalFilter("extra")}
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
            onAdd={(key) => addOptionalFilter(key as OptionalTaskFilterKey)}
          />

          {hasFiltersToClear && (
            <button
              type="button"
              data-slot="tasks-clear-filters"
              onClick={resetAllFilters}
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
            className="bg-muted inline-flex h-8 items-center rounded-lg p-0.5 text-xs"
          >
            {(
              [
                { value: "list" as const, label: "List", icon: List },
                { value: "board" as const, label: "Board", icon: Columns3 },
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
                  onClick={() => switchViewMode(opt.value)}
                  className={cn(
                    "focus-visible:ring-ring inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-md px-2.5 transition-colors outline-none focus-visible:ring-2",
                    active
                      ? "bg-background text-foreground font-medium shadow-xs"
                      : "text-muted-foreground hover:text-foreground",
                  )}
                >
                  <Icon aria-hidden="true" strokeWidth={1.75} className="size-3.5 shrink-0" />
                  <span className="hidden sm:inline">{opt.label}</span>
                </button>
              );
            })}
          </div>

          <label className="border-input text-muted-foreground focus-within:ring-ring flex h-8 min-w-44 items-center gap-2 rounded-lg border px-2.5 focus-within:ring-2 sm:min-w-52">
            <Search aria-hidden="true" strokeWidth={2} className="size-3.5 shrink-0" />
            <input
              aria-label="Search tasks"
              placeholder="Search tasks"
              value={filters.search}
              onChange={(event) => updateFilter("search", event.target.value)}
              className="text-foreground placeholder:text-muted-foreground w-full min-w-0 border-0 bg-transparent text-[13px] outline-none"
            />
            {filters.search && (
              <button
                type="button"
                aria-label="Clear search"
                onClick={() => updateFilter("search", "")}
                className="text-muted-foreground hover:text-foreground"
              >
                <X aria-hidden="true" className="size-3.5" />
              </button>
            )}
          </label>

          <Button
            type="button"
            size="sm"
            data-slot="task-new"
            className="h-8 gap-1.5 px-3 text-[13px]"
            onClick={() => {
              actions.clearError();
              setFormDialog({
                mode: "create",
                defaultParent: activeFocusId,
                defaultProject:
                  filters.project !== "all" && filters.project !== "__none__"
                    ? filters.project
                    : activeFocusId
                      ? index.byId.get(activeFocusId)?.project
                      : null,
              });
            }}
          >
            <Plus aria-hidden="true" strokeWidth={2} className="size-3.5" />
            <span className="hidden sm:inline">New task</span>
          </Button>
        </div>
      </div>

      {/* Main content area */}
      {tasksQuery.isPending && !tasksQuery.data ? (
        <div
          role="status"
          className="text-muted-foreground flex flex-1 items-center justify-center gap-2 p-10 text-sm"
        >
          <LoaderCircle aria-hidden="true" className="size-4 motion-safe:animate-spin" />
          Loading tasks on {machine}…
        </div>
      ) : tasksQuery.isError && !tasksQuery.data ? (
        <div className="flex flex-1 items-center justify-center p-8">
          <div role="alert" className="max-w-md rounded-xl border p-6">
            <p className="font-medium">Couldn’t load the tasks on {machine}.</p>
            <p className="text-muted-foreground mt-1 text-sm">
              {tasksQuery.error instanceof Error ? tasksQuery.error.message : "The request failed."}
            </p>
            <Button
              type="button"
              variant="outline"
              className="mt-4"
              onClick={() => void tasksQuery.refetch()}
            >
              Try again
            </Button>
          </div>
        </div>
      ) : (
        <div className="flex min-h-0 flex-1 overflow-hidden">
          {viewMode === "board" ? (
            <section
              data-region="task-board-pane"
              aria-label="Task board"
              className={cn(
                "min-h-0 min-w-0 flex-1 flex-col overflow-hidden lg:flex",
                mobileDetailOpen && boardDetailOpen && selected ? "hidden" : "flex",
                boardDetailOpen && selected && "border-border lg:border-r",
              )}
            >
              {/* Focus breadcrumb */}
              {activeFocusId && crumbs.length > 0 && (
                <nav
                  data-region="focus-breadcrumb"
                  aria-label="Focus path"
                  className="border-border bg-muted/30 flex shrink-0 flex-wrap items-center gap-1.5 border-b px-5 py-2.5 text-[13px] lg:px-7"
                >
                  <Crosshair
                    aria-hidden="true"
                    strokeWidth={1.75}
                    className="text-foreground size-4 shrink-0"
                  />
                  <button
                    type="button"
                    onClick={exitFocus}
                    className="text-muted-foreground hover:text-foreground hover:bg-muted/60 h-7 rounded-md px-1.5 text-[13px] transition-colors"
                  >
                    All tasks
                  </button>
                  {crumbs.map((crumb, idx) => {
                    const isLast = idx === crumbs.length - 1;
                    return (
                      <span key={crumb.id} className="contents">
                        <ChevronRight
                          aria-hidden="true"
                          className="text-muted-foreground/50 size-3.5 shrink-0"
                        />
                        <button
                          type="button"
                          onClick={() => {
                            setFocusId(crumb.id);
                            const kids = index.childrenByParent.get(crumb.id) ?? [];
                            setSelectedId((kids[0] ?? crumb).id);
                          }}
                          className={cn(
                            "hover:bg-muted/60 h-7 max-w-64 truncate rounded-md px-1.5 text-[13px] transition-colors",
                            isLast
                              ? "text-foreground font-medium"
                              : "text-muted-foreground hover:text-foreground",
                          )}
                        >
                          <span className="font-mono text-xs">{crumb.id}</span> {crumb.title}
                        </button>
                      </span>
                    );
                  })}
                  <button
                    type="button"
                    aria-label="Exit focus"
                    onClick={exitFocus}
                    className="text-muted-foreground hover:text-foreground hover:bg-muted/60 ml-auto inline-flex size-7 items-center justify-center rounded-md transition-colors"
                  >
                    <X aria-hidden="true" className="size-3.5" />
                  </button>
                </nav>
              )}

              <TaskBoardView
                tasks={filtered.tasks}
                selectedStatuses={filters.statuses}
                archivedCount={filtered.counts.archived}
                selectedId={selected?.row.id ?? null}
                detailOpen={boardDetailOpen}
                busy={actions.busy}
                projectLabelOf={projectLabelOf}
                onSelectTask={(id) => selectTask(id)}
                onFocusTask={(id) => focusTask(id)}
                onMoveStatus={handleMoveTaskStatus}
                onNewTask={() => {
                  actions.clearError();
                  setFormDialog({
                    mode: "create",
                    defaultParent: activeFocusId,
                    defaultProject:
                      filters.project !== "all" && filters.project !== "__none__"
                        ? filters.project
                        : activeFocusId
                          ? index.byId.get(activeFocusId)?.project
                          : null,
                  });
                }}
              />
            </section>
          ) : (
            /* 2. TASK LIST */
            <section
              data-region="task-list"
              aria-label="Task list"
              className={cn(
                "border-border min-h-0 min-w-0 flex-[3] flex-col overflow-y-auto lg:flex lg:border-r",
                mobileDetailOpen && selected ? "hidden" : "flex",
              )}
            >
              {/* 2a. Focus breadcrumb */}
              {activeFocusId && crumbs.length > 0 && (
                <nav
                  data-region="focus-breadcrumb"
                  aria-label="Focus path"
                  className="border-border bg-muted/30 flex shrink-0 flex-wrap items-center gap-1.5 border-b px-5 py-2.5 text-[13px] lg:px-7"
                >
                  <Crosshair
                    aria-hidden="true"
                    strokeWidth={1.75}
                    className="text-foreground size-4 shrink-0"
                  />
                  <button
                    type="button"
                    onClick={exitFocus}
                    className="text-muted-foreground hover:text-foreground hover:bg-muted/60 h-7 rounded-md px-1.5 text-[13px] transition-colors"
                  >
                    All tasks
                  </button>
                  {crumbs.map((crumb, idx) => {
                    const isLast = idx === crumbs.length - 1;
                    return (
                      <span key={crumb.id} className="contents">
                        <ChevronRight
                          aria-hidden="true"
                          className="text-muted-foreground/50 size-3.5 shrink-0"
                        />
                        <button
                          type="button"
                          onClick={() => {
                            setFocusId(crumb.id);
                            const kids = index.childrenByParent.get(crumb.id) ?? [];
                            setSelectedId((kids[0] ?? crumb).id);
                          }}
                          className={cn(
                            "hover:bg-muted/60 h-7 max-w-64 truncate rounded-md px-1.5 text-[13px] transition-colors",
                            isLast
                              ? "text-foreground font-medium"
                              : "text-muted-foreground hover:text-foreground",
                          )}
                        >
                          <span className="font-mono text-xs">{crumb.id}</span> {crumb.title}
                        </button>
                      </span>
                    );
                  })}
                  <button
                    type="button"
                    aria-label="Exit focus"
                    onClick={exitFocus}
                    className="text-muted-foreground hover:text-foreground hover:bg-muted/60 ml-auto inline-flex size-7 items-center justify-center rounded-md transition-colors"
                  >
                    <X aria-hidden="true" className="size-3.5" />
                  </button>
                </nav>
              )}

              {/* Column headers (clickable to sort) */}
              <div className="border-border bg-background/95 text-muted-foreground sticky top-0 z-10 grid grid-cols-[minmax(0,1fr)_88px_56px_64px] items-center gap-4 border-b px-5 py-2.5 text-xs backdrop-blur-xs lg:px-7">
                <div className="flex min-w-0">{renderSortButton("task", listHeading)}</div>
                <div className="flex">{renderSortButton("subtasks", "Subtasks")}</div>
                <div className="flex">{renderSortButton("chats", "Chats")}</div>
                <div className="flex justify-end">
                  {renderSortButton("updated", "Updated", true)}
                </div>
              </div>

              {visibleTasks.length > 0 ? (
                <>
                  <div role="list" aria-label="Tasks">
                    {visibleTasks.map((item) => {
                      const isSelected = selected?.row.id === item.row.id;
                      const projLabel = projectLabelOf(item.row.project);
                      const updatedAge = formatRelativeAge(
                        item.row.updated_at || item.row.created_at,
                      );
                      return (
                        <button
                          key={item.row.id}
                          type="button"
                          role="listitem"
                          data-slot="task-row"
                          data-task-id={item.row.id}
                          data-selected={isSelected ? "true" : undefined}
                          onClick={() => selectTask(item.row.id)}
                          onDoubleClick={() => focusTask(item.row.id)}
                          className={cn(
                            "border-border focus-visible:ring-ring grid w-full grid-cols-[minmax(0,1fr)_88px_56px_64px] items-center gap-4 border-b px-5 py-3.5 text-left text-sm outline-none transition-colors focus-visible:ring-2 focus-visible:ring-inset lg:px-7",
                            isSelected ? "bg-muted/70" : "hover:bg-muted/40 bg-transparent",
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
                              <span className="text-muted-foreground flex items-center gap-2 font-mono text-xs">
                                <span className="shrink-0">{item.row.id}</span>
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
                                  <span
                                    className="bg-muted-foreground h-1"
                                    style={{ width: `${item.subsPct}%` }}
                                  />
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
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        onClick={() => setVisibleLimit((prev) => prev + PAGE_SIZE)}
                      >
                        Show more ({remainingCount} remaining)
                      </Button>
                    </div>
                  )}
                </>
              ) : (
                <div
                  data-slot="tasks-empty"
                  className="text-muted-foreground flex flex-col items-start gap-3 px-7 py-10 text-[13px]"
                >
                  <p>
                    {rawTasks.length === 0
                      ? `No tasks on ${machine} yet.`
                      : "No tasks match these filters"}
                  </p>
                  {hasActiveExtraFilters(filters) ? (
                    <Button type="button" variant="outline" size="sm" onClick={resetAllFilters}>
                      Reset filters
                    </Button>
                  ) : rawTasks.length > 0 && filters.statuses.length > 0 ? (
                    <div className="flex flex-wrap items-center gap-2">
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        onClick={() => setFilters((current) => ({ ...current, statuses: [] }))}
                      >
                        Show all statuses
                      </Button>
                      <Button
                        type="button"
                        size="sm"
                        onClick={() =>
                          setFormDialog({ mode: "create", defaultParent: activeFocusId })
                        }
                      >
                        <Plus aria-hidden="true" className="size-3.5" />
                        New task
                      </Button>
                    </div>
                  ) : (
                    <Button
                      type="button"
                      size="sm"
                      onClick={() =>
                        setFormDialog({ mode: "create", defaultParent: activeFocusId })
                      }
                    >
                      <Plus aria-hidden="true" className="size-3.5" />
                      New task
                    </Button>
                  )}
                </div>
              )}
            </section>
          )}

          {/* 3. TASK DETAIL */}
          {(viewMode === "list" || (boardDetailOpen && selected)) && (
            <div
              className={cn(
                "min-h-0 min-w-0 flex-col",
                viewMode === "board"
                  ? "flex w-full lg:w-[440px] lg:shrink-0"
                  : cn(
                      "flex-[2] lg:flex lg:min-w-[360px] lg:max-w-[580px]",
                      mobileDetailOpen && selected ? "flex" : "hidden",
                    ),
              )}
            >
              {selected ? (
                <TaskDetailPane
                  task={selected}
                  subtasks={selectedSubtasks}
                  projectLabel={projectLabelOf(selected.row.project)}
                  detail={detailQuery.data}
                  detailLoading={detailQuery.isPending}
                  source={source}
                  busy={actions.busy}
                  actionError={actions.error}
                  onBackToList={() => {
                    setMobileDetailOpen(false);
                    setBoardDetailOpen(false);
                  }}
                  onClose={viewMode === "board" ? () => setBoardDetailOpen(false) : undefined}
                  onFocus={() => focusTask(selected.row.id)}
                  onSelectParent={(parentId) => {
                    const parent = index.byId.get(parentId);
                    if (!parent) return;
                    setFocusId(parent.parent ?? null);
                    selectTask(parent.id);
                  }}
                  onOpenSubtask={(subtaskId) => {
                    setFocusId(selected.row.id);
                    selectTask(subtaskId);
                  }}
                  onAddSubtask={() => {
                    actions.clearError();
                    setFormDialog({
                      mode: "create",
                      defaultParent: selected.row.id,
                      defaultProject: selected.row.project ?? null,
                    });
                  }}
                  onEdit={() => {
                    actions.clearError();
                    setFormDialog({ mode: "edit", taskId: selected.row.id });
                  }}
                  onComplete={async (id, result) => Boolean(await actions.complete(id, result))}
                  onReopen={async (id) => Boolean(await actions.reopen(id))}
                  onArchive={async (id, cascade) => Boolean(await actions.archive(id, cascade))}
                  onGiveUp={() => {
                    actions.clearError();
                    setGiveUpTaskId(selected.row.id);
                  }}
                  onDelete={() => {
                    actions.clearError();
                    setDeleteTaskId(selected.row.id);
                  }}
                />
              ) : (
                <div className="text-muted-foreground flex flex-1 items-center justify-center p-8 text-[13px]">
                  Select a task to see its details
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {formDialog && (
        <TaskFormDialog
          mode={formDialog.mode}
          task={editingTask}
          defaultParent={formDialog.mode === "create" ? formDialog.defaultParent : undefined}
          defaultProject={formDialog.mode === "create" ? formDialog.defaultProject : undefined}
          projects={projectOptions}
          allTasks={rawTasks}
          busy={actions.busy}
          error={actions.error}
          onCreate={async (input) => {
            const beforeIds = new Set(rawTasks.map((t) => t.id));
            const state = await actions.create(input);
            if (!state) return false;
            const created = state.tasks.find((t) => !beforeIds.has(t.id));
            if (created) setSelectedId(created.id);
            return true;
          }}
          onUpdate={async (input) => Boolean(await actions.update(input))}
          onClose={() => {
            actions.clearError();
            setFormDialog(null);
          }}
        />
      )}

      {givingUpTask && (
        <GiveUpDialog
          task={givingUpTask}
          busy={actions.busy}
          error={actions.error}
          onSubmitReason={async (reason) => Boolean(await actions.giveUp(givingUpTask.id, reason))}
          onClose={() => {
            actions.clearError();
            setGiveUpTaskId(null);
          }}
        />
      )}

      {deletingTask && (
        <ConfirmDialog
          title={`Delete ${deletingTask.id}`}
          confirmLabel="Delete task"
          busy={actions.busy}
          error={actions.error}
          onClose={() => {
            actions.clearError();
            setDeleteTaskId(null);
          }}
          onConfirm={async () => {
            const ok = await actions.remove(deletingTask.id);
            if (!ok) return;
            setDeleteTaskId(null);
            if (selectedId === deletingTask.id) setSelectedId(null);
            if (focusId === deletingTask.id) setFocusId(deletingTask.parent ?? null);
          }}
        >
          <p>
            Permanently delete “{deletingTask.title}”? Any direct subtasks will be moved up to{" "}
            {deletingTask.parent ? deletingTask.parent : "the top level"}. This cannot be undone.
          </p>
        </ConfirmDialog>
      )}
    </main>
  );
}

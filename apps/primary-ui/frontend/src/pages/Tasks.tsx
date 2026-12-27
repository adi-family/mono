import { useEffect, useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { useNavigate, useParams } from "react-router-dom";

import { TasksBoardPane } from "../components/tasks/TasksBoardPane";
import { TasksDetailColumn } from "../components/tasks/TasksDetailColumn";
import { TasksDialogs, type TaskFormDialogState } from "../components/tasks/TasksDialogs";
import {
  TasksErrorState,
  TasksLoadingState,
  TasksSearchErrorBar,
} from "../components/tasks/TasksStateViews";
import { TasksTableView } from "../components/tasks/TasksTableView";
import { TasksToolbar } from "../components/tasks/TasksToolbar";
import { useTaskActions } from "../components/tasks/useTaskActions";
import { useTaskBodies } from "../components/tasks/useTaskBody";
import { TaskDetailDocument, TasksWorkspaceDocument } from "../graphql/generated/graphql";
import { sourceName } from "../lib/app-chat-sources";
import { useLinkedMachine } from "../lib/linked-machine";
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
  hasActiveExtraFilters,
  isDefaultStatusFilter,
  loadTaskDetail,
  loadTasksWorkspace,
  loadTaskViewMode,
  mapTaskDetail,
  mapTasksWorkspace,
  saveTaskViewMode,
  taskDetailKey,
  tasksWorkspaceKey,
  toggleStatusFilter,
  toggleTaskSort,
  UNASSIGNED_VALUE,
  type EnrichedTask,
  type OptionalTaskFilterKey,
  type TaskFilterState,
  type TaskRow,
  type TaskSort,
  type TaskUiStatus,
  type TaskViewMode,
} from "../lib/tasks";

const PAGE_SIZE = 100;

export function Tasks() {
  const source = useLinkedMachine(useTasksSource);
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

  const [formDialog, setFormDialog] = useState<TaskFormDialogState>(null);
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
  const runningAgents = tasksQuery.data?.runningAgents ?? {};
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

  const index = useMemo(
    () => buildTaskIndex(rawTasks, chatCounts, runningAgents),
    [rawTasks, chatCounts, runningAgents],
  );

  // Drop focus if the focused task was deleted or belongs to a different machine.
  const activeFocusId = focusId && index.byId.has(focusId) ? focusId : null;
  const crumbs = useMemo(
    () => focusBreadcrumbs(activeFocusId, index.byId),
    [activeFocusId, index.byId],
  );

  const searching = filters.search.trim().length > 0;
  const bodiesQuery = useTaskBodies(source, rawTasks, filters.search);
  const searchPending = searching && bodiesQuery.isFetching;

  const filtered = useMemo(
    () => filterTasks(index, activeFocusId, filters, undefined, sort, projects, bodiesQuery.data),
    [index, activeFocusId, filters, sort, projects, bodiesQuery.data],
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

  function selectFocusCrumb(crumb: TaskRow) {
    setFocusId(crumb.id);
    const kids = index.childrenByParent.get(crumb.id) ?? [];
    setSelectedId((kids[0] ?? crumb).id);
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

  function openNewTaskDialog() {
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

  const listHeading = activeFocusId
    ? `Subtasks of ${activeFocusId}`
    : filtered.searchingAllLevels
      ? "Matching tasks"
      : "Task";

  const visibleTasks = filtered.tasks.slice(0, visibleLimit);
  const remainingCount = filtered.tasks.length - visibleTasks.length;
  const projectLabelOf = (id?: string | null) => (id ? (projectPathById.get(id) ?? id) : null);

  return (
    <main
      data-region="tasks-page"
      aria-label="Tasks"
      className="bg-background text-foreground flex h-full min-h-0 flex-1 flex-col overflow-hidden text-sm"
    >
      <TasksToolbar
        filters={filters}
        counts={filtered.counts}
        viewMode={viewMode}
        projectOptions={projectOptions}
        assigneeOptions={assigneeOptions}
        tagOptions={tagOptions}
        visibleOptionalFilters={visibleOptionalFilters}
        autoOpenFilter={autoOpenFilter}
        hasFiltersToClear={hasFiltersToClear}
        searchPending={searchPending}
        onProjectChange={(project) => {
          setFilters((current) => ({ ...current, project }));
          setFocusId(null);
        }}
        onToggleStatus={(status) =>
          setFilters((current) => ({
            ...current,
            statuses: toggleStatusFilter(current.statuses, status),
          }))
        }
        onClearStatuses={() => setFilters((current) => ({ ...current, statuses: [] }))}
        onUpdateFilter={updateFilter}
        onAddOptionalFilter={addOptionalFilter}
        onRemoveOptionalFilter={removeOptionalFilter}
        onClearAutoOpenFilter={(key) =>
          setAutoOpenFilter((current) => (current === key ? null : current))
        }
        onResetAllFilters={resetAllFilters}
        onSwitchViewMode={switchViewMode}
        onNewTask={openNewTaskDialog}
      />

      {searching && bodiesQuery.isError && (
        <TasksSearchErrorBar error={bodiesQuery.error} onRetry={() => void bodiesQuery.refetch()} />
      )}

      {tasksQuery.isPending && !tasksQuery.data ? (
        <TasksLoadingState machine={machine} />
      ) : tasksQuery.isError && !tasksQuery.data ? (
        <TasksErrorState
          machine={machine}
          error={tasksQuery.error}
          onRetry={() => void tasksQuery.refetch()}
        />
      ) : (
        <div className="flex min-h-0 flex-1 overflow-hidden">
          {viewMode === "board" ? (
            <TasksBoardPane
              activeFocusId={activeFocusId}
              crumbs={crumbs}
              tasks={filtered.tasks}
              selectedStatuses={filters.statuses}
              archivedCount={filtered.counts.archived}
              selectedId={selected?.row.id ?? null}
              detailOpen={boardDetailOpen}
              mobileDetailOpen={mobileDetailOpen}
              hasSelected={Boolean(selected)}
              busy={actions.busy}
              projectLabelOf={projectLabelOf}
              onSelectCrumb={selectFocusCrumb}
              onExitFocus={exitFocus}
              onSelectTask={(id) => selectTask(id)}
              onFocusTask={(id) => focusTask(id)}
              onMoveStatus={handleMoveTaskStatus}
              onNewTask={openNewTaskDialog}
            />
          ) : (
            <TasksTableView
              machine={machine}
              hasAnyTasks={rawTasks.length > 0}
              searchPending={searchPending}
              filters={filters}
              activeFocusId={activeFocusId}
              crumbs={crumbs}
              listHeading={listHeading}
              sort={sort}
              visibleTasks={visibleTasks}
              remainingCount={remainingCount}
              selectedId={selected?.row.id ?? null}
              mobileHidden={Boolean(mobileDetailOpen && selected)}
              projectLabelOf={projectLabelOf}
              onSelectCrumb={selectFocusCrumb}
              onExitFocus={exitFocus}
              onToggleSort={(column) => setSort((current) => toggleTaskSort(current, column))}
              onSelectTask={(id) => selectTask(id)}
              onFocusTask={(id) => focusTask(id)}
              onShowMore={() => setVisibleLimit((prev) => prev + PAGE_SIZE)}
              onResetFilters={resetAllFilters}
              onShowAllStatuses={() => setFilters((current) => ({ ...current, statuses: [] }))}
              onNewTask={() => setFormDialog({ mode: "create", defaultParent: activeFocusId })}
            />
          )}

          {(viewMode === "list" || (boardDetailOpen && selected)) && (
            <TasksDetailColumn
              viewMode={viewMode}
              mobileDetailOpen={mobileDetailOpen}
              selected={selected}
              subtasks={selectedSubtasks}
              projectLabel={selected ? projectLabelOf(selected.row.project) : null}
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
              onFocus={() => selected && focusTask(selected.row.id)}
              onSelectParent={(parentId) => {
                const parent = index.byId.get(parentId);
                if (!parent) return;
                setFocusId(parent.parent ?? null);
                selectTask(parent.id);
              }}
              onOpenSubtask={(subtaskId) => {
                if (!selected) return;
                setFocusId(selected.row.id);
                selectTask(subtaskId);
              }}
              onAddSubtask={() => {
                if (!selected) return;
                actions.clearError();
                setFormDialog({
                  mode: "create",
                  defaultParent: selected.row.id,
                  defaultProject: selected.row.project ?? null,
                });
              }}
              onEdit={(task) => {
                actions.clearError();
                setFormDialog({ mode: "edit", task });
              }}
              onComplete={async (id, result) => Boolean(await actions.complete(id, result))}
              onReopen={async (id) => Boolean(await actions.reopen(id))}
              onArchive={async (id, cascade) => Boolean(await actions.archive(id, cascade))}
              onGiveUp={() => {
                if (!selected) return;
                actions.clearError();
                setGiveUpTaskId(selected.row.id);
              }}
              onDelete={() => {
                if (!selected) return;
                actions.clearError();
                setDeleteTaskId(selected.row.id);
              }}
            />
          )}
        </div>
      )}

      <TasksDialogs
        source={source}
        formDialog={formDialog}
        givingUpTask={giveUpTaskId ? index.byId.get(giveUpTaskId) : undefined}
        deletingTask={deleteTaskId ? index.byId.get(deleteTaskId) : undefined}
        projectOptions={projectOptions}
        rawTasks={rawTasks}
        busy={actions.busy}
        error={actions.error}
        onClearError={actions.clearError}
        onCloseForm={() => setFormDialog(null)}
        onCreate={async (input) => {
          const beforeIds = new Set(rawTasks.map((t) => t.id));
          const state = await actions.create(input);
          if (!state) return false;
          const created = state.tasks.find((t) => !beforeIds.has(t.id));
          if (created) setSelectedId(created.id);
          return true;
        }}
        onUpdate={async (input) => Boolean(await actions.update(input))}
        onGiveUp={async (taskId, reason) => Boolean(await actions.giveUp(taskId, reason))}
        onCloseGiveUp={() => setGiveUpTaskId(null)}
        onConfirmDelete={async (task) => {
          const ok = await actions.remove(task.id);
          if (!ok) return;
          setDeleteTaskId(null);
          if (selectedId === task.id) setSelectedId(null);
          if (focusId === task.id) setFocusId(task.parent ?? null);
        }}
        onCloseDelete={() => setDeleteTaskId(null)}
      />
    </main>
  );
}

import { useEffect, useMemo, useState } from "react";
import { useQueries, useQuery } from "@tanstack/react-query";
import { useNavigate, useParams } from "react-router-dom";

import { TasksBoardPane } from "../components/tasks/TasksBoardPane";
import { TasksDetailColumn } from "../components/tasks/TasksDetailColumn";
import { TasksDialogs, type TaskFormDialogState } from "../components/tasks/TasksDialogs";
import { TasksGanttPane } from "../components/tasks/TasksGanttPane";
import {
  TasksErrorState,
  TasksLoadingState,
  TasksSearchErrorBar,
  TasksSourceErrorBar,
} from "../components/tasks/TasksStateViews";
import { TasksTableView } from "../components/tasks/TasksTableView";
import { TasksToolbar } from "../components/tasks/TasksToolbar";
import { useTaskActions } from "../components/tasks/useTaskActions";
import { useTaskBodies } from "../components/tasks/useTaskBody";
import { TaskDetailDocument, TasksWorkspaceDocument } from "../graphql/generated/graphql";
import { hasSource, sourceKey, sourceName } from "../lib/app-chat-sources";
import { useLinkedMachineSources } from "../lib/linked-machine";
import { useLiveGraphql, useLiveGraphqlMany } from "../lib/live-ws";
import type { SettingsProject } from "../lib/settings-api";
import { useTasksSources } from "../lib/tasks-source";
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
  isWideStatusViewMode,
  loadTaskDetail,
  loadTasksWorkspace,
  loadTaskViewMode,
  mapTaskDetail,
  mapTasksWorkspace,
  saveTaskViewMode,
  taskDetailKey,
  taskKey,
  tasksWorkspaceKey,
  toggleStatusFilter,
  toggleTaskSort,
  UNASSIGNED_VALUE,
  type EnrichedTask,
  type OptionalTaskFilterKey,
  type ProjectOption,
  type TaskFilterState,
  type TaskRow,
  type TaskSort,
  type TaskUiStatus,
  type TaskViewMode,
} from "../lib/tasks";

const PAGE_SIZE = 100;

export function Tasks() {
  const { sources, sourceList, linkedSource } = useLinkedMachineSources(useTasksSources);
  const { taskId: routeTaskId } = useParams();
  const navigate = useNavigate();

  const multiSource = sourceList.length > 1;
  const machineLabel =
    sourceList.length === 1
      ? sourceList[0]
        ? sourceName(sourceList[0])
        : "this machine"
      : `${sourceList.length} machines`;

  const [viewMode, setViewMode] = useState<TaskViewMode>(loadTaskViewMode);
  const [filters, setFilters] = useState<TaskFilterState>(() =>
    isWideStatusViewMode(loadTaskViewMode())
      ? { ...defaultTaskFilters, statuses: [] }
      : defaultTaskFilters,
  );
  const [visibleOptionalFilters, setVisibleOptionalFilters] = useState<OptionalTaskFilterKey[]>([]);
  const [autoOpenFilter, setAutoOpenFilter] = useState<OptionalTaskFilterKey | null>(null);
  const [sort, setSort] = useState<TaskSort>(defaultTaskSort);
  const [focusKey, setFocusKey] = useState<string | null>(null);
  const [selectedKey, setSelectedKey] = useState<string | null>(() =>
    routeTaskId ? taskKey(linkedSource, routeTaskId) : null,
  );
  const [mobileDetailOpen, setMobileDetailOpen] = useState(Boolean(routeTaskId));
  const [boardDetailOpen, setBoardDetailOpen] = useState(Boolean(routeTaskId));
  const [visibleLimit, setVisibleLimit] = useState(PAGE_SIZE);

  const [formDialog, setFormDialog] = useState<TaskFormDialogState>(null);
  const [giveUpTaskKey, setGiveUpTaskKey] = useState<string | null>(null);
  const [deleteTaskKey, setDeleteTaskKey] = useState<string | null>(null);

  useEffect(() => {
    document.title = "Tasks — ADI";
  }, []);

  useEffect(() => {
    if (routeTaskId) {
      const targetKey = taskKey(linkedSource, routeTaskId);
      setSelectedKey(targetKey);
      setMobileDetailOpen(true);
      setBoardDetailOpen(true);
    }
  }, [routeTaskId, linkedSource]);

  // If the user removes the machine named by `?node=` in the address, drop the stale route.
  useEffect(() => {
    if (linkedSource && !hasSource(sources, linkedSource)) {
      navigate("/tasks", { replace: true });
    }
  }, [linkedSource, sources, navigate]);

  useEffect(() => {
    if (!isWideStatusViewMode(viewMode) || !boardDetailOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !formDialog && !giveUpTaskKey && !deleteTaskKey) {
        setBoardDetailOpen(false);
      }
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [viewMode, boardDetailOpen, formDialog, giveUpTaskKey, deleteTaskKey]);

  const liveWorkspaces = useLiveGraphqlMany(
    TasksWorkspaceDocument,
    sourceList.map((source) => ({
      source,
      queryKey: tasksWorkspaceKey(source),
      transform: mapTasksWorkspace,
    })),
  );

  const workspaceQueries = useQueries({
    queries: sourceList.map((source, position) => ({
      queryKey: tasksWorkspaceKey(source),
      queryFn: loadTasksWorkspace(source),
      refetchInterval: liveWorkspaces[position] ? false : source ? 15000 : 5000,
      retry: false,
    })),
  });

  const actions = useTaskActions();

  const {
    rawTasks,
    rawTasksBySource,
    chatCounts,
    runningAgents,
    projects,
    projectOptionsBySource,
  } = useMemo(() => {
    const mergedTasks: TaskRow[] = [];
    const bySource = new Map<string, TaskRow[]>();
    const counts: Record<string, number> = {};
    const running: Record<string, string[]> = {};
    const mergedProjects: SettingsProject[] = [];
    const seenProjects = new Set<string>();
    const projOptionsMap = new Map<string, ProjectOption[]>();

    workspaceQueries.forEach((query, position) => {
      const source = sourceList[position];
      const sKey = sourceKey(source);
      const data = query.data;
      const sourceTasks: TaskRow[] = (data?.tasks ?? []).map((task) =>
        source ? { ...task, source } : task,
      );
      bySource.set(sKey, sourceTasks);
      mergedTasks.push(...sourceTasks);

      if (data) {
        for (const [id, count] of Object.entries(data.counts)) {
          counts[taskKey(source, id)] = count;
        }
        for (const [id, agents] of Object.entries(data.runningAgents)) {
          running[taskKey(source, id)] = agents;
        }
        for (const project of data.projects) {
          if (!seenProjects.has(project.id)) {
            seenProjects.add(project.id);
            mergedProjects.push(project);
          }
        }
        projOptionsMap.set(sKey, collectProjectOptions(sourceTasks, data.projects));
      } else {
        projOptionsMap.set(sKey, collectProjectOptions([], []));
      }
    });

    return {
      rawTasks: mergedTasks,
      rawTasksBySource: bySource,
      chatCounts: counts,
      runningAgents: running,
      projects: mergedProjects,
      projectOptionsBySource: projOptionsMap,
    };
  }, [workspaceQueries, sourceList]);

  const anyData = workspaceQueries.some((q) => q.data !== undefined);
  const allPending = !anyData && workspaceQueries.every((q) => q.isPending);
  const allErrored = !anyData && workspaceQueries.every((q) => q.isError);
  const sourceFailures = useMemo(
    () =>
      workspaceQueries.flatMap((q, position) => {
        if (!q.isError || q.data !== undefined) return [];
        const source = sourceList[position];
        return [
          {
            machine: source ? sourceName(source) : "this machine",
            message: q.error instanceof Error ? q.error.message : "The request failed.",
          },
        ];
      }),
    [workspaceQueries, sourceList],
  );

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

  // Drop focus if the focused task was deleted or belongs to a machine that was removed.
  const activeFocusKey = focusKey && index.byId.has(focusKey) ? focusKey : null;
  const activeFocusTask = activeFocusKey ? index.byId.get(activeFocusKey) : undefined;
  const crumbs = useMemo(
    () => focusBreadcrumbs(activeFocusKey, index.byId),
    [activeFocusKey, index.byId],
  );

  const searching = filters.search.trim().length > 0;
  const bodiesQuery = useTaskBodies(sourceList, rawTasks, filters.search);
  const searchPending = searching && bodiesQuery.isFetching;

  const filtered = useMemo(
    () => filterTasks(index, activeFocusKey, filters, undefined, sort, projects, bodiesQuery.data),
    [index, activeFocusKey, filters, sort, projects, bodiesQuery.data],
  );

  // Reset pagination slice when the list scope, filters, or sort order change.
  useEffect(() => {
    setVisibleLimit(PAGE_SIZE);
  }, [activeFocusKey, filters, sort]);

  const selected = useMemo(() => {
    if (selectedKey && index.enrichedById.has(selectedKey)) {
      return index.enrichedById.get(selectedKey)!;
    }
    // If a route task ID had no `?node=` param while only a remote machine is selected, match by id.
    if (routeTaskId && !linkedSource) {
      for (const item of index.enrichedById.values()) {
        if (item.row.id === routeTaskId) return item;
      }
    }
    return (
      filtered.tasks[0] ??
      (rawTasks[0]
        ? index.enrichedById.get(taskKey(rawTasks[0].source, rawTasks[0].id))
        : undefined)
    );
  }, [selectedKey, index.enrichedById, routeTaskId, linkedSource, filtered.tasks, rawTasks]);

  const selectedTaskId = selected?.row.id ?? null;
  const selectedSource = selected?.row.source;
  const detailVars = useMemo(
    () => (selectedTaskId ? { id: selectedTaskId } : undefined),
    [selectedTaskId],
  );
  const liveDetail = useLiveGraphql({
    enabled: Boolean(selectedTaskId),
    source: selectedSource,
    document: TaskDetailDocument,
    variables: detailVars,
    queryKey: taskDetailKey(selectedSource, selectedTaskId),
    transform: mapTaskDetail,
  });

  const detailQuery = useQuery({
    queryKey: taskDetailKey(selectedSource, selectedTaskId),
    queryFn: ({ signal }) => loadTaskDetail(selectedSource, selectedTaskId!)({ signal }),
    enabled: Boolean(selectedTaskId),
    refetchInterval: liveDetail ? false : selectedSource ? 20000 : 10000,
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
    const kids = index.childrenByParent.get(selected.key) ?? [];
    return kids
      .map((child) => index.enrichedById.get(taskKey(child.source, child.id)))
      .filter((item): item is NonNullable<typeof item> => Boolean(item));
  }, [selected, index]);

  function selectTask(key: string, openMobile = true) {
    setSelectedKey(key);
    if (openMobile) setMobileDetailOpen(true);
    setBoardDetailOpen(true);
    if (routeTaskId || linkedSource) navigate("/tasks", { replace: true });
  }

  function switchViewMode(next: TaskViewMode) {
    if (next === viewMode) return;
    setViewMode(next);
    saveTaskViewMode(next);
    if (isWideStatusViewMode(next)) {
      setBoardDetailOpen(false);
      if (isDefaultStatusFilter(filters.statuses)) {
        setFilters((current) => ({ ...current, statuses: [] }));
      }
    }
  }

  function handleMoveTaskStatus(task: EnrichedTask, targetStatus: TaskUiStatus) {
    if (targetStatus === "done") {
      if (task.row.output_schema != null) {
        selectTask(task.key);
        return;
      }
      void actions.complete(task.row.source, task.row.id);
    } else if (targetStatus === "open") {
      void actions.reopen(task.row.source, task.row.id);
    } else if (targetStatus === "archived") {
      void actions.archive(task.row.source, task.row.id, false);
    }
  }

  function focusTask(key: string) {
    const kids = index.childrenByParent.get(key) ?? [];
    if (kids.length === 0) return;
    setFocusKey(key);
    setSelectedKey(taskKey(kids[0].source, kids[0].id));
  }

  function selectFocusCrumb(crumb: TaskRow) {
    const key = taskKey(crumb.source, crumb.id);
    setFocusKey(key);
    const kids = index.childrenByParent.get(key) ?? [];
    setSelectedKey(kids[0] ? taskKey(kids[0].source, kids[0].id) : key);
  }

  function exitFocus() {
    setFocusKey(null);
    if (crumbs[0]) setSelectedKey(taskKey(crumbs[0].source, crumbs[0].id));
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
    setFilters(
      isWideStatusViewMode(viewMode) ? { ...defaultTaskFilters, statuses: [] } : defaultTaskFilters,
    );
    setVisibleOptionalFilters([]);
    setAutoOpenFilter(null);
  }

  function openNewTaskDialog() {
    actions.clearError();
    const defaultSource = activeFocusTask
      ? activeFocusTask.source
      : selected && hasSource(sources, selected.row.source)
        ? selected.row.source
        : sourceList[0];
    setFormDialog({
      mode: "create",
      source: defaultSource,
      defaultParent: activeFocusTask?.id ?? null,
      defaultProject:
        filters.project !== "all" && filters.project !== "__none__"
          ? filters.project
          : (activeFocusTask?.project ?? null),
    });
  }

  const hasFiltersToClear = isWideStatusViewMode(viewMode)
    ? filters.project !== "all" ||
      filters.statuses.length > 0 ||
      filters.assignee !== "all" ||
      filters.updated !== "all" ||
      filters.hasSubtasks !== "all" ||
      filters.hasConversations !== "all" ||
      filters.tag !== "all" ||
      filters.extra !== "all" ||
      filters.search.trim().length > 0 ||
      filters.showOlderClosed ||
      visibleOptionalFilters.length > 0
    : hasActiveExtraFilters(filters) || visibleOptionalFilters.length > 0;

  const listHeading = activeFocusTask
    ? `Subtasks of ${activeFocusTask.id}`
    : filtered.searchingAllLevels
      ? "Matching tasks"
      : "Task";

  const visibleTasks = filtered.tasks.slice(0, visibleLimit);
  const remainingCount = filtered.tasks.length - visibleTasks.length;
  const projectLabelOf = (id?: string | null) => (id ? (projectPathById.get(id) ?? id) : null);

  function retryFailedWorkspaces() {
    for (const q of workspaceQueries) {
      if (q.isError) void q.refetch();
    }
  }

  return (
    <main
      data-region="tasks-page"
      aria-label="Tasks"
      className="bg-background text-foreground flex h-full min-h-0 flex-1 flex-col overflow-hidden text-sm"
    >
      <TasksToolbar
        filters={filters}
        counts={filtered.counts}
        hiddenOlderCounts={filtered.hiddenOlderCounts}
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
          setFocusKey(null);
        }}
        onToggleStatus={(status) =>
          setFilters((current) => ({
            ...current,
            statuses: toggleStatusFilter(current.statuses, status),
          }))
        }
        onClearStatuses={() => setFilters((current) => ({ ...current, statuses: [] }))}
        onToggleShowOlderClosed={() =>
          setFilters((current) => ({
            ...current,
            showOlderClosed: !current.showOlderClosed,
          }))
        }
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

      {anyData && sourceFailures.length > 0 && (
        <TasksSourceErrorBar failures={sourceFailures} onRetry={retryFailedWorkspaces} />
      )}

      {searching && bodiesQuery.isError && bodiesQuery.error && (
        <TasksSearchErrorBar error={bodiesQuery.error} onRetry={() => void bodiesQuery.refetch()} />
      )}

      {allPending ? (
        <TasksLoadingState machine={machineLabel} />
      ) : allErrored ? (
        <TasksErrorState
          machine={machineLabel}
          error={workspaceQueries[0]?.error}
          onRetry={retryFailedWorkspaces}
        />
      ) : (
        <div className="flex min-h-0 flex-1 overflow-hidden">
          {viewMode === "board" ? (
            <TasksBoardPane
              multiSource={multiSource}
              activeFocusId={activeFocusKey}
              crumbs={crumbs}
              tasks={filtered.tasks}
              selectedStatuses={filters.statuses}
              archivedCount={filtered.counts.archived}
              selectedId={selected?.key ?? null}
              detailOpen={boardDetailOpen}
              mobileDetailOpen={mobileDetailOpen}
              hasSelected={Boolean(selected)}
              busy={actions.busy}
              projectLabelOf={projectLabelOf}
              onSelectCrumb={selectFocusCrumb}
              onExitFocus={exitFocus}
              onSelectTask={(key) => selectTask(key)}
              onFocusTask={(key) => focusTask(key)}
              onMoveStatus={handleMoveTaskStatus}
              onNewTask={openNewTaskDialog}
            />
          ) : viewMode === "gantt" ? (
            <TasksGanttPane
              machine={machineLabel}
              multiSource={multiSource}
              hasAnyTasks={rawTasks.length > 0}
              searchPending={searchPending}
              filters={filters}
              hiddenOlderCount={filtered.hiddenOlderCounts.all}
              searchingAllLevels={filtered.searchingAllLevels}
              activeFocusId={activeFocusKey}
              crumbs={crumbs}
              tasks={filtered.tasks}
              index={index}
              selectedId={selected?.key ?? null}
              detailOpen={boardDetailOpen}
              mobileDetailOpen={mobileDetailOpen}
              hasSelected={Boolean(selected)}
              busy={actions.busy}
              blockerError={actions.blockerError}
              actionError={actions.error}
              onClearErrors={actions.clearError}
              onSelectCrumb={selectFocusCrumb}
              onExitFocus={exitFocus}
              onSelectTask={(key) => selectTask(key)}
              onFocusTask={(key) => focusTask(key)}
              onUpdateSchedule={async (targetSource, input) =>
                Boolean(await actions.update(targetSource, input))
              }
              onAddBlocker={async (targetSource, id, blockerId) =>
                Boolean(await actions.addBlocker(targetSource, id, blockerId))
              }
              onRemoveBlocker={async (targetSource, id, blockerId) =>
                Boolean(await actions.removeBlocker(targetSource, id, blockerId))
              }
              onShowOlderClosed={() =>
                setFilters((current) => ({ ...current, showOlderClosed: true }))
              }
              onResetFilters={resetAllFilters}
              onShowAllStatuses={() => setFilters((current) => ({ ...current, statuses: [] }))}
              onNewTask={openNewTaskDialog}
            />
          ) : (
            <TasksTableView
              machine={machineLabel}
              multiSource={multiSource}
              hasAnyTasks={rawTasks.length > 0}
              searchPending={searchPending}
              filters={filters}
              hiddenOlderCount={filtered.hiddenOlderCounts.all}
              activeFocusId={activeFocusKey}
              crumbs={crumbs}
              listHeading={listHeading}
              sort={sort}
              visibleTasks={visibleTasks}
              remainingCount={remainingCount}
              selectedId={selected?.key ?? null}
              mobileHidden={Boolean(mobileDetailOpen && selected)}
              projectLabelOf={projectLabelOf}
              onSelectCrumb={selectFocusCrumb}
              onExitFocus={exitFocus}
              onToggleSort={(column) => setSort((current) => toggleTaskSort(current, column))}
              onSelectTask={(key) => selectTask(key)}
              onFocusTask={(key) => focusTask(key)}
              onShowMore={() => setVisibleLimit((prev) => prev + PAGE_SIZE)}
              onShowOlderClosed={() =>
                setFilters((current) => ({ ...current, showOlderClosed: true }))
              }
              onResetFilters={resetAllFilters}
              onShowAllStatuses={() => setFilters((current) => ({ ...current, statuses: [] }))}
              onNewTask={openNewTaskDialog}
            />
          )}

          {(viewMode === "list" || (boardDetailOpen && selected)) && (
            <TasksDetailColumn
              viewMode={viewMode}
              multiSource={multiSource}
              mobileDetailOpen={mobileDetailOpen}
              selected={selected}
              allTasks={selected ? (rawTasksBySource.get(sourceKey(selectedSource)) ?? []) : []}
              subtasks={selectedSubtasks}
              projectLabel={selected ? projectLabelOf(selected.row.project) : null}
              detail={detailQuery.data}
              detailLoading={detailQuery.isPending}
              source={selectedSource}
              busy={actions.busy}
              actionError={actions.error}
              blockerError={actions.blockerError}
              onClearBlockerError={actions.clearBlockerError}
              onBackToList={() => {
                setMobileDetailOpen(false);
                setBoardDetailOpen(false);
              }}
              onClose={isWideStatusViewMode(viewMode) ? () => setBoardDetailOpen(false) : undefined}
              onFocus={() => selected && focusTask(selected.key)}
              onSelectParent={(parentId) => {
                const parentKey = taskKey(selectedSource, parentId);
                const parent = index.byId.get(parentKey);
                if (!parent) return;
                setFocusKey(parent.parent ? taskKey(parent.source, parent.parent) : null);
                selectTask(parentKey);
              }}
              onSelectRelatedTask={(relatedId) => {
                const relatedKey = taskKey(selectedSource, relatedId);
                const related = index.byId.get(relatedKey);
                if (!related) return;
                setFocusKey(related.parent ? taskKey(related.source, related.parent) : null);
                selectTask(relatedKey);
              }}
              onOpenSubtask={(subtaskId) => {
                if (!selected) return;
                setFocusKey(selected.key);
                selectTask(taskKey(selected.row.source, subtaskId));
              }}
              onAddSubtask={() => {
                if (!selected) return;
                actions.clearError();
                setFormDialog({
                  mode: "create",
                  source: selected.row.source,
                  defaultParent: selected.row.id,
                  defaultProject: selected.row.project ?? null,
                });
              }}
              onAddBlocker={async (id, blockerId) =>
                Boolean(await actions.addBlocker(selectedSource, id, blockerId))
              }
              onRemoveBlocker={async (id, blockerId) =>
                Boolean(await actions.removeBlocker(selectedSource, id, blockerId))
              }
              onUpdateSchedule={async (input) =>
                Boolean(await actions.update(selectedSource, input))
              }
              onEdit={(task) => {
                actions.clearError();
                setFormDialog({ mode: "edit", task });
              }}
              onComplete={async (id, result) =>
                Boolean(await actions.complete(selectedSource, id, result))
              }
              onReopen={async (id) => Boolean(await actions.reopen(selectedSource, id))}
              onArchive={async (id, cascade) =>
                Boolean(await actions.archive(selectedSource, id, cascade))
              }
              onGiveUp={() => {
                if (!selected) return;
                actions.clearError();
                setGiveUpTaskKey(selected.key);
              }}
              onDelete={() => {
                if (!selected) return;
                actions.clearError();
                setDeleteTaskKey(selected.key);
              }}
            />
          )}
        </div>
      )}

      <TasksDialogs
        availableSources={sourceList}
        formDialog={formDialog}
        givingUpTask={giveUpTaskKey ? index.byId.get(giveUpTaskKey) : undefined}
        deletingTask={deleteTaskKey ? index.byId.get(deleteTaskKey) : undefined}
        projectOptionsBySource={projectOptionsBySource}
        rawTasksBySource={rawTasksBySource}
        busy={actions.busy}
        error={actions.error}
        onClearError={actions.clearError}
        onChangeFormSource={(nextSource) =>
          setFormDialog((current) =>
            current?.mode === "create" ? { ...current, source: nextSource } : current,
          )
        }
        onCloseForm={() => setFormDialog(null)}
        onCreate={async (targetSource, input) => {
          const existing = rawTasksBySource.get(sourceKey(targetSource)) ?? [];
          const beforeIds = new Set(existing.map((t) => t.id));
          const state = await actions.create(targetSource, input);
          if (!state) return false;
          const created = state.tasks.find((t) => !beforeIds.has(t.id));
          if (created) setSelectedKey(taskKey(targetSource, created.id));
          return true;
        }}
        onUpdate={async (targetSource, input) => Boolean(await actions.update(targetSource, input))}
        onGiveUp={async (targetSource, taskId, reason) =>
          Boolean(await actions.giveUp(targetSource, taskId, reason))
        }
        onCloseGiveUp={() => setGiveUpTaskKey(null)}
        onConfirmDelete={async (task) => {
          const ok = await actions.remove(task.source, task.id);
          if (!ok) return;
          const removedKey = taskKey(task.source, task.id);
          setDeleteTaskKey(null);
          if (selectedKey === removedKey) setSelectedKey(null);
          if (focusKey === removedKey) {
            setFocusKey(task.parent ? taskKey(task.source, task.parent) : null);
          }
        }}
        onCloseDelete={() => setDeleteTaskKey(null)}
      />
    </main>
  );
}

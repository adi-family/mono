import { useCallback, useMemo, useState } from "react";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { AlertCircle, LoaderCircle } from "lucide-react";

import { Button, useLocalStorageState } from "@design-system/ui";

import { TasksWorkspaceDocument } from "../../../graphql/generated/graphql";
import type { AgentsState, AllAgentRuns, SettingsProject } from "../../../lib/analytics";
import { useLiveGraphql } from "../../../lib/live-ws";
import {
  loadTasksWorkspace,
  mapTasksWorkspace,
  tasksWorkspaceKey,
  type TasksWorkspaceState,
} from "../../../lib/tasks";
import {
  computeWeekTimeline,
  defaultTimelinePeriod,
  formatLocalDateKey,
  startOfIsoWeek,
  TIMELINE_ACTIVITY_KEY,
  TIMELINE_AGENT_KEY,
  TIMELINE_DIVISION_KEY,
  TIMELINE_PRESET_KEY,
  TIMELINE_PROJECT_KEY,
  timelineActivityCodec,
  timelineDivisionCodec,
  timelineFilterStringCodec,
  timelinePresetCodec,
  timelineTasksStore,
  type TimelineActivityFilter,
  type TimelineBucketSelection,
  type TimelineChartDivision,
  type TimelinePeriod,
  type TimelinePeriodPreset,
} from "../../../lib/week-timeline";
import { useTaskBodies } from "../../tasks/useTaskBody";
import { TimelineBreakdownsGrid } from "./TimelineBreakdownsGrid";
import { TimelineDailyChartCard } from "./TimelineDailyChartCard";
import { TimelineDayFeed } from "./TimelineDayFeed";
import { TimelinePeriodBar } from "./TimelinePeriodBar";
import { TimelineSummaryCard } from "./TimelineSummaryCard";
import { TimelineTaskDrawer } from "./TimelineTaskDrawer";

export type WeekTimelineViewProps = {
  source?: string;
  machine: string;
  agentsState?: AgentsState;
  runsState?: AllAgentRuns;
  projects?: SettingsProject[];
  runsLoading: boolean;
  runsError?: unknown;
  agentsError?: unknown;
  nowMs: number;
  onRetryRuns: () => void;
};

export function WeekTimelineView({
  source,
  machine,
  agentsState,
  runsState,
  projects,
  runsLoading,
  runsError,
  agentsError,
  nowMs,
  onRetryRuns,
}: WeekTimelineViewProps) {
  const viewId = source ?? "local";
  const projectStorageKey = source ? `${TIMELINE_PROJECT_KEY}:${source}` : TIMELINE_PROJECT_KEY;
  const agentStorageKey = source ? `${TIMELINE_AGENT_KEY}:${source}` : TIMELINE_AGENT_KEY;

  const [preset, setPreset] = useLocalStorageState<TimelinePeriodPreset>(
    TIMELINE_PRESET_KEY,
    "week",
    timelinePresetCodec,
  );
  const [division, setDivision] = useLocalStorageState<TimelineChartDivision>(
    TIMELINE_DIVISION_KEY,
    "day",
    timelineDivisionCodec,
  );
  const [offset, setOffset] = useState(0);
  const [customFrom, setCustomFrom] = useState(() => formatLocalDateKey(startOfIsoWeek(nowMs)));
  const [customTo, setCustomTo] = useState(() => formatLocalDateKey(nowMs));

  const [projectFilter, setProjectFilter] = useLocalStorageState<string>(
    projectStorageKey,
    "all",
    timelineFilterStringCodec,
  );
  const [agentFilter, setAgentFilter] = useLocalStorageState<string>(
    agentStorageKey,
    "all",
    timelineFilterStringCodec,
  );
  const [activityFilter, setActivityFilter] = useLocalStorageState<TimelineActivityFilter>(
    TIMELINE_ACTIVITY_KEY,
    "all",
    timelineActivityCodec,
  );
  const [search, setSearch] = useState("");
  const [selectedDayKey, setSelectedDayKey] = useState<string | null>(null);
  const [selectedBucket, setSelectedBucket] = useState<TimelineBucketSelection | null>(null);
  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(null);

  const transformWorkspace = useCallback(
    (data: Parameters<typeof mapTasksWorkspace>[0]): TasksWorkspaceState => {
      const mapped = mapTasksWorkspace(data);
      const stableTasks = timelineTasksStore.replace(viewId, mapped.tasks);
      return { ...mapped, tasks: stableTasks };
    },
    [viewId],
  );

  const liveWorkspace = useLiveGraphql({
    source,
    document: TasksWorkspaceDocument,
    queryKey: tasksWorkspaceKey(source),
    transform: transformWorkspace,
  });

  const tasksQuery = useQuery<TasksWorkspaceState>({
    queryKey: tasksWorkspaceKey(source),
    queryFn: async ({ signal }) => {
      const state = await loadTasksWorkspace(source)({ signal });
      const stableTasks = timelineTasksStore.replace(viewId, state.tasks);
      return { ...state, tasks: stableTasks };
    },
    refetchInterval: liveWorkspace ? false : source ? 15_000 : 10_000,
    retry: false,
    placeholderData: keepPreviousData,
    initialData: () => {
      const saved = timelineTasksStore.read(viewId);
      if (!saved) return undefined;
      return { tasks: saved.data, counts: {}, runningAgents: {}, projects: projects ?? [] };
    },
    initialDataUpdatedAt: () => timelineTasksStore.read(viewId)?.savedAt,
  });

  const searching = search.trim().length > 0;
  const bodiesQuery = useTaskBodies(source, tasksQuery.data?.tasks ?? [], search);
  const searchPending = searching && bodiesQuery.isFetching;

  const period = useMemo<TimelinePeriod>(
    () => ({
      preset,
      offset,
      customFrom,
      customTo,
    }),
    [preset, offset, customFrom, customTo],
  );

  const filters = useMemo(
    () => ({
      project: projectFilter,
      agent: agentFilter,
      activity: activityFilter,
      search,
      selectedDayKey,
      selectedBucket,
    }),
    [projectFilter, agentFilter, activityFilter, search, selectedDayKey, selectedBucket],
  );

  const effectiveProjects =
    tasksQuery.data?.projects && tasksQuery.data.projects.length > 0
      ? tasksQuery.data.projects
      : projects;

  const summary = useMemo(
    () =>
      computeWeekTimeline({
        tasks: tasksQuery.data?.tasks,
        taskBodies: bodiesQuery.data,
        taskChatCounts: tasksQuery.data?.counts,
        projects: effectiveProjects,
        agentsState,
        runsState,
        period,
        filters,
        nowMs,
      }),
    [
      tasksQuery.data?.tasks,
      bodiesQuery.data,
      tasksQuery.data?.counts,
      effectiveProjects,
      agentsState,
      runsState,
      period,
      filters,
      nowMs,
    ],
  );

  const selectedDayLabel = useMemo(() => {
    if (!selectedDayKey) return null;
    const match = summary.days.find((d) => d.dayKey === selectedDayKey);
    return match ? match.fullLabel : null;
  }, [summary.days, selectedDayKey]);

  const hasActiveFilters =
    projectFilter !== "all" ||
    agentFilter !== "all" ||
    activityFilter !== "all" ||
    searching ||
    selectedDayKey !== null ||
    selectedBucket !== null;

  const handlePresetChange = useCallback(
    (next: TimelinePeriodPreset) => {
      setPreset(next);
      setOffset(0);
      setSelectedDayKey(null);
      setSelectedBucket(null);
      if (next === "custom") {
        const def = defaultTimelinePeriod(nowMs);
        setCustomFrom(def.customFrom);
        setCustomTo(def.customTo);
      }
    },
    [setPreset, nowMs],
  );

  const handleDivisionChange = useCallback(
    (next: TimelineChartDivision) => {
      setDivision(next);
      setSelectedBucket(null);
    },
    [setDivision],
  );

  const handleStepPeriod = useCallback((delta: -1 | 1) => {
    setOffset((prev) => Math.min(0, prev + delta));
    setSelectedDayKey(null);
    setSelectedBucket(null);
  }, []);

  const handleJumpToCurrent = useCallback(() => {
    setOffset(0);
    setSelectedDayKey(null);
    setSelectedBucket(null);
  }, []);

  const handleSelectDay = useCallback((dayKey: string | null) => {
    setSelectedDayKey(dayKey);
  }, []);

  const handleClearSelectedDay = useCallback(() => {
    setSelectedDayKey(null);
  }, []);

  const handleClearSelectedBucket = useCallback(() => {
    setSelectedBucket(null);
  }, []);

  const handleResetFilters = useCallback(() => {
    setProjectFilter("all");
    setAgentFilter("all");
    setActivityFilter("all");
    setSearch("");
    setSelectedDayKey(null);
    setSelectedBucket(null);
  }, [setProjectFilter, setAgentFilter, setActivityFilter]);

  const handleSelectTask = useCallback((taskId: string) => {
    setSelectedTaskId(taskId);
  }, []);

  const handleCloseDrawer = useCallback(() => {
    setSelectedTaskId(null);
  }, []);

  const initialLoading = (tasksQuery.isPending && !tasksQuery.data) || (runsLoading && !runsState);
  const initialFailed =
    (tasksQuery.isError && !tasksQuery.data) ||
    (Boolean(runsError) && !runsState) ||
    (Boolean(agentsError) && !agentsState && !runsState);
  const partialError =
    tasksQuery.error ?? runsError ?? agentsError ?? (searching ? bodiesQuery.error : null);

  if (initialLoading) {
    return (
      <p role="status" className="text-muted-foreground flex items-center gap-2 py-12 text-sm">
        <LoaderCircle className="size-4 animate-spin" aria-hidden="true" />
        Loading week timeline…
      </p>
    );
  }

  if (initialFailed) {
    const err = partialError;
    return (
      <div role="alert" className="rounded-xl border p-6">
        <p className="font-medium">Couldn’t load week timeline for {machine}.</p>
        <p className="text-muted-foreground mt-1 text-sm">
          {err instanceof Error ? err.message : "The request failed."}
        </p>
        <Button
          variant="outline"
          className="mt-4"
          onClick={() => {
            void tasksQuery.refetch();
            onRetryRuns();
          }}
        >
          Try again
        </Button>
      </div>
    );
  }

  return (
    <div data-region="week-timeline" className="space-y-6">
      {partialError ? (
        <div
          role="alert"
          className="border-destructive/30 bg-destructive/10 text-destructive flex flex-wrap items-center justify-between gap-3 rounded-xl border px-4 py-2.5 text-xs"
        >
          <span className="flex min-w-0 items-center gap-2">
            <AlertCircle className="size-4 shrink-0" aria-hidden="true" />
            <span className="truncate">
              Some timeline data on {machine} couldn’t refresh:{" "}
              {partialError instanceof Error ? partialError.message : "The request failed."}
            </span>
          </span>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="h-7 shrink-0 px-2.5 text-xs"
            onClick={() => {
              void tasksQuery.refetch();
              if (searching) void bodiesQuery.refetch();
              onRetryRuns();
            }}
          >
            Retry
          </Button>
        </div>
      ) : null}

      <TimelinePeriodBar
        period={period}
        bounds={summary.bounds}
        filters={filters}
        projectOptions={summary.projectOptions}
        agentOptions={summary.agentOptions}
        selectedDayLabel={selectedDayLabel}
        selectedBucketLabel={selectedBucket?.label ?? null}
        hasActiveFilters={hasActiveFilters}
        searchPending={searchPending}
        onPresetChange={handlePresetChange}
        onStepPeriod={handleStepPeriod}
        onJumpToCurrent={handleJumpToCurrent}
        onCustomFromChange={setCustomFrom}
        onCustomToChange={setCustomTo}
        onProjectChange={setProjectFilter}
        onAgentChange={setAgentFilter}
        onActivityChange={setActivityFilter}
        onSearchChange={setSearch}
        onClearSelectedDay={handleClearSelectedDay}
        onClearSelectedBucket={handleClearSelectedBucket}
        onResetFilters={handleResetFilters}
      />

      <TimelineSummaryCard summary={summary} />

      <TimelineDailyChartCard
        days={summary.days}
        periodLabel={summary.bounds.label}
        division={division}
        nowMs={nowMs}
        selectedDayKey={selectedDayKey}
        selectedBucket={selectedBucket}
        onDivisionChange={handleDivisionChange}
        onSelectDay={handleSelectDay}
        onSelectBucket={setSelectedBucket}
      />

      <TimelineBreakdownsGrid
        byProject={summary.byProject}
        byAgent={summary.byAgent}
        activeProject={projectFilter}
        activeAgent={agentFilter}
        onSelectProject={setProjectFilter}
        onSelectAgent={setAgentFilter}
      />

      <TimelineDayFeed
        days={summary.visibleDays}
        source={source}
        selectedTaskId={selectedTaskId}
        hasActiveFilters={hasActiveFilters}
        searchPending={searchPending}
        onSelectTask={handleSelectTask}
        onResetFilters={handleResetFilters}
      />

      <TimelineTaskDrawer
        taskId={selectedTaskId}
        source={source}
        enrichedById={summary.enrichedById}
        childrenByParent={summary.childrenByParent}
        projectPathById={summary.projectPathById}
        onSelectTask={handleSelectTask}
        onClose={handleCloseDrawer}
      />
    </div>
  );
}

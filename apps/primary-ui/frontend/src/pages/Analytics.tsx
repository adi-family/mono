import { useCallback, useEffect, useMemo, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { LoaderCircle } from "lucide-react";
import { useSearchParams } from "react-router-dom";

import {
  Button,
  jsonStorageCodec,
  useLocalStorageState,
  type LocalStorageCodec,
} from "@design-system/ui";

import { ActivityChartCard } from "../components/analytics/ActivityChartCard";
import { AgentsBreakdownCard } from "../components/analytics/AgentsBreakdownCard";
import { AnalyticsHeader } from "../components/analytics/AnalyticsHeader";
import { AnalyticsOverviewCard } from "../components/analytics/AnalyticsOverviewCard";
import { IdleAgentsCard } from "../components/analytics/IdleAgentsCard";
import { RunOutcomesCard } from "../components/analytics/RunOutcomesCard";
import { RunningNowCard } from "../components/analytics/RunningNowCard";
import { TokenUsageCard } from "../components/analytics/TokenUsageCard";
import { WeekTimelineView } from "../components/analytics/timeline/WeekTimelineView";
import {
  agentsKey,
  analyticsLlmSummaryKey,
  analyticsRunsKey,
  computeAnalytics,
  formatDatetimeLocalInput,
  loadAgents,
  loadAnalyticsLlmSummary,
  loadAnalyticsRuns,
  loadSettingsProjects,
  parseDatetimeLocalInput,
  rangeLabel,
  settingsProjectsKey,
  type ActivityBucketDivision,
  type AnalyticsTimeRange,
  type AnalyticsWindow,
} from "../lib/analytics";
import { useAnalyticsSource } from "../lib/analytics-source";
import { sourceName } from "../lib/app-chat-sources";
import { tasksWorkspaceKey } from "../lib/tasks";
import {
  ANALYTICS_TAB_KEY,
  analyticsTabCodec,
  normalizeAnalyticsTab,
  type AnalyticsTab,
} from "../lib/week-timeline";

const ACTIVITY_DIVISION_KEY = "adi.analytics.activity-division.v1";

const activityDivisionCodec: LocalStorageCodec<ActivityBucketDivision> = {
  parse: (stored) => {
    const parsed = jsonStorageCodec.parse(stored);
    return parsed === "hour" || parsed === "day" ? parsed : "auto";
  },
  serialize: (value) => JSON.stringify(value),
};

export function Analytics() {
  const [source] = useAnalyticsSource();
  const machine = source ? sourceName(source) : "this machine";
  const queryClient = useQueryClient();
  const [searchParams, setSearchParams] = useSearchParams();
  const [storedTab, setStoredTab] = useLocalStorageState<AnalyticsTab>(
    ANALYTICS_TAB_KEY,
    "overview",
    analyticsTabCodec,
  );
  const urlTabParam = searchParams.get("tab");
  const activeTab: AnalyticsTab =
    urlTabParam === "timeline" || urlTabParam === "overview"
      ? normalizeAnalyticsTab(urlTabParam)
      : storedTab;

  const handleTabChange = useCallback(
    (next: AnalyticsTab) => {
      setStoredTab(next);
      setSearchParams(
        (prev) => {
          const updated = new URLSearchParams(prev);
          if (next === "overview") updated.delete("tab");
          else updated.set("tab", next);
          return updated;
        },
        { replace: true },
      );
    },
    [setStoredTab, setSearchParams],
  );

  const [nowMs, setNowMs] = useState(() => Date.now());
  const [windowChoice, setWindowChoice] = useState<AnalyticsWindow>("7d");
  const [activityDivision, setActivityDivision] = useLocalStorageState<ActivityBucketDivision>(
    ACTIVITY_DIVISION_KEY,
    "auto",
    activityDivisionCodec,
  );
  const [customFrom, setCustomFrom] = useState(() =>
    formatDatetimeLocalInput(Date.now() - 7 * 86_400_000),
  );
  const [customTo, setCustomTo] = useState(() => formatDatetimeLocalInput(Date.now()));

  useEffect(() => {
    document.title =
      activeTab === "timeline" ? "Week Timeline — Analytics — ADI" : "Analytics — ADI";
  }, [activeTab]);

  useEffect(() => {
    const id = window.setInterval(() => setNowMs(Date.now()), 15_000);
    return () => window.clearInterval(id);
  }, []);

  const timeRange = useMemo<AnalyticsTimeRange>(() => {
    if (windowChoice !== "custom") return { window: windowChoice };
    return {
      window: "custom",
      since: parseDatetimeLocalInput(customFrom),
      until: parseDatetimeLocalInput(customTo),
    };
  }, [windowChoice, customFrom, customTo]);

  const periodLabel = useMemo(() => rangeLabel(timeRange), [timeRange]);

  const agentsQuery = useQuery({
    queryKey: agentsKey(source),
    queryFn: loadAgents(source),
    refetchInterval: 15_000,
  });

  const runsQuery = useQuery({
    queryKey: analyticsRunsKey(source),
    queryFn: loadAnalyticsRuns(source),
    refetchInterval: 15_000,
  });

  const projectsQuery = useQuery({
    queryKey: settingsProjectsKey(source),
    queryFn: loadSettingsProjects(source),
  });

  const llmSummaryQuery = useQuery({
    queryKey: analyticsLlmSummaryKey(source, timeRange),
    queryFn: loadAnalyticsLlmSummary(source, timeRange),
    enabled: activeTab === "overview",
  });

  const summary = useMemo(
    () =>
      computeAnalytics(
        agentsQuery.data,
        runsQuery.data,
        projectsQuery.data,
        timeRange,
        nowMs,
        activityDivision,
      ),
    [agentsQuery.data, runsQuery.data, projectsQuery.data, timeRange, nowMs, activityDivision],
  );

  const loading =
    (agentsQuery.isPending && !agentsQuery.data) || (runsQuery.isPending && !runsQuery.data);
  const failed =
    (agentsQuery.isError && !agentsQuery.data) || (runsQuery.isError && !runsQuery.data);
  const refreshing =
    agentsQuery.isFetching ||
    runsQuery.isFetching ||
    (activeTab === "overview" && llmSummaryQuery.isFetching);

  const handleRefresh = () => {
    setNowMs(Date.now());
    void agentsQuery.refetch();
    void runsQuery.refetch();
    if (activeTab === "overview") {
      void llmSummaryQuery.refetch();
    } else {
      void queryClient.invalidateQueries({ queryKey: tasksWorkspaceKey(source) });
    }
  };

  return (
    <main aria-label="Analytics" className="mx-auto w-full max-w-6xl px-4 py-6 sm:px-6 lg:py-8">
      <AnalyticsHeader
        machine={machine}
        activeTab={activeTab}
        onTabChange={handleTabChange}
        windowChoice={windowChoice}
        onWindowChange={setWindowChoice}
        customFrom={customFrom}
        onCustomFromChange={setCustomFrom}
        customTo={customTo}
        onCustomToChange={setCustomTo}
        refreshing={refreshing}
        onRefresh={handleRefresh}
      />

      {activeTab === "timeline" ? (
        <WeekTimelineView
          key={source ?? "local"}
          source={source}
          machine={machine}
          agentsState={agentsQuery.data}
          runsState={runsQuery.data}
          projects={projectsQuery.data}
          runsLoading={runsQuery.isPending}
          runsError={runsQuery.error}
          agentsError={agentsQuery.error}
          nowMs={nowMs}
          onRetryRuns={() => {
            void agentsQuery.refetch();
            void runsQuery.refetch();
          }}
        />
      ) : loading ? (
        <p role="status" className="text-muted-foreground flex items-center gap-2 py-12 text-sm">
          <LoaderCircle className="size-4 animate-spin" aria-hidden="true" />
          Loading analytics…
        </p>
      ) : failed ? (
        <div role="alert" className="rounded-xl border p-6">
          <p className="font-medium">Couldn’t load analytics for {machine}.</p>
          <p className="text-muted-foreground mt-1 text-sm">
            {agentsQuery.error instanceof Error
              ? agentsQuery.error.message
              : runsQuery.error instanceof Error
                ? runsQuery.error.message
                : "The request failed."}
          </p>
          <Button
            variant="outline"
            className="mt-4"
            onClick={() => {
              void agentsQuery.refetch();
              void runsQuery.refetch();
            }}
          >
            Try again
          </Button>
        </div>
      ) : (
        <div className="space-y-6">
          <RunningNowCard busyNow={summary.busyNow} nowMs={nowMs} />

          <AnalyticsOverviewCard
            summary={summary}
            llmSummary={llmSummaryQuery.data}
            periodLabel={periodLabel}
          />

          <TokenUsageCard
            summary={llmSummaryQuery.data}
            loading={llmSummaryQuery.isPending}
            error={llmSummaryQuery.error}
            periodLabel={periodLabel}
          />

          <ActivityChartCard
            buckets={summary.activityBuckets}
            periodLabel={periodLabel}
            division={activityDivision}
            truncated={summary.activityBucketsTruncated}
            onDivisionChange={setActivityDivision}
          />

          <AgentsBreakdownCard agents={summary.agents} nowMs={nowMs} />

          <div className="grid gap-6 lg:grid-cols-2">
            <IdleAgentsCard
              idleAgents={summary.idleAgents}
              windowChoice={windowChoice}
              periodLabel={periodLabel}
            />
            <RunOutcomesCard outcomes={summary.outcomes} periodLabel={periodLabel} />
          </div>
        </div>
      )}
    </main>
  );
}

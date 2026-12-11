import { useEffect, useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import {
  Activity,
  ArrowDown,
  ArrowUp,
  BarChart3,
  CalendarRange,
  Coins,
  LoaderCircle,
  RefreshCw,
  Search,
} from "lucide-react";
import { Link } from "react-router-dom";

import { Badge, Button, Card, Input, cn } from "@design-system/ui";

import { agentHref, formatRelativeAge } from "../lib/agents";
import {
  agentsKey,
  analyticsLlmSummaryKey,
  analyticsRunsKey,
  cacheHitPercent,
  computeAnalytics,
  formatDatetimeLocalInput,
  formatDurationSecs,
  formatMoney,
  formatTokenCount,
  loadAgents,
  loadAnalyticsLlmSummary,
  loadAnalyticsRuns,
  loadSettingsProjects,
  parseDatetimeLocalInput,
  promptTokens,
  rangeLabel,
  settingsProjectsKey,
  sortAnalyticsAgents,
  totalTokens,
  type AgentAnalyticsRow,
  type AnalyticsSortKey,
  type AnalyticsTimeRange,
  type AnalyticsWindow,
  type LlmGroupDto,
  type LlmSummary,
} from "../lib/analytics";
import { useAnalyticsSource } from "../lib/analytics-source";
import { sourceName } from "../lib/app-chat-sources";

type ChartMode = "runs" | "spend";
type TokenGroupTab = "models" | "providers" | "clients";

const TIME_WINDOWS: readonly { value: AnalyticsWindow; label: string }[] = [
  { value: "1h", label: "1h" },
  { value: "24h", label: "24h" },
  { value: "7d", label: "7d" },
  { value: "30d", label: "30d" },
  { value: "all", label: "All" },
  { value: "custom", label: "Custom" },
];

const stateMeta: Record<
  AgentAnalyticsRow["state"],
  { label: string; variant: "success" | "warning" | "muted" | "outline" }
> = {
  running: { label: "Running", variant: "success" },
  waiting: { label: "Waiting on you", variant: "warning" },
  live_session: { label: "Live session", variant: "success" },
  removed: { label: "Removed", variant: "outline" },
  never_run: { label: "No runs in range", variant: "muted" },
  no_history: { label: "Interactive", variant: "muted" },
  idle: { label: "Idle", variant: "muted" },
};

function TokenUsageCard({
  summary,
  loading,
  error,
  periodLabel,
}: {
  summary?: LlmSummary;
  loading: boolean;
  error: unknown;
  periodLabel: string;
}) {
  const [tab, setTab] = useState<TokenGroupTab>("models");

  const rows: LlmGroupDto[] = useMemo(() => {
    if (!summary) return [];
    const list =
      tab === "models" ? summary.models : tab === "providers" ? summary.providers : summary.clients;
    return [...list].sort((a, b) => totalTokens(b.tokens) - totalTokens(a.tokens));
  }, [summary, tab]);

  const maxBucketTokens = useMemo(() => {
    let max = 0;
    for (const bucket of summary?.buckets ?? []) {
      if (bucket.tokens > max) max = bucket.tokens;
    }
    return max;
  }, [summary?.buckets]);

  const totals = summary?.totals.tokens;
  const totalTok = totals ? totalTokens(totals) : 0;
  const promptTok = totals ? promptTokens(totals) : 0;
  const cacheHit = totals ? cacheHitPercent(totals) : null;

  return (
    <Card data-slot="analytics-tokens" className="gap-0 overflow-hidden p-0">
      <div className="flex flex-wrap items-center justify-between gap-3 border-b px-5 py-3.5">
        <div>
          <h2 className="flex items-center gap-2 text-sm font-semibold">
            <Coins className="text-muted-foreground size-4" aria-hidden="true" />
            Token usage
          </h2>
          <p className="text-muted-foreground mt-0.5 text-xs">
            Gateway-recorded LLM tokens ({periodLabel.toLowerCase()}).
            {summary && summary.matched > summary.read && (
              <>
                {" "}
                Showing latest {summary.read.toLocaleString()} of {summary.matched.toLocaleString()}{" "}
                calls.
              </>
            )}
          </p>
        </div>
        {loading && summary && (
          <LoaderCircle
            className="text-muted-foreground size-3.5 animate-spin"
            aria-label="Updating token usage"
          />
        )}
      </div>

      {loading && !summary ? (
        <p
          role="status"
          className="text-muted-foreground flex items-center gap-2 px-5 py-8 text-xs"
        >
          <LoaderCircle className="size-3.5 animate-spin" aria-hidden="true" />
          Loading token usage…
        </p>
      ) : error && !summary ? (
        <p role="alert" className="text-destructive px-5 py-6 text-xs">
          Couldn’t load token usage: {error instanceof Error ? error.message : "request failed."}
        </p>
      ) : summary && totals ? (
        <>
          <div className="grid divide-y sm:grid-cols-4 sm:divide-x sm:divide-y-0">
            <div className="p-4">
              <p className="text-muted-foreground text-xs font-medium">Total tokens</p>
              <p
                className="mt-1 text-xl font-semibold tabular-nums"
                title={totalTok.toLocaleString()}
              >
                {formatTokenCount(totalTok)}
              </p>
              <p className="text-muted-foreground mt-0.5 text-xs tabular-nums">
                {summary.totals.calls.toLocaleString()}{" "}
                {summary.totals.calls === 1 ? "call" : "calls"}
              </p>
            </div>
            <div className="p-4">
              <p className="text-muted-foreground text-xs font-medium">Prompt tokens</p>
              <p
                className="mt-1 text-xl font-semibold tabular-nums"
                title={promptTok.toLocaleString()}
              >
                {formatTokenCount(promptTok)}
              </p>
              <p className="text-muted-foreground mt-0.5 text-xs tabular-nums">
                {formatTokenCount(totals.input)} fresh · {formatTokenCount(totals.cache_write)}{" "}
                write
              </p>
            </div>
            <div className="p-4">
              <p className="text-muted-foreground text-xs font-medium">Output tokens</p>
              <p
                className="mt-1 text-xl font-semibold tabular-nums"
                title={totals.output.toLocaleString()}
              >
                {formatTokenCount(totals.output)}
              </p>
              <p className="text-muted-foreground mt-0.5 text-xs tabular-nums">
                {totalTok > 0 ? `${Math.round((totals.output * 100) / totalTok)}% of total` : "—"}
              </p>
            </div>
            <div className="p-4">
              <p className="text-muted-foreground text-xs font-medium">Cache hit rate</p>
              <p className="mt-1 text-xl font-semibold tabular-nums">
                {cacheHit !== null ? `${cacheHit}%` : "—"}
              </p>
              <p className="text-muted-foreground mt-0.5 text-xs tabular-nums">
                {formatTokenCount(totals.cached)} cached read
              </p>
            </div>
          </div>

          {summary.buckets.length > 0 && maxBucketTokens > 0 && (
            <div className="border-t px-5 py-4">
              <div className="flex h-24 items-end gap-1">
                {summary.buckets.map((bucket) => {
                  const pct =
                    maxBucketTokens > 0
                      ? Math.max(bucket.tokens > 0 ? 6 : 0, (bucket.tokens / maxBucketTokens) * 100)
                      : 0;
                  const when = new Date(bucket.at).toLocaleString();
                  return (
                    <div
                      key={bucket.at}
                      title={`${when}: ${formatTokenCount(bucket.tokens)} tokens · ${bucket.calls} calls`}
                      className="group flex h-full min-w-0 flex-1 items-end"
                    >
                      <div
                        style={{ height: `${pct}%` }}
                        className={cn(
                          "w-full rounded-t-xs transition-all",
                          bucket.tokens > 0
                            ? "bg-primary/75 group-hover:bg-primary"
                            : "bg-muted h-[2px]!",
                        )}
                      />
                    </div>
                  );
                })}
              </div>
              <div className="text-muted-foreground mt-1.5 flex items-center justify-between text-[11px]">
                <span>{new Date(summary.buckets[0].at).toLocaleDateString()}</span>
                <span>Peak: {formatTokenCount(maxBucketTokens)} tokens</span>
                <span>
                  {new Date(summary.buckets[summary.buckets.length - 1].at).toLocaleDateString()}
                </span>
              </div>
            </div>
          )}

          {summary.totals.calls > 0 && (
            <div className="border-t">
              <div className="flex items-center justify-between gap-2 px-5 py-2.5">
                <div
                  role="tablist"
                  aria-label="Token breakdown dimension"
                  className="bg-muted inline-flex items-center rounded-lg p-0.5 text-xs"
                >
                  {(
                    [
                      { value: "models", label: `Models (${summary.models.length})` },
                      { value: "providers", label: `Providers (${summary.providers.length})` },
                      { value: "clients", label: `Clients (${summary.clients.length})` },
                    ] as const
                  ).map((opt) => {
                    const active = tab === opt.value;
                    return (
                      <button
                        key={opt.value}
                        type="button"
                        role="tab"
                        aria-selected={active}
                        onClick={() => setTab(opt.value)}
                        className={cn(
                          "cursor-pointer rounded-md px-2.5 py-1 transition-colors",
                          active
                            ? "bg-background text-foreground font-medium shadow-xs"
                            : "text-muted-foreground hover:text-foreground",
                        )}
                      >
                        {opt.label}
                      </button>
                    );
                  })}
                </div>
              </div>

              <div className="overflow-x-auto">
                <table className="w-full border-collapse text-xs">
                  <thead className="border-y bg-muted/30 text-muted-foreground">
                    <tr>
                      <th scope="col" className="px-5 py-2 text-left font-medium">
                        {tab === "models" ? "Model" : tab === "providers" ? "Provider" : "Client"}
                      </th>
                      <th scope="col" className="px-4 py-2 text-right font-medium">
                        Calls
                      </th>
                      <th scope="col" className="px-4 py-2 text-right font-medium">
                        Input
                      </th>
                      <th scope="col" className="px-4 py-2 text-right font-medium">
                        Cache read
                      </th>
                      <th scope="col" className="px-4 py-2 text-right font-medium">
                        Cache write
                      </th>
                      <th scope="col" className="px-4 py-2 text-right font-medium">
                        Output
                      </th>
                      <th scope="col" className="px-4 py-2 text-right font-medium">
                        Cache hit
                      </th>
                      <th scope="col" className="px-5 py-2 text-right font-medium">
                        Total
                      </th>
                    </tr>
                  </thead>
                  <tbody className="divide-y">
                    {rows.map((row) => {
                      const rowTotal = totalTokens(row.tokens);
                      const hit = cacheHitPercent(row.tokens);
                      return (
                        <tr key={row.name} className="hover:bg-muted/30 transition-colors">
                          <td className="px-5 py-2 font-mono font-medium">{row.name}</td>
                          <td className="px-4 py-2 text-right font-mono tabular-nums">
                            {row.calls.toLocaleString()}
                          </td>
                          <td
                            className="px-4 py-2 text-right font-mono tabular-nums"
                            title={row.tokens.input.toLocaleString()}
                          >
                            {formatTokenCount(row.tokens.input)}
                          </td>
                          <td
                            className="px-4 py-2 text-right font-mono tabular-nums"
                            title={row.tokens.cached.toLocaleString()}
                          >
                            {formatTokenCount(row.tokens.cached)}
                          </td>
                          <td
                            className="px-4 py-2 text-right font-mono tabular-nums"
                            title={row.tokens.cache_write.toLocaleString()}
                          >
                            {formatTokenCount(row.tokens.cache_write)}
                          </td>
                          <td
                            className="px-4 py-2 text-right font-mono tabular-nums"
                            title={row.tokens.output.toLocaleString()}
                          >
                            {formatTokenCount(row.tokens.output)}
                          </td>
                          <td className="text-muted-foreground px-4 py-2 text-right font-mono tabular-nums">
                            {hit !== null ? `${hit}%` : "—"}
                          </td>
                          <td
                            className="px-5 py-2 text-right font-mono font-medium tabular-nums"
                            title={rowTotal.toLocaleString()}
                          >
                            {formatTokenCount(rowTotal)}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </>
      ) : null}
    </Card>
  );
}

function SortHeader({
  label,
  sortKey,
  current,
  desc,
  align = "left",
  onSort,
}: {
  label: string;
  sortKey: AnalyticsSortKey;
  current: AnalyticsSortKey;
  desc: boolean;
  align?: "left" | "right";
  onSort: (key: AnalyticsSortKey) => void;
}) {
  const active = current === sortKey;
  return (
    <th
      scope="col"
      className={cn(
        "px-4 py-2.5 text-xs font-medium text-muted-foreground select-none",
        align === "right" ? "text-right" : "text-left",
      )}
    >
      <button
        type="button"
        onClick={() => onSort(sortKey)}
        className={cn(
          "inline-flex cursor-pointer items-center gap-1 transition-colors hover:text-foreground",
          active && "text-foreground",
          align === "right" && "flex-row-reverse",
        )}
      >
        <span>{label}</span>
        {active &&
          (desc ? (
            <ArrowDown className="size-3" aria-hidden="true" />
          ) : (
            <ArrowUp className="size-3" aria-hidden="true" />
          ))}
      </button>
    </th>
  );
}

export function Analytics() {
  const [source] = useAnalyticsSource();
  const machine = source ? sourceName(source) : "this machine";
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [windowChoice, setWindowChoice] = useState<AnalyticsWindow>("7d");
  const [customFrom, setCustomFrom] = useState(() =>
    formatDatetimeLocalInput(Date.now() - 7 * 86_400_000),
  );
  const [customTo, setCustomTo] = useState(() => formatDatetimeLocalInput(Date.now()));
  const [chartMode, setChartMode] = useState<ChartMode>("runs");
  const [sortKey, setSortKey] = useState<AnalyticsSortKey>("runs");
  const [sortDesc, setSortDesc] = useState(true);
  const [search, setSearch] = useState("");

  useEffect(() => {
    document.title = "Analytics — ADI";
  }, []);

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
  });

  const summary = useMemo(
    () => computeAnalytics(agentsQuery.data, runsQuery.data, projectsQuery.data, timeRange, nowMs),
    [agentsQuery.data, runsQuery.data, projectsQuery.data, timeRange, nowMs],
  );

  const filteredAgents = useMemo(() => {
    const needle = search.trim().toLowerCase();
    const list = needle
      ? summary.agents.filter(
          (row) =>
            row.name.toLowerCase().includes(needle) ||
            row.project.toLowerCase().includes(needle) ||
            row.backend.toLowerCase().includes(needle) ||
            stateMeta[row.state].label.toLowerCase().includes(needle),
        )
      : summary.agents;
    return sortAnalyticsAgents(list, sortKey, sortDesc);
  }, [summary.agents, search, sortKey, sortDesc]);

  const handleSort = (key: AnalyticsSortKey) => {
    if (key === sortKey) {
      setSortDesc((d) => !d);
    } else {
      setSortKey(key);
      setSortDesc(key !== "name");
    }
  };

  const loading =
    (agentsQuery.isPending && !agentsQuery.data) || (runsQuery.isPending && !runsQuery.data);
  const failed =
    (agentsQuery.isError && !agentsQuery.data) || (runsQuery.isError && !runsQuery.data);
  const refreshing = agentsQuery.isFetching || runsQuery.isFetching || llmSummaryQuery.isFetching;

  const maxBucketValue = useMemo(() => {
    let max = 0;
    for (const bucket of summary.activityBuckets) {
      const value = chartMode === "runs" ? bucket.runs : bucket.costMicroUsd;
      if (value > max) max = value;
    }
    return max;
  }, [summary.activityBuckets, chartMode]);

  const totalOutcomes = useMemo(
    () => summary.outcomes.reduce((acc, item) => acc + item.count, 0),
    [summary.outcomes],
  );

  return (
    <main aria-label="Analytics" className="mx-auto w-full max-w-6xl px-4 py-6 sm:px-6 lg:py-8">
      {/* Header + Global time range filter */}
      <div className="mb-6 space-y-3">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div>
            <h1 className="text-2xl font-semibold tracking-tight">Analytics</h1>
            <p className="text-muted-foreground mt-1 text-sm">
              Activity, spend, tokens, and agent utilization on{" "}
              <span className="text-foreground font-medium">{machine}</span>.
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <div
              role="radiogroup"
              aria-label="Time range"
              data-slot="analytics-time-range"
              className="bg-muted inline-flex items-center rounded-lg p-0.5 text-xs"
            >
              {TIME_WINDOWS.map((opt) => {
                const active = windowChoice === opt.value;
                return (
                  <button
                    key={opt.value}
                    type="button"
                    role="radio"
                    aria-checked={active}
                    onClick={() => setWindowChoice(opt.value)}
                    className={cn(
                      "cursor-pointer rounded-md px-2.5 py-1 transition-colors",
                      active
                        ? "bg-background text-foreground font-medium shadow-xs"
                        : "text-muted-foreground hover:text-foreground",
                    )}
                  >
                    {opt.label}
                  </button>
                );
              })}
            </div>

            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={refreshing}
              disabledReason="Refreshing analytics"
              onClick={() => {
                setNowMs(Date.now());
                void agentsQuery.refetch();
                void runsQuery.refetch();
                void llmSummaryQuery.refetch();
              }}
            >
              <RefreshCw
                className={cn("size-3.5", refreshing && "animate-spin")}
                aria-hidden="true"
              />
              Refresh
            </Button>
          </div>
        </div>

        {windowChoice === "custom" && (
          <div
            data-slot="analytics-custom-range"
            className="flex flex-wrap items-center gap-3 rounded-lg border bg-muted/20 px-3.5 py-2.5 text-xs"
          >
            <CalendarRange className="text-muted-foreground size-4 shrink-0" aria-hidden="true" />
            <label className="flex items-center gap-2">
              <span className="text-muted-foreground font-medium">From</span>
              <Input
                type="datetime-local"
                className="h-7 w-auto font-mono text-xs"
                value={customFrom}
                onChange={(e) => setCustomFrom(e.target.value)}
              />
            </label>
            <label className="flex items-center gap-2">
              <span className="text-muted-foreground font-medium">To</span>
              <Input
                type="datetime-local"
                className="h-7 w-auto font-mono text-xs"
                value={customTo}
                onChange={(e) => setCustomTo(e.target.value)}
              />
            </label>
          </div>
        )}
      </div>

      {loading ? (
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
          {/* Running right now */}
          {summary.busyNow.length > 0 && (
            <Card data-slot="analytics-running-now" className="gap-0 p-0">
              <div className="flex items-center justify-between gap-2 border-b px-5 py-3.5">
                <h2 className="flex items-center gap-2 text-sm font-semibold">
                  <Activity className="size-4 text-emerald-500" aria-hidden="true" />
                  Running right now ({summary.busyNow.length})
                </h2>
              </div>
              <ul className="divide-y">
                {summary.busyNow.map((item) => (
                  <li
                    key={`${item.agent}:${item.runId ?? "session"}`}
                    className="flex flex-wrap items-center justify-between gap-3 px-5 py-3 text-sm"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <Badge variant="success">{item.session ? "Live session" : "Running"}</Badge>
                        <Link
                          to={agentHref(item.agent)}
                          className="font-mono text-xs font-medium underline-offset-4 hover:underline"
                        >
                          {item.agent}
                        </Link>
                        {item.project && <Badge variant="muted">{item.project}</Badge>}
                      </div>
                      <p className="text-muted-foreground mt-1 truncate text-xs">
                        {item.task || "Interactive session"}
                      </p>
                    </div>
                    <div className="flex items-center gap-3 text-xs text-muted-foreground tabular-nums">
                      <span>
                        {item.session || !item.startedAt
                          ? "Live now"
                          : `for ${formatDurationSecs((nowMs - item.startedAt) / 1000)}`}
                      </span>
                      {item.runId && (
                        <Button asChild variant="outline" size="sm">
                          <Link
                            to={`/interface?${new URLSearchParams({ agent: item.agent, run: item.runId })}`}
                          >
                            Open
                          </Link>
                        </Button>
                      )}
                    </div>
                  </li>
                ))}
              </ul>
            </Card>
          )}

          {/* Overview */}
          <Card data-slot="analytics-overview" className="gap-0 p-0">
            <div className="grid divide-y sm:grid-cols-3 sm:divide-x sm:divide-y-0">
              <div className="p-5">
                <p className="text-muted-foreground text-xs font-medium">Agents defined</p>
                <p className="mt-1 text-2xl font-semibold tabular-nums">{summary.definedAgents}</p>
                <p className="text-muted-foreground mt-1 text-xs">
                  {summary.busyAgents} working right now · {summary.neverRunAgents} idle in range
                </p>
              </div>
              <div className="p-5">
                <p className="text-muted-foreground text-xs font-medium">Runs ({periodLabel})</p>
                <p className="mt-1 text-2xl font-semibold tabular-nums">
                  {summary.totalRuns.toLocaleString()}
                </p>
                <p className="text-muted-foreground mt-1 text-xs">
                  {summary.failedRuns > 0 ? `${summary.failedRuns} ended in error` : "No errors"}
                </p>
              </div>
              <div className="p-5">
                <p className="text-muted-foreground text-xs font-medium">Spent ({periodLabel})</p>
                <p className="mt-1 text-2xl font-semibold tabular-nums">
                  {formatMoney(summary.totalCostMicroUsd)}
                </p>
                <p className="text-muted-foreground mt-1 text-xs">
                  {llmSummaryQuery.data
                    ? `${formatTokenCount(totalTokens(llmSummaryQuery.data.totals.tokens))} tokens`
                    : "Loading tokens…"}
                </p>
              </div>
            </div>
            <div className="grid grid-cols-2 gap-4 border-t bg-muted/20 px-5 py-3 text-xs sm:grid-cols-4">
              <div>
                <span className="text-muted-foreground">Running now: </span>
                <span
                  className={cn(
                    "font-semibold tabular-nums",
                    summary.runningRuns > 0
                      ? "text-emerald-600 dark:text-emerald-400"
                      : "text-muted-foreground",
                  )}
                >
                  {summary.runningRuns}
                </span>
              </div>
              <div>
                <span className="text-muted-foreground">Waiting on you: </span>
                <span
                  className={cn(
                    "font-semibold tabular-nums",
                    summary.waitingRuns > 0
                      ? "text-amber-600 dark:text-amber-400"
                      : "text-muted-foreground",
                  )}
                >
                  {summary.waitingRuns}
                </span>
              </div>
              <div>
                <span className="text-muted-foreground">No runs in range: </span>
                <span className="text-muted-foreground font-semibold tabular-nums">
                  {summary.neverRunAgents}
                </span>
              </div>
              <div>
                <span className="text-muted-foreground">Ended in error: </span>
                <span
                  className={cn(
                    "font-semibold tabular-nums",
                    summary.failedRuns > 0 ? "text-destructive" : "text-muted-foreground",
                  )}
                >
                  {summary.failedRuns}
                </span>
              </div>
            </div>
          </Card>

          {/* Token usage (gateway LLM journal) */}
          <TokenUsageCard
            summary={llmSummaryQuery.data}
            loading={llmSummaryQuery.isPending}
            error={llmSummaryQuery.error}
            periodLabel={periodLabel}
          />

          {/* Activity chart */}
          <Card data-slot="analytics-activity" className="gap-0 p-5">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <h2 className="flex items-center gap-2 text-sm font-semibold">
                  <BarChart3 className="text-muted-foreground size-4" aria-hidden="true" />
                  Activity ({periodLabel})
                </h2>
                <p className="text-muted-foreground mt-0.5 text-xs">
                  {chartMode === "runs"
                    ? "Runs started per bucket (hover a bar for spend & errors)."
                    : "Spend per bucket, booked to when each run started."}
                </p>
              </div>
              <div
                role="radiogroup"
                aria-label="Chart metric"
                className="bg-muted inline-flex items-center rounded-lg p-0.5 text-xs"
              >
                {(
                  [
                    { value: "runs", label: "Runs" },
                    { value: "spend", label: "Spend" },
                  ] as const
                ).map((opt) => {
                  const active = chartMode === opt.value;
                  return (
                    <button
                      key={opt.value}
                      type="button"
                      role="radio"
                      aria-checked={active}
                      onClick={() => setChartMode(opt.value)}
                      className={cn(
                        "cursor-pointer rounded-md px-2.5 py-1 transition-colors",
                        active
                          ? "bg-background text-foreground font-medium shadow-xs"
                          : "text-muted-foreground hover:text-foreground",
                      )}
                    >
                      {opt.label}
                    </button>
                  );
                })}
              </div>
            </div>

            <div className="mt-5 flex h-36 items-end gap-1 sm:gap-1.5">
              {summary.activityBuckets.map((bucket) => {
                const value = chartMode === "runs" ? bucket.runs : bucket.costMicroUsd;
                const pct =
                  maxBucketValue > 0
                    ? Math.max(value > 0 ? 6 : 0, (value / maxBucketValue) * 100)
                    : 0;
                const tooltip = `${bucket.label}: ${bucket.runs} ${bucket.runs === 1 ? "run" : "runs"} · ${formatMoney(bucket.costMicroUsd)}${bucket.errors > 0 ? ` · ${bucket.errors} error${bucket.errors === 1 ? "" : "s"}` : ""}`;
                return (
                  <div
                    key={bucket.key}
                    title={tooltip}
                    className="group flex h-full min-w-0 flex-1 flex-col items-center justify-end gap-1.5"
                  >
                    <div className="flex w-full flex-1 items-end">
                      <div
                        style={{ height: `${pct}%` }}
                        className={cn(
                          "w-full rounded-t-sm transition-all",
                          value > 0 ? "bg-primary/80 group-hover:bg-primary" : "bg-muted h-[2px]!",
                        )}
                      />
                    </div>
                  </div>
                );
              })}
            </div>
            <div className="text-muted-foreground mt-2 flex items-center justify-between text-[11px]">
              <span>{summary.activityBuckets[0]?.label}</span>
              <span>
                Peak:{" "}
                {chartMode === "runs"
                  ? `${maxBucketValue} ${maxBucketValue === 1 ? "run" : "runs"}`
                  : formatMoney(maxBucketValue)}
              </span>
              <span>{summary.activityBuckets[summary.activityBuckets.length - 1]?.label}</span>
            </div>
          </Card>

          {/* Per-agent breakdown */}
          <Card data-slot="analytics-agents-table" className="gap-0 overflow-hidden p-0">
            <div className="flex flex-wrap items-center justify-between gap-3 border-b px-5 py-3.5">
              <h2 className="text-sm font-semibold">Agents ({filteredAgents.length})</h2>
              <div className="relative w-full max-w-xs">
                <Search
                  className="text-muted-foreground pointer-events-none absolute top-1/2 left-3 size-3.5 -translate-y-1/2"
                  aria-hidden="true"
                />
                <Input
                  type="search"
                  className="h-8 pl-8 text-xs"
                  placeholder="Filter agents…"
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                />
              </div>
            </div>

            {filteredAgents.length === 0 ? (
              <p className="text-muted-foreground py-10 text-center text-sm">
                No agents match your filter.
              </p>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full border-collapse text-sm">
                  <thead className="border-b bg-muted/30">
                    <tr>
                      <SortHeader
                        label="Agent"
                        sortKey="name"
                        current={sortKey}
                        desc={sortDesc}
                        onSort={handleSort}
                      />
                      <th
                        scope="col"
                        className="px-4 py-2.5 text-left text-xs font-medium text-muted-foreground"
                      >
                        Project
                      </th>
                      <th
                        scope="col"
                        className="px-4 py-2.5 text-left text-xs font-medium text-muted-foreground"
                      >
                        State
                      </th>
                      <SortHeader
                        label="Runs"
                        sortKey="runs"
                        current={sortKey}
                        desc={sortDesc}
                        align="right"
                        onSort={handleSort}
                      />
                      <SortHeader
                        label="Running"
                        sortKey="running"
                        current={sortKey}
                        desc={sortDesc}
                        align="right"
                        onSort={handleSort}
                      />
                      <SortHeader
                        label="Waiting"
                        sortKey="waiting"
                        current={sortKey}
                        desc={sortDesc}
                        align="right"
                        onSort={handleSort}
                      />
                      <SortHeader
                        label="Failed"
                        sortKey="failed"
                        current={sortKey}
                        desc={sortDesc}
                        align="right"
                        onSort={handleSort}
                      />
                      <SortHeader
                        label="Cost"
                        sortKey="cost"
                        current={sortKey}
                        desc={sortDesc}
                        align="right"
                        onSort={handleSort}
                      />
                      <SortHeader
                        label="Last run"
                        sortKey="last"
                        current={sortKey}
                        desc={sortDesc}
                        align="right"
                        onSort={handleSort}
                      />
                    </tr>
                  </thead>
                  <tbody className="divide-y">
                    {filteredAgents.map((row) => {
                      const badge = stateMeta[row.state];
                      return (
                        <tr key={row.name} className="hover:bg-muted/30 transition-colors">
                          <td
                            className="px-4 py-2.5 font-mono text-xs font-medium"
                            title={row.backend || undefined}
                          >
                            {row.defined ? (
                              <Link
                                to={agentHref(row.name)}
                                className="underline-offset-4 hover:underline"
                              >
                                {row.name}
                              </Link>
                            ) : (
                              <span className="text-muted-foreground">{row.name}</span>
                            )}
                          </td>
                          <td className="text-muted-foreground px-4 py-2.5 text-xs">
                            {row.project || "Global"}
                          </td>
                          <td className="px-4 py-2.5">
                            <Badge variant={badge.variant}>{badge.label}</Badge>
                          </td>
                          <td
                            className="px-4 py-2.5 text-right font-mono text-xs tabular-nums"
                            title={row.turns ? `${row.turns} turns` : undefined}
                          >
                            {row.runs}
                          </td>
                          <td className="px-4 py-2.5 text-right font-mono text-xs tabular-nums">
                            {row.running > 0 ? (
                              <span className="text-emerald-600 dark:text-emerald-400 font-medium">
                                {row.running}
                              </span>
                            ) : (
                              <span className="text-muted-foreground">0</span>
                            )}
                          </td>
                          <td className="px-4 py-2.5 text-right font-mono text-xs tabular-nums">
                            {row.waiting > 0 ? (
                              <span className="text-amber-600 dark:text-amber-400 font-medium">
                                {row.waiting}
                              </span>
                            ) : (
                              <span className="text-muted-foreground">0</span>
                            )}
                          </td>
                          <td className="px-4 py-2.5 text-right font-mono text-xs tabular-nums">
                            {row.failed > 0 ? (
                              <span className="text-destructive font-medium">{row.failed}</span>
                            ) : (
                              <span className="text-muted-foreground">0</span>
                            )}
                          </td>
                          <td className="px-4 py-2.5 text-right font-mono text-xs tabular-nums">
                            {row.costMicroUsd > 0 ? (
                              formatMoney(row.costMicroUsd)
                            ) : (
                              <span className="text-muted-foreground">—</span>
                            )}
                          </td>
                          <td className="text-muted-foreground px-4 py-2.5 text-right text-xs tabular-nums">
                            {row.lastActivity > 0
                              ? formatRelativeAge(row.lastActivity, nowMs)
                              : "—"}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </Card>

          {/* Bottom row: Idle & Outcomes */}
          <div className="grid gap-6 lg:grid-cols-2">
            <Card data-slot="analytics-never-run" className="gap-0 p-5">
              <h2 className="text-sm font-semibold">
                {windowChoice === "all" ? "Never run" : "No runs in range"} (
                {summary.idleAgents.length})
              </h2>
              <p className="text-muted-foreground mt-0.5 text-xs">
                {windowChoice === "all"
                  ? "Defined agents that have never been launched on this machine."
                  : `Defined agents with zero runs during ${periodLabel.toLowerCase()}.`}
              </p>
              {summary.idleAgents.length === 0 ? (
                <p className="text-muted-foreground mt-4 text-xs">
                  Every defined agent ran during this period.
                </p>
              ) : (
                <div className="mt-4 flex flex-wrap gap-1.5">
                  {summary.idleAgents.map((agent) => (
                    <Link
                      key={agent.name}
                      to={agentHref(agent.name)}
                      className="rounded-md border bg-muted/40 px-2.5 py-1 font-mono text-xs transition-colors hover:border-primary/50 hover:bg-muted"
                    >
                      {agent.name}
                    </Link>
                  ))}
                </div>
              )}
            </Card>

            <Card data-slot="analytics-outcomes" className="gap-0 p-5">
              <h2 className="text-sm font-semibold">Run outcomes</h2>
              <p className="text-muted-foreground mt-0.5 text-xs">
                How finished runs ended ({periodLabel.toLowerCase()}).
              </p>
              {summary.outcomes.length === 0 ? (
                <p className="text-muted-foreground mt-4 text-xs">
                  No finished run outcomes in this range.
                </p>
              ) : (
                <ul className="mt-4 space-y-2.5">
                  {summary.outcomes.map((bucket) => {
                    const pct =
                      totalOutcomes > 0 ? Math.round((bucket.count / totalOutcomes) * 100) : 0;
                    return (
                      <li key={`${bucket.reason}:${bucket.isError}`} className="space-y-1 text-xs">
                        <div className="flex items-center justify-between gap-2">
                          <span className="flex items-center gap-2 font-mono">
                            <span>{bucket.reason}</span>
                            {bucket.isError && <Badge variant="destructive">error</Badge>}
                          </span>
                          <span className="text-muted-foreground tabular-nums">
                            {bucket.count} ({pct}%)
                            {bucket.costMicroUsd > 0
                              ? ` · ${formatMoney(bucket.costMicroUsd)}`
                              : ""}
                          </span>
                        </div>
                        <div className="bg-muted h-1.5 overflow-hidden rounded-full">
                          <div
                            style={{ width: `${pct}%` }}
                            className={cn(
                              "h-full rounded-full",
                              bucket.isError ? "bg-destructive/80" : "bg-primary/80",
                            )}
                          />
                        </div>
                      </li>
                    );
                  })}
                </ul>
              )}
            </Card>
          </div>
        </div>
      )}
    </main>
  );
}

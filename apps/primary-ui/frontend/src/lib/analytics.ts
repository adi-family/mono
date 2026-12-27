import { formatAdiRefsAsText } from "./adi-refs";
import {
  projectLabel,
  settingsRequest,
  type AgentDto,
  type AgentsState,
  type SettingsProject,
} from "./agents";

export {
  agentsKey,
  loadAgents,
  loadSettingsProjects,
  projectLabel,
  settingsProjectsKey,
  type AgentDto,
  type AgentsState,
  type SettingsProject,
} from "./agents";

/*
 * Global Analytics: derived on the client from `/api/agents` (what is defined),
 * `/api/agents/runs/all` (what was done), and `/api/llm/summary` (gateway token usage).
 * A single global time range (`1h | 24h | 7d | 30d | all | custom`) filters every metric on the page.
 */

export type AnalyticsWindow = "1h" | "24h" | "7d" | "30d" | "all" | "custom";
export type ActivityBucketDivision = "auto" | "hour" | "day";

export type AnalyticsTimeRange = {
  window: AnalyticsWindow;
  /** Inclusive lower bound in unix ms when `window === "custom"`. */
  since?: number | null;
  /** Inclusive upper bound in unix ms when `window === "custom"`. */
  until?: number | null;
};

export type AgentRunOutcome = {
  terminal_reason?: string | null;
  is_error?: boolean;
  cost_micro_usd?: number | null;
  duration_ms?: number | null;
  active_ms?: number | null;
  num_turns?: number | null;
  result_head?: string;
  noted_at?: number;
};

export type AgentRunInfo = {
  run_id: string;
  started_at: number;
  last_activity?: number;
  message?: string;
  title?: string | null;
  agent_title?: string | null;
  running: boolean;
  state?: string | null;
  hidden?: boolean;
  starred?: boolean;
  launched_by?: string;
  overrides?: string;
  pending_question?: unknown | null;
  outcome?: AgentRunOutcome | null;
};

export type AgentRunsGroup = {
  name: string;
  interactive?: boolean;
  answerable?: boolean;
  runs: AgentRunInfo[];
};

export type AllAgentRuns = {
  agents: AgentRunsGroup[];
  total?: number;
};

export type LlmTokens = {
  input: number;
  cached: number;
  cache_write: number;
  output: number;
};

export type LlmGroupDto = {
  name: string;
  calls: number;
  failed: number;
  streamed: number;
  request_bytes: number;
  response_bytes: number;
  median_ms?: number | null;
  p95_ms?: number | null;
  slowest_ms?: number | null;
  last_seen: number;
  tokens: LlmTokens;
};

export type LlmBucketDto = {
  at: number;
  span_ms: number;
  calls: number;
  failed: number;
  tokens: number;
};

export type LlmSummary = {
  window: string;
  since?: number | null;
  totals: LlmGroupDto;
  providers: LlmGroupDto[];
  models: LlmGroupDto[];
  clients: LlmGroupDto[];
  buckets: LlmBucketDto[];
  total_rows: number;
  read: number;
  matched: number;
};

export const analyticsRunsKey = (source?: string) => ["analytics-runs-all", source ?? ""] as const;

export const loadAnalyticsRuns =
  (source?: string) =>
  ({ signal }: { signal: AbortSignal }) =>
    settingsRequest<AllAgentRuns>(source, "/agents/runs/all", undefined, signal);

export const analyticsLlmSummaryKey = (source: string | undefined, range: AnalyticsTimeRange) =>
  [
    "analytics-llm-summary",
    source ?? "",
    range.window,
    range.window === "custom" ? (range.since ?? "") : "",
    range.window === "custom" ? (range.until ?? "") : "",
  ] as const;

export const loadAnalyticsLlmSummary =
  (source: string | undefined, range: AnalyticsTimeRange) =>
  ({ signal }: { signal: AbortSignal }) => {
    const body =
      range.window === "custom"
        ? {
            window: "custom",
            ...(range.since != null ? { since: range.since } : {}),
            ...(range.until != null ? { until: range.until } : {}),
          }
        : { window: range.window };
    return settingsRequest<LlmSummary>(source, "/llm/summary", body, signal);
  };

export function promptTokens(tokens: LlmTokens): number {
  return (tokens.input || 0) + (tokens.cached || 0) + (tokens.cache_write || 0);
}

export function totalTokens(tokens: LlmTokens): number {
  return promptTokens(tokens) + (tokens.output || 0);
}

export function cacheHitPercent(tokens: LlmTokens): number | null {
  const prompt = promptTokens(tokens);
  if (prompt <= 0) return null;
  return Math.round(((tokens.cached || 0) * 100) / prompt);
}

export function formatTokenCount(count: number): string {
  const n = Math.max(0, Math.round(count));
  if (n < 1_000) return String(n);
  if (n < 1_000_000) return `${(n / 1_000).toFixed(n < 10_000 ? 1 : 0)}K`;
  if (n < 1_000_000_000) return `${(n / 1_000_000).toFixed(n < 10_000_000 ? 2 : 1)}M`;
  return `${(n / 1_000_000_000).toFixed(2)}B`;
}

export type BusyItem = {
  agent: string;
  runId: string | null;
  backend: string;
  project: string;
  task: string;
  startedAt: number;
  lastActivity: number;
  session: boolean;
};

export type AgentAnalyticsRow = {
  name: string;
  backend: string;
  projectId: string | null;
  project: string;
  defined: boolean;
  interactive: boolean;
  liveSession: boolean;
  runs: number;
  running: number;
  failed: number;
  waiting: number;
  turns: number;
  costMicroUsd: number;
  lastActivity: number;
  state: "running" | "waiting" | "live_session" | "removed" | "never_run" | "no_history" | "idle";
};

export type ActivityBucket = {
  key: string;
  label: string;
  shortLabel: string;
  runs: number;
  costMicroUsd: number;
  errors: number;
};

export type OutcomeBucket = {
  reason: string;
  count: number;
  isError: boolean;
  costMicroUsd: number;
};

export type AnalyticsSummary = {
  definedAgents: number;
  busyAgents: number;
  neverRunAgents: number;
  totalRuns: number;
  runningRuns: number;
  waitingRuns: number;
  failedRuns: number;
  totalCostMicroUsd: number;
  busyNow: BusyItem[];
  agents: AgentAnalyticsRow[];
  idleAgents: AgentAnalyticsRow[];
  activityBuckets: ActivityBucket[];
  activityBucketsTruncated: boolean;
  outcomes: OutcomeBucket[];
};

const MS_PER_HOUR = 3_600_000;
const MS_PER_DAY = 86_400_000;

export function resolveTimeBounds(
  range: AnalyticsTimeRange,
  nowMs = Date.now(),
): { since: number | null; until: number | null } {
  switch (range.window) {
    case "1h":
      return { since: nowMs - MS_PER_HOUR, until: null };
    case "24h":
      return { since: nowMs - MS_PER_DAY, until: null };
    case "7d":
      return { since: nowMs - 7 * MS_PER_DAY, until: null };
    case "30d":
      return { since: nowMs - 30 * MS_PER_DAY, until: null };
    case "all":
      return { since: null, until: null };
    case "custom":
      return { since: range.since ?? null, until: range.until ?? null };
  }
}

export function rangeLabel(range: AnalyticsTimeRange): string {
  switch (range.window) {
    case "1h":
      return "Last hour";
    case "24h":
      return "Last 24 hours";
    case "7d":
      return "Last 7 days";
    case "30d":
      return "Last 30 days";
    case "all":
      return "All time";
    case "custom": {
      const from = range.since ? new Date(range.since).toLocaleDateString() : "start";
      const to = range.until ? new Date(range.until).toLocaleDateString() : "now";
      return `${from} – ${to}`;
    }
  }
}

export function formatDatetimeLocalInput(ms: number): string {
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function parseDatetimeLocalInput(value: string): number | null {
  if (!value.trim()) return null;
  const parsed = new Date(value).getTime();
  return Number.isFinite(parsed) ? parsed : null;
}

export function runDisplayTitle(run: Pick<AgentRunInfo, "title" | "message">): string {
  const title = formatAdiRefsAsText(run.title ?? "")
    .trim()
    .replace(/\s+/g, " ");
  if (title) return title;
  const msg = formatAdiRefsAsText(run.message ?? "")
    .trim()
    .replace(/\s+/g, " ");
  return msg || "";
}

export function formatMoney(microUsd: number): string {
  const usd = microUsd / 1_000_000;
  if (microUsd === 0) return "$0.00";
  if (usd < 0.01) return `$${usd.toFixed(4)}`;
  if (usd < 100) return `$${usd.toFixed(2)}`;
  return `$${usd.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

export function formatDurationSecs(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${s % 60}s`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ${m % 60}m`;
  const d = Math.floor(h / 24);
  return `${d}d ${h % 24}h`;
}

function rowState(row: {
  running: number;
  waiting: number;
  liveSession: boolean;
  defined: boolean;
  interactive: boolean;
  runs: number;
}): AgentAnalyticsRow["state"] {
  if (row.running > 0) return "running";
  if (row.waiting > 0) return "waiting";
  if (row.liveSession) return "live_session";
  if (!row.defined) return "removed";
  if (!row.interactive && row.runs === 0) return "never_run";
  if (row.interactive) return "no_history";
  return "idle";
}

function inTimeBounds(ts: number, since: number | null, until: number | null): boolean {
  if (since !== null && ts < since) return false;
  if (until !== null && ts > until) return false;
  return true;
}

function findBucketIndex(starts: readonly number[], ts: number): number {
  const n = starts.length - 1;
  if (n <= 0 || ts < starts[0] || ts >= starts[n]) return -1;
  let lo = 0;
  let hi = n - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    if (ts < starts[mid]) {
      hi = mid - 1;
    } else if (ts >= starts[mid + 1]) {
      lo = mid + 1;
    } else {
      return mid;
    }
  }
  return -1;
}

function buildActivityBuckets(
  runs: AgentRunInfo[],
  since: number | null,
  until: number | null,
  nowMs: number,
  division: ActivityBucketDivision = "auto",
): { buckets: ActivityBucket[]; truncated: boolean } {
  const end = until ?? nowMs;
  let start = since;
  if (start === null) {
    const oldest = runs.reduce(
      (min, r) => (r.started_at > 0 && r.started_at < min ? r.started_at : min),
      end,
    );
    start = Math.min(oldest, end - 14 * MS_PER_DAY);
  }
  const spanTotal = Math.max(1, end - start);

  // Pick bucket size from explicit division or auto-fit roughly 12–32 readable bars.
  let stepMs = MS_PER_DAY;
  let mode: "minute" | "hour" | "day";
  let daysPerBucket = 1;
  let maxBuckets = 48;
  if (division === "hour") {
    stepMs = MS_PER_HOUR;
    mode = "hour";
    maxBuckets = 24 * 14; // Up to 14 days of hourly bars
  } else if (division === "day") {
    mode = "day";
    daysPerBucket = 1;
    maxBuckets = 90;
  } else if (spanTotal <= 2 * MS_PER_HOUR) {
    stepMs = 5 * 60_000;
    mode = "minute";
  } else if (spanTotal <= 2 * MS_PER_DAY) {
    stepMs = MS_PER_HOUR;
    mode = "hour";
  } else {
    const days = Math.ceil(spanTotal / MS_PER_DAY);
    daysPerBucket = days <= 31 ? 1 : Math.ceil(days / 30);
    mode = "day";
  }

  if (mode === "day") {
    // Align daily buckets to local midnight so days match the user's calendar and stay DST-safe.
    const startDay = new Date(start);
    startDay.setHours(0, 0, 0, 0);
    const endDay = new Date(end);
    endDay.setHours(0, 0, 0, 0);

    const totalCalDays = Math.max(
      1,
      Math.round((endDay.getTime() - startDay.getTime()) / MS_PER_DAY) + 1,
    );
    const rawCount = Math.ceil(totalCalDays / daysPerBucket);
    const truncated = rawCount > maxBuckets;
    const count = Math.max(1, Math.min(maxBuckets, rawCount));

    const anchor = truncated ? endDay : startDay;
    const baseYear = anchor.getFullYear();
    const baseMonth = anchor.getMonth();
    const baseDate = truncated ? anchor.getDate() - (count - 1) * daysPerBucket : anchor.getDate();

    const starts: number[] = [];
    const buckets: ActivityBucket[] = [];
    for (let i = 0; i <= count; i++) {
      starts.push(
        new Date(baseYear, baseMonth, baseDate + i * daysPerBucket, 0, 0, 0, 0).getTime(),
      );
    }
    for (let i = 0; i < count; i++) {
      const at = starts[i];
      const d = new Date(at);
      const dateStr = d.toLocaleDateString(undefined, { month: "short", day: "numeric" });
      buckets.push({
        key: String(at),
        label: dateStr,
        shortLabel: String(d.getDate()),
        runs: 0,
        costMicroUsd: 0,
        errors: 0,
      });
    }

    for (const run of runs) {
      if (run.started_at <= 0) continue;
      const idx = findBucketIndex(starts, run.started_at);
      if (idx >= 0 && idx < buckets.length) {
        buckets[idx].runs += 1;
        buckets[idx].costMicroUsd += run.outcome?.cost_micro_usd ?? 0;
        if (run.outcome?.is_error) buckets[idx].errors += 1;
      }
    }

    return { buckets, truncated };
  }

  let first = Math.floor(start / stepMs) * stepMs;
  const rawCount = Math.floor((end - first) / stepMs) + 1;
  const truncated = rawCount > maxBuckets;
  if (truncated) {
    // Anchor on the latest `maxBuckets` slots so recent activity is always shown.
    first = Math.floor(end / stepMs) * stepMs - (maxBuckets - 1) * stepMs;
  }
  const count = Math.max(1, Math.min(maxBuckets, Math.floor((end - first) / stepMs) + 1));
  const crossesDays = end - first > MS_PER_DAY;
  const buckets: ActivityBucket[] = [];

  for (let i = 0; i < count; i++) {
    const at = first + i * stepMs;
    const d = new Date(at);
    const timeStr = d.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
    const dateStr = d.toLocaleDateString(undefined, { month: "short", day: "numeric" });
    const label = crossesDays ? `${dateStr}, ${timeStr}` : timeStr;
    const shortLabel =
      mode === "hour" ? `${d.getHours()}h` : `${String(d.getMinutes()).padStart(2, "0")}`;
    buckets.push({
      key: String(at),
      label,
      shortLabel,
      runs: 0,
      costMicroUsd: 0,
      errors: 0,
    });
  }

  for (const run of runs) {
    if (run.started_at <= 0) continue;
    const idx = Math.floor((run.started_at - first) / stepMs);
    if (idx >= 0 && idx < buckets.length) {
      buckets[idx].runs += 1;
      buckets[idx].costMicroUsd += run.outcome?.cost_micro_usd ?? 0;
      if (run.outcome?.is_error) buckets[idx].errors += 1;
    }
  }

  return { buckets, truncated };
}

export function computeAnalytics(
  agentsState: AgentsState | undefined,
  runsState: AllAgentRuns | undefined,
  projects: SettingsProject[] | undefined,
  range: AnalyticsTimeRange = { window: "7d" },
  nowMs = Date.now(),
  activityDivision: ActivityBucketDivision = "auto",
): AnalyticsSummary {
  const { since, until } = resolveTimeBounds(range, nowMs);
  const defined = agentsState?.agents ?? [];
  const history = runsState?.agents ?? [];

  const definedByName = new Map<string, AgentDto>();
  for (const agent of defined) definedByName.set(agent.name, agent);

  const historyByName = new Map<string, AgentRunsGroup>();
  for (const group of history) historyByName.set(group.name, group);

  const allNames = new Set<string>([...definedByName.keys(), ...historyByName.keys()]);
  const rows: AgentAnalyticsRow[] = [];
  const busyNow: BusyItem[] = [];
  const filteredRuns: AgentRunInfo[] = [];

  for (const name of allNames) {
    const def = definedByName.get(name);
    const group = historyByName.get(name);
    const allAgentRuns = group?.runs ?? [];
    const interactive = Boolean(group?.interactive || def?.executor === "pty");
    const liveSession = Boolean(def?.running && !allAgentRuns.some((r) => r.running));
    const projectName = def?.project ? projectLabel(def.project, projects) : "";

    let running = 0;
    let failed = 0;
    let waiting = 0;
    let turns = 0;
    let costMicroUsd = 0;
    let lastActivity = 0;
    let runsInRange = 0;

    for (const run of allAgentRuns) {
      if (run.running) {
        running += 1;
        busyNow.push({
          agent: name,
          runId: run.run_id,
          backend: def?.backend ?? "",
          project: projectName,
          task: runDisplayTitle(run),
          startedAt: run.started_at,
          lastActivity: run.last_activity || run.started_at,
          session: false,
        });
      }
      if (run.pending_question) waiting += 1;

      if (!inTimeBounds(run.started_at, since, until)) continue;

      filteredRuns.push(run);
      runsInRange += 1;
      if (run.outcome?.is_error) failed += 1;
      if (run.outcome?.num_turns) turns += run.outcome.num_turns;
      if (run.outcome?.cost_micro_usd) costMicroUsd += run.outcome.cost_micro_usd;
      const moment = run.last_activity || run.started_at;
      if (moment > lastActivity) lastActivity = moment;
    }

    if (liveSession && def) {
      busyNow.push({
        agent: name,
        runId: null,
        backend: def.backend,
        project: projectName,
        task: "",
        startedAt: 0,
        lastActivity: 0,
        session: true,
      });
    }

    // Drop deleted agents that have zero runs in the selected time range.
    if (!def && runsInRange === 0 && running === 0 && waiting === 0) continue;

    const base = {
      name,
      backend: def?.backend ?? "",
      projectId: def?.project ?? null,
      project: projectName,
      defined: Boolean(def),
      interactive,
      liveSession,
      runs: runsInRange,
      running,
      failed,
      waiting,
      turns,
      costMicroUsd,
      lastActivity,
    };
    rows.push({ ...base, state: rowState(base) });
  }

  busyNow.sort((a, b) => (b.lastActivity || b.startedAt) - (a.lastActivity || a.startedAt));

  let runningRuns = 0;
  let waitingRuns = 0;
  for (const row of rows) {
    runningRuns += row.running;
    waitingRuns += row.waiting;
  }

  let failedRuns = 0;
  let totalCostMicroUsd = 0;
  const outcomeMap = new Map<string, OutcomeBucket>();

  for (const run of filteredRuns) {
    if (run.outcome?.is_error) failedRuns += 1;
    const cost = run.outcome?.cost_micro_usd ?? 0;
    totalCostMicroUsd += cost;

    if (!run.running && run.outcome) {
      const reason =
        run.outcome.terminal_reason?.trim() || (run.outcome.is_error ? "error" : "completed");
      const key = `${reason}\u0001${run.outcome.is_error ? "1" : "0"}`;
      const existing = outcomeMap.get(key);
      if (existing) {
        existing.count += 1;
        existing.costMicroUsd += cost;
      } else {
        outcomeMap.set(key, {
          reason,
          count: 1,
          isError: Boolean(run.outcome.is_error),
          costMicroUsd: cost,
        });
      }
    }
  }

  const outcomes = Array.from(outcomeMap.values()).sort(
    (a, b) => b.count - a.count || a.reason.localeCompare(b.reason),
  );

  const idleAgents = rows
    .filter((r) => r.defined && r.state === "never_run")
    .sort((a, b) => a.name.localeCompare(b.name));

  const activity = buildActivityBuckets(filteredRuns, since, until, nowMs, activityDivision);

  return {
    definedAgents: rows.filter((r) => r.defined).length,
    busyAgents: rows.filter((r) => r.running > 0 || r.liveSession).length,
    neverRunAgents: idleAgents.length,
    totalRuns: filteredRuns.length,
    runningRuns,
    waitingRuns,
    failedRuns,
    totalCostMicroUsd,
    busyNow,
    agents: rows,
    idleAgents,
    activityBuckets: activity.buckets,
    activityBucketsTruncated: activity.truncated,
    outcomes,
  };
}

export type AnalyticsSortKey = "name" | "runs" | "running" | "failed" | "waiting" | "cost" | "last";

export function sortAnalyticsAgents(
  rows: AgentAnalyticsRow[],
  key: AnalyticsSortKey,
  desc: boolean,
): AgentAnalyticsRow[] {
  const dir = desc ? -1 : 1;
  return [...rows].sort((a, b) => {
    let cmp = 0;
    switch (key) {
      case "name":
        cmp = a.name.localeCompare(b.name);
        break;
      case "runs":
        cmp = a.runs - b.runs;
        break;
      case "running":
        cmp = a.running - b.running;
        break;
      case "failed":
        cmp = a.failed - b.failed;
        break;
      case "waiting":
        cmp = a.waiting - b.waiting;
        break;
      case "cost":
        cmp = a.costMicroUsd - b.costMicroUsd;
        break;
      case "last":
        cmp = a.lastActivity - b.lastActivity;
        break;
    }
    return cmp !== 0 ? cmp * dir : a.name.localeCompare(b.name);
  });
}

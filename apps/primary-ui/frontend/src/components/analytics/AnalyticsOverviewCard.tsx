import { Card, cn } from "@design-system/ui";

import {
  formatMoney,
  formatTokenCount,
  totalTokens,
  type AnalyticsSummary,
  type LlmSummary,
} from "../../lib/analytics";

export type AnalyticsOverviewCardProps = {
  summary: AnalyticsSummary;
  llmSummary?: LlmSummary;
  periodLabel: string;
};

export function AnalyticsOverviewCard({
  summary,
  llmSummary,
  periodLabel,
}: AnalyticsOverviewCardProps) {
  return (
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
            {llmSummary
              ? `${formatTokenCount(totalTokens(llmSummary.totals.tokens))} tokens`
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
  );
}

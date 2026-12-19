import { memo } from "react";
import { CheckCircle2, Clock, ListPlus, MessageSquare } from "lucide-react";

import { Card, cn } from "@design-system/ui";

import { formatMoney } from "../../../lib/analytics";
import { formatDurationMs, type WeekTimelineSummary } from "../../../lib/week-timeline";

function DeltaPill({
  current,
  previous,
  prevLabel,
  formatDiff,
  positiveIsGood = true,
}: {
  current: number;
  previous: number;
  prevLabel: string;
  formatDiff?: (diff: number) => string;
  positiveIsGood?: boolean;
}) {
  const diff = current - previous;
  if (diff === 0 && previous === 0) {
    return <span className="text-muted-foreground text-[11px]">No data in {prevLabel}</span>;
  }
  if (diff === 0) {
    return <span className="text-muted-foreground text-[11px]">Same as {prevLabel}</span>;
  }
  const sign = diff > 0 ? "+" : "-";
  const text = formatDiff ? `${sign}${formatDiff(Math.abs(diff))}` : `${sign}${Math.abs(diff)}`;
  const good = positiveIsGood ? diff > 0 : diff < 0;
  return (
    <span
      className={cn(
        "text-[11px] font-medium tabular-nums",
        good ? "text-emerald-600 dark:text-emerald-400" : "text-muted-foreground",
      )}
    >
      {text} vs {prevLabel}
    </span>
  );
}

export type TimelineSummaryCardProps = {
  summary: WeekTimelineSummary;
};

export const TimelineSummaryCard = memo(function TimelineSummaryCard({
  summary,
}: TimelineSummaryCardProps) {
  const { comparison } = summary;
  const completionDetail =
    summary.tasksCompleted > 0
      ? `${summary.tasksCompletedRoot} root · ${summary.tasksCompletedSubtasks} subtask${summary.tasksCompletedSubtasks === 1 ? "" : "s"}`
      : "No tasks completed in period";

  return (
    <Card data-slot="timeline-summary" className="gap-0 p-0">
      <div className="grid divide-y sm:grid-cols-2 sm:divide-x lg:grid-cols-4 lg:divide-y-0">
        {/* Tasks completed */}
        <div className="p-5">
          <div className="flex items-center justify-between gap-2">
            <p className="text-muted-foreground flex items-center gap-1.5 text-xs font-medium">
              <CheckCircle2 className="size-3.5 text-emerald-500" aria-hidden="true" />
              Tasks done
            </p>
            <DeltaPill
              current={summary.tasksCompleted}
              previous={comparison.prevTasksCompleted}
              prevLabel={comparison.prevLabel}
            />
          </div>
          <p className="mt-1.5 text-2xl font-semibold tabular-nums">
            {summary.tasksCompleted.toLocaleString()}
          </p>
          <p className="text-muted-foreground mt-1 text-xs">{completionDetail}</p>
        </div>

        {/* Tasks created / active */}
        <div className="p-5">
          <div className="flex items-center justify-between gap-2">
            <p className="text-muted-foreground flex items-center gap-1.5 text-xs font-medium">
              <ListPlus className="size-3.5 text-sky-500" aria-hidden="true" />
              Tasks created
            </p>
            <DeltaPill
              current={summary.tasksCreated}
              previous={comparison.prevTasksCreated}
              prevLabel={comparison.prevLabel}
            />
          </div>
          <p className="mt-1.5 text-2xl font-semibold tabular-nums">
            {summary.tasksCreated.toLocaleString()}
          </p>
          <p className="text-muted-foreground mt-1 text-xs">
            {summary.tasksTouched} touched in period · {summary.tasksOpenTotal} open
            {summary.tasksBlockedTotal > 0 ? ` · ${summary.tasksBlockedTotal} blocked` : ""}
          </p>
        </div>

        {/* Sessions run */}
        <div className="p-5">
          <div className="flex items-center justify-between gap-2">
            <p className="text-muted-foreground flex items-center gap-1.5 text-xs font-medium">
              <MessageSquare className="size-3.5 text-primary" aria-hidden="true" />
              Sessions run
            </p>
            <DeltaPill
              current={summary.sessionsTotal}
              previous={comparison.prevSessionsCount}
              prevLabel={comparison.prevLabel}
            />
          </div>
          <p className="mt-1.5 text-2xl font-semibold tabular-nums">
            {summary.sessionsTotal.toLocaleString()}
          </p>
          <p className="text-muted-foreground mt-1 text-xs">
            {summary.activeAgentsCount} {summary.activeAgentsCount === 1 ? "agent" : "agents"}{" "}
            active · {summary.sessionsLinkedToTasks} linked to tasks
          </p>
        </div>

        {/* Active time & spend */}
        <div className="p-5">
          <div className="flex items-center justify-between gap-2">
            <p className="text-muted-foreground flex items-center gap-1.5 text-xs font-medium">
              <Clock className="size-3.5 text-amber-500" aria-hidden="true" />
              Active time & spend
            </p>
            <DeltaPill
              current={summary.totalCostMicroUsd}
              previous={comparison.prevCostMicroUsd}
              prevLabel={comparison.prevLabel}
              formatDiff={(d) => formatMoney(d)}
              positiveIsGood={false}
            />
          </div>
          <p className="mt-1.5 text-2xl font-semibold tabular-nums">
            {summary.totalDurationMs > 0
              ? formatDurationMs(summary.totalDurationMs)
              : formatMoney(summary.totalCostMicroUsd)}
          </p>
          <p className="text-muted-foreground mt-1 text-xs tabular-nums">
            {formatMoney(summary.totalCostMicroUsd)} · {summary.totalTurns.toLocaleString()} turns
          </p>
        </div>
      </div>

      {/* Secondary detail bar */}
      <div className="grid grid-cols-2 gap-4 border-t bg-muted/20 px-5 py-3 text-xs sm:grid-cols-4">
        <div>
          <span className="text-muted-foreground">Running now: </span>
          <span
            className={cn(
              "font-semibold tabular-nums",
              summary.sessionsRunning > 0
                ? "text-emerald-600 dark:text-emerald-400"
                : "text-muted-foreground",
            )}
          >
            {summary.sessionsRunning}
          </span>
        </div>
        <div>
          <span className="text-muted-foreground">Waiting on you: </span>
          <span
            className={cn(
              "font-semibold tabular-nums",
              summary.sessionsWaiting > 0
                ? "text-amber-600 dark:text-amber-400"
                : "text-muted-foreground",
            )}
          >
            {summary.sessionsWaiting}
          </span>
        </div>
        <div>
          <span className="text-muted-foreground">Session errors: </span>
          <span
            className={cn(
              "font-semibold tabular-nums",
              summary.sessionsErrored > 0 ? "text-destructive" : "text-muted-foreground",
            )}
          >
            {summary.sessionsErrored}
          </span>
        </div>
        <div>
          <span className="text-muted-foreground">Archived / gave up: </span>
          <span className="text-muted-foreground font-semibold tabular-nums">
            {summary.tasksArchived}
            {summary.tasksGaveUp > 0 && (
              <span className="text-amber-600 dark:text-amber-400">
                {" "}
                / {summary.tasksGaveUp} gave up
              </span>
            )}
          </span>
        </div>
      </div>
    </Card>
  );
});

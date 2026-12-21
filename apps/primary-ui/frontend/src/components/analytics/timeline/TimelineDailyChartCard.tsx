import { memo, useMemo, useState } from "react";
import { BarChart3, ChevronLeft, ChevronRight } from "lucide-react";

import { Card, cn } from "@design-system/ui";

import { formatMoney } from "../../../lib/analytics";
import {
  buildTimelineChartBuckets,
  type TimelineBucketSelection,
  type TimelineChartBucket,
  type TimelineChartDivision,
  type TimelineDayBucket,
} from "../../../lib/week-timeline";

type ChartMetric = "both" | "tasks" | "sessions";

const DIVISION_OPTIONS: readonly { value: TimelineChartDivision; label: string }[] = [
  { value: "hour", label: "Hourly" },
  { value: "4h", label: "4h" },
  { value: "day", label: "Daily" },
  { value: "week", label: "Weekly" },
];

const DIVISION_HEADING: Record<TimelineChartDivision, string> = {
  hour: "Hourly progress",
  "4h": "4-hour progress",
  day: "Daily progress",
  week: "Weekly progress",
};

export type TimelineDailyChartCardProps = {
  days: readonly TimelineDayBucket[];
  periodLabel: string;
  division: TimelineChartDivision;
  nowMs: number;
  selectedDayKey: string | null;
  selectedBucket: TimelineBucketSelection | null;
  onDivisionChange: (division: TimelineChartDivision) => void;
  onSelectDay: (dayKey: string | null) => void;
  onSelectBucket: (bucket: TimelineBucketSelection | null) => void;
};

export const TimelineDailyChartCard = memo(function TimelineDailyChartCard({
  days,
  periodLabel,
  division,
  nowMs,
  selectedDayKey,
  selectedBucket,
  onDivisionChange,
  onSelectDay,
  onSelectBucket,
}: TimelineDailyChartCardProps) {
  const [metric, setMetric] = useState<ChartMetric>("both");

  const isSubDay = division === "hour" || division === "4h";
  const showDayZoomStrip = isSubDay && days.length > 1 && days.length <= 14;
  const showCompactDayPicker = isSubDay && days.length > 14;
  // For multi-week/month ranges, hourly mode focuses a single day so the chart stays readable
  // instead of rendering hundreds or thousands of unnavigable bars.
  const requiresSingleDayFocus =
    (division === "hour" && days.length > 14) || (division === "4h" && days.length > 31);

  const defaultFocusDayKey = useMemo(() => {
    if (days.length === 0) return null;
    const today = days.find((d) => d.isToday);
    if (today) return today.dayKey;
    for (let i = days.length - 1; i >= 0; i -= 1) {
      const d = days[i];
      if (d.tasksCompleted > 0 || d.tasksCreated > 0 || d.sessionsCount > 0) return d.dayKey;
    }
    for (let i = days.length - 1; i >= 0; i -= 1) {
      if (!days[i].isFuture) return days[i].dayKey;
    }
    return days[days.length - 1].dayKey;
  }, [days]);

  const effectiveFocusDayKey = useMemo(() => {
    if (!isSubDay) return null;
    if (selectedDayKey && days.some((d) => d.dayKey === selectedDayKey)) {
      return selectedDayKey;
    }
    return requiresSingleDayFocus ? defaultFocusDayKey : null;
  }, [isSubDay, selectedDayKey, days, requiresSingleDayFocus, defaultFocusDayKey]);

  const focusedDayIndex = useMemo(
    () => (effectiveFocusDayKey ? days.findIndex((d) => d.dayKey === effectiveFocusDayKey) : -1),
    [days, effectiveFocusDayKey],
  );

  const buckets = useMemo(
    () => buildTimelineChartBuckets(days, division, nowMs, effectiveFocusDayKey),
    [days, division, nowMs, effectiveFocusDayKey],
  );

  const { maxTasks, maxSessions } = useMemo(() => {
    let tasks = 0;
    let sessions = 0;
    for (const bucket of buckets) {
      if (bucket.tasksCompleted > tasks) tasks = bucket.tasksCompleted;
      if (bucket.sessionsCount > sessions) sessions = bucket.sessionsCount;
    }
    return { maxTasks: tasks, maxSessions: sessions };
  }, [buckets]);

  const handleBucketClick = (bucket: TimelineChartBucket) => {
    if (division === "day") {
      onSelectBucket(null);
      onSelectDay(selectedDayKey === bucket.dayKey ? null : bucket.dayKey);
      return;
    }
    if (selectedBucket?.key === bucket.key) {
      onSelectBucket(null);
    } else {
      onSelectBucket({
        key: bucket.key,
        startMs: bucket.startMs,
        endMs: bucket.endMs,
        label: bucket.label,
      });
    }
  };

  const isDetailedGrid = buckets.length <= 14;
  const isSingleDayHourly = division === "hour" && buckets.length === 24;
  const isScrollableDense = buckets.length > 48;

  const activeScopeLabel = useMemo(() => {
    if (isSubDay && effectiveFocusDayKey) {
      const day = days.find((d) => d.dayKey === effectiveFocusDayKey);
      if (day) return day.fullLabel;
    }
    return periodLabel;
  }, [isSubDay, effectiveFocusDayKey, days, periodLabel]);

  return (
    <Card data-slot="timeline-daily-chart" className="gap-0 p-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="flex items-center gap-2 text-sm font-semibold">
            <BarChart3 className="text-muted-foreground size-4" aria-hidden="true" />
            {DIVISION_HEADING[division]} ({activeScopeLabel})
          </h2>
          <p className="text-muted-foreground mt-0.5 text-xs">
            {division === "day"
              ? "Click any day to focus the timeline below."
              : division === "week"
                ? "Click any week to focus the timeline below."
                : "Click any time slot to inspect activity in that window."}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2.5">
          {/* Legend */}
          <div className="text-muted-foreground hidden items-center gap-3 text-[11px] sm:flex">
            {(metric === "both" || metric === "tasks") && (
              <span className="inline-flex items-center gap-1.5">
                <span className="size-2 rounded-xs bg-emerald-500" aria-hidden="true" />
                Tasks done
              </span>
            )}
            {(metric === "both" || metric === "sessions") && (
              <span className="inline-flex items-center gap-1.5">
                <span className="bg-primary/80 size-2 rounded-xs" aria-hidden="true" />
                Sessions
              </span>
            )}
          </div>

          {/* Division selector */}
          <div
            role="radiogroup"
            aria-label="Chart division"
            data-slot="timeline-chart-division"
            className="bg-muted inline-flex items-center rounded-lg p-0.5 text-xs"
          >
            {DIVISION_OPTIONS.map((opt) => {
              const active = division === opt.value;
              return (
                <button
                  key={opt.value}
                  type="button"
                  role="radio"
                  aria-checked={active}
                  data-division={opt.value}
                  onClick={() => onDivisionChange(opt.value)}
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

          {/* Metric toggle */}
          <div
            role="radiogroup"
            aria-label="Chart metric"
            className="bg-muted inline-flex items-center rounded-lg p-0.5 text-xs"
          >
            {(
              [
                { value: "both", label: "Both" },
                { value: "tasks", label: "Tasks" },
                { value: "sessions", label: "Sessions" },
              ] as const
            ).map((opt) => {
              const active = metric === opt.value;
              return (
                <button
                  key={opt.value}
                  type="button"
                  role="radio"
                  aria-checked={active}
                  onClick={() => setMetric(opt.value)}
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
      </div>

      {/* Day quick-zoom bar when viewing Hourly or 4h across a week / 2 weeks */}
      {showDayZoomStrip && (
        <div
          data-slot="timeline-day-zoom"
          className="mt-3.5 flex flex-wrap items-center gap-1.5 text-xs"
        >
          <span className="text-muted-foreground mr-1 text-[11px]">Focus day:</span>
          <button
            type="button"
            onClick={() => {
              onSelectDay(null);
              onSelectBucket(null);
            }}
            className={cn(
              "cursor-pointer rounded-md px-2 py-0.5 text-[11px] transition-colors",
              selectedDayKey === null
                ? "bg-foreground text-background font-medium"
                : "bg-muted text-muted-foreground hover:text-foreground",
            )}
          >
            All {days.length}d
          </button>
          {days.map((day) => {
            const active = selectedDayKey === day.dayKey;
            const hasActivity = day.tasksCompleted > 0 || day.sessionsCount > 0;
            return (
              <button
                key={day.dayKey}
                type="button"
                onClick={() => {
                  onSelectBucket(null);
                  onSelectDay(active ? null : day.dayKey);
                }}
                className={cn(
                  "cursor-pointer rounded-md px-2 py-0.5 text-[11px] tabular-nums transition-colors",
                  active
                    ? "bg-primary text-primary-foreground font-medium"
                    : day.isToday
                      ? "border-foreground/25 bg-muted/70 text-foreground border font-medium hover:bg-muted"
                      : "bg-muted/50 text-muted-foreground hover:bg-muted hover:text-foreground",
                  day.isFuture && !hasActivity && !active && "opacity-45",
                )}
              >
                {day.weekdayShort} {day.dayNumber}
              </button>
            );
          })}
        </div>
      )}

      {/* Compact day picker when viewing Hourly or 4h across > 14 days */}
      {showCompactDayPicker && (
        <div
          data-slot="timeline-day-zoom"
          className="mt-3.5 flex flex-wrap items-center gap-2 text-xs"
        >
          <span className="text-muted-foreground text-[11px]">Focus day:</span>
          <div className="inline-flex items-center gap-1">
            <button
              type="button"
              aria-label="Previous day"
              disabled={focusedDayIndex <= 0}
              onClick={() => {
                if (focusedDayIndex > 0) {
                  onSelectBucket(null);
                  onSelectDay(days[focusedDayIndex - 1].dayKey);
                }
              }}
              className="border-input bg-background text-muted-foreground hover:bg-muted hover:text-foreground inline-flex h-7 w-7 cursor-pointer items-center justify-center rounded-md border transition-colors disabled:cursor-not-allowed disabled:opacity-40"
            >
              <ChevronLeft className="size-3.5" aria-hidden="true" />
            </button>
            <select
              aria-label="Select focus day"
              value={effectiveFocusDayKey ?? ""}
              onChange={(e) => {
                const next = e.target.value;
                onSelectBucket(null);
                onSelectDay(next === "" ? null : next);
              }}
              className="border-input bg-background text-foreground h-7 rounded-md border px-2 text-xs outline-none"
            >
              {!requiresSingleDayFocus && <option value="">All {days.length} days</option>}
              {days.map((day) => {
                const activitySummary =
                  day.tasksCompleted > 0 || day.sessionsCount > 0
                    ? ` (${day.tasksCompleted}✓ · ${day.sessionsCount}s)`
                    : "";
                return (
                  <option key={day.dayKey} value={day.dayKey}>
                    {day.fullLabel}
                    {day.isToday ? " · Today" : ""}
                    {activitySummary}
                  </option>
                );
              })}
            </select>
            <button
              type="button"
              aria-label="Next day"
              disabled={focusedDayIndex < 0 || focusedDayIndex >= days.length - 1}
              onClick={() => {
                if (focusedDayIndex >= 0 && focusedDayIndex < days.length - 1) {
                  onSelectBucket(null);
                  onSelectDay(days[focusedDayIndex + 1].dayKey);
                }
              }}
              className="border-input bg-background text-muted-foreground hover:bg-muted hover:text-foreground inline-flex h-7 w-7 cursor-pointer items-center justify-center rounded-md border transition-colors disabled:cursor-not-allowed disabled:opacity-40"
            >
              <ChevronRight className="size-3.5" aria-hidden="true" />
            </button>
          </div>
          {selectedDayKey && (
            <button
              type="button"
              onClick={() => {
                onSelectDay(null);
                onSelectBucket(null);
              }}
              className="text-muted-foreground hover:text-foreground cursor-pointer rounded-md px-2 py-0.5 text-[11px] underline-offset-4 hover:underline"
            >
              Clear day filter
            </button>
          )}
          {requiresSingleDayFocus && !selectedDayKey && (
            <span className="text-muted-foreground text-[11px]">
              Auto-focused to 1 day ({days.length}d range)
            </span>
          )}
        </div>
      )}

      {/* Bars */}
      {isDetailedGrid ? (
        <div
          className={cn(
            "mt-5 grid items-end gap-1.5 sm:gap-2",
            buckets.length <= 7 ? "grid-cols-7" : "grid-cols-7 sm:grid-cols-14",
          )}
          style={
            buckets.length < 7
              ? { gridTemplateColumns: `repeat(${buckets.length}, minmax(0, 1fr))` }
              : undefined
          }
        >
          {buckets.map((bucket) => {
            const isSelected =
              division === "day"
                ? selectedDayKey === bucket.dayKey && !selectedBucket
                : selectedBucket?.key === bucket.key;
            const tasksPct =
              maxTasks > 0
                ? Math.max(
                    bucket.tasksCompleted > 0 ? 10 : 0,
                    (bucket.tasksCompleted / maxTasks) * 100,
                  )
                : 0;
            const sessionsPct =
              maxSessions > 0
                ? Math.max(
                    bucket.sessionsCount > 0 ? 10 : 0,
                    (bucket.sessionsCount / maxSessions) * 100,
                  )
                : 0;
            const hasAny =
              bucket.tasksCompleted > 0 ||
              bucket.tasksCreated > 0 ||
              bucket.tasksUpdated > 0 ||
              bucket.sessionsCount > 0;
            const tooltip = formatBucketTooltip(bucket);

            return (
              <button
                key={bucket.key}
                type="button"
                title={tooltip}
                aria-pressed={isSelected}
                onClick={() => handleBucketClick(bucket)}
                className={cn(
                  "group flex cursor-pointer flex-col items-center rounded-lg border px-1.5 py-2 transition-all outline-none focus-visible:ring-2 focus-visible:ring-ring",
                  isSelected
                    ? "border-primary bg-primary/8 ring-1 ring-primary/40"
                    : bucket.isCurrentBucket
                      ? "border-foreground/25 bg-muted/40 hover:bg-muted/70"
                      : "border-transparent hover:border-border hover:bg-muted/40",
                  bucket.isFuture && !hasAny && "opacity-45",
                )}
              >
                <div className="flex h-24 w-full max-w-12 items-end justify-center gap-1">
                  {(metric === "both" || metric === "tasks") && (
                    <div className="flex h-full flex-1 items-end">
                      <div
                        style={{ height: `${tasksPct}%` }}
                        className={cn(
                          "w-full rounded-t-sm transition-all",
                          bucket.tasksCompleted > 0
                            ? "bg-emerald-500/85 group-hover:bg-emerald-500"
                            : "bg-muted h-[2px]!",
                        )}
                      />
                    </div>
                  )}
                  {(metric === "both" || metric === "sessions") && (
                    <div className="flex h-full flex-1 items-end">
                      <div
                        style={{ height: `${sessionsPct}%` }}
                        className={cn(
                          "w-full rounded-t-sm transition-all",
                          bucket.sessionsCount > 0
                            ? "bg-primary/75 group-hover:bg-primary"
                            : "bg-muted h-[2px]!",
                        )}
                      />
                    </div>
                  )}
                </div>

                <div className="mt-2 text-center leading-tight">
                  <div
                    className={cn(
                      "text-[11px] font-medium",
                      bucket.isCurrentBucket ? "text-foreground" : "text-muted-foreground",
                    )}
                  >
                    {bucket.shortLabel}
                  </div>
                  {bucket.subLabel && (
                    <div
                      className={cn(
                        "mt-0.5 text-xs tabular-nums",
                        bucket.isCurrentBucket
                          ? "text-primary font-semibold"
                          : "text-foreground/80 font-medium",
                      )}
                    >
                      {bucket.subLabel}
                    </div>
                  )}
                </div>

                <div className="mt-1 flex items-center justify-center gap-1 text-[10px] tabular-nums">
                  {(metric === "both" || metric === "tasks") && (
                    <span
                      className={cn(
                        bucket.tasksCompleted > 0
                          ? "font-medium text-emerald-600 dark:text-emerald-400"
                          : "text-muted-foreground/60",
                      )}
                    >
                      {bucket.tasksCompleted}✓
                    </span>
                  )}
                  {(metric === "both" || metric === "sessions") && (
                    <span
                      className={cn(
                        bucket.sessionsCount > 0
                          ? "text-foreground/80 font-medium"
                          : "text-muted-foreground/60",
                      )}
                    >
                      {bucket.sessionsCount}s
                    </span>
                  )}
                </div>
              </button>
            );
          })}
        </div>
      ) : (
        /* Dense / Hourly / 4h / Month view */
        <div className={cn("mt-5", isScrollableDense && "overflow-x-auto pb-2")}>
          <div
            className="flex items-end"
            style={
              isScrollableDense ? { minWidth: `${Math.max(760, buckets.length * 7)}px` } : undefined
            }
          >
            {buckets.map((bucket, idx) => {
              const isSelected =
                division === "day"
                  ? selectedDayKey === bucket.dayKey && !selectedBucket
                  : selectedBucket?.key === bucket.key;
              const tasksPct =
                maxTasks > 0
                  ? Math.max(
                      bucket.tasksCompleted > 0 ? 8 : 0,
                      (bucket.tasksCompleted / maxTasks) * 100,
                    )
                  : 0;
              const sessionsPct =
                maxSessions > 0
                  ? Math.max(
                      bucket.sessionsCount > 0 ? 8 : 0,
                      (bucket.sessionsCount / maxSessions) * 100,
                    )
                  : 0;
              const isDayBoundary = Boolean(bucket.dayBoundaryLabel) && idx > 0;
              const showBottomLabel = isSingleDayHourly
                ? idx % 2 === 0
                : Boolean(bucket.dayBoundaryLabel) || (division === "day" && idx % 3 === 0);

              return (
                <button
                  key={bucket.key}
                  type="button"
                  title={formatBucketTooltip(bucket)}
                  aria-pressed={isSelected}
                  onClick={() => handleBucketClick(bucket)}
                  className={cn(
                    "group relative flex min-w-0 flex-1 cursor-pointer flex-col items-center pt-1 pb-1 transition-colors outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                    isDayBoundary && "border-border/70 border-l",
                    isSelected
                      ? "bg-primary/15 ring-1 ring-primary/50 rounded-sm"
                      : bucket.isCurrentBucket
                        ? "bg-muted/60 rounded-sm"
                        : "hover:bg-muted/40",
                    bucket.isFuture &&
                      bucket.tasksCompleted === 0 &&
                      bucket.sessionsCount === 0 &&
                      "opacity-40",
                  )}
                >
                  <div
                    className={cn(
                      "flex h-28 w-full items-end justify-center",
                      isSingleDayHourly ? "gap-0.5 px-0.5" : "gap-px px-px",
                    )}
                  >
                    {(metric === "both" || metric === "tasks") && (
                      <div className="flex h-full flex-1 items-end">
                        <div
                          style={{ height: `${tasksPct}%` }}
                          className={cn(
                            "w-full rounded-t-[2px] transition-all",
                            bucket.tasksCompleted > 0
                              ? "bg-emerald-500/85 group-hover:bg-emerald-500"
                              : "bg-muted h-[2px]!",
                          )}
                        />
                      </div>
                    )}
                    {(metric === "both" || metric === "sessions") && (
                      <div className="flex h-full flex-1 items-end">
                        <div
                          style={{ height: `${sessionsPct}%` }}
                          className={cn(
                            "w-full rounded-t-[2px] transition-all",
                            bucket.sessionsCount > 0
                              ? "bg-primary/75 group-hover:bg-primary"
                              : "bg-muted h-[2px]!",
                          )}
                        />
                      </div>
                    )}
                  </div>

                  {/* Tick label */}
                  <div className="mt-1.5 h-4 w-full text-center">
                    {showBottomLabel && (
                      <span
                        className={cn(
                          "block whitespace-nowrap text-[10px] tabular-nums",
                          bucket.dayBoundaryLabel && !isSingleDayHourly
                            ? "text-muted-foreground pl-1 text-left font-medium"
                            : "text-muted-foreground",
                          bucket.isCurrentBucket && "text-primary font-semibold",
                        )}
                      >
                        {isSingleDayHourly
                          ? `${bucket.shortLabel}h`
                          : (bucket.dayBoundaryLabel ?? bucket.subLabel ?? bucket.shortLabel)}
                      </span>
                    )}
                  </div>
                </button>
              );
            })}
          </div>
        </div>
      )}

      {/* Footer stats */}
      <div className="text-muted-foreground mt-3 flex flex-wrap items-center justify-between gap-2 border-t pt-2.5 text-[11px] tabular-nums">
        <span>{buckets[0]?.label}</span>
        <span>
          Peak: {maxTasks} {maxTasks === 1 ? "task" : "tasks"} done · {maxSessions}{" "}
          {maxSessions === 1 ? "session" : "sessions"}
          {isScrollableDense ? ` · ${buckets.length} slots` : ""}
        </span>
        <span>{buckets[buckets.length - 1]?.label}</span>
      </div>
    </Card>
  );
});

function formatBucketTooltip(bucket: TimelineChartBucket): string {
  return [
    bucket.label,
    `${bucket.tasksCompleted} done`,
    bucket.tasksCreated > 0 ? `${bucket.tasksCreated} created` : null,
    `${bucket.sessionsCount} ${bucket.sessionsCount === 1 ? "session" : "sessions"}`,
    bucket.costMicroUsd > 0 ? formatMoney(bucket.costMicroUsd) : null,
  ]
    .filter(Boolean)
    .join(" · ");
}

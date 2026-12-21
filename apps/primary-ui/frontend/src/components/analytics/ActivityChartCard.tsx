import { useMemo, useState } from "react";
import { BarChart3 } from "lucide-react";

import { Card, cn } from "@design-system/ui";

import { formatMoney, type ActivityBucket, type ActivityBucketDivision } from "../../lib/analytics";

type ChartMode = "runs" | "spend";

const DIVISION_OPTIONS: readonly { value: ActivityBucketDivision; label: string }[] = [
  { value: "auto", label: "Auto" },
  { value: "hour", label: "Hourly" },
  { value: "day", label: "Daily" },
];

export type ActivityChartCardProps = {
  buckets: ActivityBucket[];
  periodLabel: string;
  division: ActivityBucketDivision;
  truncated?: boolean;
  onDivisionChange: (division: ActivityBucketDivision) => void;
};

export function ActivityChartCard({
  buckets,
  periodLabel,
  division,
  truncated = false,
  onDivisionChange,
}: ActivityChartCardProps) {
  const [chartMode, setChartMode] = useState<ChartMode>("runs");

  const maxBucketValue = useMemo(() => {
    let max = 0;
    for (const bucket of buckets) {
      const value = chartMode === "runs" ? bucket.runs : bucket.costMicroUsd;
      if (value > max) max = value;
    }
    return max;
  }, [buckets, chartMode]);

  const isScrollable = buckets.length > 64;

  return (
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
        <div className="flex flex-wrap items-center gap-2">
          <div
            role="radiogroup"
            aria-label="Chart division"
            data-slot="analytics-activity-division"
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
      </div>

      <div className={cn("mt-5", isScrollable && "overflow-x-auto pb-1")}>
        <div
          className={cn("flex h-36 items-end", isScrollable ? "gap-px" : "gap-1 sm:gap-1.5")}
          style={isScrollable ? { minWidth: `${Math.max(720, buckets.length * 6)}px` } : undefined}
        >
          {buckets.map((bucket) => {
            const value = chartMode === "runs" ? bucket.runs : bucket.costMicroUsd;
            const pct =
              maxBucketValue > 0 ? Math.max(value > 0 ? 6 : 0, (value / maxBucketValue) * 100) : 0;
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
      </div>
      <div className="text-muted-foreground mt-2 flex flex-wrap items-center justify-between gap-2 text-[11px] tabular-nums">
        <span>{buckets[0]?.label}</span>
        <span>
          Peak:{" "}
          {chartMode === "runs"
            ? `${maxBucketValue} ${maxBucketValue === 1 ? "run" : "runs"}`
            : formatMoney(maxBucketValue)}
          {isScrollable ? ` · ${buckets.length} buckets` : ""}
          {truncated ? ` · Showing latest ${buckets.length} buckets` : ""}
        </span>
        <span>{buckets[buckets.length - 1]?.label}</span>
      </div>
    </Card>
  );
}

import { CalendarRange, RefreshCw } from "lucide-react";

import { Button, Input, cn } from "@design-system/ui";

import type { AnalyticsWindow } from "../../lib/analytics";

const TIME_WINDOWS: readonly { value: AnalyticsWindow; label: string }[] = [
  { value: "1h", label: "1h" },
  { value: "24h", label: "24h" },
  { value: "7d", label: "7d" },
  { value: "30d", label: "30d" },
  { value: "all", label: "All" },
  { value: "custom", label: "Custom" },
];

export type AnalyticsHeaderProps = {
  machine: string;
  windowChoice: AnalyticsWindow;
  onWindowChange: (value: AnalyticsWindow) => void;
  customFrom: string;
  onCustomFromChange: (value: string) => void;
  customTo: string;
  onCustomToChange: (value: string) => void;
  refreshing: boolean;
  onRefresh: () => void;
};

export function AnalyticsHeader({
  machine,
  windowChoice,
  onWindowChange,
  customFrom,
  onCustomFromChange,
  customTo,
  onCustomToChange,
  refreshing,
  onRefresh,
}: AnalyticsHeaderProps) {
  return (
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
                  onClick={() => onWindowChange(opt.value)}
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
            onClick={onRefresh}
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
              onChange={(e) => onCustomFromChange(e.target.value)}
            />
          </label>
          <label className="flex items-center gap-2">
            <span className="text-muted-foreground font-medium">To</span>
            <Input
              type="datetime-local"
              className="h-7 w-auto font-mono text-xs"
              value={customTo}
              onChange={(e) => onCustomToChange(e.target.value)}
            />
          </label>
        </div>
      )}
    </div>
  );
}

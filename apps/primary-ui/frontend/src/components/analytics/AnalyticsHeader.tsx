import { BarChart3, CalendarDays, CalendarRange, RefreshCw, Share2 } from "lucide-react";
import { Link } from "react-router-dom";

import { Button, Input, cn } from "@design-system/ui";

import type { AnalyticsWindow } from "../../lib/analytics";
import type { AnalyticsTab } from "../../lib/week-timeline";

const TIME_WINDOWS: readonly { value: AnalyticsWindow; label: string }[] = [
  { value: "1h", label: "1h" },
  { value: "24h", label: "24h" },
  { value: "7d", label: "7d" },
  { value: "30d", label: "30d" },
  { value: "all", label: "All" },
  { value: "custom", label: "Custom" },
];

const ANALYTICS_TABS: readonly {
  value: AnalyticsTab;
  label: string;
  icon: typeof BarChart3;
}[] = [
  { value: "overview", label: "Overview", icon: BarChart3 },
  { value: "timeline", label: "Week Timeline", icon: CalendarDays },
];

export type AnalyticsHeaderProps = {
  machine: string;
  activeTab: AnalyticsTab;
  onTabChange: (tab: AnalyticsTab) => void;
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
  activeTab,
  onTabChange,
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
    <div className="mb-6 space-y-4">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">Analytics</h1>
          <p className="text-muted-foreground mt-1 text-sm">
            {activeTab === "timeline" ? (
              <>
                Weekly task progress, completed work, and agent sessions on{" "}
                <span className="text-foreground font-medium">{machine}</span>.
              </>
            ) : (
              <>
                Activity, spend, tokens, and agent utilization on{" "}
                <span className="text-foreground font-medium">{machine}</span>.
              </>
            )}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {activeTab === "overview" && (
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
          )}

          <Button asChild variant="outline" size="sm" data-slot="analytics-live-graph-link">
            <Link to="/live-graph">
              <Share2 className="size-3.5" aria-hidden="true" />
              Live graph
            </Link>
          </Button>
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

      {/* Section tabs: Overview | Week Timeline */}
      <div
        role="tablist"
        aria-label="Analytics sections"
        data-slot="analytics-tabs"
        className="border-border flex items-center gap-1 border-b"
      >
        {ANALYTICS_TABS.map((tab) => {
          const Icon = tab.icon;
          const active = activeTab === tab.value;
          return (
            <button
              key={tab.value}
              type="button"
              role="tab"
              aria-selected={active}
              data-tab={tab.value}
              onClick={() => onTabChange(tab.value)}
              className={cn(
                "-mb-px inline-flex cursor-pointer items-center gap-2 border-b-2 px-3.5 py-2 text-xs font-medium transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring",
                active
                  ? "border-primary text-foreground"
                  : "border-transparent text-muted-foreground hover:text-foreground",
              )}
            >
              <Icon className="size-3.5" aria-hidden="true" />
              <span>{tab.label}</span>
            </button>
          );
        })}
      </div>

      {activeTab === "overview" && windowChoice === "custom" && (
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

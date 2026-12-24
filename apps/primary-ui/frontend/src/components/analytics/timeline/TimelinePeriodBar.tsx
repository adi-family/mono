import {
  Calendar,
  CalendarRange,
  ChevronLeft,
  ChevronRight,
  LoaderCircle,
  Search,
  User,
  X,
} from "lucide-react";

import { Button, Input, cn } from "@design-system/ui";

import type { ProjectOption } from "../../../lib/tasks";
import {
  formatLocalDateKey,
  type TimelineActivityFilter,
  type TimelineBounds,
  type TimelineFilters,
  type TimelinePeriod,
  type TimelinePeriodPreset,
} from "../../../lib/week-timeline";
import { FilterDropdown, ProjectFilterDropdown } from "../../tasks/TaskStatusIcon";

const PERIOD_PRESETS: readonly { value: TimelinePeriodPreset; label: string }[] = [
  { value: "week", label: "Week" },
  { value: "2weeks", label: "2w" },
  { value: "month", label: "Month" },
  { value: "custom", label: "Custom" },
];

const ACTIVITY_OPTIONS: readonly { value: TimelineActivityFilter; label: string }[] = [
  { value: "all", label: "All activity" },
  { value: "completed", label: "Done tasks" },
  { value: "tasks", label: "All tasks" },
  { value: "sessions", label: "Sessions" },
];

export type TimelinePeriodBarProps = {
  period: TimelinePeriod;
  bounds: TimelineBounds;
  filters: TimelineFilters;
  projectOptions: ProjectOption[];
  agentOptions: string[];
  selectedDayLabel: string | null;
  selectedBucketLabel: string | null;
  hasActiveFilters: boolean;
  searchPending: boolean;
  onPresetChange: (preset: TimelinePeriodPreset) => void;
  onStepPeriod: (delta: -1 | 1) => void;
  onJumpToCurrent: () => void;
  onCustomFromChange: (value: string) => void;
  onCustomToChange: (value: string) => void;
  onProjectChange: (project: string) => void;
  onAgentChange: (agent: string) => void;
  onActivityChange: (activity: TimelineActivityFilter) => void;
  onSearchChange: (search: string) => void;
  onClearSelectedDay: () => void;
  onClearSelectedBucket: () => void;
  onResetFilters: () => void;
};

export function TimelinePeriodBar({
  period,
  bounds,
  filters,
  projectOptions,
  agentOptions,
  selectedDayLabel,
  selectedBucketLabel,
  hasActiveFilters,
  searchPending,
  onPresetChange,
  onStepPeriod,
  onJumpToCurrent,
  onCustomFromChange,
  onCustomToChange,
  onProjectChange,
  onAgentChange,
  onActivityChange,
  onSearchChange,
  onClearSelectedDay,
  onClearSelectedBucket,
  onResetFilters,
}: TimelinePeriodBarProps) {
  const agentDropdownOptions = [
    { value: "all", label: "All agents" },
    ...agentOptions.map((name) => ({ value: name, label: name })),
  ];

  return (
    <div data-slot="timeline-controls" className="space-y-3">
      {/* Row 1: Period navigation & preset switch */}
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border bg-card px-4 py-3">
        <div className="flex flex-wrap items-center gap-2">
          {period.preset !== "custom" && (
            <div className="inline-flex items-center gap-1">
              <Button
                type="button"
                variant="outline"
                size="sm"
                aria-label="Previous period"
                onClick={() => onStepPeriod(-1)}
                className="h-8 w-8 p-0"
              >
                <ChevronLeft className="size-4" aria-hidden="true" />
              </Button>
              <Button
                type="button"
                variant="outline"
                size="sm"
                aria-label="Next period"
                disabled={!bounds.canStepForward}
                disabledReason="Already viewing the current period"
                onClick={() => onStepPeriod(1)}
                className="h-8 w-8 p-0"
              >
                <ChevronRight className="size-4" aria-hidden="true" />
              </Button>
            </div>
          )}

          <div className="flex items-center gap-2 px-1">
            <Calendar className="text-muted-foreground size-4 shrink-0" aria-hidden="true" />
            <div>
              <span className="text-sm font-semibold">{bounds.label}</span>
              <span className="text-muted-foreground ml-2 text-xs">{bounds.sublabel}</span>
            </div>
          </div>

          {period.preset !== "custom" && !bounds.isCurrent && (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={onJumpToCurrent}
              className="h-7 px-2.5 text-xs"
            >
              {period.preset === "month" ? "This month" : "This week"}
            </Button>
          )}
        </div>

        <div
          role="radiogroup"
          aria-label="Timeline period preset"
          data-slot="timeline-period-presets"
          className="bg-muted inline-flex items-center rounded-lg p-0.5 text-xs"
        >
          {PERIOD_PRESETS.map((opt) => {
            const active = period.preset === opt.value;
            return (
              <button
                key={opt.value}
                type="button"
                role="radio"
                aria-checked={active}
                onClick={() => onPresetChange(opt.value)}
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

      {/* Optional custom date range row */}
      {period.preset === "custom" && (
        <div
          data-slot="timeline-custom-range"
          className="flex flex-wrap items-center gap-3 rounded-lg border bg-muted/20 px-3.5 py-2.5 text-xs"
        >
          <CalendarRange className="text-muted-foreground size-4 shrink-0" aria-hidden="true" />
          <label className="flex items-center gap-2">
            <span className="text-muted-foreground font-medium">From</span>
            <Input
              type="date"
              className="h-7 w-auto font-mono text-xs"
              value={period.customFrom}
              onChange={(e) => onCustomFromChange(e.target.value)}
            />
          </label>
          <label className="flex items-center gap-2">
            <span className="text-muted-foreground font-medium">To</span>
            <Input
              type="date"
              className="h-7 w-auto font-mono text-xs"
              value={bounds.clamped ? formatLocalDateKey(bounds.endMs) : period.customTo}
              onChange={(e) => onCustomToChange(e.target.value)}
            />
          </label>
          {bounds.clamped ? (
            <span
              role="status"
              data-slot="timeline-range-clamped"
              className="rounded-md bg-amber-500/15 px-2 py-0.5 text-[11px] font-medium text-amber-700 dark:text-amber-300"
            >
              Clamped to 90 days ({formatLocalDateKey(bounds.startMs)} –{" "}
              {formatLocalDateKey(bounds.endMs)})
            </span>
          ) : (
            <span className="text-muted-foreground text-[11px]">Up to 90 days</span>
          )}
        </div>
      )}

      {/* Row 2: Filters (Project, Agent, Activity kind, Search) */}
      <div className="flex flex-wrap items-center gap-2">
        <ProjectFilterDropdown
          value={filters.project}
          options={projectOptions}
          onChange={onProjectChange}
        />

        <FilterDropdown
          label="Agent"
          dataSlot="timeline-filter-agent"
          icon={<User aria-hidden="true" strokeWidth={1.75} className="size-3.5 shrink-0" />}
          value={filters.agent}
          options={agentDropdownOptions}
          onChange={onAgentChange}
        />

        <div
          role="radiogroup"
          aria-label="Activity type"
          data-slot="timeline-activity-filter"
          className="bg-muted inline-flex h-8 items-center rounded-lg p-0.5 text-xs"
        >
          {ACTIVITY_OPTIONS.map((opt) => {
            const active = filters.activity === opt.value;
            return (
              <button
                key={opt.value}
                type="button"
                role="radio"
                aria-checked={active}
                onClick={() => onActivityChange(opt.value)}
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

        {selectedBucketLabel ? (
          <button
            type="button"
            onClick={onClearSelectedBucket}
            className="bg-primary/10 text-primary hover:bg-primary/15 inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-lg px-2.5 text-xs font-medium transition-colors"
          >
            <span>Slot: {selectedBucketLabel}</span>
            <X className="size-3" aria-hidden="true" />
          </button>
        ) : (
          selectedDayLabel && (
            <button
              type="button"
              onClick={onClearSelectedDay}
              className="bg-primary/10 text-primary hover:bg-primary/15 inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-lg px-2.5 text-xs font-medium transition-colors"
            >
              <span>Day: {selectedDayLabel}</span>
              <X className="size-3" aria-hidden="true" />
            </button>
          )
        )}

        {hasActiveFilters && (
          <button
            type="button"
            onClick={onResetFilters}
            className="text-muted-foreground hover:text-foreground inline-flex h-8 cursor-pointer items-center gap-1 rounded-md px-2 text-xs transition-colors"
          >
            <X className="size-3" aria-hidden="true" />
            Clear
          </button>
        )}

        <label className="border-input text-muted-foreground focus-within:ring-ring ml-auto flex h-8 min-w-48 items-center gap-2 rounded-lg border bg-background px-2.5 focus-within:ring-2 sm:min-w-60">
          {searchPending ? (
            <LoaderCircle
              role="status"
              aria-label="Searching the task details"
              strokeWidth={2}
              className="size-3.5 shrink-0 motion-safe:animate-spin"
            />
          ) : (
            <Search aria-hidden="true" strokeWidth={2} className="size-3.5 shrink-0" />
          )}
          <input
            aria-label="Filter timeline tasks and sessions"
            placeholder="Search tasks, sessions, agents…"
            value={filters.search}
            onChange={(e) => onSearchChange(e.target.value)}
            className="text-foreground placeholder:text-muted-foreground w-full min-w-0 border-0 bg-transparent text-xs outline-none"
          />
          {filters.search && (
            <button
              type="button"
              aria-label="Clear search"
              onClick={() => onSearchChange("")}
              className="text-muted-foreground hover:text-foreground cursor-pointer"
            >
              <X className="size-3.5" aria-hidden="true" />
            </button>
          )}
        </label>
      </div>
    </div>
  );
}

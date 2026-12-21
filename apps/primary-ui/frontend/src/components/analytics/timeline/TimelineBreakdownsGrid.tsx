import { memo, useState } from "react";
import { Bot, Folder } from "lucide-react";

import { Badge, Card, cn } from "@design-system/ui";

import { formatMoney } from "../../../lib/analytics";
import {
  formatDurationMs,
  type TimelineAgentBreakdown,
  type TimelineProjectBreakdown,
} from "../../../lib/week-timeline";

const INITIAL_LIMIT = 6;

export type TimelineBreakdownsGridProps = {
  byProject: readonly TimelineProjectBreakdown[];
  byAgent: readonly TimelineAgentBreakdown[];
  activeProject: string;
  activeAgent: string;
  onSelectProject: (projectId: string) => void;
  onSelectAgent: (agent: string) => void;
};

export const TimelineBreakdownsGrid = memo(function TimelineBreakdownsGrid({
  byProject,
  byAgent,
  activeProject,
  activeAgent,
  onSelectProject,
  onSelectAgent,
}: TimelineBreakdownsGridProps) {
  const [showAllProjects, setShowAllProjects] = useState(false);
  const [showAllAgents, setShowAllAgents] = useState(false);

  if (byProject.length === 0 && byAgent.length === 0) return null;

  const visibleProjects = showAllProjects ? byProject : byProject.slice(0, INITIAL_LIMIT);
  const visibleAgents = showAllAgents ? byAgent : byAgent.slice(0, INITIAL_LIMIT);

  const maxProjectWeight = byProject.reduce(
    (max, item) =>
      Math.max(
        max,
        item.tasksCompleted +
          item.tasksCreated +
          item.tasksActive +
          item.tasksArchived +
          item.sessionsCount,
      ),
    1,
  );

  return (
    <div data-slot="timeline-breakdowns" className="grid gap-6 lg:grid-cols-2">
      {/* Progress by Project */}
      <Card className="gap-0 overflow-hidden p-0">
        <div className="flex items-center justify-between gap-2 border-b px-5 py-3.5">
          <h2 className="flex items-center gap-2 text-sm font-semibold">
            <Folder className="text-muted-foreground size-4" aria-hidden="true" />
            By project ({byProject.length})
          </h2>
          <span className="text-muted-foreground text-[11px]">Click to filter</span>
        </div>

        {byProject.length === 0 ? (
          <p className="text-muted-foreground px-5 py-8 text-center text-xs">
            No project activity in this period.
          </p>
        ) : (
          <>
            <ul className="divide-y">
              {visibleProjects.map((row) => {
                const selected = activeProject === row.projectId;
                const rowWeight =
                  row.tasksCompleted +
                  row.tasksCreated +
                  row.tasksActive +
                  row.tasksArchived +
                  row.sessionsCount;
                const weightPct = Math.max(4, Math.round((rowWeight / maxProjectWeight) * 100));
                return (
                  <li key={row.projectId}>
                    <button
                      type="button"
                      onClick={() => onSelectProject(selected ? "all" : row.projectId)}
                      className={cn(
                        "hover:bg-muted/40 flex w-full cursor-pointer flex-col gap-1.5 px-5 py-3 text-left transition-colors",
                        selected && "bg-primary/6",
                      )}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="truncate text-xs font-medium">{row.projectName}</span>
                        <div className="flex shrink-0 flex-wrap items-center justify-end gap-2 text-[11px] tabular-nums">
                          {row.tasksCompleted > 0 && (
                            <Badge variant="success">{row.tasksCompleted} done</Badge>
                          )}
                          {row.tasksCreated > 0 && (
                            <span className="text-muted-foreground">+{row.tasksCreated} new</span>
                          )}
                          {row.tasksActive > 0 && (
                            <span className="text-muted-foreground">{row.tasksActive} updated</span>
                          )}
                          {row.tasksArchived > 0 && (
                            <span className="text-muted-foreground">
                              {row.tasksArchived} archived
                            </span>
                          )}
                          {row.sessionsCount > 0 && (
                            <span className="text-muted-foreground">
                              {row.sessionsCount} {row.sessionsCount === 1 ? "session" : "sessions"}
                            </span>
                          )}
                          {row.costMicroUsd > 0 && (
                            <span className="text-muted-foreground font-mono">
                              {formatMoney(row.costMicroUsd)}
                            </span>
                          )}
                        </div>
                      </div>
                      <div className="bg-muted h-1 w-full overflow-hidden rounded-full">
                        <div
                          style={{ width: `${weightPct}%` }}
                          className={cn(
                            "h-full rounded-full",
                            row.tasksCompleted > 0 ? "bg-emerald-500/80" : "bg-primary/70",
                          )}
                        />
                      </div>
                    </button>
                  </li>
                );
              })}
            </ul>
            {byProject.length > INITIAL_LIMIT && (
              <div className="border-t px-5 py-2 text-center">
                <button
                  type="button"
                  onClick={() => setShowAllProjects((v) => !v)}
                  className="text-muted-foreground hover:text-foreground cursor-pointer text-xs font-medium"
                >
                  {showAllProjects ? "Show fewer" : `Show all ${byProject.length} projects`}
                </button>
              </div>
            )}
          </>
        )}
      </Card>

      {/* Activity by Agent */}
      <Card className="gap-0 overflow-hidden p-0">
        <div className="flex items-center justify-between gap-2 border-b px-5 py-3.5">
          <h2 className="flex items-center gap-2 text-sm font-semibold">
            <Bot className="text-muted-foreground size-4" aria-hidden="true" />
            By agent ({byAgent.length})
          </h2>
          <span className="text-muted-foreground text-[11px]">Click to filter</span>
        </div>

        {byAgent.length === 0 ? (
          <p className="text-muted-foreground px-5 py-8 text-center text-xs">
            No agent activity in this period.
          </p>
        ) : (
          <>
            <ul className="divide-y">
              {visibleAgents.map((row) => {
                const selected = activeAgent === row.agent;
                return (
                  <li key={row.agent}>
                    <button
                      type="button"
                      onClick={() => onSelectAgent(selected ? "all" : row.agent)}
                      className={cn(
                        "hover:bg-muted/40 flex w-full cursor-pointer items-center justify-between gap-3 px-5 py-3 text-left transition-colors",
                        selected && "bg-primary/6",
                      )}
                    >
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-2">
                          <span className="truncate font-mono text-xs font-medium">
                            {row.agent}
                          </span>
                          {row.runningCount > 0 && (
                            <Badge variant="success">{row.runningCount} running</Badge>
                          )}
                          {row.errorCount > 0 && (
                            <Badge variant="destructive">{row.errorCount} err</Badge>
                          )}
                        </div>
                        <p className="text-muted-foreground mt-0.5 truncate text-[11px]">
                          {row.projectName}
                          {row.durationMs > 0 ? ` · ${formatDurationMs(row.durationMs)}` : ""}
                          {row.turns > 0 ? ` · ${row.turns} turns` : ""}
                        </p>
                      </div>
                      <div className="flex shrink-0 items-center gap-2.5 text-xs tabular-nums">
                        {row.linkedTasksCount > 0 && (
                          <span className="text-muted-foreground text-[11px]">
                            {row.linkedTasksCount} {row.linkedTasksCount === 1 ? "task" : "tasks"}
                          </span>
                        )}
                        <span className="font-medium">
                          {row.sessionsCount}{" "}
                          <span className="text-muted-foreground font-normal">
                            {row.sessionsCount === 1 ? "run" : "runs"}
                          </span>
                        </span>
                        {row.costMicroUsd > 0 && (
                          <span className="text-muted-foreground font-mono text-[11px]">
                            {formatMoney(row.costMicroUsd)}
                          </span>
                        )}
                      </div>
                    </button>
                  </li>
                );
              })}
            </ul>
            {byAgent.length > INITIAL_LIMIT && (
              <div className="border-t px-5 py-2 text-center">
                <button
                  type="button"
                  onClick={() => setShowAllAgents((v) => !v)}
                  className="text-muted-foreground hover:text-foreground cursor-pointer text-xs font-medium"
                >
                  {showAllAgents ? "Show fewer" : `Show all ${byAgent.length} agents`}
                </button>
              </div>
            )}
          </>
        )}
      </Card>
    </div>
  );
});

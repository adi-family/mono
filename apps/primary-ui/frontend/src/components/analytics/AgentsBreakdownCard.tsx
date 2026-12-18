import { useMemo, useState } from "react";
import { ArrowDown, ArrowUp, Search } from "lucide-react";
import { Link } from "react-router-dom";

import { Badge, Card, Input, cn } from "@design-system/ui";

import { agentHref, formatRelativeAge } from "../../lib/agents";
import {
  formatMoney,
  sortAnalyticsAgents,
  type AgentAnalyticsRow,
  type AnalyticsSortKey,
} from "../../lib/analytics";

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

export type AgentsBreakdownCardProps = {
  agents: AgentAnalyticsRow[];
  nowMs: number;
};

export function AgentsBreakdownCard({ agents, nowMs }: AgentsBreakdownCardProps) {
  const [sortKey, setSortKey] = useState<AnalyticsSortKey>("runs");
  const [sortDesc, setSortDesc] = useState(true);
  const [search, setSearch] = useState("");

  const filteredAgents = useMemo(() => {
    const needle = search.trim().toLowerCase();
    const list = needle
      ? agents.filter(
          (row) =>
            row.name.toLowerCase().includes(needle) ||
            row.project.toLowerCase().includes(needle) ||
            row.backend.toLowerCase().includes(needle) ||
            stateMeta[row.state].label.toLowerCase().includes(needle),
        )
      : agents;
    return sortAnalyticsAgents(list, sortKey, sortDesc);
  }, [agents, search, sortKey, sortDesc]);

  const handleSort = (key: AnalyticsSortKey) => {
    if (key === sortKey) {
      setSortDesc((d) => !d);
    } else {
      setSortKey(key);
      setSortDesc(key !== "name");
    }
  };

  return (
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
                      {row.lastActivity > 0 ? formatRelativeAge(row.lastActivity, nowMs) : "—"}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </Card>
  );
}

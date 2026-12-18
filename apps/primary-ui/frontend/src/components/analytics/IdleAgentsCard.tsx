import { Link } from "react-router-dom";

import { Card } from "@design-system/ui";

import { agentHref } from "../../lib/agents";
import type { AgentAnalyticsRow, AnalyticsWindow } from "../../lib/analytics";

export type IdleAgentsCardProps = {
  idleAgents: AgentAnalyticsRow[];
  windowChoice: AnalyticsWindow;
  periodLabel: string;
};

export function IdleAgentsCard({ idleAgents, windowChoice, periodLabel }: IdleAgentsCardProps) {
  return (
    <Card data-slot="analytics-never-run" className="gap-0 p-5">
      <h2 className="text-sm font-semibold">
        {windowChoice === "all" ? "Never run" : "No runs in range"} ({idleAgents.length})
      </h2>
      <p className="text-muted-foreground mt-0.5 text-xs">
        {windowChoice === "all"
          ? "Defined agents that have never been launched on this machine."
          : `Defined agents with zero runs during ${periodLabel.toLowerCase()}.`}
      </p>
      {idleAgents.length === 0 ? (
        <p className="text-muted-foreground mt-4 text-xs">
          Every defined agent ran during this period.
        </p>
      ) : (
        <div className="mt-4 flex flex-wrap gap-1.5">
          {idleAgents.map((agent) => (
            <Link
              key={agent.name}
              to={agentHref(agent.name)}
              className="rounded-md border bg-muted/40 px-2.5 py-1 font-mono text-xs transition-colors hover:border-primary/50 hover:bg-muted"
            >
              {agent.name}
            </Link>
          ))}
        </div>
      )}
    </Card>
  );
}

import { Activity } from "lucide-react";
import { Link } from "react-router-dom";

import { Badge, Button, Card } from "@design-system/ui";

import { agentHref } from "../../lib/agents";
import { formatDurationSecs, type BusyItem } from "../../lib/analytics";

export type RunningNowCardProps = {
  busyNow: BusyItem[];
  nowMs: number;
};

export function RunningNowCard({ busyNow, nowMs }: RunningNowCardProps) {
  if (busyNow.length === 0) return null;

  return (
    <Card data-slot="analytics-running-now" className="gap-0 p-0">
      <div className="flex items-center justify-between gap-2 border-b px-5 py-3.5">
        <h2 className="flex items-center gap-2 text-sm font-semibold">
          <Activity className="size-4 text-emerald-500" aria-hidden="true" />
          Running right now ({busyNow.length})
        </h2>
      </div>
      <ul className="divide-y">
        {busyNow.map((item) => (
          <li
            key={`${item.agent}:${item.runId ?? "session"}`}
            className="flex flex-wrap items-center justify-between gap-3 px-5 py-3 text-sm"
          >
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-2">
                <Badge variant="success">{item.session ? "Live session" : "Running"}</Badge>
                <Link
                  to={agentHref(item.agent)}
                  className="font-mono text-xs font-medium underline-offset-4 hover:underline"
                >
                  {item.agent}
                </Link>
                {item.project && <Badge variant="muted">{item.project}</Badge>}
              </div>
              <p className="text-muted-foreground mt-1 truncate text-xs">
                {item.task || "Interactive session"}
              </p>
            </div>
            <div className="flex items-center gap-3 text-xs text-muted-foreground tabular-nums">
              <span>
                {item.session || !item.startedAt
                  ? "Live now"
                  : `for ${formatDurationSecs((nowMs - item.startedAt) / 1000)}`}
              </span>
              {item.runId && (
                <Button asChild variant="outline" size="sm">
                  <Link to={`/chats/${encodeURIComponent(item.runId)}`}>Open</Link>
                </Button>
              )}
            </div>
          </li>
        ))}
      </ul>
    </Card>
  );
}

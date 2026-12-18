import { useMemo } from "react";

import { Badge, Card, cn } from "@design-system/ui";

import { formatMoney, type OutcomeBucket } from "../../lib/analytics";

export type RunOutcomesCardProps = {
  outcomes: OutcomeBucket[];
  periodLabel: string;
};

export function RunOutcomesCard({ outcomes, periodLabel }: RunOutcomesCardProps) {
  const totalOutcomes = useMemo(
    () => outcomes.reduce((acc, item) => acc + item.count, 0),
    [outcomes],
  );

  return (
    <Card data-slot="analytics-outcomes" className="gap-0 p-5">
      <h2 className="text-sm font-semibold">Run outcomes</h2>
      <p className="text-muted-foreground mt-0.5 text-xs">
        How finished runs ended ({periodLabel.toLowerCase()}).
      </p>
      {outcomes.length === 0 ? (
        <p className="text-muted-foreground mt-4 text-xs">
          No finished run outcomes in this range.
        </p>
      ) : (
        <ul className="mt-4 space-y-2.5">
          {outcomes.map((bucket) => {
            const pct = totalOutcomes > 0 ? Math.round((bucket.count / totalOutcomes) * 100) : 0;
            return (
              <li key={`${bucket.reason}:${bucket.isError}`} className="space-y-1 text-xs">
                <div className="flex items-center justify-between gap-2">
                  <span className="flex items-center gap-2 font-mono">
                    <span>{bucket.reason}</span>
                    {bucket.isError && <Badge variant="destructive">error</Badge>}
                  </span>
                  <span className="text-muted-foreground tabular-nums">
                    {bucket.count} ({pct}%)
                    {bucket.costMicroUsd > 0 ? ` · ${formatMoney(bucket.costMicroUsd)}` : ""}
                  </span>
                </div>
                <div className="bg-muted h-1.5 overflow-hidden rounded-full">
                  <div
                    style={{ width: `${pct}%` }}
                    className={cn(
                      "h-full rounded-full",
                      bucket.isError ? "bg-destructive/80" : "bg-primary/80",
                    )}
                  />
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </Card>
  );
}

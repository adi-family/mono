import { useMemo, useState } from "react";
import { Coins, LoaderCircle } from "lucide-react";

import { Card, cn } from "@design-system/ui";

import {
  cacheHitPercent,
  formatTokenCount,
  promptTokens,
  totalTokens,
  type LlmGroupDto,
  type LlmSummary,
} from "../../lib/analytics";

type TokenGroupTab = "models" | "providers" | "clients";

export type TokenUsageCardProps = {
  summary?: LlmSummary;
  loading: boolean;
  error: unknown;
  periodLabel: string;
};

export function TokenUsageCard({ summary, loading, error, periodLabel }: TokenUsageCardProps) {
  const [tab, setTab] = useState<TokenGroupTab>("models");

  const rows: LlmGroupDto[] = useMemo(() => {
    if (!summary) return [];
    const list =
      tab === "models" ? summary.models : tab === "providers" ? summary.providers : summary.clients;
    return [...list].sort((a, b) => totalTokens(b.tokens) - totalTokens(a.tokens));
  }, [summary, tab]);

  const maxBucketTokens = useMemo(() => {
    let max = 0;
    for (const bucket of summary?.buckets ?? []) {
      if (bucket.tokens > max) max = bucket.tokens;
    }
    return max;
  }, [summary?.buckets]);

  const totals = summary?.totals.tokens;
  const totalTok = totals ? totalTokens(totals) : 0;
  const promptTok = totals ? promptTokens(totals) : 0;
  const cacheHit = totals ? cacheHitPercent(totals) : null;

  return (
    <Card data-slot="analytics-tokens" className="gap-0 overflow-hidden p-0">
      <div className="flex flex-wrap items-center justify-between gap-3 border-b px-5 py-3.5">
        <div>
          <h2 className="flex items-center gap-2 text-sm font-semibold">
            <Coins className="text-muted-foreground size-4" aria-hidden="true" />
            Token usage
          </h2>
          <p className="text-muted-foreground mt-0.5 text-xs">
            Gateway-recorded LLM tokens ({periodLabel.toLowerCase()}).
            {summary && summary.matched > summary.read && (
              <>
                {" "}
                Showing latest {summary.read.toLocaleString()} of {summary.matched.toLocaleString()}{" "}
                calls.
              </>
            )}
          </p>
        </div>
        {loading && summary && (
          <LoaderCircle
            className="text-muted-foreground size-3.5 animate-spin"
            aria-label="Updating token usage"
          />
        )}
      </div>

      {loading && !summary ? (
        <p
          role="status"
          className="text-muted-foreground flex items-center gap-2 px-5 py-8 text-xs"
        >
          <LoaderCircle className="size-3.5 animate-spin" aria-hidden="true" />
          Loading token usage…
        </p>
      ) : error && !summary ? (
        <p role="alert" className="text-destructive px-5 py-6 text-xs">
          Couldn’t load token usage: {error instanceof Error ? error.message : "request failed."}
        </p>
      ) : summary && totals ? (
        <>
          <div className="grid divide-y sm:grid-cols-4 sm:divide-x sm:divide-y-0">
            <div className="p-4">
              <p className="text-muted-foreground text-xs font-medium">Total tokens</p>
              <p
                className="mt-1 text-xl font-semibold tabular-nums"
                title={totalTok.toLocaleString()}
              >
                {formatTokenCount(totalTok)}
              </p>
              <p className="text-muted-foreground mt-0.5 text-xs tabular-nums">
                {summary.totals.calls.toLocaleString()}{" "}
                {summary.totals.calls === 1 ? "call" : "calls"}
              </p>
            </div>
            <div className="p-4">
              <p className="text-muted-foreground text-xs font-medium">Prompt tokens</p>
              <p
                className="mt-1 text-xl font-semibold tabular-nums"
                title={promptTok.toLocaleString()}
              >
                {formatTokenCount(promptTok)}
              </p>
              <p className="text-muted-foreground mt-0.5 text-xs tabular-nums">
                {formatTokenCount(totals.input)} fresh · {formatTokenCount(totals.cache_write)}{" "}
                write
              </p>
            </div>
            <div className="p-4">
              <p className="text-muted-foreground text-xs font-medium">Output tokens</p>
              <p
                className="mt-1 text-xl font-semibold tabular-nums"
                title={totals.output.toLocaleString()}
              >
                {formatTokenCount(totals.output)}
              </p>
              <p className="text-muted-foreground mt-0.5 text-xs tabular-nums">
                {totalTok > 0 ? `${Math.round((totals.output * 100) / totalTok)}% of total` : "—"}
              </p>
            </div>
            <div className="p-4">
              <p className="text-muted-foreground text-xs font-medium">Cache hit rate</p>
              <p className="mt-1 text-xl font-semibold tabular-nums">
                {cacheHit !== null ? `${cacheHit}%` : "—"}
              </p>
              <p className="text-muted-foreground mt-0.5 text-xs tabular-nums">
                {formatTokenCount(totals.cached)} cached read
              </p>
            </div>
          </div>

          {summary.buckets.length > 0 && maxBucketTokens > 0 && (
            <div className="border-t px-5 py-4">
              <div className="flex h-24 items-end gap-1">
                {summary.buckets.map((bucket) => {
                  const pct =
                    maxBucketTokens > 0
                      ? Math.max(bucket.tokens > 0 ? 6 : 0, (bucket.tokens / maxBucketTokens) * 100)
                      : 0;
                  const when = new Date(bucket.at).toLocaleString();
                  return (
                    <div
                      key={bucket.at}
                      title={`${when}: ${formatTokenCount(bucket.tokens)} tokens · ${bucket.calls} calls`}
                      className="group flex h-full min-w-0 flex-1 items-end"
                    >
                      <div
                        style={{ height: `${pct}%` }}
                        className={cn(
                          "w-full rounded-t-xs transition-all",
                          bucket.tokens > 0
                            ? "bg-primary/75 group-hover:bg-primary"
                            : "bg-muted h-[2px]!",
                        )}
                      />
                    </div>
                  );
                })}
              </div>
              <div className="text-muted-foreground mt-1.5 flex items-center justify-between text-[11px]">
                <span>{new Date(summary.buckets[0].at).toLocaleDateString()}</span>
                <span>Peak: {formatTokenCount(maxBucketTokens)} tokens</span>
                <span>
                  {new Date(summary.buckets[summary.buckets.length - 1].at).toLocaleDateString()}
                </span>
              </div>
            </div>
          )}

          {summary.totals.calls > 0 && (
            <div className="border-t">
              <div className="flex items-center justify-between gap-2 px-5 py-2.5">
                <div
                  role="tablist"
                  aria-label="Token breakdown dimension"
                  className="bg-muted inline-flex items-center rounded-lg p-0.5 text-xs"
                >
                  {(
                    [
                      { value: "models", label: `Models (${summary.models.length})` },
                      { value: "providers", label: `Providers (${summary.providers.length})` },
                      { value: "clients", label: `Clients (${summary.clients.length})` },
                    ] as const
                  ).map((opt) => {
                    const active = tab === opt.value;
                    return (
                      <button
                        key={opt.value}
                        type="button"
                        role="tab"
                        aria-selected={active}
                        onClick={() => setTab(opt.value)}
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

              <div className="overflow-x-auto">
                <table className="w-full border-collapse text-xs">
                  <thead className="border-y bg-muted/30 text-muted-foreground">
                    <tr>
                      <th scope="col" className="px-5 py-2 text-left font-medium">
                        {tab === "models" ? "Model" : tab === "providers" ? "Provider" : "Client"}
                      </th>
                      <th scope="col" className="px-4 py-2 text-right font-medium">
                        Calls
                      </th>
                      <th scope="col" className="px-4 py-2 text-right font-medium">
                        Input
                      </th>
                      <th scope="col" className="px-4 py-2 text-right font-medium">
                        Cache read
                      </th>
                      <th scope="col" className="px-4 py-2 text-right font-medium">
                        Cache write
                      </th>
                      <th scope="col" className="px-4 py-2 text-right font-medium">
                        Output
                      </th>
                      <th scope="col" className="px-4 py-2 text-right font-medium">
                        Cache hit
                      </th>
                      <th scope="col" className="px-5 py-2 text-right font-medium">
                        Total
                      </th>
                    </tr>
                  </thead>
                  <tbody className="divide-y">
                    {rows.map((row) => {
                      const rowTotal = totalTokens(row.tokens);
                      const hit = cacheHitPercent(row.tokens);
                      return (
                        <tr key={row.name} className="hover:bg-muted/30 transition-colors">
                          <td className="px-5 py-2 font-mono font-medium">{row.name}</td>
                          <td className="px-4 py-2 text-right font-mono tabular-nums">
                            {row.calls.toLocaleString()}
                          </td>
                          <td
                            className="px-4 py-2 text-right font-mono tabular-nums"
                            title={row.tokens.input.toLocaleString()}
                          >
                            {formatTokenCount(row.tokens.input)}
                          </td>
                          <td
                            className="px-4 py-2 text-right font-mono tabular-nums"
                            title={row.tokens.cached.toLocaleString()}
                          >
                            {formatTokenCount(row.tokens.cached)}
                          </td>
                          <td
                            className="px-4 py-2 text-right font-mono tabular-nums"
                            title={row.tokens.cache_write.toLocaleString()}
                          >
                            {formatTokenCount(row.tokens.cache_write)}
                          </td>
                          <td
                            className="px-4 py-2 text-right font-mono tabular-nums"
                            title={row.tokens.output.toLocaleString()}
                          >
                            {formatTokenCount(row.tokens.output)}
                          </td>
                          <td className="text-muted-foreground px-4 py-2 text-right font-mono tabular-nums">
                            {hit !== null ? `${hit}%` : "—"}
                          </td>
                          <td
                            className="px-5 py-2 text-right font-mono font-medium tabular-nums"
                            title={rowTotal.toLocaleString()}
                          >
                            {formatTokenCount(rowTotal)}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </>
      ) : null}
    </Card>
  );
}

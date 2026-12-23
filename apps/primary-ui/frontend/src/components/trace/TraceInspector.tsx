import {
  AlertCircle,
  AlertTriangle,
  ArrowRight,
  Clock,
  Coins,
  ExternalLink,
  HelpCircle,
  Hourglass,
  MessageSquare,
  Wrench,
  X,
} from "lucide-react";

import { Badge, Button, cn } from "@design-system/ui";

import { formatTokenCount } from "../../lib/analytics";
import {
  formatTraceClock,
  formatTraceCost,
  formatTraceDuration,
  formatTraceOffset,
  type FlatTraceRow,
  type RunTrace,
  type TraceNode,
  type TraceSpan,
  type TraceStatus,
  type TraceTool,
} from "../../lib/run-trace";

export interface TraceInspectorProps {
  trace: RunTrace;
  row: FlatTraceRow;
  source?: string;
  onClose: () => void;
  onSelectRow: (rowId: string) => void;
  onOpenChat: (agent: string, runId: string) => void;
}

function statusBadgeVariant(
  status: TraceStatus | string,
): "default" | "secondary" | "destructive" | "outline" {
  switch (status) {
    case "error":
      return "destructive";
    case "running":
      return "default";
    case "waiting":
    case "warning":
      return "secondary";
    default:
      return "outline";
  }
}

function StatusPill({ status }: { status: string }) {
  return (
    <Badge
      variant={statusBadgeVariant(status)}
      className={cn(
        "text-[10px] capitalize",
        status === "waiting" &&
          "border-amber-500/40 bg-amber-500/15 text-amber-700 dark:text-amber-300",
        status === "warning" &&
          "border-amber-500/40 bg-amber-500/15 text-amber-700 dark:text-amber-300",
        status === "running" && "bg-sky-600 text-white",
        status === "completed" || status === "ok"
          ? "border-emerald-500/40 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300"
          : "",
      )}
    >
      {status}
    </Badge>
  );
}

function TimingGrid({
  startMs,
  endMs,
  traceStartMs,
  durationMs,
  extra,
}: {
  startMs: number;
  endMs: number;
  traceStartMs: number;
  durationMs: number;
  extra?: Array<{ label: string; value: string }>;
}) {
  return (
    <dl className="bg-muted/35 grid grid-cols-2 gap-x-3 gap-y-2 rounded-lg border p-3 text-xs">
      <div>
        <dt className="text-muted-foreground text-[10px] uppercase tracking-wide">Duration</dt>
        <dd className="font-mono font-semibold tabular-nums">{formatTraceDuration(durationMs)}</dd>
      </div>
      <div>
        <dt className="text-muted-foreground text-[10px] uppercase tracking-wide">Offset</dt>
        <dd className="font-mono tabular-nums">{formatTraceOffset(startMs - traceStartMs)}</dd>
      </div>
      <div>
        <dt className="text-muted-foreground text-[10px] uppercase tracking-wide">Start</dt>
        <dd className="font-mono text-[11px] tabular-nums">{formatTraceClock(startMs, true)}</dd>
      </div>
      <div>
        <dt className="text-muted-foreground text-[10px] uppercase tracking-wide">End</dt>
        <dd className="font-mono text-[11px] tabular-nums">{formatTraceClock(endMs, true)}</dd>
      </div>
      {extra?.map((item) => (
        <div key={item.label}>
          <dt className="text-muted-foreground text-[10px] uppercase tracking-wide">
            {item.label}
          </dt>
          <dd className="font-mono text-[11px] tabular-nums">{item.value}</dd>
        </div>
      ))}
    </dl>
  );
}

function NodeInspectorBody({
  trace,
  node,
  onSelectRow,
}: {
  trace: RunTrace;
  node: TraceNode;
  onSelectRow: (rowId: string) => void;
}) {
  const children = trace.nodes.filter((n) => n.parent_id === node.id);
  const nodeProblems = trace.problems.filter((p) => p.node_id === node.id);
  const cost = formatTraceCost(node.cost_micro_usd);

  const extra: Array<{ label: string; value: string }> = [
    { label: "Active work", value: formatTraceDuration(node.active_ms) },
    { label: "Waiting", value: formatTraceDuration(node.wait_ms) },
  ];
  if (node.idle_ms > 0) {
    extra.push({ label: "Idle", value: formatTraceDuration(node.idle_ms) });
  }
  if (cost) {
    extra.push({ label: "Cost", value: cost });
  }
  if (node.input_tokens != null || node.output_tokens != null) {
    extra.push({
      label: "Tokens",
      value: `${formatTokenCount(node.input_tokens ?? 0)} in / ${formatTokenCount(node.output_tokens ?? 0)} out`,
    });
  }

  return (
    <div className="space-y-4">
      <TimingGrid
        startMs={node.start_ms}
        endMs={node.end_ms}
        traceStartMs={trace.start_ms}
        durationMs={node.duration_ms}
        extra={extra}
      />

      {nodeProblems.length > 0 && (
        <section className="space-y-1.5">
          <h4 className="text-destructive flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wide">
            <AlertCircle className="size-3.5" aria-hidden="true" />
            Problems ({nodeProblems.length})
          </h4>
          <div className="space-y-1.5">
            {nodeProblems.map((prob) => (
              <button
                key={prob.id}
                type="button"
                onClick={() => onSelectRow(prob.span_id ?? prob.node_id)}
                className={cn(
                  "w-full rounded-lg border px-2.5 py-2 text-left text-xs transition-colors",
                  prob.severity === "error"
                    ? "border-destructive/40 bg-destructive/5 hover:bg-destructive/10"
                    : "border-amber-500/40 bg-amber-500/5 hover:bg-amber-500/10",
                )}
              >
                <p className="font-medium">{prob.title}</p>
                {prob.detail && (
                  <p className="text-muted-foreground mt-0.5 line-clamp-3 break-words text-[11px]">
                    {prob.detail}
                  </p>
                )}
              </button>
            ))}
          </div>
        </section>
      )}

      <section className="space-y-1.5 text-xs">
        <h4 className="text-muted-foreground text-[11px] font-semibold uppercase tracking-wide">
          Metadata
        </h4>
        <div className="space-y-1 rounded-lg border p-2.5 text-[11px]">
          <div className="flex justify-between gap-2">
            <span className="text-muted-foreground">Agent</span>
            <span className="font-mono font-medium">{node.agent}</span>
          </div>
          <div className="flex justify-between gap-2">
            <span className="text-muted-foreground">Run ID</span>
            <span className="truncate font-mono">{node.run_id}</span>
          </div>
          <div className="flex justify-between gap-2">
            <span className="text-muted-foreground">Backend</span>
            <span className="font-mono">{node.backend || "—"}</span>
          </div>
          <div className="flex justify-between gap-2">
            <span className="text-muted-foreground">Launched by</span>
            <span className="font-mono">{node.launched_by || "unknown"}</span>
          </div>
          <div className="flex justify-between gap-2">
            <span className="text-muted-foreground">Turns / Tools</span>
            <span className="font-mono tabular-nums">
              {node.turn_count} turns · {node.tool_count} tools
            </span>
          </div>
          {node.terminal_reason && (
            <div className="flex justify-between gap-2">
              <span className="text-muted-foreground">Exit reason</span>
              <span className="font-mono">{node.terminal_reason}</span>
            </div>
          )}
        </div>
      </section>

      {node.result_head && (
        <section className="space-y-1">
          <h4 className="text-muted-foreground text-[11px] font-semibold uppercase tracking-wide">
            Result preview
          </h4>
          <p className="bg-muted/30 rounded-lg border p-2.5 text-xs break-words whitespace-pre-wrap">
            {node.result_head}
          </p>
        </section>
      )}

      {children.length > 0 && (
        <section className="space-y-1.5">
          <h4 className="text-muted-foreground text-[11px] font-semibold uppercase tracking-wide">
            Spawned chats ({children.length})
          </h4>
          <div className="space-y-1">
            {children.map((child) => (
              <button
                key={child.id}
                type="button"
                onClick={() => onSelectRow(child.id)}
                className="hover:bg-muted/50 flex w-full items-center justify-between gap-2 rounded-lg border px-2.5 py-1.5 text-left text-xs transition-colors"
              >
                <div className="min-w-0">
                  <p className="truncate font-medium">
                    <span className="font-mono">{child.agent}</span> · {child.title}
                  </p>
                  <p className="text-muted-foreground text-[11px] tabular-nums">
                    {formatTraceOffset(child.start_ms - trace.start_ms)} ·{" "}
                    {formatTraceDuration(child.duration_ms)}
                  </p>
                </div>
                <StatusPill status={child.status} />
              </button>
            ))}
          </div>
        </section>
      )}
    </div>
  );
}

function SpanInspectorBody({
  trace,
  span,
  onSelectRow,
}: {
  trace: RunTrace;
  span: TraceSpan;
  onSelectRow: (rowId: string) => void;
}) {
  const extra: Array<{ label: string; value: string }> = [];
  if (span.engine_duration_ms != null) {
    extra.push({ label: "Engine active", value: formatTraceDuration(span.engine_duration_ms) });
  }
  if (span.num_rounds != null) {
    extra.push({ label: "LLM rounds", value: String(span.num_rounds) });
  }
  const cost = formatTraceCost(span.cost_micro_usd);
  if (cost) {
    extra.push({ label: "Cost", value: cost });
  }
  if (span.input_tokens != null || span.output_tokens != null) {
    extra.push({
      label: "Tokens",
      value: `${formatTokenCount(span.input_tokens ?? 0)} in / ${formatTokenCount(span.output_tokens ?? 0)} out`,
    });
  }
  if (span.await_cause) {
    extra.push({ label: "Await cause", value: span.await_cause });
  }
  if (span.answered_by) {
    extra.push({ label: "Answered by", value: span.answered_by });
  }

  const tools = span.tools ?? [];
  const events = span.events ?? [];

  return (
    <div className="space-y-4">
      <TimingGrid
        startMs={span.start_ms}
        endMs={span.end_ms}
        traceStartMs={trace.start_ms}
        durationMs={span.duration_ms}
        extra={extra}
      />

      {span.error && (
        <div
          role="alert"
          className="border-destructive/40 bg-destructive/5 text-destructive rounded-lg border p-2.5 text-xs"
        >
          <p className="font-semibold">Error</p>
          <p className="mt-0.5 break-words">{span.error}</p>
        </div>
      )}

      {(span.check_broken || span.check_fails) && (
        <div className="rounded-lg border border-amber-500/40 bg-amber-500/10 p-2.5 text-xs text-amber-800 dark:text-amber-200">
          {span.check_broken ? (
            <p className="font-medium">
              Await check command failed to execute {span.check_broken}x
            </p>
          ) : null}
          {span.check_fails ? (
            <p className="font-medium">Await check returned not-yet {span.check_fails}x</p>
          ) : null}
        </div>
      )}

      {span.target_node_id && (
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="w-full justify-between"
          onClick={() => onSelectRow(span.target_node_id!)}
        >
          <span className="truncate">Jump to {span.target_node_id}</span>
          <ArrowRight className="size-3.5 shrink-0" aria-hidden="true" />
        </Button>
      )}

      {span.detail && (
        <section className="space-y-1">
          <h4 className="text-muted-foreground text-[11px] font-semibold uppercase tracking-wide">
            Details
          </h4>
          <p className="bg-muted/30 rounded-lg border p-2.5 text-xs break-words whitespace-pre-wrap">
            {span.detail}
          </p>
        </section>
      )}

      {span.prompt_preview && span.prompt_preview !== span.detail && (
        <section className="space-y-1">
          <h4 className="text-muted-foreground text-[11px] font-semibold uppercase tracking-wide">
            Prompt
          </h4>
          <p className="bg-muted/30 rounded-lg border p-2.5 text-xs break-words whitespace-pre-wrap">
            {span.prompt_preview}
          </p>
        </section>
      )}

      {span.answer_preview && (
        <section className="space-y-1">
          <h4 className="text-muted-foreground text-[11px] font-semibold uppercase tracking-wide">
            Response preview
          </h4>
          <p className="bg-muted/30 rounded-lg border p-2.5 text-xs break-words whitespace-pre-wrap">
            {span.answer_preview}
          </p>
        </section>
      )}

      {events.length > 0 && (
        <section className="space-y-1.5">
          <h4 className="text-muted-foreground text-[11px] font-semibold uppercase tracking-wide">
            Platform events ({events.length})
          </h4>
          <div className="space-y-1">
            {events.map((ev, idx) => (
              <div
                key={`${ev.event_type}:${idx}`}
                className="flex items-center justify-between gap-2 rounded-lg border px-2.5 py-1.5 text-xs"
              >
                <div className="min-w-0">
                  <p className="truncate font-medium">{ev.name}</p>
                  <p className="text-muted-foreground font-mono text-[10px]">
                    {ev.event_type} · {ev.estimated ? "~" : ""}
                    {formatTraceOffset(ev.at_ms - trace.start_ms)}
                  </p>
                </div>
                {ev.target_node_id && (
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    className="h-6 px-2 text-[11px]"
                    onClick={() => onSelectRow(ev.target_node_id!)}
                  >
                    Go
                    <ArrowRight className="ml-1 size-3" aria-hidden="true" />
                  </Button>
                )}
              </div>
            ))}
          </div>
        </section>
      )}

      {tools.length > 0 && (
        <section className="space-y-1.5">
          <h4 className="text-muted-foreground text-[11px] font-semibold uppercase tracking-wide">
            Tool calls ({tools.length})
          </h4>
          <div className="space-y-1">
            {tools.map((tool) => (
              <button
                key={tool.id}
                type="button"
                onClick={() => onSelectRow(tool.id)}
                className={cn(
                  "hover:bg-muted/50 flex w-full items-start justify-between gap-2 rounded-lg border px-2.5 py-1.5 text-left text-xs transition-colors",
                  tool.status === "error" && "border-destructive/40 bg-destructive/5",
                )}
              >
                <div className="min-w-0">
                  <p className="truncate font-mono text-[11px] font-medium">{tool.name}</p>
                  {tool.input && (
                    <p className="text-muted-foreground truncate text-[11px]">{tool.input}</p>
                  )}
                </div>
                <StatusPill status={tool.status} />
              </button>
            ))}
          </div>
        </section>
      )}
    </div>
  );
}

function ToolInspectorBody({ trace, tool }: { trace: RunTrace; tool: TraceTool }) {
  return (
    <div className="space-y-4">
      <TimingGrid
        startMs={tool.start_ms}
        endMs={tool.end_ms}
        traceStartMs={trace.start_ms}
        durationMs={Math.max(0, tool.end_ms - tool.start_ms)}
        extra={[
          { label: "Call order", value: `#${tool.index + 1}` },
          { label: "Timing", value: tool.estimated ? "Estimated in turn" : "Exact" },
        ]}
      />

      {tool.estimated && (
        <p className="text-muted-foreground text-[11px]">
          This backend reports turn-level duration rather than per-tool timestamps, so tool bar
          positions are evenly proportioned within the parent turn.
        </p>
      )}

      <section className="space-y-1">
        <h4 className="text-muted-foreground text-[11px] font-semibold uppercase tracking-wide">
          Input
        </h4>
        <pre className="bg-muted/40 max-h-48 overflow-auto rounded-lg border p-2.5 font-mono text-[11px] break-all whitespace-pre-wrap">
          {tool.input || "(empty)"}
        </pre>
      </section>

      {tool.output_preview && (
        <section className="space-y-1">
          <h4 className="text-muted-foreground text-[11px] font-semibold uppercase tracking-wide">
            Output preview
          </h4>
          <pre
            className={cn(
              "max-h-56 overflow-auto rounded-lg border p-2.5 font-mono text-[11px] break-all whitespace-pre-wrap",
              tool.status === "error"
                ? "border-destructive/40 bg-destructive/5 text-destructive"
                : "bg-muted/40",
            )}
          >
            {tool.output_preview}
          </pre>
        </section>
      )}
    </div>
  );
}

export function TraceInspector({
  trace,
  row,
  onClose,
  onSelectRow,
  onOpenChat,
}: TraceInspectorProps) {
  const headerIcon =
    row.rowType === "tool" ? (
      <Wrench className="text-muted-foreground size-4 shrink-0" aria-hidden="true" />
    ) : row.rowType === "span" ? (
      row.span.kind === "await" || row.span.kind === "queue_wait" ? (
        <Hourglass className="size-4 shrink-0 text-amber-500" aria-hidden="true" />
      ) : row.span.kind === "ask" ? (
        <HelpCircle className="size-4 shrink-0 text-violet-500" aria-hidden="true" />
      ) : row.span.kind === "idle" ? (
        <Clock className="text-muted-foreground size-4 shrink-0" aria-hidden="true" />
      ) : (
        <MessageSquare className="size-4 shrink-0 text-emerald-500" aria-hidden="true" />
      )
    ) : row.node.status === "error" ? (
      <AlertTriangle className="text-destructive size-4 shrink-0" aria-hidden="true" />
    ) : (
      <Coins className="text-muted-foreground size-4 shrink-0" aria-hidden="true" />
    );

  const headline =
    row.rowType === "node"
      ? row.node.title
      : row.rowType === "span"
        ? row.span.label
        : row.tool.name;
  const status =
    row.rowType === "node"
      ? row.node.status
      : row.rowType === "span"
        ? row.span.status
        : row.tool.status;

  return (
    <aside
      data-slot="trace-inspector"
      aria-label="Operation details"
      className="bg-background flex h-full w-full shrink-0 flex-col border-t lg:w-88 lg:border-t-0 lg:border-l"
    >
      <header className="flex items-start justify-between gap-2 border-b px-4 py-3">
        <div className="min-w-0 space-y-1">
          <div className="flex flex-wrap items-center gap-1.5">
            {headerIcon}
            <span className="font-mono text-xs font-semibold">{row.node.agent}</span>
            <StatusPill status={status} />
          </div>
          <h3 className="line-clamp-2 text-xs font-medium">{headline}</h3>
        </div>
        <Button
          type="button"
          variant="ghost"
          size="icon"
          className="size-7 shrink-0"
          aria-label="Close inspector"
          onClick={onClose}
        >
          <X className="size-3.5" aria-hidden="true" />
        </Button>
      </header>

      <div className="flex-1 overflow-y-auto p-4">
        {row.rowType === "node" && (
          <NodeInspectorBody trace={trace} node={row.node} onSelectRow={onSelectRow} />
        )}
        {row.rowType === "span" && (
          <SpanInspectorBody trace={trace} span={row.span} onSelectRow={onSelectRow} />
        )}
        {row.rowType === "tool" && <ToolInspectorBody trace={trace} tool={row.tool} />}
      </div>

      <footer className="flex items-center justify-between gap-2 border-t px-4 py-2.5">
        <span className="text-muted-foreground truncate font-mono text-[11px]">
          {row.node.run_id}
        </span>
        <Button
          type="button"
          size="sm"
          variant="outline"
          onClick={() => onOpenChat(row.node.agent, row.node.run_id)}
        >
          <ExternalLink className="size-3.5" aria-hidden="true" />
          Open chat
        </Button>
      </footer>
    </aside>
  );
}

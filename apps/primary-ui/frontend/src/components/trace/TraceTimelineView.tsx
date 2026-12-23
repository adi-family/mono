import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import {
  AlertCircle,
  AlertTriangle,
  ChartGantt,
  ChevronDown,
  ChevronRight,
  Clock,
  ExternalLink,
  GitBranch,
  HelpCircle,
  Hourglass,
  Maximize2,
  MessageSquare,
  Minus,
  Plus,
  RefreshCw,
  Search,
  Wrench,
  X,
} from "lucide-react";
import { useNavigate } from "react-router-dom";

import { Badge, Button, Input, cn } from "@design-system/ui";

import { PageLoader } from "../PageLoader";
import { formatTokenCount } from "../../lib/analytics";
import { sourceName } from "../../lib/app-chat-sources";
import {
  computeBarGeometry,
  computeDependencyEdges,
  computeTimeTicks,
  flattenTraceRows,
  formatTraceClock,
  formatTraceCost,
  formatTraceDuration,
  formatTraceOffset,
  loadRunTrace,
  runTraceKey,
  type FlatTraceRow,
  type RunTrace,
  type TraceNode,
  type TraceProblem,
  type TraceSpan,
  type TraceStatus,
} from "../../lib/run-trace";
import { TraceInspector } from "./TraceInspector";

const ROW_HEIGHT = 36;
const MIN_ZOOM = 1;
const MAX_ZOOM = 24;

export interface TraceTimelineViewProps {
  runId: string;
  agent?: string;
  source?: string;
  /** Render close button (for modal/dialog usage). */
  onClose?: () => void;
  /** Optional action to open the trace in a full-page route. */
  onOpenFullPage?: () => void;
  /** Optional override when jumping to another conversation. */
  onOpenChat?: (agent: string, runId: string) => void;
  className?: string;
}

function spanBarColorClass(span: TraceSpan): string {
  if (span.status === "error") {
    return "bg-destructive/85 border-destructive text-destructive-foreground";
  }
  if (span.status === "running") {
    return "bg-sky-500 border-sky-600 text-white animate-pulse";
  }
  switch (span.kind) {
    case "turn":
      if (span.status === "warning") {
        return "bg-amber-500/85 border-amber-600 text-white";
      }
      return "bg-emerald-500/85 border-emerald-600 text-white";
    case "await":
    case "queue_wait":
      return "border-amber-500/70 bg-amber-500/25 text-amber-900 dark:text-amber-100";
    case "ask":
      return "border-violet-500/70 bg-violet-500/25 text-violet-900 dark:text-violet-100";
    case "idle":
      return "border-border border-dashed bg-muted/50 text-muted-foreground";
  }
}

function spanMiniSegmentClass(span: TraceSpan): string {
  if (span.status === "error") return "bg-destructive";
  if (span.status === "running") return "bg-sky-500";
  switch (span.kind) {
    case "turn":
      return span.status === "warning" ? "bg-amber-500" : "bg-emerald-500";
    case "await":
    case "queue_wait":
      return "bg-amber-400/75";
    case "ask":
      return "bg-violet-500/75";
    case "idle":
      return "bg-muted-foreground/25";
  }
}

function statusDotClass(status: TraceStatus | string): string {
  switch (status) {
    case "running":
      return "bg-sky-500 animate-pulse";
    case "waiting":
      return "bg-amber-500";
    case "warning":
      return "bg-amber-500";
    case "error":
      return "bg-destructive";
    case "completed":
    case "ok":
      return "bg-emerald-500";
    default:
      return "bg-muted-foreground/60";
  }
}

const WAIT_STRIPE_BG = {
  backgroundImage:
    "repeating-linear-gradient(-45deg, transparent, transparent 4px, rgba(0,0,0,0.08) 4px, rgba(0,0,0,0.08) 8px)",
};

export function TraceTimelineView({
  runId,
  agent,
  source,
  onClose,
  onOpenFullPage,
  onOpenChat,
  className,
}: TraceTimelineViewProps) {
  const navigate = useNavigate();
  const [includeAncestors, setIncludeAncestors] = useState(true);
  const [expandedNodes, setExpandedNodes] = useState<Set<string>>(() => new Set());
  const [expandedTurns, setExpandedTurns] = useState<Set<string>>(() => new Set());
  const [selectedRowId, setSelectedRowId] = useState<string | null>(null);
  const [showTurns, setShowTurns] = useState(true);
  const [showWaits, setShowWaits] = useState(true);
  const [showIdle, setShowIdle] = useState(true);
  const [problemsOnly, setProblemsOnly] = useState(false);
  const [showProblemsPanel, setShowProblemsPanel] = useState(true);
  const [searchQuery, setSearchQuery] = useState("");
  const [timeMode, setTimeMode] = useState<"relative" | "clock">("relative");
  const [zoom, setZoom] = useState(1);
  const [hoverX, setHoverX] = useState<number | null>(null);

  const trackViewportRef = useRef<HTMLDivElement>(null);
  const rowsScrollRef = useRef<HTMLDivElement>(null);
  const [viewportWidth, setViewportWidth] = useState(720);
  const initializedTraceKeyRef = useRef<string>("");

  const traceQuery = useQuery({
    queryKey: runTraceKey(source, agent, runId, includeAncestors),
    queryFn: ({ signal }) => loadRunTrace({ agent, runId, source, includeAncestors }, signal),
    refetchInterval: (query) => (query.state.data?.live ? 3_000 : false),
  });

  const trace = traceQuery.data;

  // Measure timeline viewport width.
  useEffect(() => {
    const el = trackViewportRef.current;
    if (!el) return;
    const update = () => {
      const w = el.clientWidth;
      if (w > 0) setViewportWidth(w);
    };
    update();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, [trace?.root_run_id]);

  // On initial load of a trace, auto-expand root + focused node (or all nodes if small tree).
  useEffect(() => {
    if (!trace) return;
    const key = `${trace.root_agent}/${trace.root_run_id}:${trace.focus_run_id}:${includeAncestors}`;
    if (initializedTraceKeyRef.current === key) return;
    initializedTraceKeyRef.current = key;

    const initialExpanded = new Set<string>();
    if (trace.nodes.length <= 6) {
      for (const n of trace.nodes) initialExpanded.add(n.id);
    } else {
      for (const n of trace.nodes) {
        if (n.depth === 0 || n.is_focus || n.error_count > 0) {
          initialExpanded.add(n.id);
        }
      }
    }
    setExpandedNodes(initialExpanded);
    setExpandedTurns(new Set());
    const focusNode = trace.nodes.find((n) => n.is_focus) ?? trace.nodes[0];
    setSelectedRowId(focusNode?.id ?? null);
    setZoom(1);
  }, [trace, includeAncestors]);

  // Ctrl/Cmd + wheel zoom on the timeline area.
  useEffect(() => {
    const el = trackViewportRef.current;
    if (!el) return;
    const onWheel = (ev: WheelEvent) => {
      if (!ev.ctrlKey && !ev.metaKey) return;
      ev.preventDefault();
      const factor = Math.exp(-ev.deltaY * 0.003);
      setZoom((prev) => Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, prev * factor)));
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, []);

  const rows = useMemo(() => {
    if (!trace) return [];
    return flattenTraceRows(trace, {
      expandedNodes,
      expandedTurns,
      showTurns,
      showWaits,
      showIdle,
      problemsOnly,
      searchQuery,
    });
  }, [
    trace,
    expandedNodes,
    expandedTurns,
    showTurns,
    showWaits,
    showIdle,
    problemsOnly,
    searchQuery,
  ]);

  const selectedRow = useMemo(
    () => (selectedRowId ? (rows.find((r) => r.id === selectedRowId) ?? null) : null),
    [rows, selectedRowId],
  );

  const trackWidthPx = Math.max(viewportWidth, Math.round(viewportWidth * zoom));
  const traceStartMs = trace?.start_ms ?? 0;
  const traceDurationMs = Math.max(1, (trace?.end_ms ?? 0) - traceStartMs);

  const ticks = useMemo(
    () => (trace ? computeTimeTicks(traceStartMs, traceDurationMs, trackWidthPx, timeMode) : []),
    [trace, traceStartMs, traceDurationMs, trackWidthPx, timeMode],
  );

  const edges = useMemo(
    () => (trace ? computeDependencyEdges(trace, rows, ROW_HEIGHT, trackWidthPx) : []),
    [trace, rows, trackWidthPx],
  );

  const toggleNode = useCallback((nodeId: string) => {
    setExpandedNodes((prev) => {
      const next = new Set(prev);
      if (next.has(nodeId)) next.delete(nodeId);
      else next.add(nodeId);
      return next;
    });
  }, []);

  const toggleTurn = useCallback((spanId: string) => {
    setExpandedTurns((prev) => {
      const next = new Set(prev);
      if (next.has(spanId)) next.delete(spanId);
      else next.add(spanId);
      return next;
    });
  }, []);

  const expandAll = useCallback(() => {
    if (!trace) return;
    setExpandedNodes(new Set(trace.nodes.map((n) => n.id)));
  }, [trace]);

  const collapseAll = useCallback(() => {
    setExpandedNodes(new Set());
    setExpandedTurns(new Set());
  }, []);

  const jumpToRow = useCallback(
    (targetId: string) => {
      if (!trace) return;
      // Ensure owning node (and turn, if tool) are expanded so the target row is visible.
      const nodeMatch = trace.nodes.find((n) => n.id === targetId);
      if (!nodeMatch) {
        for (const n of trace.nodes) {
          for (const s of n.spans) {
            if (s.id === targetId) {
              setExpandedNodes((prev) => new Set(prev).add(n.id));
              break;
            }
            if ((s.tools ?? []).some((t) => t.id === targetId)) {
              setExpandedNodes((prev) => new Set(prev).add(n.id));
              setExpandedTurns((prev) => new Set(prev).add(s.id));
              break;
            }
          }
        }
      }
      setSelectedRowId(targetId);
      requestAnimationFrame(() => {
        const el = rowsScrollRef.current?.querySelector<HTMLElement>(
          `[data-trace-row-id="${CSS.escape(targetId)}"]`,
        );
        el?.scrollIntoView({ block: "nearest", behavior: "smooth" });
      });
    },
    [trace],
  );

  const handleOpenChat = useCallback(
    (targetAgent: string, targetRunId: string) => {
      if (onOpenChat) {
        onOpenChat(targetAgent, targetRunId);
        return;
      }
      const href = `/chats/${encodeURIComponent(targetRunId)}${
        source ? `?node=${encodeURIComponent(source)}` : ""
      }`;
      onClose?.();
      navigate(href);
    },
    [navigate, onClose, onOpenChat, source],
  );

  const handleProblemClick = useCallback(
    (prob: TraceProblem) => {
      jumpToRow(prob.span_id ?? prob.node_id);
    },
    [jumpToRow],
  );

  const hoverTimestampLabel = useMemo(() => {
    if (hoverX === null || !trace) return null;
    const ratio = Math.max(0, Math.min(1, hoverX / Math.max(1, trackWidthPx)));
    const offsetMs = ratio * traceDurationMs;
    return timeMode === "clock"
      ? formatTraceClock(traceStartMs + offsetMs, true)
      : formatTraceOffset(offsetMs);
  }, [hoverX, trace, trackWidthPx, traceDurationMs, timeMode, traceStartMs]);

  const machineLabel = source ? sourceName(source) : "this machine";
  const allExpanded = Boolean(
    trace && expandedNodes.size >= trace.nodes.length && trace.nodes.length > 0,
  );

  return (
    <div
      data-slot="trace-timeline-view"
      className={cn("bg-background flex h-full min-h-0 w-full flex-col overflow-hidden", className)}
    >
      {/* Top header */}
      <header className="flex flex-wrap items-center justify-between gap-2 border-b px-4 py-2.5">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <ChartGantt className="text-brand size-4 shrink-0" aria-hidden="true" />
            <h2 className="truncate text-sm font-semibold tracking-tight">
              Execution Timeline
              {trace ? ` · ${trace.root_agent}` : agent ? ` · ${agent}` : ""}
            </h2>
            <Badge variant="outline" className="text-[10px]">
              {machineLabel}
            </Badge>
            {trace?.live && (
              <Badge className="bg-sky-600 text-[10px] text-white">
                <span className="mr-1 inline-block size-1.5 animate-pulse rounded-full bg-white" />
                Live
              </Badge>
            )}
            {trace?.truncated && (
              <Badge variant="secondary" className="text-[10px]">
                Tree truncated
              </Badge>
            )}
          </div>
          {trace && (
            <p className="text-muted-foreground mt-0.5 truncate text-xs">
              {trace.nodes[0]?.title}
              {trace.root_run_id !== trace.focus_run_id ? ` · Focused on ${trace.focus_agent}` : ""}
            </p>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="h-7 px-2.5 text-xs"
            onClick={() => setIncludeAncestors((v) => !v)}
            title={
              includeAncestors
                ? "Showing full ancestor-to-descendant tree — click to scope to this chat & its children"
                : "Scoped to this chat — click to include parent ancestors"
            }
          >
            <GitBranch className="size-3.5" aria-hidden="true" />
            {includeAncestors ? "Full tree" : "Subtree only"}
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="h-7 px-2 text-xs"
            disabled={traceQuery.isFetching}
            disabledReason="Refreshing trace…"
            onClick={() => void traceQuery.refetch()}
          >
            <RefreshCw
              className={cn("size-3.5", traceQuery.isFetching && "animate-spin")}
              aria-hidden="true"
            />
            Refresh
          </Button>
          {onOpenFullPage && (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="h-7 px-2 text-xs"
              onClick={onOpenFullPage}
              title="Open full page"
            >
              <ExternalLink className="size-3.5" aria-hidden="true" />
              Full page
            </Button>
          )}
          {onClose && (
            <Button
              type="button"
              variant="ghost"
              size="icon"
              className="size-7"
              aria-label="Close execution timeline"
              onClick={onClose}
            >
              <X className="size-4" aria-hidden="true" />
            </Button>
          )}
        </div>
      </header>

      {/* Loading / Error states */}
      {traceQuery.isPending && !trace ? (
        <div className="flex flex-1 items-center justify-center p-8">
          <PageLoader label="Building execution timeline…" />
        </div>
      ) : traceQuery.isError && !trace ? (
        <div role="alert" className="m-6 rounded-xl border p-6">
          <p className="text-sm font-medium">Couldn’t load execution timeline.</p>
          <p className="text-muted-foreground mt-1 text-xs">
            {traceQuery.error instanceof Error ? traceQuery.error.message : "The request failed."}
          </p>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="mt-4"
            onClick={() => void traceQuery.refetch()}
          >
            Try again
          </Button>
        </div>
      ) : trace ? (
        <>
          {/* Summary KPI Strip */}
          <div className="bg-muted/20 flex flex-wrap items-center gap-x-4 gap-y-2 border-b px-4 py-2 text-xs">
            <SummaryStat
              label="Wall time"
              value={formatTraceDuration(trace.summary.wall_ms)}
              strong
            />
            <SummaryStat
              label="Active"
              value={formatTraceDuration(trace.summary.active_ms)}
              dotClass="bg-emerald-500"
            />
            <SummaryStat
              label="Waiting"
              value={formatTraceDuration(trace.summary.wait_ms)}
              dotClass="bg-amber-500"
            />
            <SummaryStat label="Agents" value={String(trace.summary.total_nodes)} />
            <SummaryStat
              label="Ops"
              value={`${trace.summary.total_turns}t · ${trace.summary.total_tools} tools · ${trace.summary.total_awaits} awaits`}
            />
            {formatTraceCost(trace.summary.cost_micro_usd) && (
              <SummaryStat label="Cost" value={formatTraceCost(trace.summary.cost_micro_usd)!} />
            )}
            {trace.summary.input_tokens || trace.summary.output_tokens ? (
              <SummaryStat
                label="Tokens"
                value={`${formatTokenCount((trace.summary.input_tokens ?? 0) + (trace.summary.output_tokens ?? 0))}`}
              />
            ) : null}

            <div className="ml-auto flex items-center gap-1.5">
              {trace.problems.length > 0 ? (
                <button
                  type="button"
                  data-slot="trace-problems-toggle"
                  onClick={() => setShowProblemsPanel((v) => !v)}
                  className={cn(
                    "inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-xs font-medium transition-colors",
                    trace.summary.error_count > 0
                      ? "border-destructive/40 bg-destructive/10 text-destructive hover:bg-destructive/15"
                      : "border-amber-500/40 bg-amber-500/10 text-amber-700 hover:bg-amber-500/15 dark:text-amber-300",
                  )}
                >
                  {trace.summary.error_count > 0 ? (
                    <AlertCircle className="size-3.5" aria-hidden="true" />
                  ) : (
                    <AlertTriangle className="size-3.5" aria-hidden="true" />
                  )}
                  {trace.problems.length} {trace.problems.length === 1 ? "problem" : "problems"}
                  {showProblemsPanel ? (
                    <ChevronDown className="size-3" aria-hidden="true" />
                  ) : (
                    <ChevronRight className="size-3" aria-hidden="true" />
                  )}
                </button>
              ) : (
                <span className="inline-flex items-center gap-1.5 rounded-full border border-emerald-500/30 bg-emerald-500/10 px-2.5 py-0.5 text-[11px] font-medium text-emerald-700 dark:text-emerald-300">
                  No problems detected
                </span>
              )}
            </div>
          </div>

          {/* Problems triage bar */}
          {trace.problems.length > 0 && showProblemsPanel && (
            <div
              data-slot="trace-problems-bar"
              className="bg-destructive/[0.03] flex max-h-24 flex-wrap items-center gap-1.5 overflow-y-auto border-b px-4 py-2"
            >
              {trace.problems.map((prob) => (
                <button
                  key={prob.id}
                  type="button"
                  onClick={() => handleProblemClick(prob)}
                  title={prob.detail}
                  className={cn(
                    "inline-flex max-w-xs items-center gap-1.5 rounded-md border px-2 py-1 text-left text-[11px] transition-colors",
                    prob.severity === "error"
                      ? "border-destructive/35 bg-destructive/10 text-destructive hover:bg-destructive/20"
                      : "border-amber-500/35 bg-amber-500/10 text-amber-800 hover:bg-amber-500/20 dark:text-amber-200",
                  )}
                >
                  <span className="shrink-0 font-mono font-semibold">{prob.agent}</span>
                  <span className="truncate">{prob.title}</span>
                  <span className="shrink-0 font-mono opacity-75">
                    {formatTraceOffset(prob.at_ms - trace.start_ms)}
                  </span>
                </button>
              ))}
            </div>
          )}

          {/* Filter & Zoom Toolbar */}
          <div className="flex flex-wrap items-center justify-between gap-2 border-b px-4 py-2">
            <div className="flex flex-wrap items-center gap-1.5">
              <div className="relative w-48 sm:w-56">
                <Search
                  className="text-muted-foreground pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2"
                  aria-hidden="true"
                />
                <Input
                  type="search"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder="Filter agents, tools, errors…"
                  aria-label="Filter trace operations"
                  className="h-7 pl-8 text-xs"
                />
              </div>

              <FilterChip
                active={problemsOnly}
                tone="danger"
                onClick={() => setProblemsOnly((v) => !v)}
              >
                Problems only
              </FilterChip>
              <FilterChip active={showTurns} onClick={() => setShowTurns((v) => !v)}>
                Turns
              </FilterChip>
              <FilterChip active={showWaits} onClick={() => setShowWaits((v) => !v)}>
                Waits
              </FilterChip>
              <FilterChip active={showIdle} onClick={() => setShowIdle((v) => !v)}>
                Idle
              </FilterChip>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="h-7 px-2 text-xs"
                onClick={allExpanded ? collapseAll : expandAll}
              >
                {allExpanded ? "Collapse all" : "Expand all"}
              </Button>
            </div>

            <div className="flex flex-wrap items-center gap-1.5">
              {/* Compact legend */}
              <div className="text-muted-foreground mr-2 hidden items-center gap-2.5 text-[10px] xl:flex">
                <LegendDot color="bg-emerald-500" label="Turn" />
                <LegendDot color="bg-sky-500" label="Running" />
                <LegendDot color="bg-amber-500" label="Await" />
                <LegendDot color="bg-violet-500" label="Ask" />
                <LegendDot color="bg-destructive" label="Error" />
              </div>

              <Button
                type="button"
                variant="outline"
                size="sm"
                className="h-7 px-2 text-[11px]"
                onClick={() => setTimeMode((m) => (m === "relative" ? "clock" : "relative"))}
                title="Switch between relative offset and wall-clock timestamps"
              >
                <Clock className="size-3" aria-hidden="true" />
                {timeMode === "relative" ? "+0s" : "Clock"}
              </Button>

              <div className="inline-flex items-center rounded-md border">
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  className="size-7 rounded-r-none"
                  aria-label="Zoom out timeline"
                  disabled={zoom <= MIN_ZOOM}
                  disabledReason="Already zoomed out to fit."
                  onClick={() => setZoom((z) => Math.max(MIN_ZOOM, z / 1.5))}
                >
                  <Minus className="size-3.5" aria-hidden="true" />
                </Button>
                <span className="text-muted-foreground min-w-11 px-1.5 text-center font-mono text-[11px] tabular-nums">
                  {Math.round(zoom * 100)}%
                </span>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  className="size-7 rounded-l-none"
                  aria-label="Zoom in timeline"
                  disabled={zoom >= MAX_ZOOM}
                  disabledReason="Already at maximum zoom."
                  onClick={() => setZoom((z) => Math.min(MAX_ZOOM, z * 1.5))}
                >
                  <Plus className="size-3.5" aria-hidden="true" />
                </Button>
              </div>
              {zoom > 1 && (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="h-7 px-2 text-[11px]"
                  onClick={() => setZoom(1)}
                >
                  <Maximize2 className="size-3" aria-hidden="true" />
                  Fit
                </Button>
              )}
            </div>
          </div>

          {/* Main Waterfall + Inspector split */}
          <div className="flex min-h-0 flex-1 flex-col overflow-hidden lg:flex-row">
            {/* Waterfall body */}
            <div ref={rowsScrollRef} className="flex min-h-0 flex-1 flex-col overflow-y-auto">
              {rows.length === 0 ? (
                <div className="text-muted-foreground flex flex-1 flex-col items-center justify-center p-10 text-center text-xs">
                  <p className="text-foreground font-medium">No matching operations</p>
                  <p className="mt-1">Try clearing your search or filter toggles.</p>
                </div>
              ) : (
                <div className="flex min-w-0 flex-1">
                  {/* Left Tree Column */}
                  <div className="bg-background sticky left-0 z-20 w-64 shrink-0 border-r sm:w-80">
                    {/* Left header */}
                    <div className="bg-muted/40 text-muted-foreground sticky top-0 z-30 flex h-8 items-center justify-between border-b px-3 text-[11px] font-medium">
                      <span>Agent / Operation</span>
                      <span>Duration</span>
                    </div>

                    {/* Left rows */}
                    <div>
                      {rows.map((row) => (
                        <LeftTreeRow
                          key={row.id}
                          row={row}
                          selected={row.id === selectedRowId}
                          onSelect={() => setSelectedRowId(row.id)}
                          onToggleNode={toggleNode}
                          onToggleTurn={toggleTurn}
                        />
                      ))}
                    </div>
                  </div>

                  {/* Right Scrollable Timeline Track */}
                  <div
                    ref={trackViewportRef}
                    className="relative min-w-0 flex-1 overflow-x-auto"
                    onMouseMove={(ev) => {
                      const rect = ev.currentTarget.getBoundingClientRect();
                      const x = ev.clientX - rect.left + ev.currentTarget.scrollLeft;
                      setHoverX(x);
                    }}
                    onMouseLeave={() => setHoverX(null)}
                  >
                    <div style={{ width: `${trackWidthPx}px` }} className="relative min-w-full">
                      {/* Sticky Time Ruler */}
                      <div className="bg-muted/40 sticky top-0 z-20 h-8 border-b">
                        {ticks.map((tick) => (
                          <div
                            key={tick.offsetMs}
                            style={{ left: `${tick.xPx}px` }}
                            className="border-border/70 pointer-events-none absolute top-0 bottom-0 border-l pl-1"
                          >
                            <span className="text-muted-foreground font-mono text-[10px] leading-8 whitespace-nowrap tabular-nums">
                              {tick.label}
                            </span>
                          </div>
                        ))}
                        {hoverX !== null && hoverTimestampLabel && (
                          <div
                            style={{
                              left: `${Math.min(trackWidthPx - 64, Math.max(4, hoverX + 4))}px`,
                            }}
                            className="bg-foreground text-background pointer-events-none absolute top-1 z-30 rounded px-1.5 py-0.5 font-mono text-[10px] tabular-nums shadow"
                          >
                            {hoverTimestampLabel}
                          </div>
                        )}
                      </div>

                      {/* Timeline rows + gridlines + SVG dependency overlay */}
                      <div className="relative" style={{ height: `${rows.length * ROW_HEIGHT}px` }}>
                        {/* Vertical gridlines */}
                        {ticks.map((tick) => (
                          <div
                            key={`grid:${tick.offsetMs}`}
                            style={{ left: `${tick.xPx}px` }}
                            className="border-border/35 pointer-events-none absolute top-0 bottom-0 border-l"
                          />
                        ))}

                        {/* Hover crosshair line */}
                        {hoverX !== null && (
                          <div
                            style={{ left: `${hoverX}px` }}
                            className="bg-foreground/30 pointer-events-none absolute top-0 bottom-0 z-20 w-px"
                          />
                        )}

                        {/* SVG Spawn & Wake dependency arrows */}
                        {edges.length > 0 && (
                          <svg
                            aria-hidden="true"
                            width={trackWidthPx}
                            height={rows.length * ROW_HEIGHT}
                            className="pointer-events-none absolute inset-0 z-10 overflow-visible"
                          >
                            {edges.map((edge) => {
                              const isWake = edge.kind === "wake";
                              return (
                                <g key={edge.key}>
                                  <path
                                    d={edge.path}
                                    fill="none"
                                    stroke={isWake ? "#f59e0b" : "var(--primary, #f97316)"}
                                    strokeOpacity={isWake ? 0.55 : 0.65}
                                    strokeWidth={1.5}
                                    strokeDasharray={isWake ? "3 3" : undefined}
                                  />
                                  <circle
                                    cx={edge.x1}
                                    cy={edge.y1}
                                    r={2.5}
                                    fill={isWake ? "#f59e0b" : "var(--primary, #f97316)"}
                                  />
                                  <circle
                                    cx={edge.x2}
                                    cy={edge.y2}
                                    r={2.5}
                                    fill={isWake ? "#f59e0b" : "var(--primary, #f97316)"}
                                  />
                                </g>
                              );
                            })}
                          </svg>
                        )}

                        {/* Bar rows */}
                        {rows.map((row) => (
                          <TimelineBarRow
                            key={`bar:${row.id}`}
                            row={row}
                            trace={trace}
                            trackWidthPx={trackWidthPx}
                            selected={row.id === selectedRowId}
                            onSelect={() => setSelectedRowId(row.id)}
                          />
                        ))}
                      </div>
                    </div>
                  </div>
                </div>
              )}
            </div>

            {/* Right Inspector */}
            {selectedRow && (
              <TraceInspector
                trace={trace}
                row={selectedRow}
                source={source}
                onClose={() => setSelectedRowId(null)}
                onSelectRow={jumpToRow}
                onOpenChat={handleOpenChat}
              />
            )}
          </div>
        </>
      ) : null}
    </div>
  );
}

// ---- Subcomponents -------------------------------------------------------------------------

function SummaryStat({
  label,
  value,
  strong,
  dotClass,
}: {
  label: string;
  value: string;
  strong?: boolean;
  dotClass?: string;
}) {
  return (
    <div className="inline-flex items-center gap-1.5">
      {dotClass && <span className={cn("size-2 rounded-full", dotClass)} aria-hidden="true" />}
      <span className="text-muted-foreground">{label}:</span>
      <span
        className={cn(
          "font-mono tabular-nums",
          strong ? "text-foreground font-semibold" : "font-medium",
        )}
      >
        {value}
      </span>
    </div>
  );
}

function FilterChip({
  active,
  tone,
  onClick,
  children,
}: {
  active: boolean;
  tone?: "danger";
  onClick: () => void;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      aria-pressed={active}
      onClick={onClick}
      className={cn(
        "inline-flex h-7 items-center rounded-md border px-2 text-xs font-medium transition-colors",
        active
          ? tone === "danger"
            ? "border-destructive/50 bg-destructive/15 text-destructive"
            : "border-primary/40 bg-primary/10 text-foreground"
          : "text-muted-foreground hover:bg-muted/50 border-transparent",
      )}
    >
      {children}
    </button>
  );
}

function LegendDot({ color, label }: { color: string; label: string }) {
  return (
    <span className="inline-flex items-center gap-1">
      <span className={cn("size-2 rounded-sm", color)} aria-hidden="true" />
      {label}
    </span>
  );
}

function LeftTreeRow({
  row,
  selected,
  onSelect,
  onToggleNode,
  onToggleTurn,
}: {
  row: FlatTraceRow;
  selected: boolean;
  onSelect: () => void;
  onToggleNode: (nodeId: string) => void;
  onToggleTurn: (spanId: string) => void;
}) {
  const indentPx = 8 + row.depth * 14;

  const durationText =
    row.rowType === "node"
      ? formatTraceDuration(row.node.duration_ms)
      : row.rowType === "span"
        ? formatTraceDuration(row.span.duration_ms)
        : `${row.tool.estimated ? "~" : ""}${formatTraceDuration(Math.max(0, row.tool.end_ms - row.tool.start_ms))}`;

  return (
    <div
      data-trace-row-id={row.id}
      style={{ height: `${ROW_HEIGHT}px`, paddingLeft: `${indentPx}px` }}
      onClick={onSelect}
      role="button"
      tabIndex={0}
      onKeyDown={(e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          onSelect();
        }
      }}
      className={cn(
        "hover:bg-muted/40 flex cursor-pointer items-center justify-between gap-1.5 border-b pr-2.5 text-xs select-none transition-colors",
        selected && "bg-primary/10 hover:bg-primary/15",
        row.rowType === "node" && "font-medium",
        row.rowType === "node" && row.node.is_focus && !selected && "bg-brand/[0.04]",
      )}
    >
      <div className="flex min-w-0 flex-1 items-center gap-1">
        {row.rowType === "node" ? (
          <button
            type="button"
            aria-label={row.expanded ? `Collapse ${row.node.agent}` : `Expand ${row.node.agent}`}
            disabled={!row.hasVisibleSpans}
            onClick={(e) => {
              e.stopPropagation();
              if (row.hasVisibleSpans) onToggleNode(row.node.id);
            }}
            className={cn(
              "text-muted-foreground hover:text-foreground inline-flex size-4 shrink-0 items-center justify-center rounded",
              !row.hasVisibleSpans && "opacity-25",
            )}
          >
            {row.expanded ? (
              <ChevronDown className="size-3.5" aria-hidden="true" />
            ) : (
              <ChevronRight className="size-3.5" aria-hidden="true" />
            )}
          </button>
        ) : row.rowType === "span" && row.toolCount > 0 ? (
          <button
            type="button"
            aria-label={row.expanded ? "Collapse tool calls" : "Expand tool calls"}
            onClick={(e) => {
              e.stopPropagation();
              onToggleTurn(row.span.id);
            }}
            className="text-muted-foreground hover:text-foreground inline-flex size-4 shrink-0 items-center justify-center rounded"
          >
            {row.expanded ? (
              <ChevronDown className="size-3" aria-hidden="true" />
            ) : (
              <ChevronRight className="size-3" aria-hidden="true" />
            )}
          </button>
        ) : (
          <span className="inline-block size-4 shrink-0" aria-hidden="true" />
        )}

        {row.rowType === "node" && (
          <>
            <span
              className={cn("size-2 shrink-0 rounded-full", statusDotClass(row.node.status))}
              aria-hidden="true"
            />
            <span className="shrink-0 font-mono text-[11px] font-semibold">{row.node.agent}</span>
            <span className="text-muted-foreground truncate text-[11px] font-normal">
              {row.node.title}
            </span>
            {row.node.is_focus && (
              <Badge variant="outline" className="h-4 shrink-0 px-1 text-[9px]">
                here
              </Badge>
            )}
            {row.problemCount > 0 && (
              <Badge variant="destructive" className="h-4 shrink-0 px-1 text-[9px]">
                {row.problemCount}
              </Badge>
            )}
          </>
        )}

        {row.rowType === "span" && (
          <>
            {row.span.kind === "turn" ? (
              <MessageSquare className="size-3 shrink-0 text-emerald-500" aria-hidden="true" />
            ) : row.span.kind === "await" || row.span.kind === "queue_wait" ? (
              <Hourglass className="size-3 shrink-0 text-amber-500" aria-hidden="true" />
            ) : row.span.kind === "ask" ? (
              <HelpCircle className="size-3 shrink-0 text-violet-500" aria-hidden="true" />
            ) : (
              <Clock className="text-muted-foreground size-3 shrink-0" aria-hidden="true" />
            )}
            <span
              className={cn(
                "truncate text-[11px]",
                row.span.status === "error" && "text-destructive font-medium",
                row.span.kind === "idle" && "text-muted-foreground",
              )}
            >
              {row.span.label}
            </span>
            {row.toolCount > 0 && (
              <span className="text-muted-foreground bg-muted shrink-0 rounded px-1 font-mono text-[9px]">
                {row.toolCount}
              </span>
            )}
            {row.problemCount > 0 && (
              <AlertCircle className="text-destructive size-3 shrink-0" aria-hidden="true" />
            )}
          </>
        )}

        {row.rowType === "tool" && (
          <>
            <Wrench
              className={cn(
                "size-3 shrink-0",
                row.tool.status === "error"
                  ? "text-destructive"
                  : row.tool.status === "unanswered"
                    ? "text-amber-500"
                    : "text-muted-foreground",
              )}
              aria-hidden="true"
            />
            <span
              className={cn(
                "shrink-0 font-mono text-[11px]",
                row.tool.status === "error" && "text-destructive font-medium",
              )}
            >
              {row.tool.name}
            </span>
            {row.tool.input && (
              <span className="text-muted-foreground truncate text-[10px]">{row.tool.input}</span>
            )}
          </>
        )}
      </div>

      <span className="text-muted-foreground shrink-0 font-mono text-[10px] tabular-nums">
        {durationText}
      </span>
    </div>
  );
}

function TimelineBarRow({
  row,
  trace,
  trackWidthPx,
  selected,
  onSelect,
}: {
  row: FlatTraceRow;
  trace: RunTrace;
  trackWidthPx: number;
  selected: boolean;
  onSelect: () => void;
}) {
  const traceStartMs = trace.start_ms;
  const traceDurationMs = Math.max(1, trace.end_ms - traceStartMs);

  return (
    <div
      style={{ height: `${ROW_HEIGHT}px` }}
      onClick={onSelect}
      className={cn(
        "hover:bg-muted/25 relative cursor-pointer border-b transition-colors",
        selected && "bg-primary/10 hover:bg-primary/15",
      )}
    >
      {row.rowType === "node" && (
        <NodeCompositeBar
          node={row.node}
          traceStartMs={traceStartMs}
          traceDurationMs={traceDurationMs}
          trackWidthPx={trackWidthPx}
        />
      )}

      {row.rowType === "span" && (
        <SpanBar
          span={row.span}
          traceStartMs={traceStartMs}
          traceDurationMs={traceDurationMs}
          trackWidthPx={trackWidthPx}
        />
      )}

      {row.rowType === "tool" && (
        <ToolBar
          row={row}
          traceStartMs={traceStartMs}
          traceDurationMs={traceDurationMs}
          trackWidthPx={trackWidthPx}
        />
      )}
    </div>
  );
}

function NodeCompositeBar({
  node,
  traceStartMs,
  traceDurationMs,
  trackWidthPx,
}: {
  node: TraceNode;
  traceStartMs: number;
  traceDurationMs: number;
  trackWidthPx: number;
}) {
  const env = computeBarGeometry(
    node.start_ms,
    node.end_ms,
    traceStartMs,
    traceDurationMs,
    trackWidthPx,
    6,
  );

  return (
    <>
      {/* Envelope bar representing the conversation's total lifetime */}
      <div
        title={`${node.agent} (${node.title}) · ${formatTraceDuration(node.duration_ms)} (active ${formatTraceDuration(node.active_ms)}, wait ${formatTraceDuration(node.wait_ms)})`}
        style={{ left: `${env.leftPx}px`, width: `${env.widthPx}px` }}
        className={cn(
          "bg-muted/70 border-border absolute top-2 bottom-2 overflow-hidden rounded border",
          node.status === "error" && "border-destructive/70",
          node.status === "running" && "border-sky-500/80",
        )}
      >
        {/* Inner colored slices showing active work vs waiting at a glance */}
        {node.spans.map((span) => {
          const seg = computeBarGeometry(
            span.start_ms,
            span.end_ms,
            traceStartMs,
            traceDurationMs,
            trackWidthPx,
            2,
          );
          const relLeft = Math.max(0, seg.leftPx - env.leftPx);
          const relWidth = Math.max(2, Math.min(env.widthPx - relLeft, seg.widthPx));
          return (
            <div
              key={span.id}
              style={{ left: `${relLeft}px`, width: `${relWidth}px` }}
              className={cn("absolute top-0 bottom-0", spanMiniSegmentClass(span))}
            />
          );
        })}
      </div>

      {/* Duration label outside right of bar when room allows */}
      {env.leftPx + env.widthPx + 56 < trackWidthPx && (
        <span
          style={{ left: `${env.leftPx + env.widthPx + 6}px` }}
          className="text-muted-foreground pointer-events-none absolute top-1/2 -translate-y-1/2 font-mono text-[10px] whitespace-nowrap tabular-nums"
        >
          {formatTraceDuration(node.duration_ms)}
        </span>
      )}
    </>
  );
}

function SpanBar({
  span,
  traceStartMs,
  traceDurationMs,
  trackWidthPx,
}: {
  span: TraceSpan;
  traceStartMs: number;
  traceDurationMs: number;
  trackWidthPx: number;
}) {
  const geom = computeBarGeometry(
    span.start_ms,
    span.end_ms,
    traceStartMs,
    traceDurationMs,
    trackWidthPx,
    5,
  );
  const isWait = span.kind === "await" || span.kind === "ask" || span.kind === "queue_wait";
  const showLabelInside = geom.widthPx >= 64;

  return (
    <>
      <div
        title={`${span.label} · ${formatTraceDuration(span.duration_ms)}${span.error ? ` · ${span.error}` : ""}`}
        style={{
          left: `${geom.leftPx}px`,
          width: `${geom.widthPx}px`,
          ...(isWait ? WAIT_STRIPE_BG : {}),
        }}
        className={cn(
          "absolute top-2 bottom-2 flex items-center overflow-hidden rounded border px-1.5 text-[10px] font-medium",
          spanBarColorClass(span),
        )}
      >
        {showLabelInside && (
          <span className="truncate whitespace-nowrap">
            {span.label} · {formatTraceDuration(span.duration_ms)}
          </span>
        )}
      </div>

      {/* Platform event diamonds (e.g. agent.started) */}
      {(span.events ?? []).map((ev, idx) => {
        const x = (Math.max(0, ev.at_ms - traceStartMs) / traceDurationMs) * trackWidthPx;
        return (
          <div
            key={`${ev.event_type}:${idx}`}
            title={`${ev.name} (${formatTraceOffset(ev.at_ms - traceStartMs)})`}
            style={{ left: `${Math.max(0, Math.min(trackWidthPx - 6, x - 4))}px` }}
            className="bg-primary border-background absolute top-1/2 z-10 size-2 -translate-y-1/2 rotate-45 border"
          />
        );
      })}

      {!showLabelInside && geom.leftPx + geom.widthPx + 52 < trackWidthPx && (
        <span
          style={{ left: `${geom.leftPx + geom.widthPx + 6}px` }}
          className="text-muted-foreground pointer-events-none absolute top-1/2 -translate-y-1/2 font-mono text-[10px] whitespace-nowrap tabular-nums"
        >
          {formatTraceDuration(span.duration_ms)}
        </span>
      )}
    </>
  );
}

function ToolBar({
  row,
  traceStartMs,
  traceDurationMs,
  trackWidthPx,
}: {
  row: Extract<FlatTraceRow, { rowType: "tool" }>;
  traceStartMs: number;
  traceDurationMs: number;
  trackWidthPx: number;
}) {
  const { tool } = row;
  const geom = computeBarGeometry(
    tool.start_ms,
    tool.end_ms,
    traceStartMs,
    traceDurationMs,
    trackWidthPx,
    4,
  );
  const color =
    tool.status === "error"
      ? "bg-destructive/80 border-destructive text-destructive-foreground"
      : tool.status === "unanswered"
        ? "bg-amber-500/70 border-amber-600 text-white"
        : tool.status === "running"
          ? "bg-sky-500 border-sky-600 text-white animate-pulse"
          : "bg-emerald-500/55 border-emerald-600/70 text-emerald-950 dark:text-emerald-50";

  return (
    <div
      title={`${tool.name}(${tool.input}) · ${tool.status}${tool.estimated ? " (estimated timing)" : ""}`}
      style={{ left: `${geom.leftPx}px`, width: `${geom.widthPx}px` }}
      className={cn(
        "absolute top-2.5 bottom-2.5 flex items-center overflow-hidden rounded-sm border px-1 text-[10px]",
        color,
        tool.estimated && "border-dashed",
      )}
    >
      {geom.widthPx >= 52 && <span className="truncate font-mono">{tool.name}</span>}
    </div>
  );
}

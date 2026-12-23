import { settingsRequest } from "./agents";

export type TraceStatus = "running" | "waiting" | "completed" | "warning" | "error" | "stopped";

export type TraceSpanKind = "turn" | "await" | "ask" | "queue_wait" | "idle";

export interface TraceTool {
  id: string;
  index: number;
  name: string;
  input: string;
  status: "running" | "ok" | "error" | "unanswered" | string;
  output_preview?: string | null;
  start_ms: number;
  end_ms: number;
  estimated: boolean;
}

export interface TraceEvent {
  name: string;
  event_type: string;
  at_ms: number;
  estimated: boolean;
  target_node_id?: string | null;
  detail?: string | null;
}

export interface TraceSpan {
  id: string;
  kind: TraceSpanKind;
  label: string;
  detail?: string | null;
  status: TraceStatus;
  start_ms: number;
  end_ms: number;
  duration_ms: number;
  engine_duration_ms?: number | null;
  trigger?: string | null;
  turn_index?: number | null;
  num_rounds?: number | null;
  input_tokens?: number | null;
  output_tokens?: number | null;
  cost_micro_usd?: number | null;
  terminal_reason?: string | null;
  error?: string | null;
  prompt_preview?: string | null;
  answer_preview?: string | null;
  target_node_id?: string | null;
  await_id?: string | null;
  await_cause?: string | null;
  await_event?: string | null;
  check_fails?: number | null;
  check_broken?: number | null;
  ask_id?: string | null;
  answered_by?: string | null;
  tools?: TraceTool[];
  events?: TraceEvent[];
}

export interface TraceNode {
  id: string;
  agent: string;
  run_id: string;
  title: string;
  backend: string;
  launched_by: string;
  parent_id?: string | null;
  depth: number;
  is_focus: boolean;
  start_ms: number;
  end_ms: number;
  duration_ms: number;
  active_ms: number;
  wait_ms: number;
  idle_ms: number;
  status: TraceStatus;
  running: boolean;
  terminal_reason?: string | null;
  result_head?: string | null;
  cost_micro_usd?: number | null;
  input_tokens?: number | null;
  output_tokens?: number | null;
  turn_count: number;
  tool_count: number;
  error_count: number;
  child_count: number;
  spans: TraceSpan[];
}

export interface TraceLink {
  kind: "spawn" | "wake" | string;
  from_node_id: string;
  from_span_id?: string | null;
  to_node_id: string;
  to_span_id?: string | null;
  at_ms: number;
  label: string;
}

export interface TraceProblem {
  id: string;
  severity: "error" | "warning" | string;
  kind: string;
  node_id: string;
  span_id?: string | null;
  agent: string;
  run_id: string;
  at_ms: number;
  title: string;
  detail: string;
}

export interface TraceSummary {
  total_nodes: number;
  total_turns: number;
  total_tools: number;
  total_awaits: number;
  total_asks: number;
  error_count: number;
  warning_count: number;
  wall_ms: number;
  active_ms: number;
  wait_ms: number;
  idle_ms: number;
  cost_micro_usd?: number | null;
  input_tokens?: number | null;
  output_tokens?: number | null;
}

export interface RunTrace {
  focus_agent: string;
  focus_run_id: string;
  root_agent: string;
  root_run_id: string;
  start_ms: number;
  end_ms: number;
  now_ms: number;
  live: boolean;
  truncated: boolean;
  summary: TraceSummary;
  nodes: TraceNode[];
  links: TraceLink[];
  problems: TraceProblem[];
}

export interface LoadRunTraceOptions {
  agent?: string;
  runId: string;
  source?: string;
  includeAncestors?: boolean;
  maxNodes?: number;
}

export const runTraceKey = (
  source: string | undefined,
  agent: string | undefined,
  runId: string,
  includeAncestors = true,
) => ["run-trace", source ?? "", agent ?? "", runId, includeAncestors ? "full" : "sub"] as const;

export function loadRunTrace(
  options: LoadRunTraceOptions,
  signal?: AbortSignal,
): Promise<RunTrace> {
  return settingsRequest<RunTrace>(
    options.source,
    "/agents/run/trace",
    {
      name: options.agent ?? "",
      run_id: options.runId,
      include_ancestors: options.includeAncestors ?? true,
      ...(options.maxNodes ? { max_nodes: options.maxNodes } : {}),
    },
    signal,
  );
}

// ---- Formatting helpers --------------------------------------------------------------------

export function formatTraceDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "0ms";
  if (ms < 1_000) return `${Math.round(ms)}ms`;
  if (ms < 10_000) return `${(ms / 1_000).toFixed(2)}s`;
  if (ms < 60_000) return `${(ms / 1_000).toFixed(1)}s`;
  const totalSec = Math.round(ms / 1_000);
  const hours = Math.floor(totalSec / 3_600);
  const mins = Math.floor((totalSec % 3_600) / 60);
  const secs = totalSec % 60;
  if (hours > 0) {
    return mins > 0 ? `${hours}h ${mins}m` : `${hours}h`;
  }
  return secs > 0 ? `${mins}m ${secs}s` : `${mins}m`;
}

export function formatTraceOffset(offsetMs: number): string {
  const clamped = Math.max(0, offsetMs);
  if (clamped === 0) return "0s";
  return `+${formatTraceDuration(clamped)}`;
}

export function formatTraceClock(unixMs: number, includeMs = false): string {
  if (!Number.isFinite(unixMs) || unixMs <= 0) return "—";
  const d = new Date(unixMs);
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  const ss = String(d.getSeconds()).padStart(2, "0");
  if (!includeMs) return `${hh}:${mm}:${ss}`;
  const tenths = Math.floor(d.getMilliseconds() / 100);
  return `${hh}:${mm}:${ss}.${tenths}`;
}

export function formatTraceCost(microUsd?: number | null): string | null {
  if (microUsd == null || microUsd <= 0) return null;
  const usd = microUsd / 1_000_000;
  if (usd < 0.001) return "<$0.001";
  if (usd < 0.1) return `$${usd.toFixed(3)}`;
  return `$${usd.toFixed(2)}`;
}

// ---- Time ruler & bar geometry -------------------------------------------------------------

export interface TimeTick {
  offsetMs: number;
  xPx: number;
  label: string;
}

const NICE_STEP_MS = [
  50, 100, 250, 500, 1_000, 2_000, 5_000, 10_000, 15_000, 30_000, 60_000, 120_000, 300_000, 600_000,
  900_000, 1_800_000, 3_600_000, 7_200_000, 14_400_000, 21_600_000, 43_200_000, 86_400_000,
];

export function computeTimeTicks(
  traceStartMs: number,
  durationMs: number,
  trackWidthPx: number,
  mode: "relative" | "clock" = "relative",
): TimeTick[] {
  const safeDuration = Math.max(1, durationMs);
  const safeWidth = Math.max(100, trackWidthPx);
  const minSpacingPx = 88;
  const targetCount = Math.max(2, Math.floor(safeWidth / minSpacingPx));
  const rawStep = safeDuration / targetCount;

  let stepMs = NICE_STEP_MS[NICE_STEP_MS.length - 1];
  for (const candidate of NICE_STEP_MS) {
    if (candidate >= rawStep) {
      stepMs = candidate;
      break;
    }
  }
  while (safeDuration / stepMs > targetCount * 1.5) {
    stepMs *= 2;
  }

  const includeMs = stepMs < 1_000;
  const ticks: TimeTick[] = [];
  for (let offset = 0; offset <= safeDuration; offset += stepMs) {
    const xPx = (offset / safeDuration) * safeWidth;
    const label =
      mode === "clock"
        ? formatTraceClock(traceStartMs + offset, includeMs)
        : formatTraceOffset(offset);
    ticks.push({ offsetMs: offset, xPx, label });
    if (ticks.length > 200) break;
  }
  return ticks;
}

export interface BarGeometry {
  leftPx: number;
  widthPx: number;
}

export function computeBarGeometry(
  startMs: number,
  endMs: number,
  traceStartMs: number,
  traceDurationMs: number,
  trackWidthPx: number,
  minWidthPx = 4,
): BarGeometry {
  const safeDuration = Math.max(1, traceDurationMs);
  const safeWidth = Math.max(1, trackWidthPx);
  const relStart = Math.max(0, startMs - traceStartMs);
  const relEnd = Math.max(relStart, endMs - traceStartMs);
  const rawLeft = (relStart / safeDuration) * safeWidth;
  const rawRight = (relEnd / safeDuration) * safeWidth;
  const leftPx = Math.min(safeWidth - minWidthPx, Math.max(0, rawLeft));
  const widthPx = Math.max(minWidthPx, Math.min(safeWidth - leftPx, rawRight - rawLeft));
  return { leftPx, widthPx };
}

// ---- Tree flattening & filtering -----------------------------------------------------------

export type FlatTraceRow =
  | {
      rowType: "node";
      id: string;
      depth: number;
      node: TraceNode;
      expanded: boolean;
      hasVisibleSpans: boolean;
      problemCount: number;
    }
  | {
      rowType: "span";
      id: string;
      depth: number;
      node: TraceNode;
      span: TraceSpan;
      expanded: boolean;
      toolCount: number;
      problemCount: number;
    }
  | {
      rowType: "tool";
      id: string;
      depth: number;
      node: TraceNode;
      span: TraceSpan;
      tool: TraceTool;
    };

export interface FlattenTraceOptions {
  expandedNodes: ReadonlySet<string>;
  expandedTurns: ReadonlySet<string>;
  showTurns: boolean;
  showWaits: boolean;
  showIdle: boolean;
  problemsOnly: boolean;
  searchQuery: string;
}

function spanMatchesKindFilter(span: TraceSpan, opts: FlattenTraceOptions): boolean {
  switch (span.kind) {
    case "turn":
      return opts.showTurns;
    case "await":
    case "ask":
    case "queue_wait":
      return opts.showWaits;
    case "idle":
      return opts.showIdle;
  }
}

function textIncludes(haystack: string | null | undefined, needle: string): boolean {
  if (!haystack) return false;
  return haystack.toLowerCase().includes(needle);
}

function toolMatchesQuery(tool: TraceTool, query: string): boolean {
  return (
    textIncludes(tool.name, query) ||
    textIncludes(tool.input, query) ||
    textIncludes(tool.output_preview, query)
  );
}

function spanMatchesQuery(span: TraceSpan, query: string): boolean {
  if (
    textIncludes(span.label, query) ||
    textIncludes(span.detail, query) ||
    textIncludes(span.error, query) ||
    textIncludes(span.terminal_reason, query) ||
    textIncludes(span.prompt_preview, query) ||
    textIncludes(span.answer_preview, query) ||
    textIncludes(span.await_event, query)
  ) {
    return true;
  }
  return (span.tools ?? []).some((t) => toolMatchesQuery(t, query));
}

function nodeMatchesQuery(node: TraceNode, query: string): boolean {
  return (
    textIncludes(node.agent, query) ||
    textIncludes(node.title, query) ||
    textIncludes(node.run_id, query) ||
    textIncludes(node.backend, query) ||
    textIncludes(node.terminal_reason, query) ||
    textIncludes(node.result_head, query)
  );
}

export function flattenTraceRows(trace: RunTrace, opts: FlattenTraceOptions): FlatTraceRow[] {
  const query = opts.searchQuery.trim().toLowerCase();

  // Map problem counts by node_id and span_id for fast badges and `problemsOnly` filtering.
  const nodeProblemCounts = new Map<string, number>();
  const spanProblemCounts = new Map<string, number>();
  for (const p of trace.problems) {
    nodeProblemCounts.set(p.node_id, (nodeProblemCounts.get(p.node_id) ?? 0) + 1);
    if (p.span_id) {
      spanProblemCounts.set(p.span_id, (spanProblemCounts.get(p.span_id) ?? 0) + 1);
    }
  }

  // If problemsOnly or search is active, keep ancestor nodes of any matching descendant so the
  // hierarchy remains legible.
  const nodeById = new Map(trace.nodes.map((n) => [n.id, n]));
  const keptNodeIds = new Set<string>();

  for (const node of trace.nodes) {
    const hasProblem =
      (nodeProblemCounts.get(node.id) ?? 0) > 0 ||
      node.status === "error" ||
      node.status === "warning";
    const matchesProblemFilter = !opts.problemsOnly || hasProblem;
    const matchesSearch =
      !query || nodeMatchesQuery(node, query) || node.spans.some((s) => spanMatchesQuery(s, query));

    if (matchesProblemFilter && matchesSearch) {
      let cur: TraceNode | undefined = node;
      while (cur) {
        keptNodeIds.add(cur.id);
        cur = cur.parent_id ? nodeById.get(cur.parent_id) : undefined;
      }
    }
  }

  const rows: FlatTraceRow[] = [];

  for (const node of trace.nodes) {
    if (!keptNodeIds.has(node.id)) continue;

    const candidateSpans = node.spans.filter((span) => {
      if (!spanMatchesKindFilter(span, opts)) return false;
      if (opts.problemsOnly) {
        const spProb = spanProblemCounts.get(span.id) ?? 0;
        const hasErrTool = (span.tools ?? []).some(
          (t) => t.status === "error" || t.status === "unanswered",
        );
        if (spProb === 0 && !hasErrTool && span.status !== "error" && span.status !== "warning") {
          return false;
        }
      }
      if (query && !nodeMatchesQuery(node, query) && !spanMatchesQuery(span, query)) {
        return false;
      }
      return true;
    });

    const autoExpandForFilter = Boolean(query || opts.problemsOnly) && candidateSpans.length > 0;
    const nodeExpanded = autoExpandForFilter || opts.expandedNodes.has(node.id);

    rows.push({
      rowType: "node",
      id: node.id,
      depth: node.depth,
      node,
      expanded: nodeExpanded,
      hasVisibleSpans: candidateSpans.length > 0,
      problemCount: nodeProblemCounts.get(node.id) ?? 0,
    });

    if (!nodeExpanded) continue;

    for (const span of candidateSpans) {
      const allTools = span.tools ?? [];
      const visibleTools = allTools.filter((tool) => {
        if (opts.problemsOnly && tool.status !== "error" && tool.status !== "unanswered") {
          return false;
        }
        if (query && !nodeMatchesQuery(node, query) && !toolMatchesQuery(tool, query)) {
          return false;
        }
        return true;
      });
      const autoExpandTurn =
        Boolean((query || opts.problemsOnly) && visibleTools.length > 0) &&
        (opts.problemsOnly || allTools.some((t) => toolMatchesQuery(t, query)));
      const turnExpanded = autoExpandTurn || opts.expandedTurns.has(span.id);

      rows.push({
        rowType: "span",
        id: span.id,
        depth: node.depth + 1,
        node,
        span,
        expanded: turnExpanded,
        toolCount: allTools.length,
        problemCount: spanProblemCounts.get(span.id) ?? 0,
      });

      if (!turnExpanded) continue;

      const toolsToRender = opts.problemsOnly || query ? visibleTools : allTools;
      for (const tool of toolsToRender) {
        rows.push({
          rowType: "tool",
          id: tool.id,
          depth: node.depth + 2,
          node,
          span,
          tool,
        });
      }
    }
  }

  return rows;
}

// ---- SVG dependency connector geometry -----------------------------------------------------

export interface DependencyEdgeGeometry {
  key: string;
  kind: "spawn" | "wake" | string;
  path: string;
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  label: string;
}

export function computeDependencyEdges(
  trace: RunTrace,
  rows: FlatTraceRow[],
  rowHeightPx: number,
  trackWidthPx: number,
): DependencyEdgeGeometry[] {
  const rowIndexById = new Map<string, number>();
  rows.forEach((row, idx) => {
    rowIndexById.set(row.id, idx);
  });

  const traceDuration = Math.max(1, trace.end_ms - trace.start_ms);
  const xForMs = (ms: number) =>
    Math.max(0, Math.min(trackWidthPx, ((ms - trace.start_ms) / traceDuration) * trackWidthPx));

  const edges: DependencyEdgeGeometry[] = [];
  for (let i = 0; i < trace.links.length; i += 1) {
    const link = trace.links[i];
    const fromRowIdx =
      (link.from_span_id ? rowIndexById.get(link.from_span_id) : undefined) ??
      rowIndexById.get(link.from_node_id);
    const toRowIdx =
      (link.to_span_id ? rowIndexById.get(link.to_span_id) : undefined) ??
      rowIndexById.get(link.to_node_id);

    if (fromRowIdx === undefined || toRowIdx === undefined || fromRowIdx === toRowIdx) {
      continue;
    }

    const x1 = xForMs(link.at_ms);
    const y1 = fromRowIdx * rowHeightPx + rowHeightPx / 2;
    const x2 = x1;
    const y2 = toRowIdx * rowHeightPx + rowHeightPx / 2;
    const elbow = link.kind === "wake" ? -12 : 12;
    const midY = (y1 + y2) / 2;
    const path = `M ${x1.toFixed(1)} ${y1.toFixed(1)} C ${(x1 + elbow).toFixed(1)} ${midY.toFixed(1)}, ${(x2 + elbow).toFixed(1)} ${midY.toFixed(1)}, ${x2.toFixed(1)} ${y2.toFixed(1)}`;

    edges.push({
      key: `${link.kind}:${link.from_node_id}:${link.to_node_id}:${i}`,
      kind: link.kind,
      path,
      x1,
      y1,
      x2,
      y2,
      label: link.label,
    });
  }
  return edges;
}

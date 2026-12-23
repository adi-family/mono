import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import {
  ChartGantt,
  ChevronRight,
  ExternalLink,
  GitBranch,
  Maximize2,
  Minus,
  Plus,
  RefreshCw,
  RotateCcw,
} from "lucide-react";
import { useNavigate } from "react-router-dom";

import { Badge, Button, cn } from "@design-system/ui";

import { PageLoader } from "../components/PageLoader";

import { agentsKey, analyticsRunsKey, loadAgents, loadAnalyticsRuns } from "../lib/analytics";
import { useAnalyticsSource } from "../lib/analytics-source";
import { sourceName } from "../lib/app-chat-sources";
import {
  ARROW_SCALE,
  LABEL_SCALE,
  VIEWPORT_HOME,
  buildLiveGraph,
  edgeBezierPath,
  liveGraphSummary,
  viewportFit,
  viewportFitReadable,
  viewportZoomed,
  type LiveGraphMark,
  type LiveGraphNode,
  type Viewport,
} from "../lib/live-graph";

const ZOOM_PER_PX = 0.0015;
const LINE_PX = 16;
const CLICK_SLOP = 4;

function truncateLabel(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, Math.max(1, maxChars - 1))}…`;
}

function markColor(mark: LiveGraphMark): string | null {
  switch (mark) {
    case "running":
      return "var(--primary, #f97316)";
    case "waiting":
      return "var(--warning, #f59e0b)";
    case "failed":
      return "var(--destructive, #ef4444)";
    case "none":
      return null;
  }
}

export function LiveGraph() {
  const [source] = useAnalyticsSource();
  const machine = source ? sourceName(source) : "this machine";
  const navigate = useNavigate();

  const stageRef = useRef<HTMLDivElement>(null);
  const [stageSize, setStageSize] = useState({ width: 960, height: 600 });
  const [viewport, setViewport] = useState<Viewport>(VIEWPORT_HOME);
  const [focusId, setFocusId] = useState<string | null>(null);
  const [hoveredIdx, setHoveredIdx] = useState<number | null>(null);
  const [isPanning, setIsPanning] = useState(false);

  const fittedRef = useRef(false);
  const fitWholeRef = useRef(false);
  const dragRef = useRef<{ x: number; y: number; dragged: boolean } | null>(null);
  const lastDraggedRef = useRef(false);

  useEffect(() => {
    document.title = "Live Graph — ADI";
  }, []);

  useEffect(() => {
    setFocusId(null);
    setHoveredIdx(null);
    fittedRef.current = false;
    fitWholeRef.current = false;
  }, [source]);

  const agentsQuery = useQuery({
    queryKey: agentsKey(source),
    queryFn: loadAgents(source),
    refetchInterval: 15_000,
  });

  const runsQuery = useQuery({
    queryKey: analyticsRunsKey(source),
    queryFn: loadAnalyticsRuns(source),
    refetchInterval: 15_000,
  });

  const graph = useMemo(
    () => buildLiveGraph(agentsQuery.data?.agents ?? [], runsQuery.data, focusId),
    [agentsQuery.data, runsQuery.data, focusId],
  );

  // Track stage container size via ResizeObserver.
  useEffect(() => {
    const el = stageRef.current;
    if (!el) return;
    const measure = () => {
      const rect = el.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) {
        setStageSize({ width: rect.width, height: rect.height });
      }
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // Auto-fit when first loaded or when focus/fit was explicitly requested.
  useEffect(() => {
    if (fittedRef.current || graph.nodes.length === 0) return;
    if (stageSize.width <= 0 || stageSize.height <= 0) return;
    setViewport(
      fitWholeRef.current
        ? viewportFit(graph.extent, stageSize.width, stageSize.height)
        : viewportFitReadable(graph.extent, stageSize.width, stageSize.height, LABEL_SCALE),
    );
    fittedRef.current = true;
    fitWholeRef.current = false;
  }, [graph, stageSize]);

  // Smooth wheel zoom anchored at cursor (non-passive listener so preventDefault blocks scroll).
  useEffect(() => {
    const el = stageRef.current;
    if (!el) return;
    const onWheel = (ev: WheelEvent) => {
      ev.preventDefault();
      const rect = el.getBoundingClientRect();
      const sx = ev.clientX - rect.left;
      const sy = ev.clientY - rect.top;
      const dy =
        ev.deltaMode === WheelEvent.DOM_DELTA_LINE
          ? ev.deltaY * LINE_PX
          : ev.deltaMode === WheelEvent.DOM_DELTA_PAGE
            ? ev.deltaY * rect.height
            : ev.deltaY;
      const factor = Math.exp(-dy * ZOOM_PER_PX);
      setViewport((prev) => viewportZoomed(prev, rect.width, rect.height, sx, sy, factor));
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, []);

  const rootAt = useCallback((id: string | null) => {
    setFocusId(id);
    setHoveredIdx(null);
    fittedRef.current = false;
    fitWholeRef.current = false;
  }, []);

  const handleFitWhole = useCallback(() => {
    if (graph.nodes.length === 0) {
      setViewport(VIEWPORT_HOME);
      return;
    }
    setViewport(viewportFit(graph.extent, stageSize.width, stageSize.height));
  }, [graph.extent, graph.nodes.length, stageSize]);

  const handleResetView = useCallback(() => {
    setFocusId(null);
    setHoveredIdx(null);
    fittedRef.current = false;
    fitWholeRef.current = false;
    if (graph.nodes.length > 0) {
      setViewport(
        viewportFitReadable(graph.extent, stageSize.width, stageSize.height, LABEL_SCALE),
      );
      fittedRef.current = true;
    } else {
      setViewport(VIEWPORT_HOME);
    }
  }, [graph.extent, graph.nodes.length, stageSize]);

  const handleZoomStep = useCallback(
    (factor: number) => {
      setViewport((prev) =>
        viewportZoomed(
          prev,
          stageSize.width,
          stageSize.height,
          stageSize.width / 2,
          stageSize.height / 2,
          factor,
        ),
      );
    },
    [stageSize],
  );

  const handleNodeClick = useCallback(
    (node: LiveGraphNode) => {
      if (node.role === "focus") {
        rootAt(null);
      } else {
        rootAt(node.id);
      }
    },
    [rootAt],
  );

  const focusedNode = graph.focus !== null ? graph.nodes[graph.focus] : null;
  const focusedChat = focusedNode?.chat ?? null;
  const hoveredNode = hoveredIdx !== null ? graph.nodes[hoveredIdx] : null;

  const loading =
    (agentsQuery.isPending && !agentsQuery.data) || (runsQuery.isPending && !runsQuery.data);
  const failed =
    (agentsQuery.isError && !agentsQuery.data) || (runsQuery.isError && !runsQuery.data);
  const refreshing = agentsQuery.isFetching || runsQuery.isFetching;

  const showLabels = viewport.scale >= LABEL_SCALE;
  const showArrows = viewport.scale >= ARROW_SCALE;

  const tx = stageSize.width / 2 + viewport.panX;
  const ty = stageSize.height / 2 + viewport.panY;

  return (
    <main
      aria-label="Live Graph"
      className="flex h-[calc(100dvh-3.5rem)] min-h-[28rem] w-full flex-col px-4 py-4 sm:px-6"
    >
      {/* Header toolbar */}
      <header className="mb-3 flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <GitBranch className="text-muted-foreground size-4 shrink-0" aria-hidden="true" />
            <h1 className="text-lg font-semibold tracking-tight">Live Graph</h1>
            <Badge variant="outline" className="text-[11px]">
              {machine}
            </Badge>
          </div>
          <p
            data-slot="live-graph-status"
            className="text-muted-foreground mt-0.5 truncate text-xs"
          >
            {hoveredNode ? hoveredNode.meta : liveGraphSummary(graph)}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          <span className="text-muted-foreground mr-1 font-mono text-xs tabular-nums">
            {Math.round(viewport.scale * 100)}%
          </span>
          <Button
            type="button"
            variant="outline"
            size="icon"
            aria-label="Zoom out"
            onClick={() => handleZoomStep(0.8)}
          >
            <Minus className="size-3.5" aria-hidden="true" />
          </Button>
          <Button
            type="button"
            variant="outline"
            size="icon"
            aria-label="Zoom in"
            onClick={() => handleZoomStep(1.25)}
          >
            <Plus className="size-3.5" aria-hidden="true" />
          </Button>
          <Button type="button" variant="outline" size="sm" onClick={handleFitWhole}>
            <Maximize2 className="size-3.5" aria-hidden="true" />
            Fit
          </Button>
          <Button type="button" variant="outline" size="sm" onClick={handleResetView}>
            <RotateCcw className="size-3.5" aria-hidden="true" />
            Reset view
          </Button>
          {focusedChat && (
            <>
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => {
                  const params = new URLSearchParams();
                  if (source) params.set("node", source);
                  params.set("agent", focusedChat.agent);
                  const qs = params.toString();
                  navigate(
                    `/chats/${encodeURIComponent(focusedChat.runId)}/trace${qs ? `?${qs}` : ""}`,
                  );
                }}
              >
                <ChartGantt className="size-3.5" aria-hidden="true" />
                Timings
              </Button>
              <Button
                type="button"
                size="sm"
                onClick={() => {
                  const href = `/chats/${encodeURIComponent(focusedChat.runId)}${
                    source ? `?node=${encodeURIComponent(source)}` : ""
                  }`;
                  navigate(href);
                }}
              >
                <ExternalLink className="size-3.5" aria-hidden="true" />
                Open chat
              </Button>
            </>
          )}
          <Button
            type="button"
            variant="ghost"
            size="sm"
            disabled={refreshing}
            disabledReason="Refreshing runs…"
            onClick={() => {
              void agentsQuery.refetch();
              void runsQuery.refetch();
            }}
          >
            <RefreshCw
              className={cn("size-3.5", refreshing && "animate-spin")}
              aria-hidden="true"
            />
            Refresh
          </Button>
        </div>
      </header>

      {/* Parent breadcrumb trail when rooted on a subtree */}
      {graph.breadcrumbs.length > 0 && (
        <nav
          aria-label="Focused node ancestry"
          data-slot="live-graph-breadcrumbs"
          className="bg-muted/40 mb-2.5 flex flex-wrap items-center gap-1 rounded-lg border px-3 py-1.5 text-xs"
        >
          <button
            type="button"
            onClick={() => rootAt(null)}
            className="text-muted-foreground hover:text-foreground font-medium underline-offset-2 hover:underline"
          >
            All conversations
          </button>
          {graph.breadcrumbs.map((crumb, idx) => {
            const isCurrent = idx === graph.breadcrumbs.length - 1;
            return (
              <span key={crumb.id} className="inline-flex items-center gap-1">
                <ChevronRight className="text-muted-foreground size-3" aria-hidden="true" />
                {isCurrent ? (
                  <span className="text-foreground font-medium">
                    {truncateLabel(crumb.label, 36)}
                  </span>
                ) : (
                  <button
                    type="button"
                    onClick={() => rootAt(crumb.id)}
                    className="text-muted-foreground hover:text-foreground underline-offset-2 hover:underline"
                  >
                    {truncateLabel(crumb.label, 28)}
                  </button>
                )}
              </span>
            );
          })}
        </nav>
      )}

      {/* Interactive graph stage */}
      <div
        ref={stageRef}
        data-slot="live-graph-stage"
        title="Scroll to zoom, drag to pan — click a card to focus its subtree"
        onPointerDown={(ev) => {
          if (ev.button !== 0) return;
          ev.currentTarget.setPointerCapture(ev.pointerId);
          dragRef.current = { x: ev.clientX, y: ev.clientY, dragged: false };
          lastDraggedRef.current = false;
          setIsPanning(true);
        }}
        onPointerMove={(ev) => {
          const drag = dragRef.current;
          if (!drag) return;
          const dx = ev.clientX - drag.x;
          const dy = ev.clientY - drag.y;
          drag.x = ev.clientX;
          drag.y = ev.clientY;
          if (Math.abs(dx) + Math.abs(dy) > CLICK_SLOP) {
            drag.dragged = true;
          }
          setViewport((prev) => ({
            ...prev,
            panX: prev.panX + dx,
            panY: prev.panY + dy,
          }));
        }}
        onPointerUp={() => {
          lastDraggedRef.current = dragRef.current?.dragged ?? false;
          dragRef.current = null;
          setIsPanning(false);
        }}
        onPointerCancel={() => {
          lastDraggedRef.current = false;
          dragRef.current = null;
          setIsPanning(false);
        }}
        className={cn(
          "bg-muted/20 relative flex-1 overflow-hidden rounded-xl border select-none",
          isPanning ? "cursor-grabbing" : "cursor-grab",
        )}
        style={{
          backgroundImage:
            "radial-gradient(circle, color-mix(in oklab, var(--border) 80%, transparent) 1px, transparent 1px)",
          backgroundSize: `${Math.max(14, 24 * viewport.scale)}px ${Math.max(14, 24 * viewport.scale)}px`,
          backgroundPosition: `${tx}px ${ty}px`,
        }}
      >
        {loading ? (
          <PageLoader label="Loading live graph…" className="h-full" />
        ) : failed ? (
          <div className="flex h-full flex-col items-center justify-center gap-3 p-6 text-center">
            <p className="text-sm font-medium">Couldn’t load runs for {machine}.</p>
            <p className="text-muted-foreground text-xs">
              {runsQuery.error instanceof Error
                ? runsQuery.error.message
                : agentsQuery.error instanceof Error
                  ? agentsQuery.error.message
                  : "The request failed."}
            </p>
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => {
                void agentsQuery.refetch();
                void runsQuery.refetch();
              }}
            >
              Try again
            </Button>
          </div>
        ) : graph.nodes.length === 0 ? (
          <div className="text-muted-foreground flex h-full items-center justify-center p-6 text-center text-sm">
            Nothing has run on {machine} yet. Start a conversation and it will appear here.
          </div>
        ) : (
          <svg
            className="h-full w-full"
            aria-label="Conversations on this machine and what set each one off"
          >
            <g transform={`translate(${tx}, ${ty}) scale(${viewport.scale})`}>
              {/* Base edges first, then hovered edges on top */}
              {[false, true].map((highlightPass) =>
                graph.edges.map((edge, idx) => {
                  const touched =
                    hoveredIdx !== null && (edge.from === hoveredIdx || edge.to === hoveredIdx);
                  if (touched !== highlightPass) return null;
                  const from = graph.nodes[edge.from];
                  const to = graph.nodes[edge.to];
                  if (!from || !to) return null;
                  const arrow = showArrows ? 8 : 0;
                  const x1 = to.x - to.w / 2 - arrow;
                  const y1 = to.y;
                  const strokeColor = highlightPass ? "var(--foreground)" : "var(--border)";
                  return (
                    <g key={`${highlightPass ? "hi" : "lo"}-${idx}`}>
                      <path
                        d={edgeBezierPath(from, to, arrow)}
                        fill="none"
                        stroke={strokeColor}
                        strokeWidth={(highlightPass ? 1.75 : 1) / viewport.scale}
                        opacity={highlightPass ? 0.85 : 0.9}
                      />
                      {showArrows && (
                        <polygon
                          points={`${x1 + arrow},${y1} ${x1},${y1 - arrow * 0.45} ${x1},${y1 + arrow * 0.45}`}
                          fill={strokeColor}
                          opacity={highlightPass ? 0.85 : 0.9}
                        />
                      )}
                    </g>
                  );
                }),
              )}

              {/* Nodes */}
              {graph.nodes.map((node, index) => {
                const isHovered = hoveredIdx === index;
                const isOrigin = node.kind === "origin";
                const isFocus = node.role === "focus";
                const isAncestor = node.role === "ancestor";
                const dot = markColor(node.mark);
                const rx = isOrigin ? node.h / 2 : 8;
                const fill = isAncestor
                  ? "var(--muted)"
                  : isOrigin
                    ? isHovered
                      ? "var(--accent)"
                      : "var(--secondary)"
                    : isHovered
                      ? "var(--accent)"
                      : "var(--card)";
                const stroke = isFocus
                  ? "var(--ring)"
                  : isHovered
                    ? "var(--foreground)"
                    : "var(--border)";
                const strokeWidth = (isFocus ? 2 : 1) / viewport.scale;
                const textX = node.x - node.w / 2 + 12 + (dot ? 12 : 0);
                const twoLines = node.agent.length > 0;
                const titleY = twoLines ? node.y - 8 : node.y + 0.5;

                return (
                  <g
                    key={node.id}
                    data-slot="live-graph-node"
                    data-node-id={node.id}
                    className="cursor-pointer"
                    onMouseEnter={() => setHoveredIdx(index)}
                    onMouseLeave={() => setHoveredIdx((curr) => (curr === index ? null : curr))}
                    onClick={(ev) => {
                      ev.stopPropagation();
                      if (lastDraggedRef.current) return;
                      handleNodeClick(node);
                    }}
                  >
                    <rect
                      x={node.x - node.w / 2}
                      y={node.y - node.h / 2}
                      width={node.w}
                      height={node.h}
                      rx={rx}
                      ry={rx}
                      fill={fill}
                      stroke={stroke}
                      strokeWidth={strokeWidth}
                    />
                    {dot && <circle cx={node.x - node.w / 2 + 15} cy={titleY} r={3.5} fill={dot} />}
                    {showLabels && (
                      <>
                        <text
                          x={textX}
                          y={titleY}
                          dominantBaseline="middle"
                          fill={
                            isAncestor
                              ? "var(--muted-foreground)"
                              : isOrigin
                                ? "var(--secondary-foreground)"
                                : "var(--card-foreground)"
                          }
                          fontSize={isOrigin ? 12 : 13}
                          fontWeight={500}
                        >
                          {truncateLabel(node.label, isOrigin ? 18 : dot ? 26 : 29)}
                        </text>
                        {twoLines && (
                          <text
                            x={node.x - node.w / 2 + 12}
                            y={node.y + 9}
                            dominantBaseline="middle"
                            fill="var(--muted-foreground)"
                            fontSize={11}
                            fontWeight={500}
                          >
                            {truncateLabel(node.agent, 32)}
                          </text>
                        )}
                      </>
                    )}
                  </g>
                );
              })}
            </g>
          </svg>
        )}

        {/* Compact legend */}
        {graph.nodes.length > 0 && (
          <div className="bg-background/85 pointer-events-none absolute right-3 bottom-3 flex items-center gap-3 rounded-lg border px-2.5 py-1 text-[11px] backdrop-blur-xs">
            <span className="inline-flex items-center gap-1.5">
              <span className="bg-primary size-2 rounded-full" />
              Running
            </span>
            <span className="inline-flex items-center gap-1.5">
              <span className="bg-warning size-2 rounded-full" />
              Waiting
            </span>
            <span className="inline-flex items-center gap-1.5">
              <span className="bg-destructive size-2 rounded-full" />
              Error
            </span>
          </div>
        )}
      </div>
    </main>
  );
}

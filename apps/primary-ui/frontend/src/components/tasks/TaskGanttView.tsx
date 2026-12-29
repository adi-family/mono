import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { Calendar, ChevronsDownUp, ChevronsUpDown, Maximize2, Trash2, X } from "lucide-react";

import { cn } from "@design-system/ui";

import {
  buildGanttRows,
  collectDependencyChain,
  computeBarDragResult,
  computeGanttEdgePath,
  computeGanttLayout,
  formatScheduleDate,
  GANTT_ROW_HEIGHT,
  GANTT_ZOOM_CONFIGS,
  loadGanttZoom,
  saveGanttZoom,
  type EnrichedTask,
  type GanttBarLayout,
  type GanttDragMode,
  type GanttEdge,
  type GanttIntervalOverride,
  type GanttZoom,
  type TaskFilterState,
  type TaskIndex,
  type UpdateTaskInput,
} from "../../lib/tasks";
import { GanttTimelineBar, GanttTreeRowItem, type GanttRowActions } from "./TaskGanttRows";
import { TasksEmptyState } from "./TasksStateViews";

interface DragState {
  key: string;
  bar: GanttBarLayout;
  mode: GanttDragMode;
  startClientX: number;
  moved: boolean;
  preview: GanttIntervalOverride;
  payload: Pick<UpdateTaskInput, "id" | "start_at" | "due_at">;
  changed: boolean;
}

interface LinkingState {
  fromKey: string;
  fromBar: GanttBarLayout;
  pointerX: number;
  pointerY: number;
  targetKey: string | null;
}

const ZOOM_OPTIONS: readonly GanttZoom[] = ["day", "week", "month"];

const GanttDependencyLayer = memo(function GanttDependencyLayer({
  edges,
  width,
  height,
  selectedEdgeId,
  hoveredEdgeId,
  highlightedEdgeIds,
  hasChainFocus,
  linking,
  barsByKey,
  onSelectEdge,
  onHoverEdge,
}: {
  edges: readonly GanttEdge[];
  width: number;
  height: number;
  selectedEdgeId: string | null;
  hoveredEdgeId: string | null;
  highlightedEdgeIds: ReadonlySet<string> | null;
  hasChainFocus: boolean;
  linking: LinkingState | null;
  barsByKey: ReadonlyMap<string, GanttBarLayout>;
  onSelectEdge: (edge: GanttEdge) => void;
  onHoverEdge: (edgeId: string | null) => void;
}) {
  const linkingTargetBar = linking?.targetKey ? barsByKey.get(linking.targetKey) : null;
  const liveEndX = linkingTargetBar ? linkingTargetBar.x : (linking?.pointerX ?? 0);
  const liveEndY = linkingTargetBar
    ? linkingTargetBar.rowIndex * GANTT_ROW_HEIGHT + GANTT_ROW_HEIGHT / 2
    : (linking?.pointerY ?? 0);
  const livePath = linking
    ? computeGanttEdgePath({
        startX: linking.fromBar.x + linking.fromBar.width,
        startY: linking.fromBar.rowIndex * GANTT_ROW_HEIGHT + GANTT_ROW_HEIGHT / 2,
        endX: liveEndX,
        endY: liveEndY,
      })
    : null;

  return (
    <svg
      data-slot="gantt-dependency-svg"
      width={width}
      height={height}
      aria-label="Task dependencies"
      className="pointer-events-none absolute inset-0 z-10 overflow-visible"
    >
      {edges.map((edge) => {
        const geom = computeGanttEdgePath(edge);
        const isSelected = selectedEdgeId === edge.id;
        const isHovered = hoveredEdgeId === edge.id;
        const isHighlighted =
          isSelected ||
          isHovered ||
          (highlightedEdgeIds !== null && highlightedEdgeIds.has(edge.id));
        const dimmed = hasChainFocus && !isHighlighted;
        const toneClass = edge.resolved
          ? "text-muted-foreground/55"
          : "text-[#D96B43] dark:text-[#F08A66]";

        return (
          <g
            key={edge.id}
            data-slot="gantt-dependency-edge"
            data-edge-id={edge.id}
            data-blocker-id={edge.blockerId}
            data-dependent-id={edge.dependentId}
            data-resolved={edge.resolved ? "true" : "false"}
            data-highlighted={isHighlighted ? "true" : undefined}
            className={cn(
              "pointer-events-auto cursor-pointer transition-opacity",
              toneClass,
              dimmed ? "opacity-20" : "opacity-90 hover:opacity-100",
            )}
            onMouseEnter={() => onHoverEdge(edge.id)}
            onMouseLeave={() => onHoverEdge(null)}
            onClick={(event) => {
              event.stopPropagation();
              onSelectEdge(edge);
            }}
          >
            {/* Wide invisible hit target for easy clicking/hovering */}
            <path
              d={geom.d}
              fill="none"
              stroke="transparent"
              strokeWidth={14}
              aria-label={`Dependency: ${edge.blockerId} blocks ${edge.dependentId}`}
            />
            <path
              d={geom.d}
              fill="none"
              stroke="currentColor"
              strokeWidth={isSelected || isHovered || isHighlighted ? 2 : 1.5}
              strokeDasharray={edge.resolved ? "4 3" : undefined}
              strokeLinecap="round"
              strokeLinejoin="round"
            />
            <polygon points={geom.arrowPoints} fill="currentColor" />
          </g>
        );
      })}

      {/* Live drag-to-link preview arrow */}
      {livePath && (
        <g
          data-slot="gantt-link-preview"
          className="pointer-events-none text-[#D96B43] dark:text-[#F08A66]"
        >
          <path
            d={livePath.d}
            fill="none"
            stroke="currentColor"
            strokeWidth={2}
            strokeDasharray="5 3"
            strokeLinecap="round"
          />
          <polygon points={livePath.arrowPoints} fill="currentColor" />
        </g>
      )}
    </svg>
  );
});

export function TaskGanttView({
  machine,
  multiSource = false,
  hasAnyTasks,
  searchPending,
  filters,
  hiddenOlderCount,
  searchingAllLevels,
  roots,
  index,
  selectedId,
  busy,
  blockerError,
  actionError,
  onClearErrors,
  onSelectTask,
  onFocusTask,
  onUpdateSchedule,
  onAddBlocker,
  onRemoveBlocker,
  onShowOlderClosed,
  onResetFilters,
  onShowAllStatuses,
  onNewTask,
}: {
  machine: string;
  multiSource?: boolean;
  hasAnyTasks: boolean;
  searchPending: boolean;
  filters: TaskFilterState;
  hiddenOlderCount?: number;
  searchingAllLevels: boolean;
  roots: readonly EnrichedTask[];
  index: TaskIndex;
  selectedId: string | null;
  busy: boolean;
  blockerError?: string | null;
  actionError?: string | null;
  onClearErrors?: () => void;
  onSelectTask: (key: string) => void;
  onFocusTask: (key: string) => void;
  onUpdateSchedule: (
    source: string | undefined,
    input: Pick<UpdateTaskInput, "id" | "start_at" | "due_at">,
  ) => Promise<boolean>;
  onAddBlocker: (source: string | undefined, id: string, blockerId: string) => Promise<boolean>;
  onRemoveBlocker: (source: string | undefined, id: string, blockerId: string) => Promise<boolean>;
  onShowOlderClosed?: () => void;
  onResetFilters: () => void;
  onShowAllStatuses: () => void;
  onNewTask: () => void;
}) {
  const [zoom, setZoom] = useState<GanttZoom>(loadGanttZoom);
  const [collapsedKeys, setCollapsedKeys] = useState<Set<string>>(() => new Set());
  const [dragState, setDragState] = useState<DragState | null>(null);
  const [linking, setLinking] = useState<LinkingState | null>(null);
  const [hoveredTaskKey, setHoveredTaskKey] = useState<string | null>(null);
  const [hoveredEdgeId, setHoveredEdgeId] = useState<string | null>(null);
  const [selectedEdgeId, setSelectedEdgeId] = useState<string | null>(null);
  const [localError, setLocalError] = useState<string | null>(null);

  const scrollRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLDivElement>(null);
  const dragRef = useRef<DragState | null>(null);
  const linkingRef = useRef<LinkingState | null>(null);
  const didInitialScrollRef = useRef(false);

  const rows = useMemo(
    () => buildGanttRows(roots, index, collapsedKeys, filters, { searchingAllLevels }),
    [roots, index, collapsedKeys, filters, searchingAllLevels],
  );

  const overrides = useMemo(() => {
    if (!dragState) return undefined;
    return new Map<string, GanttIntervalOverride>([[dragState.key, dragState.preview]]);
  }, [dragState]);

  const layout = useMemo(
    () => computeGanttLayout(rows, index, zoom, { overrides, filters }),
    [rows, index, zoom, overrides, filters],
  );

  const allCollapsibleKeys = useMemo(() => {
    const keys: string[] = [];
    for (const row of rows) {
      if (row.hasChildren) keys.push(row.key);
    }
    return keys;
  }, [rows]);

  const anyExpanded = useMemo(
    () => allCollapsibleKeys.some((key) => !collapsedKeys.has(key)),
    [allCollapsibleKeys, collapsedKeys],
  );

  const selectedEdge = useMemo(
    () => (selectedEdgeId ? (layout.edges.find((e) => e.id === selectedEdgeId) ?? null) : null),
    [layout.edges, selectedEdgeId],
  );

  const chainHighlight = useMemo(() => {
    if (hoveredEdgeId) {
      const edge = layout.edges.find((e) => e.id === hoveredEdgeId);
      if (edge) {
        return {
          focusKey: null as string | null,
          upstreamKeys: new Set([edge.blockerKey]),
          downstreamKeys: new Set([edge.dependentKey]),
          edgeIds: new Set([edge.id]),
        };
      }
    }
    if (hoveredTaskKey && layout.barsByKey.has(hoveredTaskKey)) {
      const chain = collectDependencyChain(hoveredTaskKey, layout.edges);
      if (chain.edgeIds.size > 0) {
        return { focusKey: hoveredTaskKey, ...chain };
      }
    }
    return null;
  }, [hoveredEdgeId, hoveredTaskKey, layout.edges, layout.barsByKey]);

  const scrollToToday = useCallback(() => {
    const scroller = scrollRef.current;
    if (!scroller) return;
    const viewportW = Math.max(300, scroller.clientWidth - 300);
    scroller.scrollLeft = Math.max(0, Math.round(layout.todayX - viewportW * 0.35));
  }, [layout.todayX]);

  const fitToTasks = useCallback(() => {
    const scroller = scrollRef.current;
    if (!scroller) return;
    const viewportW = Math.max(300, scroller.clientWidth - 300);
    if (layout.bars.length > 0) {
      let minSec = Number.POSITIVE_INFINITY;
      let maxSec = Number.NEGATIVE_INFINITY;
      for (const bar of layout.bars) {
        if (bar.startSec < minSec) minSec = bar.startSec;
        if (bar.endSec > maxSec) maxSec = bar.endSec;
      }
      const spanDays = Math.max(1, (maxSec - minSec) / 86_400);
      let nextZoom: GanttZoom = zoom;
      if (spanDays * GANTT_ZOOM_CONFIGS.day.pxPerDay <= viewportW * 0.85) {
        nextZoom = "day";
      } else if (spanDays * GANTT_ZOOM_CONFIGS.week.pxPerDay <= viewportW * 0.85) {
        nextZoom = "week";
      } else {
        nextZoom = "month";
      }
      if (nextZoom !== zoom) {
        setZoom(nextZoom);
        saveGanttZoom(nextZoom);
      }
      const centerX = (layout.contentMinX + layout.contentMaxX) / 2;
      scroller.scrollLeft = Math.max(0, Math.round(centerX - viewportW / 2));
    } else {
      scrollToToday();
    }
  }, [layout.bars, layout.contentMinX, layout.contentMaxX, scrollToToday, zoom]);

  // Auto-scroll to today on first non-empty mount
  useEffect(() => {
    if (didInitialScrollRef.current || layout.bars.length === 0) return;
    didInitialScrollRef.current = true;
    scrollToToday();
  }, [layout.bars.length, scrollToToday]);

  // Close edge popover on Escape
  useEffect(() => {
    if (!selectedEdgeId) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setSelectedEdgeId(null);
      }
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [selectedEdgeId]);

  const handleSwitchZoom = useCallback((next: GanttZoom) => {
    setZoom(next);
    saveGanttZoom(next);
  }, []);

  const handleToggleCollapse = useCallback((key: string) => {
    setCollapsedKeys((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }, []);

  const handleToggleAllCollapse = useCallback(() => {
    setCollapsedKeys((prev) => {
      const hasAnyOpen = allCollapsibleKeys.some((key) => !prev.has(key));
      if (hasAnyOpen) {
        return new Set(allCollapsibleKeys);
      }
      return new Set();
    });
  }, [allCollapsibleKeys]);

  const completeLinkDrop = useCallback(
    async (sourceBar: GanttBarLayout, targetKey: string | null) => {
      if (!targetKey || targetKey === sourceBar.key) return;
      const targetBar = layout.barsByKey.get(targetKey);
      if (!targetBar) return;

      setLocalError(null);
      onClearErrors?.();

      if ((sourceBar.task.row.source ?? "") !== (targetBar.task.row.source ?? "")) {
        setLocalError("Dependencies can only link tasks on the same machine.");
        return;
      }
      if ((targetBar.task.row.blocked_by ?? []).includes(sourceBar.task.row.id)) {
        setLocalError(`${targetBar.task.row.id} is already blocked by ${sourceBar.task.row.id}.`);
        return;
      }

      await onAddBlocker(targetBar.task.row.source, targetBar.task.row.id, sourceBar.task.row.id);
    },
    [layout.barsByKey, onAddBlocker, onClearErrors],
  );

  // Global pointer listeners while dragging a bar or linking a dependency
  useEffect(() => {
    if (!dragState && !linking) return;

    const onPointerMove = (event: PointerEvent) => {
      const activeDrag = dragRef.current;
      if (activeDrag) {
        const deltaPx = event.clientX - activeDrag.startClientX;
        const moved = activeDrag.moved || Math.abs(deltaPx) >= 3;
        const result = computeBarDragResult({
          row: activeDrag.bar.task.row,
          mode: activeDrag.mode,
          original: { startSec: activeDrag.bar.startSec, endSec: activeDrag.bar.endSec },
          deltaPx,
          zoom,
          timelineStartSec: layout.timelineStartSec,
        });
        const next: DragState = {
          ...activeDrag,
          moved,
          preview: result.preview,
          payload: result.payload,
          changed: result.changed,
        };
        dragRef.current = next;
        setDragState(next);
        return;
      }

      const activeLink = linkingRef.current;
      if (activeLink) {
        const canvas = canvasRef.current;
        let pointerX = activeLink.pointerX;
        let pointerY = activeLink.pointerY;
        let targetKey = activeLink.targetKey;
        if (canvas && typeof canvas.getBoundingClientRect === "function") {
          const rect = canvas.getBoundingClientRect();
          if (rect.width > 0 && rect.height > 0) {
            pointerX = event.clientX - rect.left;
            pointerY = event.clientY - rect.top;
            const rowIdx = Math.floor(pointerY / GANTT_ROW_HEIGHT);
            if (rowIdx >= 0 && rowIdx < layout.bars.length) {
              const candidate = layout.bars[rowIdx];
              targetKey = candidate.key === activeLink.fromKey ? null : candidate.key;
            } else {
              targetKey = null;
            }
          }
        }
        const next: LinkingState = {
          ...activeLink,
          pointerX,
          pointerY,
          targetKey,
        };
        linkingRef.current = next;
        setLinking(next);
      }
    };

    const onPointerUp = () => {
      const activeDrag = dragRef.current;
      if (activeDrag) {
        dragRef.current = null;
        setDragState(null);
        if (activeDrag.moved && activeDrag.changed) {
          setLocalError(null);
          onClearErrors?.();
          void onUpdateSchedule(activeDrag.bar.task.row.source, activeDrag.payload);
        } else if (!activeDrag.moved) {
          onSelectTask(activeDrag.key);
        }
        return;
      }

      const activeLink = linkingRef.current;
      if (activeLink) {
        linkingRef.current = null;
        setLinking(null);
        void completeLinkDrop(activeLink.fromBar, activeLink.targetKey);
      }
    };

    document.addEventListener("pointermove", onPointerMove);
    document.addEventListener("pointerup", onPointerUp);
    return () => {
      document.removeEventListener("pointermove", onPointerMove);
      document.removeEventListener("pointerup", onPointerUp);
    };
  }, [
    dragState !== null,
    linking !== null,
    zoom,
    layout.timelineStartSec,
    layout.bars,
    onUpdateSchedule,
    onSelectTask,
    onClearErrors,
    completeLinkDrop,
  ]);

  const actionsRef = useRef<GanttRowActions>({
    onSelectTask,
    onFocusTask,
    onToggleCollapse: handleToggleCollapse,
    onHoverTask: setHoveredTaskKey,
    onBarPointerDown: () => {},
    onConnectPointerDown: () => {},
    onLinkTargetEnter: () => {},
    onLinkTargetLeave: () => {},
    onLinkTargetUp: () => {},
  });

  actionsRef.current = {
    onSelectTask,
    onFocusTask,
    onToggleCollapse: handleToggleCollapse,
    onHoverTask: setHoveredTaskKey,
    onBarPointerDown: (
      event: ReactPointerEvent<HTMLElement>,
      bar: GanttBarLayout,
      mode: GanttDragMode,
    ) => {
      if (event.button !== 0 || busy) return;
      event.preventDefault();
      setSelectedEdgeId(null);
      const initial: DragState = {
        key: bar.key,
        bar,
        mode,
        startClientX: event.clientX ?? 0,
        moved: false,
        preview: { startSec: bar.startSec, endSec: bar.endSec },
        payload: { id: bar.task.row.id, start_at: bar.startSec, due_at: bar.endSec },
        changed: false,
      };
      dragRef.current = initial;
      setDragState(initial);
    },
    onConnectPointerDown: (event: ReactPointerEvent<HTMLElement>, bar: GanttBarLayout) => {
      if (event.button !== 0 || busy) return;
      event.preventDefault();
      setSelectedEdgeId(null);
      setLocalError(null);
      const initial: LinkingState = {
        fromKey: bar.key,
        fromBar: bar,
        pointerX: bar.x + bar.width + 16,
        pointerY: bar.rowIndex * GANTT_ROW_HEIGHT + GANTT_ROW_HEIGHT / 2,
        targetKey: null,
      };
      linkingRef.current = initial;
      setLinking(initial);
    },
    onLinkTargetEnter: (key: string) => {
      const current = linkingRef.current;
      if (!current) return;
      const targetKey = key === current.fromKey ? null : key;
      if (current.targetKey !== targetKey) {
        const next = { ...current, targetKey };
        linkingRef.current = next;
        setLinking(next);
      }
    },
    onLinkTargetLeave: (key: string) => {
      const current = linkingRef.current;
      if (!current || current.targetKey !== key) return;
      const next = { ...current, targetKey: null };
      linkingRef.current = next;
      setLinking(next);
    },
    onLinkTargetUp: (event: ReactPointerEvent<HTMLElement>, key: string) => {
      const current = linkingRef.current;
      if (!current) return;
      event.stopPropagation();
      linkingRef.current = null;
      setLinking(null);
      void completeLinkDrop(current.fromBar, key);
    },
  };

  const handleSelectEdge = useCallback((edge: GanttEdge) => {
    setSelectedEdgeId((prev) => (prev === edge.id ? null : edge.id));
  }, []);

  const visibleError = localError ?? blockerError ?? actionError;
  const bodyHeight = Math.max(GANTT_ROW_HEIGHT * 4, rows.length * GANTT_ROW_HEIGHT);
  const selectedEdgeGeom = selectedEdge ? computeGanttEdgePath(selectedEdge) : null;

  return (
    <div
      data-region="task-gantt"
      data-zoom={zoom}
      aria-label="Task Gantt chart"
      className="flex min-h-0 flex-1 flex-col overflow-hidden"
    >
      {/* Gantt controls bar */}
      <div className="border-border bg-muted/20 flex shrink-0 flex-wrap items-center justify-between gap-2 border-b px-4 py-2 text-xs lg:px-7">
        <div className="flex flex-wrap items-center gap-2">
          <div
            role="radiogroup"
            aria-label="Timeline zoom"
            data-slot="gantt-zoom-switch"
            className="border-border bg-background inline-flex h-7 items-center rounded-md border p-0.5"
          >
            {ZOOM_OPTIONS.map((opt) => {
              const active = zoom === opt;
              return (
                <button
                  key={opt}
                  type="button"
                  role="radio"
                  aria-checked={active}
                  data-zoom-option={opt}
                  onClick={() => handleSwitchZoom(opt)}
                  className={cn(
                    "focus-visible:ring-ring inline-flex h-full cursor-pointer items-center rounded px-2.5 text-xs transition-colors outline-none focus-visible:ring-2",
                    active
                      ? "bg-accent text-foreground font-medium"
                      : "text-muted-foreground hover:text-foreground",
                  )}
                >
                  {GANTT_ZOOM_CONFIGS[opt].label}
                </button>
              );
            })}
          </div>

          <button
            type="button"
            data-slot="gantt-today-button"
            onClick={scrollToToday}
            className="border-border bg-background text-muted-foreground hover:text-foreground hover:bg-muted/60 focus-visible:ring-ring inline-flex h-7 items-center gap-1.5 rounded-md border px-2.5 text-xs transition-colors outline-none focus-visible:ring-2"
          >
            <Calendar aria-hidden="true" strokeWidth={1.5} className="size-3.5" />
            Today
          </button>

          <button
            type="button"
            data-slot="gantt-fit-button"
            onClick={fitToTasks}
            className="border-border bg-background text-muted-foreground hover:text-foreground hover:bg-muted/60 focus-visible:ring-ring inline-flex h-7 items-center gap-1.5 rounded-md border px-2.5 text-xs transition-colors outline-none focus-visible:ring-2"
          >
            <Maximize2 aria-hidden="true" strokeWidth={1.5} className="size-3.5" />
            Fit
          </button>

          {allCollapsibleKeys.length > 0 && (
            <button
              type="button"
              data-slot="gantt-toggle-all"
              onClick={handleToggleAllCollapse}
              className="text-muted-foreground hover:text-foreground hover:bg-muted/60 focus-visible:ring-ring inline-flex h-7 items-center gap-1.5 rounded-md px-2 text-xs transition-colors outline-none focus-visible:ring-2"
            >
              {anyExpanded ? (
                <>
                  <ChevronsDownUp aria-hidden="true" strokeWidth={1.5} className="size-3.5" />
                  Collapse all
                </>
              ) : (
                <>
                  <ChevronsUpDown aria-hidden="true" strokeWidth={1.5} className="size-3.5" />
                  Expand all
                </>
              )}
            </button>
          )}
        </div>

        {/* Compact legend & drag hint */}
        <div className="text-muted-foreground hidden items-center gap-4 text-[11px] md:flex">
          <span className="inline-flex items-center gap-1.5">
            <span
              aria-hidden="true"
              className="border-foreground/30 bg-foreground/12 inline-block h-2.5 w-4 rounded-xs border"
            />
            Planned
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span
              aria-hidden="true"
              className="border-muted-foreground/45 bg-muted/45 inline-block h-2.5 w-4 rounded-xs border border-dashed"
            />
            Auto-placed
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span
              aria-hidden="true"
              className="inline-block h-0.5 w-4 rounded-full bg-[#D96B43] dark:bg-[#F08A66]"
            />
            Blocks
          </span>
          <span className="text-muted-foreground/80">
            Drag bar to schedule · drag dot to link · click arrow to unlink
          </span>
        </div>
      </div>

      {/* Inline error feedback (cycles, cross-machine link, schedule validation) */}
      {visibleError && (
        <div
          role="alert"
          data-slot="gantt-error"
          className="border-border bg-destructive/10 text-destructive flex shrink-0 items-center justify-between gap-3 border-b px-4 py-2 text-xs lg:px-7"
        >
          <span>{visibleError}</span>
          <button
            type="button"
            aria-label="Dismiss error"
            onClick={() => {
              setLocalError(null);
              onClearErrors?.();
            }}
            className="text-destructive/80 hover:text-destructive inline-flex size-5 items-center justify-center rounded"
          >
            <X aria-hidden="true" strokeWidth={1.5} className="size-3.5" />
          </button>
        </div>
      )}

      {/* Dragging live date readout */}
      {dragState?.moved && (
        <div
          role="status"
          data-slot="gantt-drag-status"
          className="border-border bg-muted/30 text-foreground flex shrink-0 items-center gap-2 border-b px-4 py-1.5 text-xs tabular-nums lg:px-7"
        >
          <span className="font-mono text-[11px]">{dragState.bar.task.row.id}</span>
          <span className="text-muted-foreground">Schedule:</span>
          <span className="font-medium">
            {formatScheduleDate(dragState.preview.startSec)} –{" "}
            {formatScheduleDate(dragState.preview.endSec)}
          </span>
        </div>
      )}

      {rows.length === 0 ? (
        <TasksEmptyState
          machine={machine}
          hasAnyTasks={hasAnyTasks}
          searchPending={searchPending}
          filters={filters}
          hiddenOlderCount={hiddenOlderCount}
          onShowOlderClosed={onShowOlderClosed}
          onResetFilters={onResetFilters}
          onShowAllStatuses={onShowAllStatuses}
          onNewTask={onNewTask}
        />
      ) : (
        <div
          ref={scrollRef}
          data-slot="gantt-scroll-container"
          onClick={() => {
            if (selectedEdgeId) setSelectedEdgeId(null);
          }}
          className="relative min-h-0 flex-1 overflow-auto"
        >
          <div className="relative inline-flex min-w-full flex-col">
            {/* Sticky calendar header row */}
            <div className="bg-background border-border sticky top-0 z-30 flex border-b">
              {/* Top-left corner */}
              <div className="bg-background border-border text-muted-foreground sticky left-0 z-40 flex h-[52px] w-[190px] shrink-0 items-end justify-between border-r px-3 pb-2 text-xs font-medium sm:w-[270px] lg:w-[300px] lg:px-3.5">
                <span>Task</span>
                <span className="text-muted-foreground/80 tabular-nums">
                  {rows.length} {rows.length === 1 ? "task" : "tasks"}
                </span>
              </div>

              {/* Calendar scale header */}
              <div
                style={{ width: `${layout.timelineWidthPx}px` }}
                className="relative h-[52px] shrink-0 overflow-hidden select-none"
              >
                {/* Primary tier (Month / Year) */}
                <div className="border-border/60 relative h-[24px] border-b">
                  {layout.primaryTicks.map((tick) => (
                    <div
                      key={tick.key}
                      style={{ left: `${tick.x}px`, width: `${tick.width}px` }}
                      className="border-border/60 text-muted-foreground absolute inset-y-0 flex items-center truncate border-r px-2 text-[11px] font-medium tabular-nums"
                    >
                      {tick.label}
                    </div>
                  ))}
                </div>

                {/* Secondary tier (Day / Week / Month) */}
                <div className="relative h-[28px]">
                  {layout.secondaryTicks.map((tick) => (
                    <div
                      key={tick.key}
                      style={{ left: `${tick.x}px`, width: `${tick.width}px` }}
                      className={cn(
                        "border-border/45 absolute inset-y-0 flex items-center justify-center gap-1 truncate border-r px-1 text-[11px] tabular-nums",
                        tick.isToday
                          ? "text-foreground font-semibold"
                          : tick.isWeekend
                            ? "bg-muted/35 text-muted-foreground/75"
                            : "text-muted-foreground",
                      )}
                    >
                      <span>{tick.label}</span>
                      {tick.subLabel && (
                        <span className="text-muted-foreground/70 text-[10px]">
                          {tick.subLabel}
                        </span>
                      )}
                    </div>
                  ))}
                </div>

                {/* Today pill marker in header */}
                <div
                  aria-hidden="true"
                  style={{ left: `${layout.todayX}px` }}
                  className="bg-foreground text-background pointer-events-none absolute top-0.5 -translate-x-1/2 rounded-full px-1.5 py-0.5 text-[10px] leading-none font-medium"
                >
                  Today
                </div>
              </div>
            </div>

            {/* Split body: sticky left tree + right timeline canvas */}
            <div className="relative flex" style={{ minHeight: `${bodyHeight}px` }}>
              {/* Left sticky tree column */}
              <div
                role="treegrid"
                aria-label="Task hierarchy"
                data-slot="gantt-tree-column"
                className="bg-background border-border sticky left-0 z-20 w-[190px] shrink-0 border-r sm:w-[270px] lg:w-[300px]"
              >
                {rows.map((row) => {
                  const chainRole = chainHighlight
                    ? chainHighlight.focusKey === row.key
                      ? "focus"
                      : chainHighlight.upstreamKeys.has(row.key)
                        ? "upstream"
                        : chainHighlight.downstreamKeys.has(row.key)
                          ? "downstream"
                          : null
                    : null;
                  const dimmed = Boolean(chainHighlight && chainRole === null);

                  return (
                    <GanttTreeRowItem
                      key={row.key}
                      row={row}
                      multiSource={multiSource}
                      selected={selectedId === row.key}
                      chainRole={chainRole}
                      dimmed={dimmed}
                      isLinkTarget={linking?.targetKey === row.key}
                      actionsRef={actionsRef}
                    />
                  );
                })}
              </div>

              {/* Right timeline canvas */}
              <div
                ref={canvasRef}
                data-slot="gantt-timeline-canvas"
                style={{
                  width: `${layout.timelineWidthPx}px`,
                  height: `${bodyHeight}px`,
                }}
                className="bg-background relative shrink-0"
              >
                {/* Weekend shading */}
                {layout.weekendBands.map((band) => (
                  <div
                    key={band.key}
                    aria-hidden="true"
                    style={{ left: `${band.x}px`, width: `${band.width}px` }}
                    className="bg-muted/25 pointer-events-none absolute inset-y-0"
                  />
                ))}

                {/* Vertical scale gridlines */}
                {layout.secondaryTicks.map((tick) => (
                  <div
                    key={`grid-${tick.key}`}
                    aria-hidden="true"
                    style={{ left: `${tick.x}px` }}
                    className="border-border/35 pointer-events-none absolute inset-y-0 border-l"
                  />
                ))}

                {/* Vertical Today indicator line */}
                <div
                  aria-hidden="true"
                  data-slot="gantt-today-line"
                  style={{ left: `${layout.todayX}px` }}
                  className="bg-brand/70 pointer-events-none absolute inset-y-0 z-[5] w-[1.5px]"
                />

                {/* Task row lanes + bars */}
                {layout.bars.map((bar) => {
                  const chainRole = chainHighlight
                    ? chainHighlight.focusKey === bar.key
                      ? "focus"
                      : chainHighlight.upstreamKeys.has(bar.key)
                        ? "upstream"
                        : chainHighlight.downstreamKeys.has(bar.key)
                          ? "downstream"
                          : null
                    : null;
                  const dimmed = Boolean(chainHighlight && chainRole === null);

                  return (
                    <GanttTimelineBar
                      key={bar.key}
                      bar={bar}
                      selected={selectedId === bar.key}
                      busy={busy}
                      isDragging={dragState?.key === bar.key}
                      isLinkingSource={linking?.fromKey === bar.key}
                      isLinkTarget={linking?.targetKey === bar.key}
                      linkingActive={linking !== null}
                      chainRole={chainRole}
                      dimmed={dimmed}
                      actionsRef={actionsRef}
                    />
                  );
                })}

                {/* Dependency arrows SVG overlay */}
                <GanttDependencyLayer
                  edges={layout.edges}
                  width={layout.timelineWidthPx}
                  height={bodyHeight}
                  selectedEdgeId={selectedEdgeId}
                  hoveredEdgeId={hoveredEdgeId}
                  highlightedEdgeIds={chainHighlight?.edgeIds ?? null}
                  hasChainFocus={chainHighlight !== null}
                  linking={linking}
                  barsByKey={layout.barsByKey}
                  onSelectEdge={handleSelectEdge}
                  onHoverEdge={setHoveredEdgeId}
                />

                {/* Selected dependency edge remove popover */}
                {selectedEdge && selectedEdgeGeom && (
                  <div
                    role="dialog"
                    aria-label="Dependency actions"
                    data-slot="gantt-edge-popover"
                    data-blocker-id={selectedEdge.blockerId}
                    data-dependent-id={selectedEdge.dependentId}
                    onClick={(event) => event.stopPropagation()}
                    style={{
                      left: `${Math.max(12, Math.min(layout.timelineWidthPx - 230, selectedEdgeGeom.midX - 105))}px`,
                      top: `${Math.max(8, selectedEdgeGeom.midY - 46)}px`,
                    }}
                    className="bg-popover text-popover-foreground border-border absolute z-30 flex items-center gap-2 rounded-lg border px-2.5 py-1.5 text-xs shadow-md"
                  >
                    <span className="text-muted-foreground whitespace-nowrap">
                      <span className="text-foreground font-mono">{selectedEdge.blockerId}</span>{" "}
                      blocks{" "}
                      <span className="text-foreground font-mono">{selectedEdge.dependentId}</span>
                    </span>
                    <button
                      type="button"
                      disabled={busy}
                      data-slot="gantt-edge-remove"
                      aria-label={`Remove dependency ${selectedEdge.blockerId} to ${selectedEdge.dependentId}`}
                      onClick={async () => {
                        setLocalError(null);
                        onClearErrors?.();
                        const ok = await onRemoveBlocker(
                          selectedEdge.source,
                          selectedEdge.dependentId,
                          selectedEdge.blockerId,
                        );
                        if (ok) setSelectedEdgeId(null);
                      }}
                      className="text-destructive hover:bg-destructive/10 inline-flex h-6 items-center gap-1 rounded px-1.5 font-medium transition-colors disabled:opacity-50"
                    >
                      <Trash2 aria-hidden="true" strokeWidth={1.5} className="size-3.5" />
                      Remove
                    </button>
                    <button
                      type="button"
                      aria-label="Close dependency popover"
                      onClick={() => setSelectedEdgeId(null)}
                      className="text-muted-foreground hover:text-foreground inline-flex size-5 items-center justify-center rounded"
                    >
                      <X aria-hidden="true" strokeWidth={1.5} className="size-3" />
                    </button>
                  </div>
                )}
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

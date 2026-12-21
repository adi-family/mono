import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ArrowUpRight, LoaderCircle, Maximize2, Pencil, Tag, ZoomIn, ZoomOut } from "lucide-react";

import { Button, cn } from "@design-system/ui";

import { noteExcerpt, type KnowledgeBaseDto, type KnowledgeNoteDto } from "../../lib/knowledge";
import {
  basePaletteColor,
  clusterColor,
  noteKey,
  similarityBadgeClass,
  similarityPercent,
  type KnowledgeSimilarityEdgeDto,
  type KnowledgeSimilarityPointDto,
  type SimilarityMapColorBy,
} from "../../lib/knowledge-similarity";
import { ScopeIcon } from "./ScopeIcon";

const CANVAS_W = 800;
const CANVAS_H = 560;
const PAD = 56;

function toSvgX(x: number): number {
  return PAD + (x + 1) * 0.5 * (CANVAS_W - PAD * 2);
}

function toSvgY(y: number): number {
  return PAD + (1 - y) * 0.5 * (CANVAS_H - PAD * 2);
}

export const KnowledgeSimilarityMapView = memo(function KnowledgeSimilarityMapView({
  points,
  edges,
  clusters,
  totalEmbedded,
  minScore,
  isPending,
  isFetching,
  error,
  colorBy,
  baseById,
  labelForBase,
  onRetry,
  onChangeColorBy,
  onOpenNote,
  onEditNote,
}: {
  points: readonly KnowledgeSimilarityPointDto[];
  edges: readonly KnowledgeSimilarityEdgeDto[];
  clusters: number;
  totalEmbedded: number;
  minScore: number;
  isPending: boolean;
  isFetching: boolean;
  error: unknown;
  colorBy: SimilarityMapColorBy;
  baseById: ReadonlyMap<string, KnowledgeBaseDto>;
  labelForBase: (base: KnowledgeBaseDto | null | undefined, fallbackId?: string) => string;
  onRetry: () => void;
  onChangeColorBy: (next: SimilarityMapColorBy) => void;
  onOpenNote: (baseId: string, noteId: string) => void;
  onEditNote: (note: KnowledgeNoteDto) => void;
}) {
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [hoveredKey, setHoveredKey] = useState<string | null>(null);
  const [activeCluster, setActiveCluster] = useState<number | "isolated" | null>(null);
  const [activeBase, setActiveBase] = useState<string | null>(null);
  const [zoom, setZoom] = useState(1);
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const viewportRef = useRef<HTMLDivElement>(null);
  const dragRef = useRef<{ startX: number; startY: number; origX: number; origY: number } | null>(
    null,
  );

  const hasCanvas = points.length > 0 && !(error && points.length === 0);

  // Attach non-passive wheel listener so preventDefault() stops page scrolling cleanly.
  useEffect(() => {
    const el = viewportRef.current;
    if (!el || !hasCanvas) return;
    const onWheel = (event: WheelEvent) => {
      event.preventDefault();
      const factor = event.deltaY < 0 ? 1.12 : 1 / 1.12;
      setZoom((z) => Math.min(4, Math.max(0.6, +(z * factor).toFixed(3))));
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [hasCanvas]);

  const pointByKey = useMemo(() => {
    const map = new Map<string, KnowledgeSimilarityPointDto>();
    for (const pt of points) {
      map.set(noteKey(pt.note.base, pt.note.id), pt);
    }
    return map;
  }, [points]);

  const { baseOrder, baseCounts } = useMemo(() => {
    const counts = new Map<string, number>();
    const out: string[] = [];
    for (const pt of points) {
      const prev = counts.get(pt.note.base);
      if (prev === undefined) {
        out.push(pt.note.base);
        counts.set(pt.note.base, 1);
      } else {
        counts.set(pt.note.base, prev + 1);
      }
    }
    return { baseOrder: out, baseCounts: counts };
  }, [points]);

  const clusterCounts = useMemo(() => {
    const counts = new Map<number, number>();
    let isolated = 0;
    for (const pt of points) {
      if (pt.cluster !== null && pt.cluster !== undefined) {
        counts.set(pt.cluster, (counts.get(pt.cluster) ?? 0) + 1);
      } else {
        isolated += 1;
      }
    }
    return { counts, isolated };
  }, [points]);

  const effectiveActiveCluster =
    colorBy === "cluster" &&
    (activeCluster === "isolated"
      ? clusterCounts.isolated > 0
      : typeof activeCluster === "number" &&
        activeCluster >= 0 &&
        activeCluster < clusters &&
        (clusterCounts.counts.get(activeCluster) ?? 0) > 0)
      ? activeCluster
      : null;

  const effectiveActiveBase =
    colorBy === "base" && activeBase !== null && baseCounts.has(activeBase) ? activeBase : null;

  const handleChangeColorBy = useCallback(
    (next: SimilarityMapColorBy) => {
      setActiveCluster(null);
      setActiveBase(null);
      onChangeColorBy(next);
    },
    [onChangeColorBy],
  );

  const adjacency = useMemo(() => {
    const map = new Map<string, Array<{ key: string; score: number }>>();
    for (const edge of edges) {
      const a = noteKey(edge.a_base, edge.a_id);
      const b = noteKey(edge.b_base, edge.b_id);
      if (!map.has(a)) map.set(a, []);
      if (!map.has(b)) map.set(b, []);
      map.get(a)!.push({ key: b, score: edge.score });
      map.get(b)!.push({ key: a, score: edge.score });
    }
    for (const list of map.values()) {
      list.sort((x, y) => y.score - x.score);
    }
    return map;
  }, [edges]);

  const effectiveSelectedKey =
    selectedKey && pointByKey.has(selectedKey)
      ? selectedKey
      : points[0]
        ? noteKey(points[0].note.base, points[0].note.id)
        : null;

  const focusKey = hoveredKey ?? effectiveSelectedKey;
  const focusNeighbors = useMemo(() => {
    if (!focusKey) return new Set<string>();
    const set = new Set<string>([focusKey]);
    for (const nbr of adjacency.get(focusKey) ?? []) {
      set.add(nbr.key);
    }
    return set;
  }, [focusKey, adjacency]);

  const selectedPoint = effectiveSelectedKey
    ? (pointByKey.get(effectiveSelectedKey) ?? null)
    : null;
  const selectedNeighbors = useMemo(() => {
    if (!effectiveSelectedKey) return [];
    return (adjacency.get(effectiveSelectedKey) ?? [])
      .map((entry) => {
        const pt = pointByKey.get(entry.key);
        return pt ? { point: pt, score: entry.score } : null;
      })
      .filter(
        (entry): entry is { point: KnowledgeSimilarityPointDto; score: number } => entry !== null,
      );
  }, [effectiveSelectedKey, adjacency, pointByKey]);

  const pointColor = useCallback(
    (pt: KnowledgeSimilarityPointDto) =>
      colorBy === "base" ? basePaletteColor(pt.note.base, baseOrder) : clusterColor(pt.cluster),
    [colorBy, baseOrder],
  );

  const resetView = useCallback(() => {
    setZoom(1);
    setPan({ x: 0, y: 0 });
  }, []);

  if (error && points.length === 0) {
    return (
      <div className="flex flex-1 items-center justify-center p-8">
        <div role="alert" className="max-w-md rounded-xl border p-6 text-sm">
          <p className="font-medium">Couldn’t build similarity map.</p>
          <p className="text-muted-foreground mt-1 text-xs">
            {error instanceof Error ? error.message : "The request failed."}
          </p>
          <Button type="button" variant="outline" size="sm" className="mt-4" onClick={onRetry}>
            Try again
          </Button>
        </div>
      </div>
    );
  }

  return (
    <div
      data-region="knowledge-similarity-map"
      className="flex min-h-0 flex-1 flex-col overflow-hidden"
    >
      {error ? (
        <div
          role="alert"
          className="border-destructive/30 bg-destructive/10 text-destructive flex shrink-0 items-center justify-between gap-3 border-b px-5 py-2 text-xs"
        >
          <span className="min-w-0 truncate">
            Showing cached map — refresh failed:{" "}
            {error instanceof Error ? error.message : "The request failed."}
          </span>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="h-6 shrink-0 px-2 text-[11px]"
            onClick={onRetry}
          >
            Retry
          </Button>
        </div>
      ) : null}

      <div className="flex min-h-0 flex-1 flex-col overflow-hidden lg:flex-row">
        {/* Left interactive SVG map */}
        <div className="border-border relative flex min-h-[360px] min-w-0 flex-1 flex-col overflow-hidden border-b lg:border-r lg:border-b-0">
          {/* Map toolbar */}
          <div className="border-border flex flex-wrap items-center justify-between gap-2 border-b px-4 py-2 text-xs">
            <div className="flex items-center gap-2">
              <span className="text-muted-foreground">Color by</span>
              <div
                role="group"
                aria-label="Color map nodes by"
                className="bg-muted/60 inline-flex items-center rounded-md border p-0.5"
              >
                <button
                  type="button"
                  aria-pressed={colorBy === "cluster"}
                  onClick={() => handleChangeColorBy("cluster")}
                  className={cn(
                    "h-6 rounded px-2 text-[11px] transition-colors",
                    colorBy === "cluster"
                      ? "bg-background text-foreground font-medium shadow-xs"
                      : "text-muted-foreground hover:text-foreground",
                  )}
                >
                  Cluster
                </button>
                <button
                  type="button"
                  aria-pressed={colorBy === "base"}
                  onClick={() => handleChangeColorBy("base")}
                  className={cn(
                    "h-6 rounded px-2 text-[11px] transition-colors",
                    colorBy === "base"
                      ? "bg-background text-foreground font-medium shadow-xs"
                      : "text-muted-foreground hover:text-foreground",
                  )}
                >
                  Base
                </button>
              </div>
              {isFetching && (
                <LoaderCircle
                  aria-hidden="true"
                  className="text-muted-foreground size-3.5 motion-safe:animate-spin"
                />
              )}
            </div>

            <div className="flex items-center gap-1">
              <button
                type="button"
                aria-label="Zoom out"
                onClick={() => setZoom((z) => Math.max(0.6, +(z / 1.25).toFixed(2)))}
                className="text-muted-foreground hover:bg-muted/60 hover:text-foreground inline-flex size-7 items-center justify-center rounded-md"
              >
                <ZoomOut aria-hidden="true" className="size-3.5" />
              </button>
              <span className="text-muted-foreground w-10 text-center font-mono text-[11px]">
                {Math.round(zoom * 100)}%
              </span>
              <button
                type="button"
                aria-label="Zoom in"
                onClick={() => setZoom((z) => Math.min(4, +(z * 1.25).toFixed(2)))}
                className="text-muted-foreground hover:bg-muted/60 hover:text-foreground inline-flex size-7 items-center justify-center rounded-md"
              >
                <ZoomIn aria-hidden="true" className="size-3.5" />
              </button>
              <button
                type="button"
                aria-label="Reset view"
                title="Reset zoom and pan"
                onClick={resetView}
                className="text-muted-foreground hover:bg-muted/60 hover:text-foreground inline-flex size-7 items-center justify-center rounded-md"
              >
                <Maximize2 aria-hidden="true" className="size-3.5" />
              </button>
            </div>
          </div>

          {/* Cluster legend / filter strip */}
          {points.length > 0 && colorBy === "cluster" && (
            <div className="border-border/70 flex shrink-0 items-center gap-1.5 overflow-x-auto border-b px-4 py-2 text-[11px]">
              <button
                type="button"
                aria-pressed={effectiveActiveCluster === null}
                onClick={() => setActiveCluster(null)}
                className={cn(
                  "shrink-0 rounded-full border px-2 py-0.5 transition-colors",
                  effectiveActiveCluster === null
                    ? "border-foreground/30 bg-muted text-foreground font-medium"
                    : "border-border text-muted-foreground hover:text-foreground",
                )}
              >
                All ({points.length})
              </button>
              {Array.from({ length: clusters }, (_, idx) => {
                const count = clusterCounts.counts.get(idx) ?? 0;
                if (count === 0) return null;
                return (
                  <button
                    key={idx}
                    type="button"
                    aria-pressed={effectiveActiveCluster === idx}
                    onClick={() => setActiveCluster((cur) => (cur === idx ? null : idx))}
                    className={cn(
                      "inline-flex shrink-0 items-center gap-1.5 rounded-full border px-2 py-0.5 transition-colors",
                      effectiveActiveCluster === idx
                        ? "border-foreground/30 bg-muted text-foreground font-medium"
                        : "border-border text-muted-foreground hover:text-foreground",
                    )}
                  >
                    <span
                      className="size-2 rounded-full"
                      style={{ backgroundColor: clusterColor(idx) }}
                    />
                    Cluster {idx + 1} ({count})
                  </button>
                );
              })}
              {clusterCounts.isolated > 0 && (
                <button
                  type="button"
                  aria-pressed={effectiveActiveCluster === "isolated"}
                  onClick={() =>
                    setActiveCluster((cur) => (cur === "isolated" ? null : "isolated"))
                  }
                  className={cn(
                    "inline-flex shrink-0 items-center gap-1.5 rounded-full border px-2 py-0.5 transition-colors",
                    effectiveActiveCluster === "isolated"
                      ? "border-foreground/30 bg-muted text-foreground font-medium"
                      : "border-border text-muted-foreground hover:text-foreground",
                  )}
                >
                  <span
                    className="size-2 rounded-full opacity-60"
                    style={{ backgroundColor: clusterColor(null) }}
                  />
                  Isolated ({clusterCounts.isolated})
                </button>
              )}
            </div>
          )}

          {/* Base legend / filter strip when colorBy === "base" */}
          {points.length > 0 && colorBy === "base" && (
            <div className="border-border/70 flex shrink-0 items-center gap-1.5 overflow-x-auto border-b px-4 py-2 text-[11px]">
              <button
                type="button"
                aria-pressed={effectiveActiveBase === null}
                onClick={() => setActiveBase(null)}
                className={cn(
                  "shrink-0 rounded-full border px-2 py-0.5 transition-colors",
                  effectiveActiveBase === null
                    ? "border-foreground/30 bg-muted text-foreground font-medium"
                    : "border-border text-muted-foreground hover:text-foreground",
                )}
              >
                All ({points.length})
              </button>
              {baseOrder.map((baseId) => {
                const count = baseCounts.get(baseId) ?? 0;
                return (
                  <button
                    key={baseId}
                    type="button"
                    aria-pressed={effectiveActiveBase === baseId}
                    onClick={() => setActiveBase((cur) => (cur === baseId ? null : baseId))}
                    className={cn(
                      "inline-flex shrink-0 items-center gap-1.5 rounded-full border px-2 py-0.5 transition-colors",
                      effectiveActiveBase === baseId
                        ? "border-foreground/30 bg-muted text-foreground font-medium"
                        : "border-border text-muted-foreground hover:text-foreground",
                    )}
                  >
                    <span
                      className="size-2 rounded-full"
                      style={{ backgroundColor: basePaletteColor(baseId, baseOrder) }}
                    />
                    <span className="max-w-36 truncate">
                      {labelForBase(baseById.get(baseId), baseId)}
                    </span>
                    <span className="opacity-75">({count})</span>
                  </button>
                );
              })}
            </div>
          )}

          {/* SVG viewport */}
          {isPending && points.length === 0 ? (
            <div
              role="status"
              className="text-muted-foreground flex flex-1 items-center justify-center gap-2 text-xs"
            >
              <LoaderCircle aria-hidden="true" className="size-4 motion-safe:animate-spin" />
              Projecting embeddings onto 2D map…
            </div>
          ) : points.length === 0 ? (
            <div className="text-muted-foreground flex flex-1 flex-col items-center justify-center gap-2 p-8 text-center text-xs">
              <p className="text-foreground text-sm font-medium">No embedded notes to map</p>
              <p className="max-w-sm leading-relaxed">
                Add or re-embed notes in your knowledge bases to visualize their semantic proximity
                and clusters here.
              </p>
            </div>
          ) : (
            <div
              ref={viewportRef}
              className="bg-muted/15 relative min-h-0 flex-1 cursor-grab overflow-hidden active:cursor-grabbing"
              onPointerDown={(event) => {
                if ((event.target as Element).closest("[data-map-node]")) return;
                dragRef.current = {
                  startX: event.clientX,
                  startY: event.clientY,
                  origX: pan.x,
                  origY: pan.y,
                };
              }}
              onPointerMove={(event) => {
                if (!dragRef.current) return;
                const dx = event.clientX - dragRef.current.startX;
                const dy = event.clientY - dragRef.current.startY;
                setPan({ x: dragRef.current.origX + dx, y: dragRef.current.origY + dy });
              }}
              onPointerUp={() => {
                dragRef.current = null;
              }}
              onPointerLeave={() => {
                dragRef.current = null;
              }}
            >
              <svg
                viewBox={`0 0 ${CANVAS_W} ${CANVAS_H}`}
                role="img"
                aria-label={`2D embedding similarity map of ${points.length} notes across ${clusters} clusters`}
                className="h-full w-full select-none"
              >
                {/* Subtle reference axes */}
                <g
                  transform={`translate(${pan.x + CANVAS_W / 2}, ${pan.y + CANVAS_H / 2}) scale(${zoom}) translate(${-CANVAS_W / 2}, ${-CANVAS_H / 2})`}
                >
                  <line
                    x1={PAD}
                    y1={CANVAS_H / 2}
                    x2={CANVAS_W - PAD}
                    y2={CANVAS_H / 2}
                    stroke="currentColor"
                    strokeOpacity={0.07}
                    strokeDasharray="4 4"
                  />
                  <line
                    x1={CANVAS_W / 2}
                    y1={PAD}
                    x2={CANVAS_W / 2}
                    y2={CANVAS_H - PAD}
                    stroke="currentColor"
                    strokeOpacity={0.07}
                    strokeDasharray="4 4"
                  />

                  {/* Similarity edges */}
                  {edges.map((edge) => {
                    const keyA = noteKey(edge.a_base, edge.a_id);
                    const keyB = noteKey(edge.b_base, edge.b_id);
                    const ptA = pointByKey.get(keyA);
                    const ptB = pointByKey.get(keyB);
                    if (!ptA || !ptB) return null;
                    const touchesFocus = focusKey === keyA || focusKey === keyB;
                    const matchesFilter =
                      effectiveActiveCluster !== null
                        ? effectiveActiveCluster !== "isolated" &&
                          ptA.cluster === effectiveActiveCluster &&
                          ptB.cluster === effectiveActiveCluster
                        : effectiveActiveBase !== null
                          ? ptA.note.base === effectiveActiveBase &&
                            ptB.note.base === effectiveActiveBase
                          : true;
                    const opacity = !matchesFilter
                      ? 0.04
                      : touchesFocus
                        ? 0.72
                        : focusKey
                          ? 0.1
                          : 0.22 + (edge.score - minScore) * 0.5;
                    return (
                      <line
                        key={`${keyA}--${keyB}`}
                        x1={toSvgX(ptA.x)}
                        y1={toSvgY(ptA.y)}
                        x2={toSvgX(ptB.x)}
                        y2={toSvgY(ptB.y)}
                        stroke={touchesFocus ? pointColor(ptA) : "currentColor"}
                        strokeOpacity={Math.min(0.85, Math.max(0.04, opacity))}
                        strokeWidth={(touchesFocus ? 2 : 1) / Math.sqrt(zoom)}
                      />
                    );
                  })}

                  {/* Note points */}
                  {points.map((pt) => {
                    const key = noteKey(pt.note.base, pt.note.id);
                    const cx = toSvgX(pt.x);
                    const cy = toSvgY(pt.y);
                    const isSelected = key === effectiveSelectedKey;
                    const isHovered = key === hoveredKey;
                    const isNeighbor = focusNeighbors.has(key);
                    const matchesFilter =
                      effectiveActiveCluster !== null
                        ? effectiveActiveCluster === "isolated"
                          ? pt.cluster === null || pt.cluster === undefined
                          : pt.cluster === effectiveActiveCluster
                        : effectiveActiveBase !== null
                          ? pt.note.base === effectiveActiveBase
                          : true;
                    const fill = pointColor(pt);
                    const degree = adjacency.get(key)?.length ?? 0;
                    const baseRadius = Math.min(9, 4.5 + Math.sqrt(degree) * 1.4);
                    const r =
                      (isSelected ? baseRadius + 2.5 : isHovered ? baseRadius + 1.5 : baseRadius) /
                      Math.sqrt(zoom);
                    const dimmed = !matchesFilter || (Boolean(hoveredKey) && !isNeighbor);

                    return (
                      <g
                        key={key}
                        data-map-node="true"
                        data-note-id={pt.note.id}
                        className="cursor-pointer"
                        onClick={() => setSelectedKey(key)}
                        onMouseEnter={() => setHoveredKey(key)}
                        onMouseLeave={() => setHoveredKey((cur) => (cur === key ? null : cur))}
                      >
                        {isSelected && (
                          <circle
                            cx={cx}
                            cy={cy}
                            r={r + 4 / Math.sqrt(zoom)}
                            fill="none"
                            stroke={fill}
                            strokeWidth={1.75 / Math.sqrt(zoom)}
                            strokeOpacity={0.65}
                          />
                        )}
                        <circle
                          cx={cx}
                          cy={cy}
                          r={r}
                          fill={fill}
                          fillOpacity={
                            dimmed ? 0.2 : pt.cluster == null && colorBy === "cluster" ? 0.6 : 0.9
                          }
                          stroke="var(--color-background, #fff)"
                          strokeWidth={1.25 / Math.sqrt(zoom)}
                        />
                        {(isSelected || isHovered || (points.length <= 24 && !dimmed)) && (
                          <text
                            x={cx + r + 4 / Math.sqrt(zoom)}
                            y={cy + 3 / Math.sqrt(zoom)}
                            fontSize={11 / Math.sqrt(zoom)}
                            className="fill-foreground pointer-events-none font-medium"
                            style={{ opacity: dimmed ? 0.25 : 0.92 }}
                          >
                            {(pt.note.title || pt.note.id).slice(0, 32)}
                          </text>
                        )}
                      </g>
                    );
                  })}
                </g>
              </svg>

              {/* Bottom status overlay */}
              <div className="bg-background/85 border-border text-muted-foreground pointer-events-none absolute bottom-3 left-3 rounded-md border px-2.5 py-1 font-mono text-[11px] backdrop-blur-xs">
                {points.length}
                {totalEmbedded > points.length ? ` of ${totalEmbedded}` : ""} notes · {edges.length}{" "}
                links ≥ {Math.round(minScore * 100)}% · {clusters}{" "}
                {clusters === 1 ? "cluster" : "clusters"}
              </div>
            </div>
          )}
        </div>

        {/* Right inspector for selected point & its nearest neighbors */}
        <aside
          aria-label="Selected map note"
          className="flex min-h-0 w-full shrink-0 flex-col overflow-y-auto p-5 lg:w-[360px]"
        >
          {selectedPoint ? (
            <div className="flex flex-col gap-4">
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0">
                  <div className="text-muted-foreground flex items-center gap-1.5 text-xs">
                    <ScopeIcon
                      level={baseById.get(selectedPoint.note.base)?.level ?? "global"}
                      className="size-3.5 shrink-0"
                    />
                    <span className="truncate">
                      {labelForBase(baseById.get(selectedPoint.note.base), selectedPoint.note.base)}
                    </span>
                  </div>
                  <h3 className="mt-1 text-base leading-snug font-semibold">
                    {selectedPoint.note.title || selectedPoint.note.id}
                  </h3>
                  <div className="mt-1.5 flex flex-wrap items-center gap-2 text-xs">
                    <span className="inline-flex items-center gap-1.5 rounded-full border px-2 py-0.5 text-[11px]">
                      <span
                        className="size-2 rounded-full"
                        style={{ backgroundColor: clusterColor(selectedPoint.cluster) }}
                      />
                      {selectedPoint.cluster !== null && selectedPoint.cluster !== undefined
                        ? `Cluster ${selectedPoint.cluster + 1}`
                        : "Isolated"}
                    </span>
                    <span className="text-muted-foreground font-mono text-[11px]">
                      {selectedPoint.note.id}
                    </span>
                  </div>
                </div>
              </div>

              {(selectedPoint.note.tags ?? []).length > 0 && (
                <div className="flex flex-wrap items-center gap-1">
                  <Tag aria-hidden="true" className="text-muted-foreground mr-0.5 size-3" />
                  {(selectedPoint.note.tags ?? []).map((tag) => (
                    <span
                      key={tag}
                      className="bg-muted text-muted-foreground rounded px-1.5 py-0.5 font-mono text-[11px]"
                    >
                      {tag}
                    </span>
                  ))}
                </div>
              )}

              <p className="text-muted-foreground text-xs leading-relaxed">
                {noteExcerpt(selectedPoint.note.body, 280) || "This note has no body."}
              </p>

              <div className="flex items-center gap-2">
                <Button
                  type="button"
                  size="sm"
                  className="h-8 gap-1.5 text-xs"
                  onClick={() => onOpenNote(selectedPoint.note.base, selectedPoint.note.id)}
                >
                  <ArrowUpRight aria-hidden="true" className="size-3.5" />
                  Open note
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="h-8 gap-1.5 text-xs"
                  onClick={() => onEditNote(selectedPoint.note)}
                >
                  <Pencil aria-hidden="true" className="size-3.5" />
                  Edit
                </Button>
              </div>

              <div className="bg-border h-px" />

              <div className="flex flex-col gap-2">
                <div className="flex items-center justify-between text-xs">
                  <span className="font-medium">Connected neighbors</span>
                  <span className="text-muted-foreground font-mono">
                    {selectedNeighbors.length}
                  </span>
                </div>
                {selectedNeighbors.length === 0 ? (
                  <p className="text-muted-foreground text-xs">
                    No notes at or above {Math.round(minScore * 100)}% cosine similarity.
                  </p>
                ) : (
                  <div className="flex flex-col gap-1.5">
                    {selectedNeighbors.map(({ point, score }) => {
                      const key = noteKey(point.note.base, point.note.id);
                      return (
                        <button
                          key={key}
                          type="button"
                          onClick={() => setSelectedKey(key)}
                          className="border-border hover:bg-muted/40 flex items-center gap-2.5 rounded-lg border px-2.5 py-2 text-left text-xs transition-colors"
                        >
                          <span
                            className={cn(
                              "shrink-0 rounded border px-1.5 py-0.5 font-mono text-[10px] font-medium tabular-nums",
                              similarityBadgeClass(score),
                            )}
                          >
                            {similarityPercent(score)}%
                          </span>
                          <span className="min-w-0 flex-1">
                            <span className="block truncate font-medium">
                              {point.note.title || point.note.id}
                            </span>
                            <span className="text-muted-foreground block truncate text-[11px]">
                              {labelForBase(baseById.get(point.note.base), point.note.base)}
                            </span>
                          </span>
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>
            </div>
          ) : (
            <div className="text-muted-foreground flex flex-1 items-center justify-center text-center text-xs">
              Click any point on the map to inspect its note and semantic neighborhood.
            </div>
          )}
        </aside>
      </div>
    </div>
  );
});

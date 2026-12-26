import { memo, useEffect, useRef, useState } from "react";
import { ChevronDown, Loader2 } from "lucide-react";

import { cn } from "@design-system/ui";

import { ActiveThreadRow, type ActiveThreadItem } from "./ActiveThreadRow";

export interface ActiveThreadsViewProps {
  items: ActiveThreadItem[];
  collapsed: boolean;
  hasMore?: boolean;
  loadingMore?: boolean;
  onLoadMore?: () => void;
  onToggleCollapse: () => void;
  onOpen: (index: number) => void;
  onHide: (index: number) => void;
  onContextMenu: (index: number, coords: { x: number; y: number; trigger: HTMLElement }) => void;
}

export const ActiveThreadsView = memo(function ActiveThreadsView({
  items,
  collapsed,
  hasMore = false,
  loadingMore = false,
  onLoadMore,
  onToggleCollapse,
  onOpen,
  onHide,
  onContextMenu,
}: ActiveThreadsViewProps) {
  const sentinelRef = useRef<HTMLDivElement>(null);
  const onLoadMoreRef = useRef(onLoadMore);
  onLoadMoreRef.current = onLoadMore;
  const triggeredAtCountRef = useRef<number | null>(null);
  const [showLoadingLabel, setShowLoadingLabel] = useState(false);

  // Delay the loading label slightly so sub-150ms local SQLite pages append without flashing
  // "Load more threads" <-> "Loading more threads…".
  useEffect(() => {
    if (!loadingMore) {
      setShowLoadingLabel(false);
      return;
    }
    const timer = window.setTimeout(() => setShowLoadingLabel(true), 150);
    return () => window.clearTimeout(timer);
  }, [loadingMore]);

  useEffect(() => {
    if (
      collapsed ||
      !hasMore ||
      (triggeredAtCountRef.current !== null && items.length !== triggeredAtCountRef.current)
    ) {
      triggeredAtCountRef.current = null;
    }
  }, [collapsed, hasMore, items.length]);

  useEffect(() => {
    if (collapsed || !hasMore || loadingMore || !onLoadMoreRef.current) return;
    const node = sentinelRef.current;
    if (!node || typeof IntersectionObserver === "undefined") return;
    const root = node.closest("nav");
    const observer = new IntersectionObserver(
      (entries) => {
        const intersecting = entries.some((entry) => entry.isIntersecting);
        if (!intersecting) {
          triggeredAtCountRef.current = null;
          return;
        }
        // Do not auto-loop if the previous batch produced no visible rows (e.g. search filter).
        if (triggeredAtCountRef.current === items.length) return;
        triggeredAtCountRef.current = items.length;
        onLoadMoreRef.current?.();
      },
      { root, rootMargin: "0px 0px 320px 0px" },
    );
    observer.observe(node);
    return () => observer.disconnect();
  }, [collapsed, hasMore, loadingMore, items.length]);

  if (items.length === 0) return null;

  return (
    <section
      data-slot="app-active-threads"
      aria-label="Recent threads"
      className="border-border/60 mt-3 border-t pt-2.5"
    >
      <h3 className="mb-1">
        <button
          type="button"
          data-slot="app-active-threads-toggle"
          aria-expanded={!collapsed}
          className="text-muted-foreground hover:text-foreground focus-visible:ring-ring flex w-full items-center gap-1.5 rounded px-2 py-1 text-left text-[11px] font-medium outline-none focus-visible:ring-2"
          onClick={onToggleCollapse}
        >
          <ChevronDown
            aria-hidden="true"
            className={cn("size-3 shrink-0 transition-transform", collapsed && "-rotate-90")}
          />
          <span className="min-w-0 flex-1 truncate">Recent threads</span>
          <span className="shrink-0 tabular-nums">{items.length}</span>
        </button>
      </h3>
      {!collapsed && (
        <>
          <ul className="space-y-0.5">
            {items.map((item, index) => (
              <ActiveThreadRow
                key={item.key}
                item={item}
                index={index}
                onOpen={onOpen}
                onHide={onHide}
                onContextMenu={onContextMenu}
              />
            ))}
          </ul>
          {(hasMore || loadingMore) && (
            <div
              ref={sentinelRef}
              data-slot="app-active-threads-sentinel"
              className="flex h-7 items-center justify-center pt-1.5 pb-1 [overflow-anchor:none]"
            >
              {showLoadingLabel ? (
                <p className="text-muted-foreground flex h-full items-center justify-center gap-1.5 text-[11px]">
                  <Loader2 aria-hidden="true" className="size-3 animate-spin" />
                  <span>Loading more threads…</span>
                </p>
              ) : (
                <button
                  type="button"
                  disabled={loadingMore}
                  onClick={() => {
                    triggeredAtCountRef.current = null;
                    onLoadMore?.();
                  }}
                  className="text-muted-foreground hover:bg-foreground/5 hover:text-foreground focus-visible:ring-ring flex h-full w-full items-center justify-center rounded text-[11px] font-medium transition-colors outline-none focus-visible:ring-2 disabled:pointer-events-none disabled:opacity-60"
                >
                  Load more threads
                </button>
              )}
            </div>
          )}
        </>
      )}
    </section>
  );
});

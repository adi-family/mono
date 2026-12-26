import { memo, useEffect, useRef, useState } from "react";
import { Loader2 } from "lucide-react";

import { cn } from "@design-system/ui";

import { ActiveThreadRow, type ActiveThreadItem } from "./ActiveThreadRow";

export interface ActiveThreadsViewProps {
  items: ActiveThreadItem[];
  showDragSpacer?: boolean;
  showDivider?: boolean;
  hasMore?: boolean;
  loadingMore?: boolean;
  onLoadMore?: () => void;
  onOpen: (index: number) => void;
  onHide: (index: number) => void;
  onContextMenu: (index: number, coords: { x: number; y: number; trigger: HTMLElement }) => void;
}

export const ActiveThreadsView = memo(function ActiveThreadsView({
  items,
  showDragSpacer = false,
  showDivider = false,
  hasMore = false,
  loadingMore = false,
  onLoadMore,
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
  // "Load more chats" <-> "Loading more chats…".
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
      !hasMore ||
      (triggeredAtCountRef.current !== null && items.length !== triggeredAtCountRef.current)
    ) {
      triggeredAtCountRef.current = null;
    }
  }, [hasMore, items.length]);

  useEffect(() => {
    if (!hasMore || loadingMore || !onLoadMoreRef.current) return;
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
  }, [hasMore, loadingMore, items.length]);

  if (items.length === 0) return null;

  return (
    <div
      data-slot="app-active-threads"
      className={cn(showDivider && "border-border/60 mt-1.5 border-t pt-1.5")}
    >
      <ul className="m-0 list-none p-0">
        {items.map((item, index) => (
          <ActiveThreadRow
            key={item.key}
            item={item}
            index={index}
            showDragSpacer={showDragSpacer}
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
              <span>Loading more chats…</span>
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
              Load more chats
            </button>
          )}
        </div>
      )}
    </div>
  );
});

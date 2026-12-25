import { memo, useEffect, useRef } from "react";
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

  useEffect(() => {
    if (collapsed || !hasMore || loadingMore || !onLoadMoreRef.current) return;
    const node = sentinelRef.current;
    if (!node || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          onLoadMoreRef.current?.();
        }
      },
      { rootMargin: "120px" },
    );
    observer.observe(node);
    return () => observer.disconnect();
  }, [collapsed, hasMore, loadingMore, items.length]);

  if (items.length === 0) return null;

  return (
    <section
      data-slot="app-active-threads"
      aria-label="Active threads"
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
          <span className="min-w-0 flex-1 truncate">Active threads</span>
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
            <div ref={sentinelRef} data-slot="app-active-threads-sentinel" className="pt-1.5 pb-1">
              {loadingMore ? (
                <p className="text-muted-foreground flex items-center justify-center gap-1.5 py-1 text-[11px]">
                  <Loader2 aria-hidden="true" className="size-3 animate-spin" />
                  <span>Loading more threads…</span>
                </p>
              ) : (
                <button
                  type="button"
                  onClick={() => onLoadMore?.()}
                  className="text-muted-foreground hover:bg-foreground/5 hover:text-foreground focus-visible:ring-ring w-full rounded py-1 text-center text-[11px] font-medium transition-colors outline-none focus-visible:ring-2"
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

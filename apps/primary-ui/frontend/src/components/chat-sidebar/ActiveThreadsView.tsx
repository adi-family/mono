import { memo } from "react";
import { ChevronDown } from "lucide-react";

import { cn } from "@design-system/ui";

import { ActiveThreadRow, type ActiveThreadItem } from "./ActiveThreadRow";

export interface ActiveThreadsViewProps {
  items: ActiveThreadItem[];
  collapsed: boolean;
  onToggleCollapse: () => void;
  onOpen: (index: number) => void;
  onHide: (index: number) => void;
  onContextMenu: (index: number, coords: { x: number; y: number; trigger: HTMLElement }) => void;
}

export const ActiveThreadsView = memo(function ActiveThreadsView({
  items,
  collapsed,
  onToggleCollapse,
  onOpen,
  onHide,
  onContextMenu,
}: ActiveThreadsViewProps) {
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
      )}
    </section>
  );
});

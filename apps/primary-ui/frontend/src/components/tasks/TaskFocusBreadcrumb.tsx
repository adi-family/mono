import { ChevronRight, Crosshair, X } from "lucide-react";

import { cn } from "@design-system/ui";

import type { TaskRow } from "../../lib/tasks";

export function TaskFocusBreadcrumb({
  crumbs,
  onSelectCrumb,
  onExitFocus,
}: {
  crumbs: TaskRow[];
  onSelectCrumb: (crumb: TaskRow) => void;
  onExitFocus: () => void;
}) {
  if (crumbs.length === 0) return null;

  return (
    <nav
      data-region="focus-breadcrumb"
      aria-label="Focus path"
      className="border-border bg-muted/30 flex shrink-0 flex-wrap items-center gap-1.5 border-b px-5 py-2.5 text-[13px] lg:px-7"
    >
      <Crosshair
        aria-hidden="true"
        strokeWidth={1.75}
        className="text-foreground size-4 shrink-0"
      />
      <button
        type="button"
        onClick={onExitFocus}
        className="text-muted-foreground hover:text-foreground hover:bg-muted/60 h-7 rounded-md px-1.5 text-[13px] transition-colors"
      >
        All tasks
      </button>
      {crumbs.map((crumb, idx) => {
        const isLast = idx === crumbs.length - 1;
        return (
          <span key={crumb.id} className="contents">
            <ChevronRight
              aria-hidden="true"
              className="text-muted-foreground/50 size-3.5 shrink-0"
            />
            <button
              type="button"
              onClick={() => onSelectCrumb(crumb)}
              className={cn(
                "hover:bg-muted/60 h-7 max-w-64 truncate rounded-md px-1.5 text-[13px] transition-colors",
                isLast
                  ? "text-foreground font-medium"
                  : "text-muted-foreground hover:text-foreground",
              )}
            >
              <span className="font-mono text-xs">{crumb.id}</span> {crumb.title}
            </button>
          </span>
        );
      })}
      <button
        type="button"
        aria-label="Exit focus"
        onClick={onExitFocus}
        className="text-muted-foreground hover:text-foreground hover:bg-muted/60 ml-auto inline-flex size-7 items-center justify-center rounded-md transition-colors"
      >
        <X aria-hidden="true" className="size-3.5" />
      </button>
    </nav>
  );
}

import { cn } from "@design-system/ui";

export function SidebarDragLines({
  active = false,
  className,
}: {
  active?: boolean;
  className?: string;
}) {
  return (
    <span
      aria-hidden="true"
      data-slot="sidebar-drag-handle"
      className={cn(
        "flex w-3 shrink-0 cursor-grab items-center justify-center transition-colors active:cursor-grabbing",
        active
          ? "text-muted-foreground/80"
          : "text-muted-foreground/35 group-hover:text-muted-foreground/75",
        className,
      )}
    >
      <svg
        viewBox="0 0 10 14"
        fill="none"
        className="h-3.5 w-2.5"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
      >
        <line x1="1.5" y1="3.5" x2="8.5" y2="3.5" />
        <line x1="1.5" y1="7" x2="8.5" y2="7" />
        <line x1="1.5" y1="10.5" x2="8.5" y2="10.5" />
      </svg>
    </span>
  );
}

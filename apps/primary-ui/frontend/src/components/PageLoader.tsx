import { cn } from "../lib/utils";
import { AdiLogo } from "./AdiLogo";

export interface PageLoaderProps {
  label?: string;
  /**
   * Layout footprint:
   * - `page` (default): fills the route content area and centers vertically & horizontally.
   * - `fullscreen`: fills the viewport height (`min-h-dvh`) for top-level app Suspense.
   * - `compact`: smaller footprint for inline sections and Settings panels.
   */
  variant?: "page" | "fullscreen" | "compact";
  className?: string;
}

export function PageLoader({ label = "Loading…", variant = "page", className }: PageLoaderProps) {
  const isCompact = variant === "compact";
  return (
    <div
      role="status"
      aria-live="polite"
      data-slot="page-loader"
      data-variant={variant}
      className={cn(
        "adi-loader-enter flex w-full flex-col items-center justify-center text-center select-none",
        variant === "fullscreen" && "min-h-dvh flex-1 gap-4 p-8",
        variant === "page" && "min-h-[240px] flex-1 gap-3.5 p-8",
        variant === "compact" && "gap-2.5 px-6 py-12",
        className,
      )}
    >
      <div className="relative flex items-center justify-center">
        <span
          aria-hidden="true"
          className={cn(
            "adi-loader-glow pointer-events-none absolute rounded-full blur-xl",
            isCompact ? "size-11" : "size-16",
          )}
        />
        <AdiLogo colored animated className={cn("relative", isCompact ? "size-8" : "size-11")} />
      </div>
      {label && (
        <span
          className={cn("text-muted-foreground tracking-tight", isCompact ? "text-xs" : "text-sm")}
        >
          {label}
        </span>
      )}
    </div>
  );
}

import { memo } from "react";

import { Button, cn } from "@design-system/ui";

import { useExpertMode } from "../lib/expert-mode";

/**
 * Topbar switch for Expert mode. Off by default; controls visibility of advanced UI controls.
 */
export const ExpertModeToggle = memo(function ExpertModeToggle({
  className,
}: {
  className?: string;
}) {
  const { enabled, toggle } = useExpertMode();

  return (
    <Button
      type="button"
      variant="ghost"
      size="sm"
      role="switch"
      aria-checked={enabled}
      aria-label="Expert mode"
      title={
        enabled
          ? "Expert mode is on — click to hide advanced controls"
          : "Expert mode is off — click to show advanced controls"
      }
      data-slot="expert-mode-toggle"
      data-state={enabled ? "on" : "off"}
      onClick={toggle}
      className={cn(
        "h-7 shrink-0 gap-1.5 rounded-md border px-2 text-xs font-medium transition-colors",
        enabled
          ? "border-brand/50 bg-brand/10 text-foreground hover:border-brand/70 hover:bg-brand/15"
          : "border-border bg-card/70 text-muted-foreground hover:border-foreground/25 hover:bg-card hover:text-foreground",
        className,
      )}
    >
      <span>Expert</span>
      <span
        aria-hidden="true"
        data-slot="expert-mode-track"
        className={cn(
          "inline-flex h-3.5 w-6 shrink-0 items-center rounded-full p-0.5 transition-colors motion-reduce:transition-none",
          enabled ? "bg-brand" : "bg-input",
        )}
      >
        <span
          className={cn(
            "bg-background block size-2.5 rounded-full shadow-xs transition-transform motion-reduce:transition-none",
            enabled ? "translate-x-2.5" : "translate-x-0",
          )}
        />
      </span>
    </Button>
  );
});

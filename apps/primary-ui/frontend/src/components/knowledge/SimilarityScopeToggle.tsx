import { Globe, Layers } from "lucide-react";

import { cn } from "@design-system/ui";

import type { SimilarityScope } from "../../lib/knowledge-similarity";

export function SimilarityScopeToggle({
  scope,
  onChange,
  baseDisabled = false,
  baseLabel = "This base",
  compact = false,
}: {
  scope: SimilarityScope;
  onChange: (next: SimilarityScope) => void;
  baseDisabled?: boolean;
  baseLabel?: string;
  compact?: boolean;
}) {
  return (
    <div
      role="group"
      aria-label="Similarity scope"
      data-slot="knowledge-similarity-scope"
      className="bg-muted/60 inline-flex shrink-0 items-center rounded-lg border p-0.5 text-xs"
    >
      <button
        type="button"
        aria-pressed={scope === "all"}
        onClick={() => onChange("all")}
        className={cn(
          "inline-flex items-center gap-1 rounded-md transition-colors",
          compact ? "h-6 px-2 text-[11px]" : "h-7 px-2.5 text-xs",
          scope === "all"
            ? "bg-background text-foreground font-medium shadow-xs"
            : "text-muted-foreground hover:text-foreground",
        )}
      >
        <Globe aria-hidden="true" className="size-3" />
        All bases
      </button>
      <button
        type="button"
        aria-pressed={scope === "base"}
        disabled={baseDisabled}
        onClick={() => onChange("base")}
        className={cn(
          "inline-flex items-center gap-1 rounded-md transition-colors disabled:opacity-45",
          compact ? "h-6 px-2 text-[11px]" : "h-7 px-2.5 text-xs",
          scope === "base"
            ? "bg-background text-foreground font-medium shadow-xs"
            : "text-muted-foreground hover:text-foreground",
        )}
      >
        <Layers aria-hidden="true" className="size-3" />
        <span className="max-w-28 truncate">{baseLabel}</span>
      </button>
    </div>
  );
}

import { Sparkles } from "lucide-react";

import { cn } from "@design-system/ui";

import type { SearchMode } from "./useKnowledgeActions";

export function SearchModeToggle({
  searchMode,
  onChange,
  compact = false,
}: {
  searchMode: SearchMode;
  onChange: (next: SearchMode) => void;
  compact?: boolean;
}) {
  return (
    <div
      role="group"
      aria-label="Search mode"
      data-slot="knowledge-search-mode"
      className="bg-muted/60 inline-flex shrink-0 items-center rounded-lg border p-0.5 text-xs"
    >
      <button
        type="button"
        aria-pressed={searchMode === "semantic"}
        onClick={() => onChange("semantic")}
        className={cn(
          "inline-flex items-center gap-1 rounded-md transition-colors",
          compact ? "h-6 px-2 text-[11px]" : "h-7 px-2.5 text-xs",
          searchMode === "semantic"
            ? "bg-background text-foreground font-medium shadow-xs"
            : "text-muted-foreground hover:text-foreground",
        )}
      >
        <Sparkles aria-hidden="true" className="size-3" />
        By meaning
      </button>
      <button
        type="button"
        aria-pressed={searchMode === "text"}
        onClick={() => onChange("text")}
        className={cn(
          "inline-flex items-center gap-1 rounded-md transition-colors",
          compact ? "h-6 px-2 text-[11px]" : "h-7 px-2.5 text-xs",
          searchMode === "text"
            ? "bg-background text-foreground font-medium shadow-xs"
            : "text-muted-foreground hover:text-foreground",
        )}
      >
        By words
      </button>
    </div>
  );
}

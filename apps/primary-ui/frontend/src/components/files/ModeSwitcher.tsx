import { Code2, Columns2, Eye, FileDiff, SlidersHorizontal } from "lucide-react";

import { cn } from "@design-system/ui";

import { supportedModesForKind, type FileKind, type FileViewMode } from "../../lib/files";

export function ModeSwitcher({
  kind,
  mode,
  showDiff = false,
  dirty = false,
  onChange,
}: {
  kind: FileKind;
  mode: FileViewMode;
  showDiff?: boolean;
  dirty?: boolean;
  onChange: (next: FileViewMode) => void;
}) {
  const support = supportedModesForKind(kind);
  const items: {
    id: FileViewMode;
    label: string;
    enabled: boolean;
    icon: typeof Eye;
    title: string;
    indicator?: boolean;
  }[] = [
    ...(support.interactive
      ? [
          {
            id: "interactive" as const,
            label: "Interactive",
            enabled: true,
            icon: SlidersHorizontal,
            title: "Interactive editor",
          },
        ]
      : []),
    ...(support.split
      ? [
          {
            id: "split" as const,
            label: "Split",
            enabled: true,
            icon: Columns2,
            title: "Side-by-side editor and live preview",
          },
        ]
      : []),
    {
      id: "view",
      label: "View",
      enabled: support.view,
      icon: Eye,
      title: "Read-only preview",
    },
    {
      id: "raw",
      label: "Raw",
      enabled: support.raw,
      icon: Code2,
      title: support.rawReadOnly ? "Raw structure (read-only)" : "Raw text editor",
    },
    ...(support.diff && showDiff
      ? [
          {
            id: "diff" as const,
            label: "Diff",
            enabled: true,
            icon: FileDiff,
            title: dirty ? "Compare changes" : "Compare git history",
            indicator: dirty,
          },
        ]
      : []),
  ];

  return (
    <div
      role="tablist"
      aria-label="File viewer mode"
      data-slot="files-mode-switcher"
      className="bg-muted flex shrink-0 items-center rounded-md p-0.5 text-xs"
    >
      {items.map((item) => {
        const Icon = item.icon;
        const active = mode === item.id;
        return (
          <button
            key={item.id}
            type="button"
            role="tab"
            aria-selected={active}
            disabled={!item.enabled}
            title={item.title}
            data-mode={item.id}
            onClick={() => onChange(item.id)}
            className={cn(
              "inline-flex items-center gap-1 rounded px-2 py-1 text-xs transition-colors",
              active
                ? "bg-background text-foreground font-medium shadow-xs"
                : "text-muted-foreground hover:text-foreground",
              !item.enabled && "cursor-not-allowed opacity-40 hover:text-muted-foreground",
            )}
          >
            <Icon aria-hidden="true" className="size-3" />
            <span className="hidden sm:inline">{item.label}</span>
            {item.indicator && (
              <span
                aria-hidden="true"
                data-slot="files-diff-indicator"
                className="bg-warning size-1.5 shrink-0 rounded-full"
              />
            )}
          </button>
        );
      })}
    </div>
  );
}

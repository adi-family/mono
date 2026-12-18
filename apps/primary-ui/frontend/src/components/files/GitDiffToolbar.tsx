import { ArrowLeftRight, GitBranch, X } from "lucide-react";

import { Button } from "@design-system/ui";

export function CompareDiffToolbar({
  comparePath,
  activePath,
  onSwap,
  onClear,
}: {
  comparePath: string;
  activePath: string;
  onSwap: () => void;
  onClear: () => void;
}) {
  return (
    <div
      data-slot="file-diff-range-bar"
      className="bg-muted/20 flex shrink-0 flex-wrap items-center gap-2 border-b px-3 py-1.5 text-xs sm:px-4"
    >
      <span className="text-muted-foreground font-medium">From</span>
      <span className="bg-background border-input max-w-[260px] truncate rounded-md border px-2 py-1 font-mono text-xs">
        {comparePath}
      </span>
      <Button
        type="button"
        size="icon"
        variant="ghost"
        className="size-7"
        title="Swap From and To files"
        aria-label="Swap From and To files"
        onClick={onSwap}
      >
        <ArrowLeftRight aria-hidden="true" className="size-3.5" />
      </Button>
      <span className="text-muted-foreground font-medium">To</span>
      <span className="bg-background border-input max-w-[260px] truncate rounded-md border px-2 py-1 font-mono text-xs">
        {activePath}
      </span>
      <Button
        type="button"
        size="sm"
        variant="ghost"
        className="text-muted-foreground ml-auto h-7 px-2 text-xs"
        onClick={onClear}
        title="Exit two-file comparison"
      >
        <X aria-hidden="true" className="size-3.5" />
        Clear compare
      </Button>
    </div>
  );
}

export function GitDiffToolbar({
  branch,
  fromTarget,
  toTarget,
  options,
  onChangeFrom,
  onChangeTo,
  onSwap,
}: {
  branch: string | null;
  fromTarget: string;
  toTarget: string;
  options: readonly { value: string; label: string }[];
  onChangeFrom: (value: string) => void;
  onChangeTo: (value: string) => void;
  onSwap: () => void;
}) {
  return (
    <div
      data-slot="file-diff-range-bar"
      className="bg-muted/20 flex shrink-0 flex-wrap items-center gap-2 border-b px-3 py-1.5 text-xs sm:px-4"
    >
      {branch && (
        <span className="text-muted-foreground hidden items-center gap-1 font-mono text-[11px] lg:inline-flex">
          <GitBranch aria-hidden="true" className="size-3" />
          {branch}
        </span>
      )}
      <label className="flex min-w-0 items-center gap-1.5">
        <span className="text-muted-foreground shrink-0 font-medium">From</span>
        <select
          data-slot="file-diff-from"
          aria-label="Diff from"
          value={fromTarget}
          onChange={(e) => onChangeFrom(e.target.value)}
          className="bg-background border-input focus-visible:ring-ring/50 h-7 max-w-[260px] truncate rounded-md border px-2 font-mono text-xs outline-none focus-visible:ring-2"
        >
          {options.map((opt) => (
            <option key={opt.value} value={opt.value}>
              {opt.label}
            </option>
          ))}
        </select>
      </label>
      <Button
        type="button"
        size="icon"
        variant="ghost"
        className="size-7 shrink-0"
        data-slot="file-diff-swap"
        title="Swap From and To"
        aria-label="Swap From and To"
        onClick={onSwap}
      >
        <ArrowLeftRight aria-hidden="true" className="size-3.5" />
      </Button>
      <label className="flex min-w-0 items-center gap-1.5">
        <span className="text-muted-foreground shrink-0 font-medium">To</span>
        <select
          data-slot="file-diff-to"
          aria-label="Diff to"
          value={toTarget}
          onChange={(e) => onChangeTo(e.target.value)}
          className="bg-background border-input focus-visible:ring-ring/50 h-7 max-w-[260px] truncate rounded-md border px-2 font-mono text-xs outline-none focus-visible:ring-2"
        >
          {options.map((opt) => (
            <option key={opt.value} value={opt.value}>
              {opt.label}
            </option>
          ))}
        </select>
      </label>
    </div>
  );
}

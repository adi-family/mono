import { useEffect, useRef, useState, type ReactNode } from "react";
import {
  Archive,
  Check,
  ChevronDown,
  Circle,
  CircleCheck,
  CircleMinus,
  CornerDownRight,
  Folder,
  FolderOpen,
  ListFilter,
  X,
} from "lucide-react";
import { cn } from "@design-system/ui";
import type { ProjectOption, TaskUiStatus } from "../../lib/tasks";

export function TaskStatusIcon({
  status,
  size = "md",
  className,
}: {
  status: TaskUiStatus;
  size?: "sm" | "md";
  className?: string;
}) {
  const dims = size === "sm" ? "size-3.5" : "size-[18px]";
  switch (status) {
    case "open":
      return (
        <Circle
          role="img"
          aria-label="Open"
          strokeWidth={1.75}
          className={cn(dims, "text-foreground shrink-0", className)}
        />
      );
    case "blocked":
      return (
        <CircleMinus
          role="img"
          aria-label="Blocked"
          strokeWidth={1.75}
          className={cn(dims, "shrink-0 text-[#D96B43] dark:text-[#F08A66]", className)}
        />
      );
    case "done":
      return (
        <CircleCheck
          role="img"
          aria-label="Done"
          strokeWidth={1.75}
          className={cn(dims, "text-muted-foreground/70 shrink-0", className)}
        />
      );
    case "archived":
      return (
        <Archive
          role="img"
          aria-label="Archived"
          strokeWidth={1.75}
          className={cn(dims, "text-muted-foreground/60 shrink-0", className)}
        />
      );
  }
}

export interface FilterMenuOption {
  value: string;
  label: string;
  hint?: string;
}

export function FilterDropdown({
  label,
  icon,
  value,
  options,
  onChange,
  onRemove,
  defaultOpen = false,
  onDismiss,
  variant = "outline",
  dataSlot,
}: {
  label: string;
  icon: ReactNode;
  value: string;
  options: readonly FilterMenuOption[];
  onChange: (value: string) => void;
  /** When set, shows a quick remove button (used for optional filters added via Add filter). */
  onRemove?: () => void;
  defaultOpen?: boolean;
  /** Called when the menu closes without picking an option (outside click, Escape, toggle). */
  onDismiss?: () => void;
  variant?: "outline" | "ghost";
  dataSlot?: string;
}) {
  const [open, setOpen] = useState(defaultOpen);
  const rootRef = useRef<HTMLDivElement>(null);
  const active = value !== "all";
  const current = options.find((opt) => opt.value === value);

  const dismiss = () => {
    setOpen(false);
    onDismiss?.();
  };

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      if (event.target instanceof Node && !rootRef.current?.contains(event.target)) {
        dismiss();
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") dismiss();
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  return (
    <div ref={rootRef} className="relative inline-flex items-center" data-slot={dataSlot}>
      <div
        className={cn(
          "inline-flex h-8 items-center rounded-lg text-[13px] transition-colors",
          variant === "outline" && "border-input border",
          active
            ? "bg-muted text-foreground border-foreground/20 font-medium"
            : "text-muted-foreground hover:text-foreground hover:bg-muted/50 bg-transparent",
        )}
      >
        <button
          type="button"
          aria-haspopup="menu"
          aria-expanded={open}
          onClick={() => (open ? dismiss() : setOpen(true))}
          className={cn(
            "focus-visible:ring-ring inline-flex h-full items-center gap-1.5 rounded-lg px-2.5 outline-none focus-visible:ring-2",
            onRemove && "pr-1.5",
          )}
        >
          {icon}
          <span className="max-w-36 truncate">{active && current ? current.label : label}</span>
          {variant === "outline" && (
            <ChevronDown aria-hidden="true" strokeWidth={1.75} className="size-3 opacity-70" />
          )}
        </button>
        {onRemove && (
          <button
            type="button"
            aria-label={`Remove ${label} filter`}
            data-slot="filter-remove"
            onClick={(event) => {
              event.stopPropagation();
              onRemove();
            }}
            className="text-muted-foreground hover:text-foreground focus-visible:ring-ring mr-1 inline-flex size-5 items-center justify-center rounded-sm outline-none focus-visible:ring-2"
          >
            <X aria-hidden="true" strokeWidth={2} className="size-3" />
          </button>
        )}
      </div>
      {open && (
        <div
          role="menu"
          aria-label={label}
          className="bg-popover text-popover-foreground border-border absolute top-full left-0 z-40 mt-1 max-h-72 min-w-48 overflow-y-auto rounded-lg border p-1 shadow-md"
        >
          {options.map((option) => {
            const selected = option.value === value;
            return (
              <button
                key={option.value}
                type="button"
                role="menuitemradio"
                aria-checked={selected}
                onClick={() => {
                  onChange(option.value);
                  setOpen(false);
                }}
                className="hover:bg-accent focus:bg-accent flex w-full items-center gap-2 rounded-sm px-2 py-1.5 text-left text-xs outline-none"
              >
                <Check
                  aria-hidden="true"
                  className={cn("size-3.5 shrink-0", !selected && "invisible")}
                />
                <span className="min-w-0 flex-1 truncate">{option.label}</span>
                {option.hint && (
                  <span className="text-muted-foreground shrink-0 text-[11px]">{option.hint}</span>
                )}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}

export function ProjectFilterDropdown({
  value,
  options,
  onChange,
  dataSlot = "filter-project",
}: {
  value: string;
  options: readonly ProjectOption[];
  onChange: (value: string) => void;
  dataSlot?: string;
}) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const active = value !== "all";
  const current = options.find((opt) => opt.value === value);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      if (event.target instanceof Node && !rootRef.current?.contains(event.target)) {
        setOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setOpen(false);
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  const allOption = options.find((opt) => opt.value === "all");
  const restOptions = options.filter((opt) => opt.value !== "all");

  return (
    <div ref={rootRef} className="relative" data-slot={dataSlot}>
      <button
        type="button"
        aria-label="Project"
        aria-haspopup="menu"
        aria-expanded={open}
        title={current ? `Project: ${current.pathLabel}` : "Project"}
        onClick={() => setOpen((prev) => !prev)}
        className={cn(
          "border-input focus-visible:ring-ring inline-flex h-8 items-center gap-2 rounded-lg border px-2.5 text-[13px] outline-none transition-colors focus-visible:ring-2",
          active
            ? "bg-muted text-foreground border-foreground/20 font-medium"
            : "text-muted-foreground hover:text-foreground hover:bg-muted/50 bg-transparent",
        )}
      >
        <Folder aria-hidden="true" strokeWidth={1.75} className="size-3.5 shrink-0" />
        <span className="hidden sm:inline">Project</span>
        <span className="text-foreground max-w-44 truncate font-medium">
          {current ? current.pathLabel : "All projects"}
        </span>
        <ChevronDown aria-hidden="true" strokeWidth={1.75} className="size-3 opacity-70" />
      </button>
      {open && (
        <div
          role="menu"
          aria-label="Project"
          className="bg-popover text-popover-foreground border-border absolute top-full left-0 z-40 mt-1 max-h-80 min-w-60 overflow-y-auto rounded-lg border p-1 shadow-md"
        >
          {allOption && (
            <>
              <button
                type="button"
                role="menuitemradio"
                aria-checked={value === "all"}
                data-project="all"
                onClick={() => {
                  onChange("all");
                  setOpen(false);
                }}
                className="hover:bg-accent focus:bg-accent flex w-full items-center gap-2 rounded-sm px-2 py-1.5 text-left text-xs outline-none"
              >
                <Check
                  aria-hidden="true"
                  className={cn("size-3.5 shrink-0", value !== "all" && "invisible")}
                />
                <span className="min-w-0 flex-1 truncate font-medium">{allOption.label}</span>
              </button>
              <div role="separator" className="bg-border my-1 h-px" />
            </>
          )}
          {restOptions.map((option) => {
            const selected = option.value === value;
            return (
              <button
                key={option.value}
                type="button"
                role="menuitemradio"
                aria-checked={selected}
                data-project={option.value}
                data-depth={option.depth}
                onClick={() => {
                  onChange(option.value);
                  setOpen(false);
                }}
                style={{ paddingLeft: `${8 + option.depth * 16}px` }}
                className="hover:bg-accent focus:bg-accent flex w-full items-center gap-1.5 rounded-sm py-1.5 pr-2 text-left text-xs outline-none"
              >
                <Check
                  aria-hidden="true"
                  className={cn("size-3.5 shrink-0", !selected && "invisible")}
                />
                {option.depth > 0 ? (
                  <CornerDownRight
                    aria-hidden="true"
                    strokeWidth={1.75}
                    className="text-muted-foreground/70 size-3 shrink-0"
                  />
                ) : option.hasChildren ? (
                  <FolderOpen
                    aria-hidden="true"
                    strokeWidth={1.75}
                    className="text-muted-foreground size-3.5 shrink-0"
                  />
                ) : (
                  <Folder
                    aria-hidden="true"
                    strokeWidth={1.75}
                    className="text-muted-foreground size-3.5 shrink-0"
                  />
                )}
                <span
                  className={cn(
                    "min-w-0 flex-1 truncate",
                    option.hasChildren && "font-medium",
                    option.depth > 0 && "text-foreground/90",
                  )}
                >
                  {option.label}
                </span>
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}

export interface AddFilterOption {
  key: string;
  label: string;
  icon: ReactNode;
}

export function AddFilterMenu({
  options,
  onAdd,
  dataSlot = "add-filter",
}: {
  options: readonly AddFilterOption[];
  onAdd: (key: string) => void;
  dataSlot?: string;
}) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      if (event.target instanceof Node && !rootRef.current?.contains(event.target)) {
        setOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setOpen(false);
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  if (options.length === 0) return null;

  return (
    <div ref={rootRef} className="relative" data-slot={dataSlot}>
      <button
        type="button"
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen((prev) => !prev)}
        className="text-muted-foreground hover:text-foreground hover:bg-muted/50 focus-visible:ring-ring inline-flex h-8 items-center gap-1.5 rounded-lg px-2.5 text-[13px] outline-none transition-colors focus-visible:ring-2"
      >
        <ListFilter aria-hidden="true" strokeWidth={1.75} className="size-3.5 shrink-0" />
        <span>Add filter</span>
      </button>
      {open && (
        <div
          role="menu"
          aria-label="Add filter"
          className="bg-popover text-popover-foreground border-border absolute top-full left-0 z-40 mt-1 min-w-48 rounded-lg border p-1 shadow-md"
        >
          {options.map((option) => (
            <button
              key={option.key}
              type="button"
              role="menuitem"
              data-add-filter={option.key}
              onClick={() => {
                setOpen(false);
                onAdd(option.key);
              }}
              className="hover:bg-accent focus:bg-accent flex w-full items-center gap-2 rounded-sm px-2 py-1.5 text-left text-xs outline-none"
            >
              {option.icon}
              <span className="min-w-0 flex-1 truncate">{option.label}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

export interface MultiFilterOption {
  value: string;
  label: string;
  icon?: ReactNode;
  count?: number;
}

export function MultiFilterDropdown({
  label,
  allLabel,
  totalCount,
  icon,
  values,
  options,
  onToggle,
  onClear,
  footer,
  dataSlot,
}: {
  label: string;
  allLabel: string;
  totalCount?: number;
  icon: ReactNode;
  values: readonly string[];
  options: readonly MultiFilterOption[];
  onToggle: (value: string) => void;
  onClear: () => void;
  footer?: ReactNode;
  dataSlot?: string;
}) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const active = values.length > 0;
  const selectedLabels = options
    .filter((option) => values.includes(option.value))
    .map((option) => option.label);
  const buttonText = active ? selectedLabels.join(", ") : label;

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      if (event.target instanceof Node && !rootRef.current?.contains(event.target)) {
        setOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setOpen(false);
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  return (
    <div ref={rootRef} className="relative" data-slot={dataSlot}>
      <button
        type="button"
        aria-haspopup="menu"
        aria-expanded={open}
        title={active ? `${label}: ${selectedLabels.join(", ")}` : label}
        onClick={() => setOpen((prev) => !prev)}
        className={cn(
          "border-input focus-visible:ring-ring inline-flex h-8 items-center gap-1.5 rounded-lg border px-2.5 text-[13px] outline-none transition-colors focus-visible:ring-2",
          active
            ? "bg-muted text-foreground border-foreground/20 font-medium"
            : "text-muted-foreground hover:text-foreground hover:bg-muted/50 bg-transparent",
        )}
      >
        {icon}
        <span className="max-w-36 truncate">{buttonText}</span>
        <ChevronDown aria-hidden="true" strokeWidth={1.75} className="size-3 opacity-70" />
      </button>
      {open && (
        <div
          role="menu"
          aria-label={label}
          className="bg-popover text-popover-foreground border-border absolute top-full left-0 z-40 mt-1 max-h-72 min-w-48 overflow-y-auto rounded-lg border p-1 shadow-md"
        >
          <button
            type="button"
            role="menuitemcheckbox"
            aria-checked={!active}
            data-status="all"
            onClick={() => {
              onClear();
              setOpen(false);
            }}
            className="hover:bg-accent focus:bg-accent flex w-full items-center gap-2 rounded-sm px-2 py-1.5 text-left text-xs outline-none"
          >
            <Check aria-hidden="true" className={cn("size-3.5 shrink-0", active && "invisible")} />
            <span className="min-w-0 flex-1 truncate">{allLabel}</span>
            {totalCount !== undefined && (
              <span className="text-muted-foreground shrink-0 font-mono text-[11px] tabular-nums">
                {totalCount}
              </span>
            )}
          </button>
          <div role="separator" className="bg-border my-1 h-px" />
          {options.map((option) => {
            const selected = values.includes(option.value);
            return (
              <button
                key={option.value}
                type="button"
                role="menuitemcheckbox"
                aria-checked={selected}
                data-status={option.value}
                onClick={() => onToggle(option.value)}
                className="hover:bg-accent focus:bg-accent flex w-full items-center gap-2 rounded-sm px-2 py-1.5 text-left text-xs outline-none"
              >
                <Check
                  aria-hidden="true"
                  className={cn("size-3.5 shrink-0", !selected && "invisible")}
                />
                {option.icon}
                <span className="min-w-0 flex-1 truncate">{option.label}</span>
                {option.count !== undefined && (
                  <span className="text-muted-foreground shrink-0 font-mono text-[11px] tabular-nums">
                    {option.count}
                  </span>
                )}
              </button>
            );
          })}
          {footer && (
            <>
              <div role="separator" className="bg-border my-1 h-px" />
              {footer}
            </>
          )}
        </div>
      )}
    </div>
  );
}

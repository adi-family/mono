import { memo, type PointerEvent as ReactPointerEvent } from "react";
import { ChevronDown, ChevronRight, CircleMinus, Link2, Network } from "lucide-react";

import { cn } from "@design-system/ui";

import { sourceName } from "../../lib/app-chat-sources";
import {
  blockedReasonSummary,
  formatScheduleRange,
  GANTT_ROW_HEIGHT,
  type GanttBarLayout,
  type GanttDragMode,
  type GanttTreeRow,
} from "../../lib/tasks";
import { TaskStatusIcon } from "./TaskStatusIcon";

export interface GanttRowActions {
  onSelectTask: (key: string) => void;
  onFocusTask: (key: string) => void;
  onToggleCollapse: (key: string) => void;
  onHoverTask: (key: string | null) => void;
  onBarPointerDown: (
    event: ReactPointerEvent<HTMLElement>,
    bar: GanttBarLayout,
    mode: GanttDragMode,
  ) => void;
  onConnectPointerDown: (event: ReactPointerEvent<HTMLElement>, bar: GanttBarLayout) => void;
  onLinkTargetEnter: (key: string) => void;
  onLinkTargetLeave: (key: string) => void;
  onLinkTargetUp: (event: ReactPointerEvent<HTMLElement>, key: string) => void;
}

export const GanttTreeRowItem = memo(function GanttTreeRowItem({
  row,
  multiSource,
  selected,
  chainRole,
  dimmed,
  isLinkTarget,
  actionsRef,
}: {
  row: GanttTreeRow;
  multiSource: boolean;
  selected: boolean;
  chainRole: "focus" | "upstream" | "downstream" | null;
  dimmed: boolean;
  isLinkTarget: boolean;
  actionsRef: React.RefObject<GanttRowActions>;
}) {
  const { task } = row;
  const blockedHint = blockedReasonSummary(task);
  const resolved = task.uiStatus === "done" || task.uiStatus === "archived";

  return (
    <div
      role="row"
      data-slot="gantt-tree-row"
      data-task-id={task.row.id}
      data-source={task.row.source ?? ""}
      data-depth={row.depth}
      data-selected={selected ? "true" : undefined}
      data-chain-role={chainRole ?? undefined}
      onMouseEnter={() => actionsRef.current.onHoverTask(row.key)}
      onMouseLeave={() => actionsRef.current.onHoverTask(null)}
      style={{ height: `${GANTT_ROW_HEIGHT}px` }}
      className={cn(
        "border-border relative flex items-center gap-1 border-b pr-2.5 text-[13px] transition-colors select-none",
        selected
          ? "bg-accent/70 before:bg-brand before:absolute before:inset-y-0 before:left-0 before:w-[2px]"
          : isLinkTarget
            ? "bg-amber-500/12"
            : chainRole === "upstream" || chainRole === "downstream"
              ? "bg-accent/40"
              : "hover:bg-accent/35 bg-background",
        dimmed && "opacity-55",
      )}
    >
      {/* Indentation + expand/collapse chevron */}
      <div
        className="flex shrink-0 items-center"
        style={{ paddingLeft: `${8 + row.depth * 16}px` }}
      >
        {row.hasChildren ? (
          <button
            type="button"
            aria-label={row.expanded ? `Collapse ${task.row.id}` : `Expand ${task.row.id}`}
            aria-expanded={row.expanded}
            data-slot="gantt-row-toggle"
            data-task-id={task.row.id}
            onClick={(event) => {
              event.stopPropagation();
              actionsRef.current.onToggleCollapse(row.key);
            }}
            className="text-muted-foreground hover:text-foreground hover:bg-muted inline-flex size-5 items-center justify-center rounded transition-colors"
          >
            {row.expanded ? (
              <ChevronDown aria-hidden="true" strokeWidth={1.5} className="size-3.5" />
            ) : (
              <ChevronRight aria-hidden="true" strokeWidth={1.5} className="size-3.5" />
            )}
          </button>
        ) : (
          <span aria-hidden="true" className="inline-block size-5 shrink-0" />
        )}
      </div>

      {/* Row select button */}
      <button
        type="button"
        data-slot="gantt-tree-select"
        data-task-id={task.row.id}
        onClick={() => actionsRef.current.onSelectTask(row.key)}
        onDoubleClick={() => {
          if (task.hasSubs) actionsRef.current.onFocusTask(row.key);
        }}
        className="focus-visible:ring-ring flex min-w-0 flex-1 items-center gap-2 rounded py-1 text-left outline-none focus-visible:ring-2"
      >
        <TaskStatusIcon status={task.uiStatus} size="sm" />
        <span className="text-muted-foreground shrink-0 font-mono text-[11px] tabular-nums">
          {task.row.id}
        </span>
        <span
          title={task.row.title}
          className={cn(
            "min-w-0 flex-1 truncate",
            resolved ? "text-muted-foreground line-through" : "text-foreground font-medium",
          )}
        >
          {task.row.title}
        </span>
      </button>

      {/* Subtle multi-machine badge */}
      {multiSource && (
        <span
          title={sourceName(task.row.source)}
          className="text-muted-foreground hidden shrink-0 items-center gap-0.5 text-[11px] xl:inline-flex"
        >
          <Network aria-hidden="true" strokeWidth={1.5} className="size-3 shrink-0" />
        </span>
      )}

      {/* Subtle blocker / blocks indicator */}
      {task.blockedByOpen > 0 ? (
        <span
          data-slot="gantt-row-blocked-badge"
          title={blockedHint ?? undefined}
          className="inline-flex shrink-0 items-center gap-0.5 rounded-full bg-amber-500/12 px-1.5 py-0.5 text-[11px] font-medium text-[#D96B43] tabular-nums dark:text-[#F08A66]"
        >
          <CircleMinus aria-hidden="true" strokeWidth={1.5} className="size-3 shrink-0" />
          <span>{task.blockedByOpen}</span>
        </span>
      ) : task.blocksCount > 0 ? (
        <span
          data-slot="gantt-row-blocks-badge"
          title={`Blocks ${task.blocksCount} ${task.blocksCount === 1 ? "task" : "tasks"}`}
          className="bg-muted text-muted-foreground inline-flex shrink-0 items-center gap-0.5 rounded-full px-1.5 py-0.5 text-[11px] tabular-nums"
        >
          <Link2 aria-hidden="true" strokeWidth={1.5} className="size-3 shrink-0" />
          <span>{task.blocksCount}</span>
        </span>
      ) : null}
    </div>
  );
});

export const GanttTimelineBar = memo(function GanttTimelineBar({
  bar,
  selected,
  busy,
  isDragging,
  isLinkingSource,
  isLinkTarget,
  linkingActive,
  chainRole,
  dimmed,
  actionsRef,
}: {
  bar: GanttBarLayout;
  selected: boolean;
  busy: boolean;
  isDragging: boolean;
  isLinkingSource: boolean;
  isLinkTarget: boolean;
  linkingActive: boolean;
  chainRole: "focus" | "upstream" | "downstream" | null;
  dimmed: boolean;
  actionsRef: React.RefObject<GanttRowActions>;
}) {
  const { task } = bar;
  const resolved = task.uiStatus === "done" || task.uiStatus === "archived";
  const isBlocked = task.uiStatus === "blocked";
  const scheduleLabel =
    formatScheduleRange(task.row.start_at, task.row.due_at) ??
    (bar.isSummary ? "Rollup from subtasks" : "Auto-placed (drag to schedule)");

  const barToneClass = bar.isSummary
    ? "bg-foreground/15 border-foreground/40 text-foreground"
    : !bar.isPlanned
      ? isBlocked
        ? "border-dashed border-[#D96B43]/60 bg-[#D96B43]/10 text-foreground dark:border-[#F08A66]/60 dark:bg-[#F08A66]/10"
        : resolved
          ? "border-dashed border-border bg-muted/35 text-muted-foreground"
          : "border-dashed border-muted-foreground/45 bg-muted/45 text-foreground/90"
      : isBlocked
        ? "border-[#D96B43]/65 bg-[#D96B43]/18 text-foreground dark:border-[#F08A66]/60 dark:bg-[#F08A66]/18"
        : resolved
          ? "border-border bg-muted/75 text-muted-foreground"
          : "border-foreground/30 bg-foreground/12 text-foreground dark:border-foreground/25 dark:bg-foreground/14";

  const showLabelInside = bar.width >= 96 && !bar.isSummary;

  return (
    <div
      data-slot="gantt-row-lane"
      data-task-id={task.row.id}
      data-source={task.row.source ?? ""}
      data-link-target={isLinkTarget ? "true" : undefined}
      onMouseEnter={() => {
        actionsRef.current.onHoverTask(bar.key);
        if (linkingActive) actionsRef.current.onLinkTargetEnter(bar.key);
      }}
      onMouseLeave={() => {
        actionsRef.current.onHoverTask(null);
        if (linkingActive) actionsRef.current.onLinkTargetLeave(bar.key);
      }}
      onPointerEnter={() => {
        if (linkingActive) actionsRef.current.onLinkTargetEnter(bar.key);
      }}
      onPointerLeave={() => {
        if (linkingActive) actionsRef.current.onLinkTargetLeave(bar.key);
      }}
      onPointerUp={(event) => {
        if (linkingActive) actionsRef.current.onLinkTargetUp(event, bar.key);
      }}
      style={{
        top: `${bar.rowIndex * GANTT_ROW_HEIGHT}px`,
        height: `${GANTT_ROW_HEIGHT}px`,
      }}
      className={cn(
        "border-border/60 absolute inset-x-0 border-b transition-colors",
        selected && "bg-accent/30",
        isLinkTarget && "bg-amber-500/12",
      )}
    >
      {/* Optional rollup bracket underneath an explicitly dated parent */}
      {!bar.isSummary && bar.rollup && (
        <div
          aria-hidden="true"
          data-slot="gantt-rollup-bracket"
          style={{
            left: `${bar.rollup.x}px`,
            width: `${bar.rollup.width}px`,
          }}
          className="border-muted-foreground/45 pointer-events-none absolute bottom-1 h-1.5 border-x border-b"
        />
      )}

      {/* Main task bar */}
      <div
        role="button"
        tabIndex={0}
        aria-label={`${task.row.id} ${task.row.title} (${scheduleLabel})`}
        data-slot="gantt-bar"
        data-task-id={task.row.id}
        data-source={task.row.source ?? ""}
        data-planned={bar.isPlanned ? "true" : "false"}
        data-summary={bar.isSummary ? "true" : "false"}
        data-schedule-kind={bar.scheduleKind}
        data-selected={selected ? "true" : undefined}
        data-dragging={isDragging ? "true" : undefined}
        title={`${task.row.id}: ${task.row.title}\n${scheduleLabel}`}
        onKeyDown={(event) => {
          if (event.key === "Enter" || event.key === " ") {
            event.preventDefault();
            actionsRef.current.onSelectTask(bar.key);
          }
        }}
        onPointerDown={(event) => {
          if (linkingActive || busy) return;
          actionsRef.current.onBarPointerDown(event, bar, "move");
        }}
        onPointerUp={(event) => {
          if (linkingActive) actionsRef.current.onLinkTargetUp(event, bar.key);
        }}
        style={{
          left: `${bar.x}px`,
          width: `${bar.width}px`,
          top: bar.isSummary ? "14px" : "7px",
          height: bar.isSummary ? "11px" : "26px",
        }}
        className={cn(
          "group focus-visible:ring-ring absolute flex items-center border transition-opacity outline-none select-none focus-visible:ring-2",
          bar.isSummary ? "rounded-xs" : "rounded-md",
          barToneClass,
          !busy && !linkingActive && "cursor-grab active:cursor-grabbing",
          linkingActive && !isLinkingSource && "cursor-crosshair",
          selected && "ring-foreground/40 ring-1",
          isLinkTarget && "ring-2 ring-[#D96B43] dark:ring-[#F08A66]",
          isLinkingSource && "ring-2 ring-foreground/50",
          chainRole === "upstream" && "ring-1 ring-[#D96B43]/70 dark:ring-[#F08A66]/70",
          chainRole === "downstream" && "ring-1 ring-foreground/45",
          dimmed && "opacity-35",
          isDragging && "z-20 opacity-90",
        )}
      >
        {/* Summary end-caps */}
        {bar.isSummary && (
          <>
            <span
              aria-hidden="true"
              className="bg-foreground/45 pointer-events-none absolute -bottom-1.5 left-0 h-2 w-1 rounded-b-xs"
            />
            <span
              aria-hidden="true"
              className="bg-foreground/45 pointer-events-none absolute right-0 -bottom-1.5 h-2 w-1 rounded-b-xs"
            />
          </>
        )}

        {/* Milestone accent diamond on start-only or due-only edge */}
        {bar.scheduleKind === "start-only" && (
          <span
            aria-hidden="true"
            className="bg-foreground/60 pointer-events-none absolute -left-1 size-2 rotate-45 rounded-[1px]"
          />
        )}
        {bar.scheduleKind === "due-only" && (
          <span
            aria-hidden="true"
            className="bg-foreground/60 pointer-events-none absolute -right-1 size-2 rotate-45 rounded-[1px]"
          />
        )}

        {/* Left resize handle */}
        {!busy && (
          <div
            data-slot="gantt-resize-start"
            data-task-id={task.row.id}
            aria-label={`Resize start of ${task.row.id}`}
            onPointerDown={(event) => {
              event.stopPropagation();
              actionsRef.current.onBarPointerDown(event, bar, "resize-start");
            }}
            className="hover:bg-foreground/20 absolute inset-y-0 left-0 z-10 w-2 cursor-ew-resize rounded-l-md transition-colors"
          />
        )}

        {/* Bar interior label */}
        {showLabelInside && (
          <span
            className={cn(
              "pointer-events-none min-w-0 flex-1 truncate px-2 text-xs leading-none font-medium",
              resolved && "line-through",
            )}
          >
            {task.row.title}
          </span>
        )}

        {/* Right resize handle */}
        {!busy && (
          <div
            data-slot="gantt-resize-end"
            data-task-id={task.row.id}
            aria-label={`Resize end of ${task.row.id}`}
            onPointerDown={(event) => {
              event.stopPropagation();
              actionsRef.current.onBarPointerDown(event, bar, "resize-end");
            }}
            className="hover:bg-foreground/20 absolute inset-y-0 right-0 z-10 w-2 cursor-ew-resize rounded-r-md transition-colors"
          />
        )}

        {/* Dependency connector handle (drag to another task to make target blocked_by this task) */}
        {!busy && (
          <button
            type="button"
            data-slot="gantt-connect-handle"
            data-task-id={task.row.id}
            aria-label={`Link dependency from ${task.row.id}`}
            title={`Drag to another task to mark it blocked by ${task.row.id}`}
            onPointerDown={(event) => {
              event.stopPropagation();
              actionsRef.current.onConnectPointerDown(event, bar);
            }}
            className={cn(
              "bg-background border-foreground/45 hover:border-[#D96B43] hover:bg-[#D96B43] dark:hover:border-[#F08A66] dark:hover:bg-[#F08A66] focus-visible:ring-ring absolute top-1/2 -right-2.5 z-20 flex size-3.5 -translate-y-1/2 cursor-crosshair items-center justify-center rounded-full border-[1.5px] transition-opacity outline-none focus-visible:opacity-100 focus-visible:ring-2",
              isLinkingSource || selected ? "opacity-100" : "opacity-0 group-hover:opacity-100",
            )}
          />
        )}
      </div>

      {/* Outside label when bar is narrow or summary */}
      {!showLabelInside && (
        <span
          style={{ left: `${bar.x + bar.width + (task.blocksCount > 0 ? 22 : 12)}px` }}
          className={cn(
            "bg-background/80 pointer-events-none absolute top-1/2 z-[15] max-w-[220px] -translate-y-1/2 truncate rounded-xs px-1 text-xs",
            resolved ? "text-muted-foreground line-through" : "text-muted-foreground",
            dimmed && "opacity-35",
          )}
        >
          {task.row.title}
        </span>
      )}
    </div>
  );
});

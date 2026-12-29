import type { EnrichedTask, TaskRow, TaskUiStatus } from "./types";

export function uiStatusOf(task: Pick<TaskRow, "effective" | "status">): TaskUiStatus {
  switch (task.effective) {
    case "blocked":
      return "blocked";
    case "done":
      return "done";
    case "archived":
      return "archived";
    case "ready":
      return "open";
    default:
      if (task.status === "done") return "done";
      if (task.status === "archived") return "archived";
      return "open";
  }
}

export function statusLabel(status: TaskUiStatus): string {
  switch (status) {
    case "open":
      return "Open";
    case "blocked":
      return "Blocked";
    case "done":
      return "Done";
    case "archived":
      return "Archived";
  }
}

/** Explains why a task is blocked (open blockers, open subtasks, or both). */
export function blockedReasonSummary(
  task: Pick<EnrichedTask, "uiStatus" | "subsOpen" | "blockedByOpen">,
): string | null {
  if (task.uiStatus !== "blocked") return null;
  const parts: string[] = [];
  if (task.blockedByOpen > 0) {
    parts.push(task.blockedByOpen === 1 ? "1 open blocker" : `${task.blockedByOpen} open blockers`);
  }
  if (task.subsOpen > 0) {
    parts.push(task.subsOpen === 1 ? "1 open subtask" : `${task.subsOpen} open subtasks`);
  }
  return parts.length > 0 ? `Blocked by ${parts.join(" and ")}` : "Blocked";
}

function toMs(unixSecOrMs: number): number {
  if (!Number.isFinite(unixSecOrMs) || unixSecOrMs <= 0) return 0;
  return unixSecOrMs > 10_000_000_000 ? unixSecOrMs : unixSecOrMs * 1000;
}

export function formatRelativeAge(unixSecOrMs: number, nowMs = Date.now()): string {
  const ms = toMs(unixSecOrMs);
  if (!ms) return "—";
  const diffSec = Math.max(0, Math.floor((nowMs - ms) / 1000));
  if (diffSec < 60) return "now";
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return `${mins}m`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h`;
  const days = Math.floor(hours / 24);
  if (days < 30) return `${days}d`;
  const months = Math.floor(days / 30);
  if (months < 12) return `${months}mo`;
  return `${Math.floor(months / 12)}y`;
}

export function formatTimelineStamp(unixSecOrMs: number, nowMs = Date.now()): string {
  const ms = toMs(unixSecOrMs);
  if (!ms) return "";
  const date = new Date(ms);
  const now = new Date(nowMs);
  const sameDay =
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate();
  if (sameDay) {
    return date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hour12: false });
  }
  return date.toLocaleDateString([], { month: "short", day: "numeric" });
}

export function formatFullTimestamp(unixSecOrMs: number): string {
  const ms = toMs(unixSecOrMs);
  if (!ms) return "";
  return new Date(ms).toLocaleString();
}

/** Format a Unix epoch second (or ms) as a local `YYYY-MM-DD` string for `<input type="date">`. */
export function unixSecToDateInput(unixSec?: number | null): string {
  if (typeof unixSec !== "number" || !Number.isFinite(unixSec) || unixSec <= 0) return "";
  const date = new Date(toMs(unixSec));
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

/** Parse a `YYYY-MM-DD` date input string into local midnight Unix epoch seconds, or `null` if blank/invalid. */
export function dateInputToUnixSec(value: string): number | null {
  const trimmed = value.trim();
  if (!trimmed) return null;
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(trimmed);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const date = new Date(year, month - 1, day, 0, 0, 0, 0);
  if (date.getFullYear() !== year || date.getMonth() !== month - 1 || date.getDate() !== day) {
    return null;
  }
  return Math.floor(date.getTime() / 1000);
}

/** Format a Unix epoch second as a compact human calendar date like "Dec 29" (or "Dec 29, 2027" if another year). */
export function formatScheduleDate(unixSec?: number | null, nowMs = Date.now()): string {
  if (typeof unixSec !== "number" || !Number.isFinite(unixSec) || unixSec <= 0) return "";
  const date = new Date(toMs(unixSec));
  const now = new Date(nowMs);
  if (date.getFullYear() === now.getFullYear()) {
    return date.toLocaleDateString([], { month: "short", day: "numeric" });
  }
  return date.toLocaleDateString([], { month: "short", day: "numeric", year: "numeric" });
}

/** Format an optional start/due pair into a concise label like "Dec 10 – Dec 14", "Starts Dec 10", or "Due Dec 14". */
export function formatScheduleRange(
  startAt?: number | null,
  dueAt?: number | null,
  nowMs = Date.now(),
): string | null {
  const startLabel = formatScheduleDate(startAt, nowMs);
  const dueLabel = formatScheduleDate(dueAt, nowMs);
  if (startLabel && dueLabel) {
    return startLabel === dueLabel ? startLabel : `${startLabel} – ${dueLabel}`;
  }
  if (startLabel) return `Starts ${startLabel}`;
  if (dueLabel) return `Due ${dueLabel}`;
  return null;
}

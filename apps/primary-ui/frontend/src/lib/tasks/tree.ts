import type { SettingsProject } from "../settings-api";
import { uiStatusOf } from "./format";
import {
  NO_PROJECT_VALUE,
  type EnrichedTask,
  type ProjectOption,
  type TaskIndex,
  type TaskRow,
  type TaskUiStatus,
  type UpdateTaskInput,
} from "./types";

/** Globally unique key for a task across machines; equals `id` for this machine. */
export function taskKey(source: string | undefined, id: string): string {
  return source ? `${source}\0${id}` : id;
}

export function buildTaskIndex(
  tasks: readonly TaskRow[],
  chatCounts: Record<string, number> = {},
  runningAgents: Record<string, readonly string[]> = {},
): TaskIndex {
  const byId = new Map<string, TaskRow>();
  for (const task of tasks) {
    byId.set(taskKey(task.source, task.id), task);
  }

  const childrenByParent = new Map<string | null, TaskRow[]>();
  for (const task of tasks) {
    const candidate = task.parent ? taskKey(task.source, task.parent) : null;
    const parentKey = candidate && byId.has(candidate) ? candidate : null;
    const list = childrenByParent.get(parentKey);
    if (list) list.push(task);
    else childrenByParent.set(parentKey, [task]);
  }

  const enrichedById = new Map<string, EnrichedTask>();
  for (const task of tasks) {
    const key = taskKey(task.source, task.id);
    const kids = childrenByParent.get(key) ?? [];
    const subsTotal = kids.length;
    let subsDone = 0;
    let subsOpen = 0;
    for (const child of kids) {
      const childStatus = uiStatusOf(child);
      if (childStatus === "done") subsDone += 1;
      else if (childStatus === "open" || childStatus === "blocked") subsOpen += 1;
    }
    const uiStatus = uiStatusOf(task);
    const blockedBy = task.blocked_by ?? [];
    const blocks = task.blocks ?? [];
    const blockedByOpen =
      typeof task.blocked_by_open === "number"
        ? task.blocked_by_open
        : blockedBy.reduce((count, blockerId) => {
            const blocker = byId.get(taskKey(task.source, blockerId));
            return blocker && blocker.status === "open" ? count + 1 : count;
          }, 0);
    enrichedById.set(key, {
      key,
      row: task,
      uiStatus,
      subsTotal,
      subsDone,
      subsOpen,
      subsPct: subsTotal > 0 ? Math.round((subsDone / subsTotal) * 100) : 0,
      subsLabel: subsTotal > 0 ? `${subsDone}/${subsTotal}` : "",
      hasSubs: subsTotal > 0,
      blockedByCount: blockedBy.length,
      blockedByOpen,
      blocksCount: blocks.length,
      chats: chatCounts[key] ?? 0,
      runningAgents: [...(runningAgents[key] ?? [])],
    });
  }

  return { byId, enrichedById, childrenByParent };
}

/** Breadcrumb path from top-level ancestor down to `focusKey`, guarded against cycles. */
export function focusBreadcrumbs(
  focusKey: string | null,
  byId: ReadonlyMap<string, TaskRow>,
): TaskRow[] {
  const path: TaskRow[] = [];
  const seen = new Set<string>();
  let cursor = focusKey;
  while (cursor && !seen.has(cursor)) {
    seen.add(cursor);
    const task = byId.get(cursor);
    if (!task) break;
    path.unshift(task);
    cursor = task.parent ? taskKey(task.source, task.parent) : null;
  }
  return path;
}

export const BOARD_STATUS_ORDER: readonly TaskUiStatus[] = ["open", "blocked", "done", "archived"];

export function boardColumnsFor(
  selectedStatuses: readonly TaskUiStatus[],
  archivedCount: number,
): TaskUiStatus[] {
  if (selectedStatuses.length > 0) {
    return BOARD_STATUS_ORDER.filter((status) => selectedStatuses.includes(status));
  }
  return archivedCount > 0 ? ["open", "blocked", "done", "archived"] : ["open", "blocked", "done"];
}

export function groupTasksByStatus(
  tasks: readonly EnrichedTask[],
): Record<TaskUiStatus, EnrichedTask[]> {
  const groups: Record<TaskUiStatus, EnrichedTask[]> = {
    open: [],
    blocked: [],
    done: [],
    archived: [],
  };
  for (const item of tasks) {
    groups[item.uiStatus].push(item);
  }
  return groups;
}

export function canDropTaskInStatus(fromStatus: TaskUiStatus, targetStatus: TaskUiStatus): boolean {
  if (fromStatus === targetStatus) return false;
  // Blocked is computed from open subtasks/dependencies, not set directly.
  return targetStatus === "open" || targetStatus === "done" || targetStatus === "archived";
}

/** Returns `projectId` and every descendant subproject ID under it, guarded against cycles. */
export function projectSubtreeIds(
  projectId: string,
  projects: readonly SettingsProject[],
): Set<string> {
  const childrenByParent = new Map<string, string[]>();
  for (const project of projects) {
    const parent = project.parent?.trim();
    if (!parent) continue;
    const list = childrenByParent.get(parent);
    if (list) list.push(project.id);
    else childrenByParent.set(parent, [project.id]);
  }
  const result = new Set<string>([projectId]);
  const stack = [projectId];
  while (stack.length > 0) {
    const current = stack.pop()!;
    for (const child of childrenByParent.get(current) ?? []) {
      if (!result.has(child)) {
        result.add(child);
        stack.push(child);
      }
    }
  }
  return result;
}

/** Builds hierarchical project options in DFS tree order (parent followed by sorted subprojects). */
export function collectProjectOptions(
  tasks: readonly TaskRow[],
  projects: readonly SettingsProject[],
): ProjectOption[] {
  const nodes = new Map<string, { id: string; name: string; parent: string | null }>();
  for (const project of projects) {
    nodes.set(project.id, {
      id: project.id,
      name: project.name || project.id,
      parent: project.parent?.trim() || null,
    });
  }
  let hasUnassignedProject = false;
  for (const task of tasks) {
    const id = task.project?.trim();
    if (!id) {
      hasUnassignedProject = true;
    } else if (!nodes.has(id)) {
      nodes.set(id, { id, name: id, parent: null });
    }
  }

  const childrenByParent = new Map<
    string | null,
    { id: string; name: string; parent: string | null }[]
  >();
  for (const node of nodes.values()) {
    // Treat an unknown parent or self-parent as top-level so no project disappears.
    const parentKey =
      node.parent && node.parent !== node.id && nodes.has(node.parent) ? node.parent : null;
    const list = childrenByParent.get(parentKey);
    if (list) list.push(node);
    else childrenByParent.set(parentKey, [node]);
  }
  for (const list of childrenByParent.values()) {
    list.sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
  }

  const options: ProjectOption[] = [
    { value: "all", label: "All projects", pathLabel: "All projects", depth: 0 },
  ];
  const visited = new Set<string>();

  function walk(parentKey: string | null, depth: number, prefix: string[]) {
    for (const node of childrenByParent.get(parentKey) ?? []) {
      if (visited.has(node.id)) continue;
      visited.add(node.id);
      const children = childrenByParent.get(node.id) ?? [];
      const path = [...prefix, node.name];
      options.push({
        value: node.id,
        label: node.name,
        pathLabel: path.join(" / "),
        depth,
        parent: parentKey,
        hasChildren: children.length > 0,
      });
      walk(node.id, depth + 1, path);
    }
  }

  walk(null, 0, []);
  // Guard against a disconnected cycle in project parent links.
  for (const node of Array.from(nodes.values()).sort((a, b) => a.name.localeCompare(b.name))) {
    if (!visited.has(node.id)) {
      visited.add(node.id);
      options.push({
        value: node.id,
        label: node.name,
        pathLabel: node.name,
        depth: 0,
        parent: null,
        hasChildren: false,
      });
    }
  }

  if (hasUnassignedProject) {
    options.push({
      value: NO_PROJECT_VALUE,
      label: "No project",
      pathLabel: "No project",
      depth: 0,
    });
  }
  return options;
}

/** Parse a comma-separated assignee string into a deduplicated ordered list of names. */
export function parseAssignees(raw: string | null | undefined): string[] {
  if (!raw) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of raw.split(",")) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(trimmed);
  }
  return out;
}

/** Serialize one or more assignees into the wire `assignee` string. */
export function formatAssignees(assignees: readonly string[]): string {
  return parseAssignees(assignees.join(",")).join(", ");
}

/** Normalize a list of task IDs into a sorted, deduplicated array of non-empty IDs. */
export function normalizeTaskIds(ids?: readonly string[] | null): string[] {
  if (!ids || ids.length === 0) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of ids) {
    const trimmed = raw.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  out.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return out;
}

/**
 * The fields an edit form holds differently from the row it was filled from. A save sends no
 * others: the server leaves an absent field alone, so what an agent changed in it while the form
 * was open stays. A field that was emptied is `""`, which clears it there too.
 */
export function changedTaskFields(
  opened: TaskRow,
  form: Required<Omit<UpdateTaskInput, "id" | "blocked_by" | "start_at" | "due_at">> & {
    blocked_by?: readonly string[];
    start_at?: number | null;
    due_at?: number | null;
  },
): Omit<UpdateTaskInput, "id"> {
  // A textarea gives `\r\n` back as `\n`, also when nothing was typed into it.
  const textOf = (value?: string | null) => (value ?? "").replace(/\r\n?/g, "\n").trim();
  const changed: Omit<UpdateTaskInput, "id"> = {};
  for (const field of ["title", "details", "tag", "cwd", "parent"] as const) {
    const value = textOf(form[field]);
    if (value !== textOf(opened[field])) changed[field] = value;
  }
  const assignee = formatAssignees(parseAssignees(form.assignee));
  if (assignee !== formatAssignees(parseAssignees(opened.assignee))) changed.assignee = assignee;
  if (form.blocked_by !== undefined) {
    const nextBlockedBy = normalizeTaskIds(form.blocked_by);
    const prevBlockedBy = normalizeTaskIds(opened.blocked_by);
    const same =
      nextBlockedBy.length === prevBlockedBy.length &&
      nextBlockedBy.every((id, index) => id === prevBlockedBy[index]);
    if (!same) changed.blocked_by = nextBlockedBy;
  }
  if (form.start_at !== undefined) {
    const nextStart = form.start_at ?? null;
    const prevStart = opened.start_at ?? null;
    if (nextStart !== prevStart) changed.start_at = nextStart;
  }
  if (form.due_at !== undefined) {
    const nextDue = form.due_at ?? null;
    const prevDue = opened.due_at ?? null;
    if (nextDue !== prevDue) changed.due_at = nextDue;
  }
  return changed;
}

export function collectDistinctValues(
  tasks: readonly TaskRow[],
  field: "assignee" | "tag",
): string[] {
  const set = new Set<string>();
  for (const task of tasks) {
    if (field === "assignee") {
      for (const name of parseAssignees(task.assignee)) {
        set.add(name);
      }
    } else {
      const value = task[field]?.trim();
      if (value) set.add(value);
    }
  }
  return Array.from(set).sort((a, b) => a.localeCompare(b));
}

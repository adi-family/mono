import { findAdiRefMatches } from "./adi-refs";
import type { Agent, Conversation } from "./app-chat";
import type { HomeApp } from "./home-apps";
import type { KnowledgeBaseDto } from "./knowledge";
import type { SettingsProject } from "./settings-api";
import { searchableDetails, uiStatusOf, type TaskBodies, type TaskRow } from "./tasks";

export interface AppTaskProgress {
  total: number;
  activeTotal: number;
  done: number;
  open: number;
  blocked: number;
  archived: number;
  percent: number;
  tasks: TaskRow[];
}

export interface AppProgressContext {
  projectIds: Set<string>;
  primaryProject: SettingsProject | null;
  tasks: AppTaskProgress;
  runningConversations: Conversation[];
  recentConversations: Conversation[];
  allConversations: Conversation[];
  knowledgeBases: KnowledgeBaseDto[];
  totalNotes: number;
  preferredAgent: string | null;
  lastActivity: number;
}

export function appContextHref(appId: string, source?: string): string {
  const base = `/apps/${encodeURIComponent(appId)}`;
  return source ? `${base}?node=${encodeURIComponent(source)}` : base;
}

export const APP_LAST_OPENED_KEY = "adi.apps.last-opened.v1";
export const APP_OPENED_EVENT = "adi:app-opened";

export function readAppsLastOpened(): Record<string, number> {
  if (typeof window === "undefined") return {};
  try {
    const raw = window.localStorage.getItem(APP_LAST_OPENED_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const clean: Record<string, number> = {};
    for (const [key, value] of Object.entries(parsed)) {
      if (typeof value === "number" && Number.isFinite(value) && value > 0) {
        clean[key] = value;
      }
    }
    return clean;
  } catch {
    return {};
  }
}

export function recordAppOpened(appKey: string, at = Date.now()): void {
  if (typeof window === "undefined" || !appKey) return;
  try {
    const map = readAppsLastOpened();
    map[appKey] = at;
    window.localStorage.setItem(APP_LAST_OPENED_KEY, JSON.stringify(map));
    window.dispatchEvent(new CustomEvent(APP_OPENED_EVENT, { detail: { appKey, at } }));
  } catch {
    /* Ignore storage quota/unavailable errors. */
  }
}

function normalizeSlug(value: string): string {
  return value.trim().toLowerCase();
}

function collectDescendantProjectIds(
  rootIds: Iterable<string>,
  projects: readonly SettingsProject[],
): Set<string> {
  const ids = new Set<string>();
  const queue: string[] = [];
  for (const id of rootIds) {
    if (id && !ids.has(id)) {
      ids.add(id);
      queue.push(id);
    }
  }
  while (queue.length > 0) {
    const current = queue.shift()!;
    for (const p of projects) {
      if (p.parent === current && !ids.has(p.id)) {
        ids.add(p.id);
        queue.push(p.id);
      }
    }
  }
  return ids;
}

function textMentionsToken(text: string, token: string): boolean {
  if (!text || !token) return false;
  const hay = text.toLowerCase();
  const needle = token.toLowerCase();
  let idx = hay.indexOf(needle);
  while (idx >= 0) {
    const before = idx > 0 ? hay[idx - 1] : "";
    const after = hay[idx + needle.length] ?? "";
    const beforeOk = !before || !/[a-z0-9_-]/.test(before);
    const afterOk = !after || !/[a-z0-9_-]/.test(after);
    if (beforeOk && afterOk) return true;
    idx = hay.indexOf(needle, idx + needle.length);
  }
  return false;
}

function textReferencesApp(text: string, app: Pick<HomeApp, "id" | "host">): boolean {
  if (!text) return false;
  for (const match of findAdiRefMatches(text)) {
    if (match.ref.kind === "app" && normalizeSlug(match.ref.id) === normalizeSlug(app.id)) {
      return true;
    }
    if (
      match.ref.kind === "file" &&
      match.ref.path.toLowerCase().startsWith(`dashboards/${app.id.toLowerCase()}/`)
    ) {
      return true;
    }
  }
  const lower = text.toLowerCase();
  if (lower.includes(`dashboards/${app.id.toLowerCase()}`)) return true;
  if (app.host && lower.includes(app.host.toLowerCase())) return true;
  return false;
}

/**
 * Aggregate an app's project scope, task progress, running/recent conversations,
 * and related knowledge bases on its owning machine.
 */
export function computeAppProgressContext(input: {
  app: Pick<HomeApp, "id" | "name" | "project" | "host">;
  projects: readonly SettingsProject[];
  tasks: readonly TaskRow[];
  /** The details in which a task can refer to the app and which `tasks` do not hold. */
  taskBodies?: TaskBodies;
  conversations: readonly Conversation[];
  agents: readonly Agent[];
  knowledgeBases: readonly KnowledgeBaseDto[];
}): AppProgressContext {
  const { app, projects, tasks, taskBodies, conversations, agents, knowledgeBases } = input;
  const appSlug = normalizeSlug(app.id);

  // 1. Resolve primary project + descendant sub-projects.
  let primaryProject: SettingsProject | null = null;
  if (app.project) {
    primaryProject = projects.find((p) => p.id === app.project) ?? null;
  }
  if (!primaryProject) {
    primaryProject =
      projects.find(
        (p) => normalizeSlug(p.id) === appSlug || normalizeSlug(p.name) === normalizeSlug(app.name),
      ) ?? null;
  }

  const rootProjectIds: string[] = [];
  if (app.project) rootProjectIds.push(app.project);
  if (primaryProject && !rootProjectIds.includes(primaryProject.id)) {
    rootProjectIds.push(primaryProject.id);
  }
  const projectIds = collectDescendantProjectIds(rootProjectIds, projects);

  // 2. Match tasks for this app/project and compute progress.
  const matchedTasks = tasks.filter((t) => {
    if (t.project && projectIds.has(t.project)) return true;
    if (t.tag && normalizeSlug(t.tag) === appSlug) return true;
    if (textReferencesApp(t.title, app)) return true;
    return textReferencesApp(searchableDetails(t, taskBodies), app);
  });

  let done = 0;
  let open = 0;
  let blocked = 0;
  let archived = 0;
  for (const t of matchedTasks) {
    const status = uiStatusOf(t);
    if (status === "done") done += 1;
    else if (status === "blocked") blocked += 1;
    else if (status === "archived") archived += 1;
    else open += 1;
  }
  const activeTotal = open + blocked + done;
  const percent = activeTotal > 0 ? Math.round((done / activeTotal) * 100) : 0;

  const sortedTasks = [...matchedTasks].sort((a, b) => {
    const rank = (t: TaskRow) => {
      const s = uiStatusOf(t);
      if (s === "open") return 0;
      if (s === "blocked") return 1;
      if (s === "done") return 2;
      return 3;
    };
    const diff = rank(a) - rank(b);
    if (diff !== 0) return diff;
    return (b.updated_at || b.created_at) - (a.updated_at || a.created_at);
  });

  const taskIdSet = new Set(matchedTasks.map((t) => t.id));

  // 3. Match agents & conversations belonging to this app/project or referencing its tasks/app ref.
  const projectAgentNames = new Set<string>();
  for (const agent of agents) {
    if (agent.project && projectIds.has(agent.project)) {
      projectAgentNames.add(agent.name);
    }
  }

  const matchedConversations = conversations.filter((conv) => {
    if (conv.project && projectIds.has(conv.project)) return true;
    if (projectAgentNames.has(conv.agent)) return true;
    if (textReferencesApp(conv.title, app) || textReferencesApp(conv.message, app)) return true;
    for (const taskId of taskIdSet) {
      if (textMentionsToken(conv.title, taskId) || textMentionsToken(conv.message, taskId)) {
        return true;
      }
    }
    return false;
  });

  const sortedConversations = [...matchedConversations].sort((a, b) => {
    if (a.running !== b.running) return a.running ? -1 : 1;
    return b.lastActivity - a.lastActivity;
  });

  const runningConversations = sortedConversations.filter((c) => c.running);
  const recentConversations = sortedConversations.filter((c) => !c.running);

  // 4. Match knowledge bases under this project or matching the app slug.
  const matchedBases = knowledgeBases.filter((kb) => {
    if (kb.level === "project" && kb.owner && projectIds.has(kb.owner)) return true;
    if (normalizeSlug(kb.name) === appSlug || normalizeSlug(kb.owner ?? "") === appSlug)
      return true;
    return false;
  });
  const totalNotes = matchedBases.reduce((sum, kb) => sum + (kb.notes ?? 0), 0);

  // 5. Preferred agent for inline @agent composer: first project agent, or most recent active agent.
  const preferredAgent =
    agents.find((a) => projectAgentNames.has(a.name) && a.runnable !== false)?.name ??
    sortedConversations[0]?.agent ??
    null;

  const lastActivity = sortedConversations.reduce(
    (max, conv) => Math.max(max, conv.lastActivity),
    sortedTasks.reduce((max, t) => Math.max(max, (t.updated_at || t.created_at) * 1000), 0),
  );

  return {
    projectIds,
    primaryProject,
    tasks: {
      total: matchedTasks.length,
      activeTotal,
      done,
      open,
      blocked,
      archived,
      percent,
      tasks: sortedTasks,
    },
    runningConversations,
    recentConversations,
    allConversations: sortedConversations,
    knowledgeBases: matchedBases,
    totalNotes,
    preferredAgent,
    lastActivity,
  };
}

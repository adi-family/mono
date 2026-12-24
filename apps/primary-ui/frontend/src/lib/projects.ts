import type { CodeLanguage } from "@design-system/ui";

import { request } from "./app-chat/wire";
import { settingsRequest } from "./settings-api";

/*
 * Projects, Hive services, Workspaces, Hooks, and Project Files.
 * Mirrors the native `/api/projects*` and `/api/hive*` endpoints.
 */

export type Project = {
  id: string;
  name: string;
  description?: string | null;
  parent?: string | null;
  created_at: number;
  archived_at?: number | null;
};

export type ProjectsState = {
  projects: Project[];
};

export type NewProject = {
  name: string;
  description?: string | null;
  parent?: string | null;
};

export type RenameProject = {
  id: string;
  new_id: string;
};

export type ProjectRenamed = {
  id: string;
  from: string;
  subprojects: number;
  tools: number;
  agents: number;
  triggers: number;
  secrets: number;
  knowledge: number;
  database: boolean;
  warnings: string[];
  projects: ProjectsState;
};

export type ServicePort = {
  key: string;
  port: number;
};

export type ProcessUsage = {
  pid: number;
  cpu_percent: number;
  memory_bytes: number;
  processes: number;
  uptime_secs: number;
};

export type ServiceState = "running" | "starting" | "idle-stopped" | "stopped";

export type ProjectService = {
  name: string;
  host?: string | null;
  ports: ServicePort[];
  run?: string | null;
  restart?: string | null;
  start?: string | null;
  idle_stop?: string | null;
  running: boolean;
  state?: ServiceState;
  usage?: ProcessUsage | null;
};

export type ProjectDetail = {
  id: string;
  name: string;
  description?: string | null;
  parent?: string | null;
  created_at: number;
  archived_at?: number | null;
  has_hive: boolean;
  services: ProjectService[];
  subprojects: Project[];
};

export type NewServiceDocker = {
  image: string;
  container_port?: number | null;
  volumes: string[];
  environment: Record<string, string>;
  pull?: string | null;
  args: string[];
  command: string[];
};

export type NewService = {
  project: string;
  name: string;
  run: string;
  host?: string | null;
  port?: number | null;
  working_dir?: string | null;
  restart?: string | null;
  start?: string | null;
  idle_stop?: string | null;
  stop_grace?: string | null;
  docker?: NewServiceDocker | null;
};

export type StartResult = {
  service: string;
  port?: number | null;
  pid: number;
};

export type StopResult = {
  service: string;
  port?: number | null;
};

export type ProjectHookDto = {
  name: string;
  size: number;
  modified?: number | null;
  status: string;
  exit_code?: number | null;
  last_run_at?: number | null;
};

export type WorkspaceDto = {
  name: string;
  path: string;
  kind: string;
  status: string;
  pid?: number | null;
  hook?: string | null;
  created_at: number;
  primary?: boolean;
};

export type WorkspacesState = {
  id: string;
  workspaces: WorkspaceDto[];
  hooks: ProjectHookDto[];
  next_hook: string;
  has_init_hook: boolean;
  has_workspace_hook: boolean;
};

export type NewWorkspace = {
  id: string;
  name: string;
  path?: string | null;
  local: boolean;
};

export type WorkspaceCreateResult = {
  message: string;
  state: WorkspacesState;
};

export type NewProjectHook = {
  id: string;
  name: string;
  template?: string | null;
};

export type ProjectHookRunResult = {
  message: string;
  state: WorkspacesState;
};

export type ProjectHookLog = {
  id: string;
  name: string;
  ran: boolean;
  output: string;
  status: string;
  exit_code?: number | null;
  ran_at?: number | null;
};

export type WorkspaceTerm = {
  id: string;
  name: string;
  running: boolean;
  output: string;
  attach?: string;
};

export type FileEntry = {
  name: string;
  is_dir: boolean;
  is_symlink?: boolean;
  size: number;
  modified?: number | null;
};

export type DirListing = {
  id: string;
  path: string;
  parent?: string | null;
  entries: FileEntry[];
};

export type FileContent = {
  id: string;
  path: string;
  content: string;
  size: number;
  modified?: number | null;
  /** Which content this is, for a save to say what it started from. An older machine has none. */
  version?: string | null;
};

export type ProjectTab = "overview" | "services" | "workspaces" | "files";

export const PROJECT_TABS: readonly { id: ProjectTab; label: string }[] = [
  { id: "overview", label: "Overview" },
  { id: "services", label: "Services" },
  { id: "workspaces", label: "Workspaces & Hooks" },
  { id: "files", label: "Files" },
];

export const TERMINAL_QUICK_KEYS: readonly { label: string; key: string; title: string }[] = [
  { label: "⏎", key: "Enter", title: "Send Enter" },
  { label: "↑", key: "Up", title: "Send Up arrow" },
  { label: "↓", key: "Down", title: "Send Down arrow" },
  { label: "Tab", key: "Tab", title: "Send Tab" },
  { label: "Esc", key: "Escape", title: "Send Escape" },
  { label: "^C", key: "C-c", title: "Send Ctrl+C" },
];

// ---- Query keys & API helpers --------------------------------------------------------------

export const projectsKey = (source?: string) => ["settings-projects-all", source ?? ""] as const;

export const projectDetailKey = (source: string | undefined, id: string) =>
  ["settings-project-detail", source ?? "", id] as const;

export const projectWorkspacesKey = (source: string | undefined, id: string) =>
  ["settings-project-workspaces", source ?? "", id] as const;

export const projectFilesKey = (source: string | undefined, id: string, path: string) =>
  ["settings-project-files", source ?? "", id, path] as const;

export const loadProjects =
  (source?: string) =>
  ({ signal }: { signal: AbortSignal }) =>
    settingsRequest<ProjectsState>(source, "/projects", undefined, signal);

export const loadProjectDetail =
  (source: string | undefined, id: string) =>
  ({ signal }: { signal: AbortSignal }) =>
    settingsRequest<ProjectDetail>(
      source,
      `/projects/${encodeURIComponent(id)}`,
      undefined,
      signal,
    );

export const loadProjectWorkspaces =
  (source: string | undefined, id: string) =>
  ({ signal }: { signal: AbortSignal }) =>
    settingsRequest<WorkspacesState>(source, "/projects/workspaces", { id }, signal);

export const loadProjectFiles =
  (source: string | undefined, id: string, path: string) =>
  ({ signal }: { signal: AbortSignal }) =>
    settingsRequest<DirListing>(source, "/projects/files", { id, path }, signal);

export const createProject = (source: string | undefined, body: NewProject) =>
  settingsRequest<ProjectsState>(source, "/projects/create", body);

export const renameProject = (source: string | undefined, body: RenameProject) =>
  settingsRequest<ProjectRenamed>(source, "/projects/rename", body);

export const archiveProject = (source: string | undefined, id: string) =>
  settingsRequest<ProjectsState>(source, "/projects/archive", { id });

export const unarchiveProject = (source: string | undefined, id: string) =>
  settingsRequest<ProjectsState>(source, "/projects/unarchive", { id });

export const removeProject = (source: string | undefined, id: string) =>
  settingsRequest<ProjectsState>(source, "/projects/remove", { id });

export const startProjectService = (
  source: string | undefined,
  project: string | null,
  service: string,
) => settingsRequest<StartResult>(source, "/hive/start", { project, service });

export const stopProjectService = (
  source: string | undefined,
  project: string | null,
  service: string,
) => settingsRequest<StopResult>(source, "/hive/stop", { project, service });

export const createProjectService = (source: string | undefined, body: NewService) =>
  settingsRequest<ProjectDetail>(source, "/hive/create", body);

export const createWorkspace = (source: string | undefined, body: NewWorkspace) =>
  settingsRequest<WorkspaceCreateResult>(source, "/projects/workspaces/create", body);

export const removeWorkspace = (source: string | undefined, id: string, name: string) =>
  settingsRequest<WorkspacesState>(source, "/projects/workspaces/remove", { id, name });

export const openWorkspaceTerminal = (source: string | undefined, id: string, name: string) =>
  settingsRequest<WorkspaceTerm>(source, "/projects/workspaces/terminal/open", { id, name });

export const peekWorkspaceTerminal = (
  source: string | undefined,
  id: string,
  name: string,
  signal?: AbortSignal,
) =>
  settingsRequest<WorkspaceTerm>(
    source,
    "/projects/workspaces/terminal/peek",
    { id, name },
    signal,
  );

export const sendWorkspaceTerminal = (
  source: string | undefined,
  id: string,
  name: string,
  text: string,
  key: string,
) =>
  settingsRequest<WorkspaceTerm>(source, "/projects/workspaces/terminal/send", {
    id,
    name,
    text,
    key,
  });

export const killWorkspaceTerminal = (source: string | undefined, id: string, name: string) =>
  settingsRequest<WorkspaceTerm>(source, "/projects/workspaces/terminal/kill", { id, name });

export const createProjectHook = (source: string | undefined, body: NewProjectHook) =>
  settingsRequest<WorkspacesState>(source, "/projects/hook/create", body);

export const runProjectHook = (source: string | undefined, id: string, name: string) =>
  settingsRequest<ProjectHookRunResult>(source, "/projects/hook/run", { id, name });

export const readProjectHookLog = (
  source: string | undefined,
  id: string,
  name: string,
  signal?: AbortSignal,
) => settingsRequest<ProjectHookLog>(source, "/projects/hook/log", { id, name }, signal);

/** Fails with an `AppChatError`, whose status is 404 if there is no such file. */
export const readProjectFile = (source: string | undefined, id: string, path: string) =>
  request("/projects/file/read", undefined, { id, path }, source) as Promise<FileContent>;

/**
 * With the version that the content was made from, the file is only replaced while it still has
 * that version. Otherwise this fails with an `AppChatError` whose status is 409.
 */
export const writeProjectFile = (
  source: string | undefined,
  id: string,
  path: string,
  content: string,
  base_version?: string | null,
) =>
  request(
    "/projects/file/write",
    undefined,
    { id, path, content, base_version },
    source,
  ) as Promise<FileContent>;

// ---- Pure helpers --------------------------------------------------------------------------

export const isProjectArchived = (project: Pick<Project, "archived_at">): boolean =>
  project.archived_at !== null && project.archived_at !== undefined;

export function parseProjectTab(raw: string | null | undefined): ProjectTab {
  if (raw === "services" || raw === "workspaces" || raw === "files") return raw;
  return "overview";
}

export function projectHref(id?: string | null, tab?: ProjectTab): string {
  if (!id) return "/settings/projects";
  const params = new URLSearchParams({ project: id });
  if (tab && tab !== "overview") params.set("tab", tab);
  return `/settings/projects?${params}`;
}

export type ProjectTreeRow = {
  depth: number;
  project: Project;
};

/**
 * Flatten projects into depth-annotated tree order by `parent` links.
 * Preserves sibling order (sorted alphabetically by name, then id) and safely guards against
 * cycles or parents missing from the subset (orphans render at depth 0).
 */
export function projectTreeRows(projects: readonly Project[]): ProjectTreeRow[] {
  const sorted = [...projects].sort(
    (a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id),
  );
  const ids = new Set(sorted.map((p) => p.id));
  const children = new Map<string, Project[]>();
  const roots: Project[] = [];

  for (const project of sorted) {
    if (project.parent && project.parent !== project.id && ids.has(project.parent)) {
      const list = children.get(project.parent) ?? [];
      list.push(project);
      children.set(project.parent, list);
    } else {
      roots.push(project);
    }
  }

  const out: ProjectTreeRow[] = [];
  const visited = new Set<string>();

  function walk(node: Project, depth: number) {
    if (visited.has(node.id)) return;
    visited.add(node.id);
    out.push({ depth, project: node });
    const kids = children.get(node.id);
    if (!kids) return;
    for (const kid of kids) walk(kid, depth + 1);
  }

  for (const root of roots) walk(root, 0);
  // Any disconnected cycle members still surface rather than vanishing.
  for (const project of sorted) {
    if (!visited.has(project.id)) walk(project, 0);
  }
  return out;
}

/** Filter projects by multi-word search across name, id, description, and parent id. */
export function filterProjects(projects: readonly Project[], query: string): Project[] {
  const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length === 0) return [...projects];
  return projects.filter((project) => {
    const haystack = [project.name, project.id, project.description, project.parent]
      .filter(Boolean)
      .join(" ")
      .toLowerCase();
    return words.every((word) => haystack.includes(word));
  });
}

const SLUG_PATTERN = /^[A-Za-z0-9._-]+$/;

/** Validate a project slug (`new_id` for rename). Returns an error message or `null`. */
export function validateProjectSlug(raw: string): string | null {
  const slug = raw.trim();
  if (!slug) return "A project slug is required.";
  if (slug === "." || slug === ".." || slug.includes(".."))
    return "Slug cannot contain path traversal segments.";
  if (!SLUG_PATTERN.test(slug))
    return "Use letters, digits, '.', '-' or '_' only (a single directory name).";
  return null;
}

/** Build a human-readable summary message after renaming a project slug. */
export function formatRenameSummary(report: ProjectRenamed): {
  notice: string;
  warning: string | null;
} {
  const items: [string, number][] = [
    ["sub-project", report.subprojects],
    ["tool", report.tools],
    ["agent", report.agents],
    ["trigger", report.triggers],
    ["secret", report.secrets],
    ["knowledge base", report.knowledge],
    ["database", report.database ? 1 : 0],
  ];
  const moved = items
    .filter(([, count]) => count > 0)
    .map(([label, count]) => `${count} ${label}${count === 1 ? "" : "s"}`);
  const suffix = moved.length > 0 ? ` — ${moved.join(", ")} moved with it.` : ".";
  const notice = `Renamed ${report.from} to ${report.id}${suffix}`;
  const warning = report.warnings.length > 0 ? report.warnings.join(" ") : null;
  return { notice, warning };
}

/** Parse an optional port field (1–65535); empty string yields `null`. */
export function parseOptionalPort(
  raw: string,
): { ok: true; value: number | null } | { ok: false; error: string } {
  const trimmed = raw.trim();
  if (!trimmed) return { ok: true, value: null };
  if (!/^\d+$/.test(trimmed)) {
    return {
      ok: false,
      error: "Port must be a number between 1 and 65535, or empty for auto-leased.",
    };
  }
  const num = Number(trimmed);
  if (!Number.isInteger(num) || num < 1 || num > 65535) {
    return {
      ok: false,
      error: "Port must be a number between 1 and 65535, or empty for auto-leased.",
    };
  }
  return { ok: true, value: num };
}

/** Split multi-line textarea into trimmed non-empty lines. */
export function parseLines(text: string): string[] {
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
}

/** Parse `KEY=VALUE` lines into an environment map, skipping blank keys or lines without `=`. */
export function parseEnvMap(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of text.split(/\r?\n/)) {
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    if (!key) continue;
    out[key] = line.slice(eq + 1).trim();
  }
  return out;
}

/** Format a service's declared ports as `http:3000, api:3001`. */
export function formatServicePorts(ports: readonly ServicePort[]): string {
  if (ports.length === 0) return "—";
  return ports.map((p) => `${p.key}:${p.port}`).join(", ");
}

/** Format a byte count into a concise human string (`N B`, `N.N KB`, `N.N MB`, `N.N GB`). */
export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "—";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GB`;
}

/** Format Unix epoch seconds into a short localized date. */
export function formatUnixDate(unixSeconds: number | null | undefined): string {
  if (!unixSeconds) return "—";
  return new Date(unixSeconds * 1000).toLocaleDateString(undefined, {
    year: "numeric",
    month: "short",
    day: "numeric",
  });
}

/** Relative path of a hook script inside a project. */
export function hookRelPath(name: string): string {
  return `.adi/hooks/${name}`;
}

/** Join a project-relative directory and entry name. */
export function joinRelPath(dir: string, name: string): string {
  const cleanDir = dir.replace(/^\/+|\/+$/g, "");
  const cleanName = name.replace(/^\/+/, "");
  return cleanDir ? `${cleanDir}/${cleanName}` : cleanName;
}

/** Build breadcrumb segments for a project's file browser. */
export function buildFileBreadcrumbs(
  projectId: string,
  dir: string,
): { label: string; path: string }[] {
  const crumbs: { label: string; path: string }[] = [{ label: projectId, path: "" }];
  const clean = dir.replace(/^\/+|\/+$/g, "");
  if (!clean) return crumbs;
  let acc = "";
  for (const segment of clean.split("/").filter(Boolean)) {
    acc = joinRelPath(acc, segment);
    crumbs.push({ label: segment, path: acc });
  }
  return crumbs;
}

/** Map a file path's extension to a CodeEditor language. */
export function codeLanguageForPath(path: string): CodeLanguage {
  const lower = path.toLowerCase();
  if (lower.endsWith(".tsx") || lower.endsWith(".jsx")) return "tsx";
  if (
    lower.endsWith(".ts") ||
    lower.endsWith(".js") ||
    lower.endsWith(".mjs") ||
    lower.endsWith(".cjs")
  )
    return "ts";
  if (lower.endsWith(".sh") || lower.endsWith(".bash") || lower.endsWith(".zsh")) return "sh";
  if (lower.endsWith(".json")) return "json";
  if (lower.endsWith(".py")) return "py";
  if (lower.endsWith(".toml")) return "toml";
  if (lower.endsWith(".yaml") || lower.endsWith(".yml")) return "yaml";
  return "plain";
}

export type ProjectQuickLink = {
  id: string;
  label: string;
  to: string;
  description: string;
};

/** Quick navigation links from a project's overview to scoped sections across the app. */
export function buildProjectQuickLinks(projectId: string): ProjectQuickLink[] {
  const q = new URLSearchParams({ project: projectId }).toString();
  return [
    { id: "tasks", label: "Tasks", to: `/tasks?${q}`, description: "Project task tree" },
    {
      id: "agents",
      label: "Agents",
      to: `/settings/agents?${q}`,
      description: "Agents scoped to this project",
    },
    {
      id: "triggers",
      label: "Triggers",
      to: `/settings/triggers?${q}`,
      description: "Project webhooks & events",
    },
    {
      id: "secrets",
      label: "Secrets",
      to: `/settings/secrets?${q}`,
      description: "Encrypted env vars",
    },
    {
      id: "knowledge",
      label: "Knowledge",
      to: `/knowledge?${q}`,
      description: "Scoped knowledge bases",
    },
    {
      id: "workflows",
      label: "Workflows",
      to: `/settings/workflows?${q}`,
      description: "Durable TypeScript workflows",
    },
    {
      id: "tools",
      label: "Tools",
      to: `/settings/tools?${q}`,
      description: "Project CLI scripts",
    },
    {
      id: "files",
      label: "Files",
      to: `/files/projects/${encodeURIComponent(projectId)}`,
      description: "Full store file browser",
    },
  ];
}

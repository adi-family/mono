import type { CodeLanguage } from "@design-system/ui";

import { settingsRequest, type SettingsProject } from "./settings-api";

/*
 * Tools (User CLIs): small sh/ts scripts under `~/.adi/mono/tools/` that agents invoke
 * via shims in `tools/.bin/<bin_name>`. Mirrors `/api/tools*`.
 */

export type ToolDto = {
  id: string;
  name: string;
  description?: string | null;
  runtime: string;
  linked: boolean;
  path?: string | null;
  bin_name: string;
  project?: string | null;
  system: boolean;
  has_ui?: boolean;
  created_at: number;
  archived_at?: number | null;
};

export type ToolsState = {
  tools: ToolDto[];
  bin_dir: string;
};

export type NewTool = {
  name: string;
  runtime: string;
  description?: string | null;
  project?: string | null;
  content?: string | null;
};

export type LinkTool = {
  path: string;
  name?: string | null;
  runtime?: string | null;
  description?: string | null;
  project?: string | null;
};

export type ToolScript = {
  id: string;
  path: string;
  content: string;
  runtime: string;
};

export type RunTool = {
  id: string;
  args: string[];
  stdin?: string;
};

export type ToolRunResult = {
  id: string;
  exit_code?: number | null;
  ok: boolean;
  output: string;
  stdout?: string;
  stderr?: string;
  state: ToolsState;
};

export type ToolScopeFilter = "all" | "global" | { project: string };

// ---- Query keys & API helpers --------------------------------------------------------------

export const toolsKey = (source?: string) => ["settings-tools", source ?? ""] as const;

export const loadTools =
  (source?: string) =>
  ({ signal }: { signal: AbortSignal }) =>
    settingsRequest<ToolsState>(source, "/tools", undefined, signal);

export const createTool = (source: string | undefined, body: NewTool) =>
  settingsRequest<ToolsState>(source, "/tools/create", body);

export const linkTool = (source: string | undefined, body: LinkTool) =>
  settingsRequest<ToolsState>(source, "/tools/link", body);

export const archiveTool = (source: string | undefined, id: string) =>
  settingsRequest<ToolsState>(source, "/tools/archive", { id });

export const unarchiveTool = (source: string | undefined, id: string) =>
  settingsRequest<ToolsState>(source, "/tools/unarchive", { id });

export const removeTool = (source: string | undefined, id: string) =>
  settingsRequest<ToolsState>(source, "/tools/remove", { id });

export const readToolScript = (source: string | undefined, id: string) =>
  settingsRequest<ToolScript>(source, "/tools/script/read", { id });

export const writeToolScript = (source: string | undefined, id: string, content: string) =>
  settingsRequest<ToolScript>(source, "/tools/script/write", { id, content });

export const runTool = (source: string | undefined, body: RunTool) =>
  settingsRequest<ToolRunResult>(source, "/tools/run", {
    id: body.id,
    args: body.args,
    ...(body.stdin ? { stdin: body.stdin } : {}),
  });

// ---- Pure helpers --------------------------------------------------------------------------

export const isToolArchived = (tool: Pick<ToolDto, "archived_at">): boolean =>
  tool.archived_at !== null && tool.archived_at !== undefined;

export function toolSourceKind(
  tool: Pick<ToolDto, "system" | "linked">,
): "system" | "linked" | "owned" {
  if (tool.system) return "system";
  if (tool.linked) return "linked";
  return "owned";
}

/** Leading segment of a UUID — concise identifier for UI labels. */
export function shortToolId(id: string): string {
  return id.split("-")[0] || id;
}

/** Map a tool's runtime (`sh`, `ts`, `py`, ...) to a CodeEditor language. */
export function toolCodeLanguage(runtime: string): CodeLanguage {
  const norm = runtime.trim().toLowerCase();
  if (norm === "ts" || norm === "js") return "ts";
  if (norm === "sh" || norm === "bash" || norm === "zsh") return "sh";
  if (norm === "py" || norm === "python") return "py";
  return "plain";
}

/**
 * Split a CLI arguments string into individual args.
 * Supports single and double quotes plus backslash escaping outside single quotes.
 */
export function splitToolArgs(raw: string): string[] {
  const args: string[] = [];
  let current = "";
  let inSingle = false;
  let inDouble = false;
  let hasToken = false;

  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (inSingle) {
      if (ch === "'") inSingle = false;
      else current += ch;
      continue;
    }
    if (inDouble) {
      if (ch === "\\" && i + 1 < raw.length) {
        i += 1;
        current += raw[i];
      } else if (ch === '"') {
        inDouble = false;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === "\\") {
      if (i + 1 < raw.length) {
        i += 1;
        current += raw[i];
        hasToken = true;
      }
    } else if (ch === "'") {
      inSingle = true;
      hasToken = true;
    } else if (ch === '"') {
      inDouble = true;
      hasToken = true;
    } else if (/\s/.test(ch)) {
      if (hasToken) {
        args.push(current);
        current = "";
        hasToken = false;
      }
    } else {
      current += ch;
      hasToken = true;
    }
  }
  if (hasToken) args.push(current);
  return args;
}

/** Sort tools alphabetically by name, then id. */
export function sortTools(tools: readonly ToolDto[]): ToolDto[] {
  return [...tools].sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
}

export function toolScopeFilterValue(filter: ToolScopeFilter): string {
  return typeof filter === "string" ? filter : `project:${filter.project}`;
}

export function parseToolScopeFilter(value: string): ToolScopeFilter {
  if (value === "global") return "global";
  return value.startsWith("project:") && value.length > 8 ? { project: value.slice(8) } : "all";
}

function projectLabel(projectId: string, projects: readonly SettingsProject[]): string {
  return projects.find((p) => p.id === projectId)?.name ?? projectId;
}

/** Build scope filter options with tool counts: all, global, then each project alphabetically. */
export function toolScopes(
  tools: readonly ToolDto[],
  projects: readonly SettingsProject[] = [],
): { value: string; label: string; count: number }[] {
  const counts = new Map<string, number>();
  let globalCount = 0;
  for (const tool of tools) {
    if (tool.project) {
      counts.set(tool.project, (counts.get(tool.project) ?? 0) + 1);
    } else {
      globalCount += 1;
    }
  }
  return [
    { value: "all", label: "All scopes", count: tools.length },
    { value: "global", label: "Global", count: globalCount },
    ...[...counts.entries()]
      .map(([projectId, count]) => ({
        value: `project:${projectId}`,
        label: projectLabel(projectId, projects),
        count,
      }))
      .sort((a, b) => a.label.localeCompare(b.label)),
  ];
}

/** Filter tools by scope and multi-word search across name, bin_name, description, runtime, path, project, and source kind. */
export function filterTools(
  tools: readonly ToolDto[],
  query: string,
  scope: ToolScopeFilter = "all",
  projects: readonly SettingsProject[] = [],
): ToolDto[] {
  const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  return tools.filter((tool) => {
    if (scope === "global" ? !!tool.project : scope !== "all" && tool.project !== scope.project) {
      return false;
    }
    if (words.length === 0) return true;
    const haystack = [
      tool.name,
      tool.id,
      tool.bin_name,
      tool.description,
      tool.runtime,
      tool.path,
      toolSourceKind(tool),
      tool.project ? projectLabel(tool.project, projects) : "global",
      tool.project,
    ]
      .filter(Boolean)
      .join(" ")
      .toLowerCase();
    return words.every((word) => haystack.includes(word));
  });
}

/** Human-readable status label and badge variant for a tool execution. */
export function formatToolExitStatus(
  exitCode: number | null | undefined,
  ok: boolean | null,
  busy: boolean,
): { label: string; variant: "success" | "destructive" | "warning" | "muted" } {
  if (busy) return { label: "Running…", variant: "warning" };
  if (ok === null && exitCode === undefined) return { label: "Ready", variant: "muted" };
  if (exitCode === 0 || ok === true) return { label: "exit 0", variant: "success" };
  if (exitCode !== null && exitCode !== undefined) {
    return { label: `exit ${exitCode}`, variant: "destructive" };
  }
  return { label: "no exit code", variant: "destructive" };
}

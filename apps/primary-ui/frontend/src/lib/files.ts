import type { CodeLanguage } from "@design-system/ui";

import { appApiBase } from "./app-api";

export interface FsEntry {
  name: string;
  is_dir: boolean;
  is_symlink: boolean;
  size: number;
  modified: number;
}

export interface FsListing {
  path: string;
  parent: string | null;
  entries: FsEntry[];
}

export interface FsContent {
  path: string;
  content: string;
  size: number;
  modified: number;
}

export class FsRequestError extends Error {
  status: number;

  constructor(message: string, status: number) {
    super(message);
    this.name = "FsRequestError";
    this.status = status;
  }
}

export function fsListKey(source: string | undefined, dir: string) {
  return ["files", "list", source ?? "", dir] as const;
}

export function fsFileKey(source: string | undefined, path: string) {
  return ["files", "read", source ?? "", path] as const;
}

/**
 * Normalize a store-relative path for display and URL state.
 * Converts backslashes, trims surrounding slashes, drops empty and `.` segments.
 * Returns `null` if the path contains `..` traversal segments so the UI never silently rewrites them.
 */
export function normalizeFilePath(raw: string): string | null {
  const cleaned = raw.trim().replaceAll("\\", "/");
  if (!cleaned) return "";
  const parts: string[] = [];
  for (const segment of cleaned.split("/")) {
    if (!segment || segment === ".") continue;
    if (segment === "..") return null;
    parts.push(segment);
  }
  return parts.join("/");
}

/** Join a normalized directory path (`""` for store root) and a child entry name. */
export function joinFilePath(dir: string, name: string): string {
  return dir ? `${dir}/${name}` : name;
}

/** Parent directory of a normalized relative path (`null` at store root, `""` for top-level items). */
export function parentFilePath(path: string): string | null {
  if (!path) return null;
  const slash = path.lastIndexOf("/");
  return slash < 0 ? "" : path.slice(0, slash);
}

/**
 * Every directory that must be expanded to reveal `path`, from store root `""` down to its parent
 * (exclusive of `path` itself). Never includes siblings or deeper levels.
 */
export function ancestorDirs(path: string): string[] {
  if (!path) return [];
  const parts = path.split("/");
  const dirs = [""];
  let current = "";
  for (let i = 0; i < parts.length - 1; i += 1) {
    current = current ? `${current}/${parts[i]}` : parts[i];
    dirs.push(current);
  }
  return dirs;
}

/** Final segment of a relative path, or `"store"` for the root. */
export function fileNameOf(path: string): string {
  if (!path) return "store";
  const slash = path.lastIndexOf("/");
  return slash < 0 ? path : path.slice(slash + 1);
}

/** Split a normalized relative path into breadcrumb segments with their cumulative paths. */
export function pathBreadcrumbs(path: string): { label: string; path: string }[] {
  if (!path) return [];
  const parts = path.split("/");
  const crumbs: { label: string; path: string }[] = [];
  let current = "";
  for (const part of parts) {
    current = current ? `${current}/${part}` : part;
    crumbs.push({ label: part, path: current });
  }
  return crumbs;
}

/** Map a file path's extension to a CodeEditor syntax language. */
export function languageForPath(path: string): CodeLanguage {
  const name = fileNameOf(path).toLowerCase();
  const dot = name.lastIndexOf(".");
  const ext = dot >= 0 ? name.slice(dot + 1) : "";
  switch (ext) {
    case "tsx":
    case "jsx":
      return "tsx";
    case "ts":
    case "mts":
    case "cts":
    case "js":
    case "mjs":
    case "cjs":
      return "ts";
    case "json":
    case "jsonc":
    case "jsonl":
      return "json";
    case "py":
    case "pyi":
      return "py";
    case "toml":
      return "toml";
    case "yaml":
    case "yml":
      return "yaml";
    case "sh":
    case "bash":
    case "zsh":
    case "env":
      return "sh";
    default:
      if (name === ".env" || name.startsWith(".env.")) return "sh";
      return "plain";
  }
}

/** Sort directory entries: folders first, then files, case-insensitively by name. */
export function sortFsEntries(entries: readonly FsEntry[]): FsEntry[] {
  return [...entries].sort((a, b) => {
    if (a.is_dir !== b.is_dir) return a.is_dir ? -1 : 1;
    return a.name.localeCompare(b.name, undefined, { sensitivity: "base", numeric: true });
  });
}

export function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function filesHref(path?: string | null, line?: number | null): string {
  const clean = path ? normalizeFilePath(path) : "";
  if (!clean) return "/files";
  const hash = line && Number.isInteger(line) && line > 0 ? `#L${line}` : "";
  return `/files?${new URLSearchParams({ path: clean })}${hash}`;
}

export function parseLineHash(hash: string): number | null {
  const match = hash.match(/^#L(\d+)(?:-L?\d+)?$/i);
  if (!match) return null;
  const line = Number(match[1]);
  return Number.isSafeInteger(line) && line > 0 ? line : null;
}

export type ParsedStoreFileLink = {
  path: string;
  source?: string;
  line?: number;
};

const STORE_ROOT_MARKER = /(?:^~\/|\/)\.(?:adi|adi-dev)\/mono\/(.+)$/;
const REMOTE_APP_HOST = /^app\.([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)\.n\.adi$/;
const KNOWN_STORE_DIRS = new Set([
  "agents",
  "analytics",
  "awaits",
  "backups",
  "channels",
  "codex-homes",
  "config",
  "dashboards",
  "db",
  "deploy",
  "dns",
  "embeddings",
  "events",
  "facts",
  "guides",
  "hive",
  "indexer",
  "knowledge",
  "llm",
  "llm-gateway",
  "marketplace",
  "mcp",
  "mesh",
  "ports",
  "projects",
  "relay",
  "reports",
  "schedules",
  "secrets",
  "sessions",
  "shared-assets",
  "software",
  "system",
  "tasks",
  "templates",
  "tools",
  "triggers",
  "update",
  "work",
  "workflows",
  "workflows-engine",
  "workflows-runs",
  "workforce",
]);
const DETECTABLE_EXTENSIONS = new Set([
  "toml",
  "yaml",
  "yml",
  "json",
  "jsonc",
  "jsonl",
  "ts",
  "tsx",
  "mts",
  "cts",
  "js",
  "jsx",
  "mjs",
  "cjs",
  "py",
  "pyi",
  "sh",
  "bash",
  "zsh",
  "md",
  "txt",
  "rs",
  "sql",
  "env",
  "css",
  "html",
  "xml",
  "ini",
  "cfg",
  "conf",
  "log",
]);

function stripTrailingLine(raw: string): { path: string; line?: number } {
  const match = raw.match(/^(.+?):(\d+)(?::\d+)?$/);
  if (!match) return { path: raw };
  const line = Number(match[2]);
  return {
    path: match[1],
    line: Number.isSafeInteger(line) && line > 0 ? line : undefined,
  };
}

function extractFilesRoutePath(url: URL): { path: string; line?: number } | null {
  const pathname = url.pathname.replace(/\/+$/, "");
  const hashLine = parseLineHash(url.hash) ?? undefined;
  if (pathname === "/files") {
    const param = url.searchParams.get("path");
    if (!param) return null;
    const stripped = stripTrailingLine(param);
    const normalized = normalizeFilePath(stripped.path);
    const line = hashLine ?? stripped.line;
    return normalized ? { path: normalized, ...(line ? { line } : {}) } : null;
  }
  if (pathname.startsWith("/files/")) {
    try {
      const stripped = stripTrailingLine(decodeURIComponent(pathname.slice("/files/".length)));
      const normalized = normalizeFilePath(stripped.path);
      const line = hashLine ?? stripped.line;
      return normalized ? { path: normalized, ...(line ? { line } : {}) } : null;
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * Parse an explicit markdown link href that targets a file in the ADI store.
 * Supports `/files?path=...`, `/files/...`, `http(s)://app.adi/files...`,
 * `http(s)://app.<node>.n.adi/files...`, and `file:///.../.adi/mono/...` with optional `#L<line>`.
 */
export function parseStoreFileHref(href: string): ParsedStoreFileLink | null {
  const trimmed = href.trim();
  if (!trimmed) return null;

  if (trimmed.startsWith("/files")) {
    try {
      const url = new URL(trimmed, "http://app.adi");
      return extractFilesRoutePath(url);
    } catch {
      return null;
    }
  }

  try {
    const url = new URL(trimmed);
    if (url.protocol === "http:" || url.protocol === "https:") {
      const host = url.hostname.toLowerCase();
      if (host === "app.adi") {
        return extractFilesRoutePath(url);
      }
      const remoteMatch = host.match(REMOTE_APP_HOST);
      if (remoteMatch) {
        const extracted = extractFilesRoutePath(url);
        return extracted ? { ...extracted, source: remoteMatch[1] } : null;
      }
      return null;
    }
    if (url.protocol === "file:") {
      const decoded = decodeURIComponent(url.pathname);
      const match = decoded.match(STORE_ROOT_MARKER);
      if (!match) return null;
      const stripped = stripTrailingLine(match[1]);
      const path = normalizeFilePath(stripped.path);
      const line = parseLineHash(url.hash) ?? stripped.line;
      return path ? { path, ...(line ? { line } : {}) } : null;
    }
  } catch {
    return null;
  }

  return null;
}

/**
 * Conservatively detect an ADI store file path (and optional `:line`) inside an inline code span,
 * e.g. `` `agents/adi-agent.toml` `` or `` `sessions/bb-athz-solver/1795688667713-0000.tscode.ts:1510` ``.
 */
export function detectStoreFileLink(raw: string): { path: string; line?: number } | null {
  const trimmed = raw.trim();
  if (!trimmed || /\s/.test(trimmed) || trimmed.includes("://")) return null;

  const { path: withoutLine, line } = stripTrailingLine(trimmed);

  const storeMatch = withoutLine.match(STORE_ROOT_MARKER);
  if (storeMatch) {
    const path = normalizeFilePath(storeMatch[1]);
    return path ? { path, ...(line ? { line } : {}) } : null;
  }

  if (withoutLine.startsWith("/") || withoutLine.startsWith("~")) return null;
  const normalized = normalizeFilePath(withoutLine);
  if (!normalized || !normalized.includes("/")) return null;

  const firstSegment = normalized.slice(0, normalized.indexOf("/"));
  if (!KNOWN_STORE_DIRS.has(firstSegment)) return null;

  const name = fileNameOf(normalized).toLowerCase();
  const dot = name.lastIndexOf(".");
  if (dot < 0) return null;
  const ext = name.slice(dot + 1);
  if (!DETECTABLE_EXTENSIONS.has(ext)) return null;

  return { path: normalized, ...(line ? { line } : {}) };
}

export function detectStoreFilePath(raw: string): string | null {
  return detectStoreFileLink(raw)?.path ?? null;
}

async function fsRequest<T>(
  source: string | undefined,
  endpoint: string,
  body: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<T> {
  const response = await fetch(`${appApiBase(source)}${endpoint}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal,
  });
  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    throw new FsRequestError(
      "ADI returned an unreadable response. Try again.",
      response.status || 500,
    );
  }
  const obj =
    typeof payload === "object" && payload !== null && !Array.isArray(payload)
      ? (payload as Record<string, unknown>)
      : null;
  if (!response.ok || obj?.ok === false) {
    const message =
      (typeof obj?.error === "string" && obj.error.trim()) ||
      "The file request could not be completed. Try again.";
    throw new FsRequestError(message, response.status || 500);
  }
  return payload as T;
}

/** List a single directory level inside the ADI store. Never recurses into subdirectories. */
export async function listStoreDir(
  source: string | undefined,
  path: string,
  signal?: AbortSignal,
): Promise<FsListing> {
  const listing = await fsRequest<FsListing>(source, "/fs/list", { path }, signal);
  return {
    ...listing,
    entries: sortFsEntries(listing.entries ?? []),
  };
}

/** Read one text file from the ADI store. */
export async function readStoreFile(
  source: string | undefined,
  path: string,
  signal?: AbortSignal,
): Promise<FsContent> {
  return fsRequest<FsContent>(source, "/fs/read", { path }, signal);
}

/** Atomically save one text file inside the ADI store. */
export async function writeStoreFile(
  source: string | undefined,
  path: string,
  content: string,
): Promise<FsContent> {
  return fsRequest<FsContent>(source, "/fs/write", { path, content });
}

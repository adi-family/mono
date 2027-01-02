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
  /** Which content this is, for a save to say what it started from. An older machine has none. */
  version?: string | null;
}

export interface FsGitBaseContent {
  path: string;
  in_git: boolean;
  tracked: boolean;
  git_ref: string;
  resolved_ref?: string | null;
  content?: string | null;
}

export interface FsGitCommit {
  sha: string;
  short_sha: string;
  subject: string;
  date: string;
}

export interface FsGitLog {
  path: string;
  in_git: boolean;
  branch?: string | null;
  commits: FsGitCommit[];
}

export interface FsBinaryContent {
  path: string;
  base64: string;
  size: number;
  modified?: number | null;
  /** See `FsContent`. */
  version?: string | null;
}

export interface DbColumnDto {
  name: string;
  decl_type: string;
  notnull: boolean;
  pk: boolean;
}

export interface DbTableDto {
  name: string;
  kind: string;
  rows: number;
  columns: DbColumnDto[];
}

export interface FsSqliteTables {
  path: string;
  size: number;
  modified?: number | null;
  tables: DbTableDto[];
}

export interface FsSqliteSchema {
  path: string;
  schema: string;
}

export interface DbQueryResult {
  columns: string[];
  rows: unknown[][];
  /** Whether the server left out the rows after these. An older one never does, and has no such field. */
  truncated?: boolean;
}

export interface DbExecResult {
  changes: number;
  last_insert_rowid: number;
}

export type FileKind = "xlsx" | "csv" | "tsv" | "md" | "docx" | "docs" | "pptx" | "sqlite" | "text";

export type FileViewMode = "interactive" | "split" | "view" | "raw" | "diff";

export interface ModeSupport {
  interactive: boolean;
  split: boolean;
  view: boolean;
  raw: boolean;
  diff: boolean;
  rawReadOnly?: boolean;
}

export class FsRequestError extends Error {
  status: number;

  constructor(message: string, status: number) {
    super(message);
    this.name = "FsRequestError";
    this.status = status;
  }
}

const NOT_A_FILE_MESSAGE = /^(?:[^\s:]+ answered 400:\s*)?not a file:/i;

/**
 * Detect a "not a file" refusal from `/fs/read` or `/fs/read-binary`. It is a `400`, from this
 * machine or relayed from a paired node as `"<node> answered 400: not a file: ..."`. Panels older
 * than that relay send the node's refusal in the same words as a `502`.
 */
export function isNotAFileError(error: unknown): boolean {
  return (
    error instanceof FsRequestError &&
    (error.status === 400 || error.status === 502) &&
    NOT_A_FILE_MESSAGE.test(error.message)
  );
}

const MISSING_FILE_MESSAGE = /^(?:[^\s:]+ answered 404:\s*)?no such file or directory:/i;

/**
 * Detect that `/fs/read` or `/fs/read-binary` found no such file, relayed as in `isNotAFileError`.
 * The status does not say so by itself: a node that is no longer paired is a `404` as well.
 */
export function isMissingFileError(error: unknown): boolean {
  return (
    error instanceof FsRequestError &&
    (error.status === 404 || error.status === 502) &&
    MISSING_FILE_MESSAGE.test(error.message)
  );
}

export function fsListKey(source: string | undefined, dir: string) {
  return ["files", "list", source ?? "", dir] as const;
}

export function fsFileKey(source: string | undefined, path: string) {
  return ["files", "read", source ?? "", path] as const;
}

export function fsGitBaseKey(source: string | undefined, path: string, gitRef?: string | null) {
  return ["files", "git-base", source ?? "", path, gitRef ?? "HEAD"] as const;
}

export function fsGitLogKey(source: string | undefined, path: string) {
  return ["files", "git-log", source ?? "", path] as const;
}

export function fsBinaryKey(source: string | undefined, path: string) {
  return ["files", "read-binary", source ?? "", path] as const;
}

export function fsSqliteTablesKey(source: string | undefined, path: string) {
  return ["files", "sqlite-tables", source ?? "", path] as const;
}

export function fsSqliteSchemaKey(source: string | undefined, path: string, table?: string) {
  return ["files", "sqlite-schema", source ?? "", path, table ?? ""] as const;
}

/**
 * For the queries that read files. The panel answers them, from its own disk for the files of this
 * machine, so they must not wait for the browser to have a network, as queries do by default. By
 * itself, `always` would also end reading again on a reconnect, which a paired machine needs.
 */
export const fsReadOptions = { networkMode: "always", refetchOnReconnect: true } as const;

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

/** Classify a file path into a high-level viewer kind. */
export function fileKindForPath(path: string): FileKind {
  const name = fileNameOf(path).toLowerCase();
  const dot = name.lastIndexOf(".");
  const ext = dot >= 0 ? name.slice(dot + 1) : "";
  switch (ext) {
    case "xlsx":
    case "xls":
    case "ods":
      return "xlsx";
    case "csv":
      return "csv";
    case "tsv":
      return "tsv";
    case "md":
    case "markdown":
    case "mdx":
      return "md";
    case "docx":
      return "docx";
    case "docs":
    case "doc":
      return "docs";
    case "pptx":
    case "ppsx":
    case "potx":
      return "pptx";
    case "sqlite":
    case "sqlite3":
    case "db":
    case "db3":
      return "sqlite";
    default:
      return "text";
  }
}

/** Which of the viewer modes (`interactive`, `split`, `view`, `raw`, `diff`) a file kind supports. */
export function supportedModesForKind(kind: FileKind): ModeSupport {
  switch (kind) {
    case "xlsx":
    case "docx":
    case "pptx":
      return {
        interactive: true,
        split: false,
        view: true,
        raw: true,
        diff: true,
        rawReadOnly: true,
      };
    case "sqlite":
      return {
        interactive: true,
        split: false,
        view: true,
        raw: true,
        diff: false,
        rawReadOnly: true,
      };
    case "md":
      return { interactive: false, split: true, view: true, raw: true, diff: true };
    case "csv":
    case "tsv":
    case "docs":
      return { interactive: true, split: true, view: true, raw: true, diff: true };
    case "text":
      return { interactive: false, split: false, view: true, raw: true, diff: true };
  }
}

/** Default viewer mode when opening a file of `kind` with no explicit mode override. */
export function defaultModeForKind(kind: FileKind): FileViewMode {
  const support = supportedModesForKind(kind);
  if (support.interactive) return "interactive";
  if (support.split) return "split";
  return "raw";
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

export function filesHref(
  path?: string | null,
  line?: number | null,
  options?: {
    mode?: FileViewMode | null;
    compare?: string | null;
    ref?: string | null;
    source?: string | null;
  },
): string {
  const clean = path ? normalizeFilePath(path) : "";
  const cleanSource = options?.source?.trim() || "";
  if (!clean) {
    return cleanSource ? `/files?node=${encodeURIComponent(cleanSource)}` : "/files";
  }
  const params = new URLSearchParams({ path: clean });
  const cleanCompare = options?.compare ? normalizeFilePath(options.compare) : "";
  if (cleanCompare) params.set("compare", cleanCompare);
  const cleanRef = options?.ref?.trim();
  if (cleanRef) params.set("ref", cleanRef);
  if (options?.mode) params.set("mode", options.mode);
  if (cleanSource) params.set("node", cleanSource);
  const hash = line && Number.isInteger(line) && line > 0 ? `#L${line}` : "";
  return `/files?${params}${hash}`;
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
  mode?: FileViewMode;
  compare?: string;
  ref?: string;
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
  "samples",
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
  "markdown",
  "mdx",
  "csv",
  "tsv",
  "xlsx",
  "xls",
  "docx",
  "docs",
  "doc",
  "pptx",
  "ppsx",
  "potx",
  "sqlite",
  "sqlite3",
  "db",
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

function parseFileViewMode(raw: string | null): FileViewMode | undefined {
  return raw === "interactive" ||
    raw === "split" ||
    raw === "view" ||
    raw === "raw" ||
    raw === "diff"
    ? raw
    : undefined;
}

function extractFilesRoutePath(url: URL): {
  path: string;
  source?: string;
  line?: number;
  mode?: FileViewMode;
  compare?: string;
  ref?: string;
} | null {
  const pathname = url.pathname.replace(/\/+$/, "");
  const hashLine = parseLineHash(url.hash) ?? undefined;
  const mode = parseFileViewMode(url.searchParams.get("mode"));
  const rawCompare = url.searchParams.get("compare");
  const compare = rawCompare ? (normalizeFilePath(rawCompare) ?? undefined) : undefined;
  const rawRef = url.searchParams.get("ref")?.trim();
  const ref = rawRef || undefined;
  const rawNode = url.searchParams.get("node")?.trim();
  const source = rawNode || undefined;
  const extras = {
    ...(source ? { source } : {}),
    ...(mode ? { mode } : {}),
    ...(compare ? { compare } : {}),
    ...(ref ? { ref } : {}),
  };

  if (pathname === "/files") {
    const param = url.searchParams.get("path");
    if (!param) return null;
    const stripped = stripTrailingLine(param);
    const normalized = normalizeFilePath(stripped.path);
    const line = hashLine ?? stripped.line;
    return normalized ? { path: normalized, ...(line ? { line } : {}), ...extras } : null;
  }
  if (pathname.startsWith("/files/")) {
    try {
      const stripped = stripTrailingLine(decodeURIComponent(pathname.slice("/files/".length)));
      const normalized = normalizeFilePath(stripped.path);
      const line = hashLine ?? stripped.line;
      return normalized ? { path: normalized, ...(line ? { line } : {}), ...extras } : null;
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
        return extracted ? { ...extracted, source: extracted.source ?? remoteMatch[1] } : null;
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

/** Read a text file's git baseline (default `HEAD`) when it lives in a git repo inside the store. */
export async function readStoreFileGitBase(
  source: string | undefined,
  path: string,
  gitRef?: string | null,
  signal?: AbortSignal,
): Promise<FsGitBaseContent> {
  const body: Record<string, unknown> = { path };
  if (gitRef?.trim()) body.git_ref = gitRef.trim();
  return fsRequest<FsGitBaseContent>(source, "/fs/git-base", body, signal);
}

/** List recent git commits touching a file (or its repo) for the diff From/To picker. */
export async function readStoreFileGitLog(
  source: string | undefined,
  path: string,
  limit = 30,
  signal?: AbortSignal,
): Promise<FsGitLog> {
  return fsRequest<FsGitLog>(source, "/fs/git-log", { path, limit }, signal);
}

/**
 * Atomically save one text file inside the ADI store. With the version that the content was made
 * from, the file is only replaced while it still has that version. Otherwise this fails with an
 * `FsRequestError` whose status is 409.
 */
export async function writeStoreFile(
  source: string | undefined,
  path: string,
  content: string,
  base_version?: string | null,
): Promise<FsContent> {
  return fsRequest<FsContent>(source, "/fs/write", { path, content, base_version });
}

/** Read one binary file from the ADI store as base64. */
export async function readStoreFileBinary(
  source: string | undefined,
  path: string,
  signal?: AbortSignal,
): Promise<FsBinaryContent> {
  return fsRequest<FsBinaryContent>(source, "/fs/read-binary", { path }, signal);
}

/** Atomically save one binary file (base64-encoded) inside the ADI store. See `writeStoreFile`. */
export async function writeStoreFileBinary(
  source: string | undefined,
  path: string,
  base64: string,
  base_version?: string | null,
): Promise<FsBinaryContent> {
  return fsRequest<FsBinaryContent>(source, "/fs/write-binary", { path, base64, base_version });
}

/** List tables and views of a jailed SQLite file in the ADI store. */
export async function sqliteTables(
  source: string | undefined,
  path: string,
  signal?: AbortSignal,
): Promise<FsSqliteTables> {
  return fsRequest<FsSqliteTables>(source, "/fs/sqlite/tables", { path }, signal);
}

/** Fetch CREATE DDL statements for a jailed SQLite file (whole db or one table). */
export async function sqliteSchema(
  source: string | undefined,
  path: string,
  table?: string,
  signal?: AbortSignal,
): Promise<FsSqliteSchema> {
  return fsRequest<FsSqliteSchema>(
    source,
    "/fs/sqlite/schema",
    table ? { path, table } : { path },
    signal,
  );
}

/** Run a read-only SQL query against a jailed SQLite file. */
export async function sqliteQuery(
  source: string | undefined,
  path: string,
  sql: string,
  params: unknown[] = [],
  signal?: AbortSignal,
): Promise<DbQueryResult> {
  return fsRequest<DbQueryResult>(source, "/fs/sqlite/query", { path, sql, params }, signal);
}

/** Run a read-write SQL statement or batch against a jailed SQLite file. */
export async function sqliteExec(
  source: string | undefined,
  path: string,
  sql: string,
  params: unknown[] = [],
): Promise<DbExecResult> {
  return fsRequest<DbExecResult>(source, "/fs/sqlite/exec", { path, sql, params });
}

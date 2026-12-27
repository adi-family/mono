import { newChatHref } from "./app-chat-model";
import { conversationHref } from "./app-chat-transcript";
import { copyText } from "./copy-text";
import { filesHref, normalizeFilePath, parseStoreFileHref } from "./files";

export type AdiRefKind = "chat" | "custom-chat" | "task" | "knowledge" | "agent" | "file" | "app";

export interface AdiRefBase {
  kind: AdiRefKind;
  /** Paired machine petname for remote fleet resources (`@<node>`). */
  source?: string;
  /** Optional human-readable label (`|Label`). */
  label?: string;
  /** Explicit standalone card embed (`![[...]]`) rather than inline pill (`[[...]]`). */
  embed?: boolean;
}

export interface ChatAdiRef extends AdiRefBase {
  kind: "chat";
  runId: string;
  agent?: string;
}

export interface CustomChatAdiRef extends AdiRefBase {
  kind: "custom-chat";
  roomId: string;
}

export interface TaskAdiRef extends AdiRefBase {
  kind: "task";
  id: string;
}

export interface KnowledgeAdiRef extends AdiRefBase {
  kind: "knowledge";
  base: string;
  noteId?: string;
}

export interface AgentAdiRef extends AdiRefBase {
  kind: "agent";
  name: string;
}

export interface FileAdiRef extends AdiRefBase {
  kind: "file";
  path: string;
  line?: number;
}

export interface AppAdiRef extends AdiRefBase {
  kind: "app";
  id: string;
}

export type AdiRef =
  | ChatAdiRef
  | CustomChatAdiRef
  | TaskAdiRef
  | KnowledgeAdiRef
  | AgentAdiRef
  | FileAdiRef
  | AppAdiRef;

export interface AdiRefMatch {
  start: number;
  end: number;
  raw: string;
  ref: AdiRef;
}

export interface AdiRefDisplay {
  kind: AdiRefKind;
  kindLabel: string;
  prefix: string;
  name: string;
  /** Visible compact entity identifier shown alongside the label on inline pills/chips. */
  badgeId?: string;
  subtitle: string;
  href: string;
  title: string;
  token: string;
  source?: string;
  filePath?: string;
  newTab: boolean;
}

export const ADI_REF_MIME = "application/x-adi-ref";
export const ADI_REF_HTML_ATTR = "data-adi-ref";

const TOKEN_RE = /(!?)\[\[adi:([a-zA-Z][a-zA-Z0-9_-]*):([^\]|\r\n]+?)(?:\|([^\]\r\n]+?))?\]\]/g;
const PLAIN_TEXT_TOKEN_RE =
  /!?\[\[adi:([a-zA-Z][a-zA-Z0-9_-]*):([^\]|\r\n]+?)(?:\|([^\]\r\n]*))?\]\]/g;
const TRUNCATED_TOKEN_RE = /!?\[\[adi:([a-zA-Z][a-zA-Z0-9_-]*):([^\]|\r\n]*)(?:\|([^\]\r\n]*))?$/;
const NODE_SUFFIX_RE = /@([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)$/;
const REMOTE_APP_HOST_RE = /^app\.([a-z0-9-]+)\.n\.adi$/i;
const TRAILING_LINE_RE = /:(\d+)$/;

const KIND_ALIASES: Record<string, AdiRefKind> = {
  chat: "chat",
  conversation: "chat",
  thread: "chat",
  "custom-chat": "custom-chat",
  custom_chat: "custom-chat",
  room: "custom-chat",
  "group-chat": "custom-chat",
  task: "task",
  knowledge: "knowledge",
  kb: "knowledge",
  note: "knowledge",
  agent: "agent",
  file: "file",
  app: "app",
  dashboard: "app",
};

const KIND_LABELS: Record<AdiRefKind, string> = {
  chat: "Chat",
  "custom-chat": "Room",
  task: "Task",
  knowledge: "Knowledge",
  agent: "Agent",
  file: "File",
  app: "App",
};

function normalizeKind(raw: string): AdiRefKind | null {
  return KIND_ALIASES[raw.trim().toLowerCase()] ?? null;
}

function stripNodeSuffix(raw: string): { target: string; source?: string } {
  const match = raw.match(NODE_SUFFIX_RE);
  if (!match) return { target: raw };
  const idx = match.index ?? raw.length;
  const before = raw.slice(0, idx);
  if (!before) return { target: raw };
  return { target: before, source: match[1] };
}

function isScopedKnowledgeRoot(segment: string): boolean {
  return segment === "global" || segment.startsWith("project:") || segment.startsWith("agent:");
}

function parseKnowledgeTarget(target: string): { base: string; noteId?: string } | null {
  const trimmed = target.trim();
  if (!trimmed) return null;

  const hashIdx = trimmed.indexOf("#");
  if (hashIdx > 0) {
    const base = trimmed.slice(0, hashIdx).trim();
    const noteId = trimmed.slice(hashIdx + 1).trim();
    if (!base) return null;
    return noteId ? { base, noteId } : { base };
  }

  const parts = trimmed.split("/").filter(Boolean);
  if (parts.length === 0) return null;
  if (parts.length === 1) return { base: parts[0] };
  if (parts.length === 2) {
    if (isScopedKnowledgeRoot(parts[0])) {
      return { base: `${parts[0]}/${parts[1]}` };
    }
    return { base: parts[0], noteId: parts[1] };
  }
  if (isScopedKnowledgeRoot(parts[0])) {
    return { base: `${parts[0]}/${parts[1]}`, noteId: parts.slice(2).join("/") };
  }
  return { base: parts.slice(0, -1).join("/"), noteId: parts[parts.length - 1] };
}

function parseTarget(
  kind: AdiRefKind,
  rawTarget: string,
  label: string | undefined,
  embed: boolean,
): AdiRef | null {
  const trimmed = rawTarget.trim();
  if (!trimmed) return null;

  const { target, source } = stripNodeSuffix(trimmed);
  if (!target) return null;

  const baseProps = {
    ...(source ? { source } : {}),
    ...(label ? { label } : {}),
    ...(embed ? { embed: true } : {}),
  };

  switch (kind) {
    case "chat": {
      const slash = target.indexOf("/");
      if (slash > 0 && slash < target.length - 1) {
        const agent = target.slice(0, slash).trim();
        const runId = target.slice(slash + 1).trim();
        if (agent && !/\s/.test(agent) && runId) {
          return { kind: "chat", agent, runId, ...baseProps };
        }
      }
      return { kind: "chat", runId: target, ...baseProps };
    }
    case "custom-chat": {
      if (/\s/.test(target) || target.includes("/")) return null;
      return { kind: "custom-chat", roomId: target, ...baseProps };
    }
    case "task": {
      if (/\s/.test(target)) return null;
      return { kind: "task", id: target, ...baseProps };
    }
    case "knowledge": {
      const parsed = parseKnowledgeTarget(target);
      if (!parsed) return null;
      return {
        kind: "knowledge",
        base: parsed.base,
        ...(parsed.noteId ? { noteId: parsed.noteId } : {}),
        ...baseProps,
      };
    }
    case "agent": {
      if (/\s/.test(target)) return null;
      return { kind: "agent", name: target, ...baseProps };
    }
    case "file": {
      let pathPart = target;
      let line: number | undefined;
      const lineMatch = pathPart.match(TRAILING_LINE_RE);
      if (lineMatch) {
        const parsedLine = Number.parseInt(lineMatch[1], 10);
        if (Number.isFinite(parsedLine) && parsedLine > 0) {
          line = parsedLine;
          pathPart = pathPart.slice(0, lineMatch.index);
        }
      }
      const normalized = normalizeFilePath(pathPart);
      if (!normalized) return null;
      return {
        kind: "file",
        path: normalized,
        ...(line ? { line } : {}),
        ...baseProps,
      };
    }
    case "app": {
      if (/\s/.test(target)) return null;
      return { kind: "app", id: target, ...baseProps };
    }
  }
}

/** Sanitize a human display label so it never breaks `[[adi:kind:target|Label]]` syntax. */
export function sanitizeAdiRefLabel(label: string | undefined): string | undefined {
  if (!label) return undefined;
  const cleaned = label
    .replace(/[\r\n\t]+/g, " ")
    .replace(/\|/g, "·")
    .replace(/[[\]]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return undefined;
  return cleaned.length > 64 ? `${cleaned.slice(0, 63).trimEnd()}…` : cleaned;
}

/** Parse a single `[[adi:kind:target|Label]]` or `![[adi:kind:target|Label]]` token. */
export function parseAdiRefToken(raw: string): AdiRef | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  TOKEN_RE.lastIndex = 0;
  const match = TOKEN_RE.exec(trimmed);
  if (!match || match[0] !== trimmed) return null;
  const embed = match[1] === "!";
  const kind = normalizeKind(match[2]);
  if (!kind) return null;
  const label = sanitizeAdiRefLabel(match[4]);
  return parseTarget(kind, match[3], label, embed);
}

/** Find all valid ADI reference tokens inside a string. */
export function findAdiRefMatches(text: string): AdiRefMatch[] {
  if (!text.includes("[[adi:")) return [];
  const matches: AdiRefMatch[] = [];
  TOKEN_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = TOKEN_RE.exec(text)) !== null) {
    const kind = normalizeKind(m[2]);
    if (!kind) continue;
    const embed = m[1] === "!";
    const label = sanitizeAdiRefLabel(m[4]);
    const ref = parseTarget(kind, m[3], label, embed);
    if (!ref) continue;
    matches.push({
      start: m.index,
      end: m.index + m[0].length,
      raw: m[0],
      ref,
    });
  }
  return matches;
}

function targetStringForRef(ref: AdiRef): string {
  const nodeSuffix = ref.source ? `@${ref.source}` : "";
  switch (ref.kind) {
    case "chat":
      return `${ref.agent ? `${ref.agent}/` : ""}${ref.runId}${nodeSuffix}`;
    case "custom-chat":
      return `${ref.roomId}${nodeSuffix}`;
    case "task":
      return `${ref.id}${nodeSuffix}`;
    case "knowledge":
      return `${ref.noteId ? `${ref.base}/${ref.noteId}` : ref.base}${nodeSuffix}`;
    case "agent":
      return `${ref.name}${nodeSuffix}`;
    case "file":
      return `${ref.path}${ref.line ? `:${ref.line}` : ""}${nodeSuffix}`;
    case "app":
      return `${ref.id}${nodeSuffix}`;
  }
}

/** Serialize an `AdiRef` to its canonical plain-text token (`[[adi:kind:target|Label]]`). */
export function formatAdiRef(ref: AdiRef, options?: { embed?: boolean }): string {
  const embed = options?.embed ?? Boolean(ref.embed);
  const target = targetStringForRef(ref);
  const label = sanitizeAdiRefLabel(ref.label);
  const prefix = embed ? "![[" : "[[";
  if (label && label !== target) {
    return `${prefix}adi:${ref.kind}:${target}|${label}]]`;
  }
  return `${prefix}adi:${ref.kind}:${target}]]`;
}

function plainTextForAdiRef(
  rawKind: string,
  rawTarget: string,
  rawLabel?: string,
  truncated = false,
): string {
  const trimmedLabel = rawLabel?.trim();
  if (trimmedLabel) return trimmedLabel;
  const cleanedTarget = truncated
    ? rawTarget
        .trim()
        .replace(/@[^\s|]*$/, "")
        .replace(/…+$/, "")
        .trim()
    : rawTarget.trim();
  if (!cleanedTarget) return "";
  const kind = normalizeKind(rawKind);
  if (kind) {
    const ref = parseTarget(kind, cleanedTarget, undefined, false);
    if (ref) {
      const display = describeAdiRef(ref);
      return display.prefix === "@" ? `@${display.name}` : display.name;
    }
  }
  return cleanedTarget.replace(/@[^\s|]*$/, "").trim() || cleanedTarget;
}

/**
 * Replace `[[adi:kind:target|Label]]` and `![[adi:...]]` tokens with human-readable text for
 * plain-text surfaces such as conversation titles, sidebar rows, and previews.
 * Also handles trailing tokens cut off mid-syntax by an earlier length limit.
 */
export function formatAdiRefsAsText(text: string): string {
  if (!text.includes("[[adi:")) return text;
  const replaced = text.replace(
    PLAIN_TEXT_TOKEN_RE,
    (_full, rawKind: string, rawTarget: string, rawLabel?: string) =>
      plainTextForAdiRef(rawKind, rawTarget, rawLabel),
  );
  if (!replaced.includes("[[adi:")) return replaced;
  return replaced.replace(
    TRUNCATED_TOKEN_RE,
    (_full, rawKind: string, rawTarget: string, rawLabel?: string) =>
      plainTextForAdiRef(rawKind, rawTarget, rawLabel, true),
  );
}

/** Return the raw entity ID/path (useful for fallback "Copy raw ID" actions and tooltips). */
export function adiRefRawId(ref: AdiRef): string {
  switch (ref.kind) {
    case "chat":
      return ref.runId;
    case "custom-chat":
      return ref.roomId;
    case "task":
      return ref.id;
    case "knowledge":
      return ref.noteId ? `${ref.base}/${ref.noteId}` : ref.base;
    case "agent":
      return ref.name;
    case "file":
      return ref.line ? `${ref.path}:${ref.line}` : ref.path;
    case "app":
      return ref.id;
  }
}

/** Compute the canonical in-app URL for an `AdiRef`. */
export function adiRefHref(ref: AdiRef, fallbackSource?: string): string {
  const source = ref.source ?? fallbackSource;
  const nodeQuery = source ? `?node=${encodeURIComponent(source)}` : "";
  switch (ref.kind) {
    case "chat":
      return conversationHref({ agent: ref.agent ?? "", runId: ref.runId, source });
    case "custom-chat":
      return `/chats/custom/${encodeURIComponent(ref.roomId)}${nodeQuery}`;
    case "task":
      return `/tasks/${encodeURIComponent(ref.id)}${nodeQuery}`;
    case "knowledge": {
      const params = new URLSearchParams({ base: ref.base });
      if (ref.noteId) params.set("note", ref.noteId);
      if (source) params.set("node", source);
      return `/knowledge?${params.toString()}`;
    }
    case "agent":
      return newChatHref(ref.name, source);
    case "file":
      return filesHref(ref.path, ref.line, source ? { source } : undefined);
    case "app":
      return `/apps/${encodeURIComponent(ref.id)}${nodeQuery}`;
  }
}

function splitPathDisplay(path: string): { prefix: string; name: string } {
  const slash = path.lastIndexOf("/");
  if (slash < 0) return { prefix: "", name: path };
  return {
    prefix: path.slice(0, slash + 1),
    name: path.slice(slash + 1),
  };
}

/** Build consistent display metadata for pills, rich block cards, and composer chips. */
export function describeAdiRef(ref: AdiRef, fallbackSource?: string): AdiRefDisplay {
  const source = ref.source ?? fallbackSource;
  const href = adiRefHref(ref, fallbackSource);
  const token = formatAdiRef(ref);
  const kindLabel =
    ref.kind === "knowledge" && !ref.noteId ? "Knowledge base" : KIND_LABELS[ref.kind];

  switch (ref.kind) {
    case "chat": {
      const name = ref.label || ref.runId;
      const prefix = ref.agent ? `${ref.agent} · ` : "";
      const subtitle = [ref.agent, ref.runId].filter(Boolean).join(" / ");
      const badgeId = ref.label && ref.label !== ref.runId ? ref.runId : undefined;
      return {
        kind: "chat",
        kindLabel,
        prefix,
        name,
        ...(badgeId ? { badgeId } : {}),
        subtitle,
        href,
        title: `Open chat ${name}${source ? ` (${source})` : ""} — ${ref.runId}`,
        token,
        source,
        newTab: false,
      };
    }
    case "custom-chat": {
      const name = ref.label || ref.roomId;
      const badgeId = ref.label && ref.label !== ref.roomId ? ref.roomId : undefined;
      return {
        kind: "custom-chat",
        kindLabel,
        prefix: "",
        name,
        ...(badgeId ? { badgeId } : {}),
        subtitle: ref.roomId,
        href,
        title: `Open room ${name}${source ? ` (${source})` : ""} — ${ref.roomId}`,
        token,
        source,
        newTab: false,
      };
    }
    case "task": {
      const hasCustomLabel = Boolean(ref.label && ref.label !== ref.id);
      const name = ref.label || ref.id;
      return {
        kind: "task",
        kindLabel,
        prefix: "",
        name,
        ...(hasCustomLabel ? { badgeId: ref.id } : {}),
        subtitle: ref.id,
        href,
        title: `Open task ${ref.id}${hasCustomLabel ? `: ${ref.label}` : ""}${source ? ` (${source})` : ""}`,
        token,
        source,
        newTab: false,
      };
    }
    case "knowledge": {
      const name = ref.label || ref.noteId || ref.base;
      const prefix = ref.noteId ? `${ref.base}/` : "";
      const subtitle = ref.noteId ? `${ref.base}/${ref.noteId}` : ref.base;
      const badgeId = ref.noteId
        ? ref.label && ref.label !== ref.noteId
          ? ref.noteId
          : undefined
        : ref.label && ref.label !== ref.base
          ? ref.base
          : undefined;
      return {
        kind: "knowledge",
        kindLabel,
        prefix,
        name,
        ...(badgeId ? { badgeId } : {}),
        subtitle,
        href,
        title: `Open knowledge ${subtitle}${source ? ` (${source})` : ""}`,
        token,
        source,
        newTab: false,
      };
    }
    case "agent": {
      const hasCustomLabel = Boolean(
        ref.label && ref.label.toLowerCase() !== ref.name.toLowerCase(),
      );
      const name = ref.label || ref.name;
      return {
        kind: "agent",
        kindLabel,
        prefix: hasCustomLabel ? "" : "@",
        name,
        ...(hasCustomLabel ? { badgeId: `@${ref.name}` } : {}),
        subtitle: `@${ref.name}`,
        href,
        title: `Start chat with agent @${ref.name}${source ? ` (${source})` : ""}`,
        token,
        source,
        newTab: false,
      };
    }
    case "file": {
      const rawPath = ref.line ? `${ref.path}:${ref.line}` : ref.path;
      const split = splitPathDisplay(rawPath);
      const useCustomLabel = Boolean(
        ref.label && ref.label !== split.name && !ref.label.includes("/"),
      );
      return {
        kind: "file",
        kindLabel,
        prefix: useCustomLabel ? "" : split.prefix,
        name: useCustomLabel ? ref.label! : split.name,
        ...(useCustomLabel ? { badgeId: rawPath } : {}),
        subtitle: rawPath,
        href,
        title: `Open ${rawPath}${source ? ` (${source})` : ""} in Files`,
        token,
        source,
        filePath: ref.path,
        newTab: true,
      };
    }
    case "app": {
      const hasCustomLabel = Boolean(ref.label && ref.label.toLowerCase() !== ref.id.toLowerCase());
      const name = ref.label || ref.id;
      return {
        kind: "app",
        kindLabel,
        prefix: "",
        name,
        ...(hasCustomLabel ? { badgeId: ref.id } : {}),
        subtitle: ref.id,
        href,
        title: `Open app ${name}${source ? ` (${source})` : ""} — ${ref.id}`,
        token,
        source,
        newTab: false,
      };
    }
  }
}

/**
 * Parse an internal ADI route or `http(s)://app.adi/...` / `app.<node>.n.adi/...` URL
 * into a structured `AdiRef` (for smart paste and Markdown link upgrading).
 */
export function parseAdiHref(href: string, label?: string): AdiRef | null {
  const trimmed = href.trim();
  if (!trimmed) return null;

  const cleanLabel = sanitizeAdiRefLabel(label);

  const fileLink = parseStoreFileHref(trimmed);
  if (fileLink) {
    return {
      kind: "file",
      path: fileLink.path,
      ...(fileLink.line ? { line: fileLink.line } : {}),
      ...(fileLink.source ? { source: fileLink.source } : {}),
      ...(cleanLabel ? { label: cleanLabel } : {}),
    };
  }

  let url: URL;
  let hostSource: string | undefined;

  if (trimmed.startsWith("/")) {
    try {
      url = new URL(trimmed, "http://app.adi");
    } catch {
      return null;
    }
  } else {
    try {
      url = new URL(trimmed);
    } catch {
      return null;
    }
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    const host = url.hostname.toLowerCase();
    if (host !== "app.adi") {
      const remoteMatch = host.match(REMOTE_APP_HOST_RE);
      if (!remoteMatch) return null;
      hostSource = remoteMatch[1];
    }
  }

  const pathname = url.pathname.replace(/\/+$/, "") || "/";
  const queryNode = url.searchParams.get("node")?.trim() || undefined;
  const source = queryNode || hostSource;

  if (pathname.startsWith("/chats/custom/")) {
    const rawId = pathname.slice("/chats/custom/".length);
    if (!rawId || rawId.includes("/")) return null;
    try {
      const roomId = decodeURIComponent(rawId).trim();
      if (!roomId) return null;
      return {
        kind: "custom-chat",
        roomId,
        ...(source ? { source } : {}),
        ...(cleanLabel ? { label: cleanLabel } : {}),
      };
    } catch {
      return null;
    }
  }

  if (pathname.startsWith("/chats/")) {
    const rawId = pathname.slice("/chats/".length);
    if (!rawId || rawId.includes("/")) return null;
    try {
      const runId = decodeURIComponent(rawId).trim();
      if (!runId) return null;
      return {
        kind: "chat",
        runId,
        ...(source ? { source } : {}),
        ...(cleanLabel ? { label: cleanLabel } : {}),
      };
    } catch {
      return null;
    }
  }

  if (pathname === "/chats") {
    const agent = url.searchParams.get("agent")?.trim();
    if (!agent) return null;
    return {
      kind: "agent",
      name: agent,
      ...(source ? { source } : {}),
      ...(cleanLabel ? { label: cleanLabel } : {}),
    };
  }

  if (pathname.startsWith("/tasks/")) {
    const rawId = pathname.slice("/tasks/".length);
    if (!rawId || rawId.includes("/")) return null;
    try {
      const id = decodeURIComponent(rawId).trim();
      if (!id) return null;
      return {
        kind: "task",
        id,
        ...(source ? { source } : {}),
        ...(cleanLabel ? { label: cleanLabel } : {}),
      };
    } catch {
      return null;
    }
  }

  if (pathname === "/knowledge") {
    const base = url.searchParams.get("base")?.trim();
    const noteId = url.searchParams.get("note")?.trim() || undefined;
    if (!base) return null;
    return {
      kind: "knowledge",
      base,
      ...(noteId ? { noteId } : {}),
      ...(source ? { source } : {}),
      ...(cleanLabel ? { label: cleanLabel } : {}),
    };
  }

  if (pathname.startsWith("/apps/")) {
    const rawId = pathname.slice("/apps/".length);
    if (!rawId || rawId.includes("/")) return null;
    try {
      const id = decodeURIComponent(rawId).trim();
      if (!id) return null;
      return {
        kind: "app",
        id,
        ...(source ? { source } : {}),
        ...(cleanLabel ? { label: cleanLabel } : {}),
      };
    } catch {
      return null;
    }
  }

  return null;
}

function escapeHtmlAttr(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function unescapeHtmlAttr(value: string): string {
  return value
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

function escapeHtmlText(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/** Validate an arbitrary JSON payload parsed from clipboard MIME / HTML attributes. */
export function parseAdiRefJson(raw: string): AdiRef | null {
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object") return null;
    const kind = typeof parsed.kind === "string" ? normalizeKind(parsed.kind) : null;
    if (!kind) return null;
    const source =
      typeof parsed.source === "string" && NODE_SUFFIX_RE.test(`@${parsed.source}`)
        ? parsed.source
        : undefined;
    const label = typeof parsed.label === "string" ? sanitizeAdiRefLabel(parsed.label) : undefined;
    const embed = parsed.embed === true ? true : undefined;
    const common = {
      ...(source ? { source } : {}),
      ...(label ? { label } : {}),
      ...(embed ? { embed } : {}),
    };
    switch (kind) {
      case "chat": {
        if (typeof parsed.runId !== "string" || !parsed.runId.trim()) return null;
        const agent =
          typeof parsed.agent === "string" && parsed.agent.trim() ? parsed.agent.trim() : undefined;
        return { kind: "chat", runId: parsed.runId.trim(), ...(agent ? { agent } : {}), ...common };
      }
      case "custom-chat": {
        if (typeof parsed.roomId !== "string" || !parsed.roomId.trim()) return null;
        return { kind: "custom-chat", roomId: parsed.roomId.trim(), ...common };
      }
      case "task": {
        if (typeof parsed.id !== "string" || !parsed.id.trim()) return null;
        return { kind: "task", id: parsed.id.trim(), ...common };
      }
      case "knowledge": {
        if (typeof parsed.base !== "string" || !parsed.base.trim()) return null;
        const noteId =
          typeof parsed.noteId === "string" && parsed.noteId.trim()
            ? parsed.noteId.trim()
            : undefined;
        return {
          kind: "knowledge",
          base: parsed.base.trim(),
          ...(noteId ? { noteId } : {}),
          ...common,
        };
      }
      case "agent": {
        if (typeof parsed.name !== "string" || !parsed.name.trim()) return null;
        return { kind: "agent", name: parsed.name.trim(), ...common };
      }
      case "file": {
        if (typeof parsed.path !== "string") return null;
        const normalized = normalizeFilePath(parsed.path);
        if (!normalized) return null;
        const line =
          typeof parsed.line === "number" && Number.isInteger(parsed.line) && parsed.line > 0
            ? parsed.line
            : undefined;
        return { kind: "file", path: normalized, ...(line ? { line } : {}), ...common };
      }
      case "app": {
        if (typeof parsed.id !== "string" || !parsed.id.trim()) return null;
        return { kind: "app", id: parsed.id.trim(), ...common };
      }
    }
  } catch {
    return null;
  }
}

/**
 * Build semantic HTML clipboard representation carrying the structured `AdiRef` payload.
 * The visible HTML text is the canonical `[[adi:...]]` token itself so pasting into
 * external rich-text apps (Slack, Docs, Notion, Mail) preserves clean plain text + ID.
 */
export function buildAdiRefClipboardHtml(ref: AdiRef, token?: string): string {
  const canonical = token ?? formatAdiRef(ref);
  const json = JSON.stringify(ref);
  return `<span ${ADI_REF_HTML_ATTR}="${escapeHtmlAttr(json)}" data-adi-token="${escapeHtmlAttr(canonical)}">${escapeHtmlText(canonical)}</span>`;
}

/** Extract a structured `AdiRef` embedded in clipboard `text/html`, if present. */
export function parseAdiRefFromHtml(html: string): AdiRef | null {
  if (!html || !html.includes(ADI_REF_HTML_ATTR)) return null;
  const attrMatch = html.match(/data-adi-ref="([^"]+)"/i) ?? html.match(/data-adi-ref='([^']+)'/i);
  if (attrMatch) {
    const parsed = parseAdiRefJson(unescapeHtmlAttr(attrMatch[1]));
    if (parsed) return parsed;
  }
  const tokenMatch =
    html.match(/data-adi-token="([^"]+)"/i) ?? html.match(/data-adi-token='([^']+)'/i);
  if (tokenMatch) {
    return parseAdiRefToken(unescapeHtmlAttr(tokenMatch[1]));
  }
  return null;
}

/**
 * Copy an `AdiRef` to the clipboard in dual format:
 * - `text/plain`: canonical `[[kind:target|Label]]` token (agent- and plain-text-friendly)
 * - `text/html`: semantic span carrying `data-adi-ref` JSON (rich paste into ADI UI)
 * - `application/x-adi-ref`: custom MIME when using copy-event fallback
 */
export async function copyAdiRef(ref: AdiRef, options?: { embed?: boolean }): Promise<boolean> {
  const token = formatAdiRef(ref, options);
  const payloadRef = options?.embed ? { ...ref, embed: true } : ref;
  const html = buildAdiRefClipboardHtml(payloadRef, token);
  const json = JSON.stringify(payloadRef);

  // 1. Prefer Async Clipboard API with dual text/plain + text/html in secure contexts.
  if (
    typeof navigator !== "undefined" &&
    navigator.clipboard &&
    typeof window !== "undefined" &&
    window.isSecureContext &&
    typeof ClipboardItem !== "undefined" &&
    typeof navigator.clipboard.write === "function"
  ) {
    try {
      const item = new ClipboardItem({
        "text/plain": new Blob([token], { type: "text/plain" }),
        "text/html": new Blob([html], { type: "text/html" }),
      });
      await navigator.clipboard.write([item]);
      return true;
    } catch {
      // Fall through to copy-event / plain-text fallback.
    }
  }

  // 2. Copy-event fallback works on plain-http `.adi` origins and supports custom MIME too.
  if (typeof document !== "undefined") {
    let handled = false;
    const onCopy = (event: ClipboardEvent) => {
      if (!event.clipboardData) return;
      event.preventDefault();
      event.clipboardData.setData("text/plain", token);
      event.clipboardData.setData("text/html", html);
      try {
        event.clipboardData.setData(ADI_REF_MIME, json);
      } catch {
        /* Some browsers restrict custom MIME types; text/html + text/plain still succeed. */
      }
      handled = true;
    };
    const previous = document.activeElement;
    const input = document.createElement("textarea");
    input.value = token;
    input.style.position = "fixed";
    input.style.opacity = "0";
    input.setAttribute("aria-hidden", "true");
    document.body.append(input);
    input.select();
    document.addEventListener("copy", onCopy);
    try {
      const ok = document.execCommand("copy");
      if (ok || handled) return true;
    } catch {
      /* Fall through to copyText. */
    } finally {
      document.removeEventListener("copy", onCopy);
      input.remove();
      if (previous instanceof HTMLElement) previous.focus({ preventScroll: true });
    }
  }

  // 3. Final plain-text fallback.
  return copyText(token);
}

/**
 * Extract canonical text containing `[[...]]` tokens from a paste event's clipboardData.
 * Recognizes custom `application/x-adi-ref`, `data-adi-ref` in `text/html`, standalone
 * `app.adi` URLs, and raw `[[...]]` tokens in `text/plain`.
 */
export function extractPastedAdiText(clipboardData: DataTransfer | null): {
  text: string;
  hasSingleRef: boolean;
} | null {
  if (!clipboardData) return null;

  const customRaw = clipboardData.getData(ADI_REF_MIME);
  if (customRaw) {
    const parsed = parseAdiRefJson(customRaw);
    if (parsed) {
      return { text: formatAdiRef(parsed), hasSingleRef: true };
    }
  }

  const plain = clipboardData.getData("text/plain");
  const html = clipboardData.getData("text/html");

  // Only upgrade from single-ref HTML payload when plain text isn't a multi-token selection.
  if (html && html.includes(ADI_REF_HTML_ATTR)) {
    const matchesInPlain = plain ? findAdiRefMatches(plain) : [];
    if (
      matchesInPlain.length <= 1 &&
      (!plain || (matchesInPlain.length === 1 && matchesInPlain[0].raw === plain.trim()))
    ) {
      const parsed = parseAdiRefFromHtml(html);
      if (parsed) {
        return { text: formatAdiRef(parsed), hasSingleRef: true };
      }
    }
  }

  if (plain) {
    const trimmed = plain.trim();
    // Standalone internal ADI URL pasted from the browser address bar -> upgrade to canonical token!
    if (!/\s/.test(trimmed)) {
      const fromUrl = parseAdiHref(trimmed);
      if (fromUrl) {
        return { text: formatAdiRef(fromUrl), hasSingleRef: true };
      }
    }
    const matches = findAdiRefMatches(plain);
    return {
      text: plain,
      hasSingleRef: matches.length === 1 && matches[0].raw === trimmed,
    };
  }

  return null;
}

/**
 * Smart paste helper for standard `<textarea>` fields (e.g. task details, knowledge note body).
 * Converts clipboard ADI ref payloads or standalone internal ADI URLs into canonical `[[adi:...]]`
 * tokens while leaving normal plain-text pastes untouched.
 */
export function smartPasteAdiTextIntoTextarea(
  clipboardData: DataTransfer | null,
  textarea: HTMLTextAreaElement,
): string | null {
  if (!clipboardData) return null;
  const plain = clipboardData.getData("text/plain");
  const extracted = extractPastedAdiText(clipboardData);
  if (!extracted) return null;
  // Only intercept when we actually upgraded a URL/custom MIME/HTML payload into a canonical token.
  if (extracted.text === plain) return null;

  const start = textarea.selectionStart ?? textarea.value.length;
  const end = textarea.selectionEnd ?? start;
  const before = textarea.value.slice(0, start);
  const after = textarea.value.slice(end);
  const nextValue = `${before}${extracted.text}${after}`;
  const nextCaret = start + extracted.text.length;

  requestAnimationFrame(() => {
    if (document.activeElement === textarea || textarea.isConnected) {
      textarea.setSelectionRange(nextCaret, nextCaret);
    }
  });

  return nextValue;
}

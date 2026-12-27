import {
  AddKnowledgeNoteDocument,
  ChatAgentsDocument,
  CreateKnowledgeBaseDocument,
  EditKnowledgeNoteDocument,
  KnowledgeDocument,
  KnowledgeNotesDocument,
  ReembedKnowledgeDocument,
  RemoveKnowledgeBaseDocument,
  RemoveKnowledgeNoteDocument,
  SearchKnowledgeDocument,
  type KnowledgeBaseFieldsFragment,
  type KnowledgeNoteFieldsFragment,
  type KnowledgeNotesQuery,
  type KnowledgeQuery,
} from "../graphql/generated/graphql";
import { appApiBase } from "./app-api";
import { graphqlRequest, isRemoteGraphqlUnavailable } from "./graphql-client";
import { loadSettingsProjects, type SettingsProject } from "./settings-api";

export type KnowledgeLevel = "global" | "project" | "agent";

export interface KnowledgeBaseDto {
  id: string;
  /** Fleet node petname when loaded from a paired machine; `undefined` means this machine. */
  node?: string;
  level: KnowledgeLevel | string;
  owner?: string | null;
  name: string;
  provider: string;
  description?: string | null;
  memory: boolean;
  notes: number;
  embedded: number;
  stale: number;
  error?: string | null;
  created_at: number;
  updated_at: number;
}

export interface KnowledgeProviderDto {
  name: string;
  description: string;
}

export interface KnowledgeState {
  bases: KnowledgeBaseDto[];
  providers: KnowledgeProviderDto[];
  model?: string | null;
}

export interface KnowledgeNoteDto {
  id: string;
  /** Fleet node petname when loaded from a paired machine; `undefined` means this machine. */
  node?: string;
  base: string;
  title: string;
  body: string;
  tags: string[];
  source?: string | null;
  embedded: boolean;
  chunks: number;
  model?: string | null;
  created_at: number;
  updated_at: number;
}

export interface KnowledgeNotesResponse {
  base: string;
  notes: KnowledgeNoteDto[];
}

export interface KnowledgeHitDto extends KnowledgeNoteDto {
  score: number;
  chunk: number;
}

export interface KnowledgeSearchResponse {
  query: string;
  semantic: boolean;
  bases: string[];
  hits: KnowledgeHitDto[];
}

export interface KnowledgeSavedResponse {
  note: KnowledgeNoteDto;
  embedded: boolean;
  embed_error?: string | null;
}

export interface KnowledgeReembedResponse {
  base: string;
  scanned: number;
  embedded: number;
  unchanged: number;
  chunks: number;
  failed: string[];
}

export interface NewKnowledgeBaseInput {
  base: string;
  provider?: string;
  description?: string;
}

export interface NewKnowledgeNoteInput {
  base: string;
  title: string;
  body?: string;
  tags?: string[];
  source?: string;
}

export interface EditKnowledgeNoteInput {
  base: string;
  id: string;
  title?: string;
  body?: string;
  tags?: string[];
  source?: string;
}

export interface KnowledgeAgentOption {
  name: string;
}

export const knowledgeKey = (source?: string) => ["knowledge", source ?? ""] as const;

export const knowledgeNotesKey = (source: string | undefined, baseId: string, limit: number) =>
  ["knowledge-notes", source ?? "", baseId, limit] as const;

export const knowledgeSearchKey = (
  source: string | undefined,
  query: string,
  text: boolean,
  bases: readonly string[],
) =>
  ["knowledge-search", source ?? "", query, text ? "text" : "semantic", bases.join(",")] as const;

export const knowledgeProjectsKey = (source?: string) =>
  ["knowledge-projects", source ?? ""] as const;

export const knowledgeAgentsKey = (source?: string) => ["knowledge-agents", source ?? ""] as const;

/** Globally unique key for a knowledge base across machines; equals `baseId` for this machine. */
export function scopedBaseKey(node: string | undefined, baseId: string): string {
  return node ? `${node}\0${baseId}` : baseId;
}

/** Globally unique key for a knowledge note across machines; equals `baseId\0noteId` for this machine. */
export function scopedNoteKey(node: string | undefined, baseId: string, noteId: string): string {
  return node ? `${node}\0${baseId}\0${noteId}` : `${baseId}\0${noteId}`;
}

export function parseScopedNoteKey(key: string): { node?: string; baseId: string; noteId: string } {
  const parts = key.split("\0");
  if (parts.length >= 3) {
    return { node: parts[0] || undefined, baseId: parts[1], noteId: parts.slice(2).join("\0") };
  }
  return { baseId: parts[0] ?? "", noteId: parts[1] ?? "" };
}

export async function knowledgeRequest<T>(
  source: string | undefined,
  path: string,
  body?: unknown,
  signal?: AbortSignal,
): Promise<T> {
  const response = await fetch(`${appApiBase(source)}${path}`, {
    method: body === undefined ? "GET" : "POST",
    signal,
    ...(body === undefined
      ? {}
      : { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
  });
  let data: unknown;
  try {
    data = await response.json();
  } catch {
    data = null;
  }
  const error =
    data && typeof data === "object" && typeof (data as { error?: unknown }).error === "string"
      ? (data as { error: string }).error
      : null;
  if (!response.ok || data === null) {
    throw new Error(error ?? "The knowledge request failed. Try again.");
  }
  return data as T;
}

function mapKnowledgeBase(base: KnowledgeBaseFieldsFragment): KnowledgeBaseDto {
  return {
    id: base.id,
    level: base.level as KnowledgeLevel,
    owner: base.owner,
    name: base.name,
    provider: base.provider,
    description: base.description,
    memory: base.memory,
    notes: base.notes,
    embedded: base.embedded,
    stale: base.stale,
    error: base.error,
    created_at: base.createdAt,
    updated_at: base.updatedAt,
  };
}

function mapKnowledgeNote(note: KnowledgeNoteFieldsFragment): KnowledgeNoteDto {
  return {
    id: note.id,
    base: note.base,
    title: note.title,
    body: note.body,
    tags: note.tags,
    source: note.source,
    embedded: note.embedded,
    chunks: note.chunks,
    model: note.model,
    created_at: note.createdAt,
    updated_at: note.updatedAt,
  };
}

export function mapKnowledgeState(data: KnowledgeQuery): KnowledgeState {
  return {
    bases: data.knowledge.bases.map(mapKnowledgeBase),
    providers: data.knowledge.providers.map((p) => ({
      name: p.name,
      description: p.description,
    })),
    model: data.knowledge.model,
  };
}

export function mapKnowledgeNotes(data: KnowledgeNotesQuery): KnowledgeNotesResponse {
  return {
    base: data.knowledgeNotes.base,
    notes: data.knowledgeNotes.notes.map(mapKnowledgeNote),
  };
}

export const loadKnowledge =
  (source?: string) =>
  async ({ signal }: { signal: AbortSignal }): Promise<KnowledgeState> => {
    try {
      const data = await graphqlRequest(source, KnowledgeDocument, undefined, signal);
      return mapKnowledgeState(data);
    } catch (cause) {
      if (isRemoteGraphqlUnavailable(source, cause)) {
        const raw = await knowledgeRequest<Partial<KnowledgeState>>(
          source,
          "/knowledge",
          undefined,
          signal,
        );
        return {
          bases: Array.isArray(raw.bases) ? raw.bases : [],
          providers: Array.isArray(raw.providers) ? raw.providers : [],
          model: raw.model ?? null,
        };
      }
      throw cause;
    }
  };

/** Normalize an incoming note DTO (the API omits empty `tags` via `skip_serializing_if`). */
export function normalizeNote(raw: Partial<KnowledgeNoteDto>, fallbackBase = ""): KnowledgeNoteDto {
  return {
    id: raw.id ?? "",
    base: raw.base ?? fallbackBase,
    title: raw.title ?? "",
    body: raw.body ?? "",
    tags: Array.isArray(raw.tags) ? raw.tags : [],
    source: raw.source ?? null,
    embedded: Boolean(raw.embedded),
    chunks: typeof raw.chunks === "number" ? raw.chunks : 0,
    model: raw.model ?? null,
    created_at: typeof raw.created_at === "number" ? raw.created_at : 0,
    updated_at: typeof raw.updated_at === "number" ? raw.updated_at : 0,
  };
}

export const loadKnowledgeNotes =
  (source: string | undefined, baseId: string, limit = 200) =>
  async ({ signal }: { signal: AbortSignal }): Promise<KnowledgeNotesResponse> => {
    try {
      const data = await graphqlRequest(
        source,
        KnowledgeNotesDocument,
        { base: baseId, limit },
        signal,
      );
      return mapKnowledgeNotes(data);
    } catch (cause) {
      if (isRemoteGraphqlUnavailable(source, cause)) {
        const raw = await knowledgeRequest<Partial<KnowledgeNotesResponse>>(
          source,
          "/knowledge/notes",
          { base: baseId, limit },
          signal,
        );
        const base = raw.base ?? baseId;
        return {
          base,
          notes: Array.isArray(raw.notes) ? raw.notes.map((n) => normalizeNote(n, base)) : [],
        };
      }
      throw cause;
    }
  };

export const searchKnowledge =
  (
    source: string | undefined,
    query: string,
    options: { text?: boolean; bases?: string[]; limit?: number } = {},
  ) =>
  async ({ signal }: { signal: AbortSignal }): Promise<KnowledgeSearchResponse> => {
    try {
      const { searchKnowledge: result } = await graphqlRequest(
        source,
        SearchKnowledgeDocument,
        {
          input: {
            query,
            text: Boolean(options.text),
            bases: options.bases ?? [],
            limit: options.limit ?? 40,
          },
        },
        signal,
      );
      return {
        query: result.query,
        semantic: result.semantic,
        bases: result.bases,
        hits: result.hits.map((h) => ({
          id: h.id,
          base: h.base,
          title: h.title,
          body: h.body,
          tags: h.tags,
          source: h.source,
          embedded: h.embedded,
          chunks: h.chunks,
          model: h.model,
          created_at: h.createdAt,
          updated_at: h.updatedAt,
          score: h.score,
          chunk: h.chunk,
        })),
      };
    } catch (cause) {
      if (isRemoteGraphqlUnavailable(source, cause)) {
        const raw = await knowledgeRequest<Partial<KnowledgeSearchResponse>>(
          source,
          "/knowledge/search",
          {
            query,
            text: Boolean(options.text),
            bases: options.bases ?? [],
            limit: options.limit ?? 40,
          },
          signal,
        );
        return {
          query: raw.query ?? query,
          semantic: Boolean(raw.semantic),
          bases: Array.isArray(raw.bases) ? raw.bases : [],
          hits: Array.isArray(raw.hits)
            ? raw.hits.map((h) => ({
                ...normalizeNote(h),
                score: typeof h.score === "number" ? h.score : 0,
                chunk: typeof h.chunk === "number" ? h.chunk : 0,
              }))
            : [],
        };
      }
      throw cause;
    }
  };

export const loadKnowledgeProjects = (source?: string) => loadSettingsProjects(source);

export const loadKnowledgeAgents =
  (source?: string) =>
  async ({ signal }: { signal: AbortSignal }): Promise<KnowledgeAgentOption[]> => {
    try {
      const { agents } = await graphqlRequest(source, ChatAgentsDocument, undefined, signal);
      return agents.filter((a) => a.name.trim().length > 0).map((a) => ({ name: a.name }));
    } catch (cause) {
      if (isRemoteGraphqlUnavailable(source, cause)) {
        const raw = await knowledgeRequest<{ agents?: { name?: string }[] }>(
          source,
          "/agents",
          undefined,
          signal,
        );
        return (raw.agents ?? [])
          .filter(
            (a): a is { name: string } => typeof a.name === "string" && a.name.trim().length > 0,
          )
          .map((a) => ({ name: a.name }));
      }
      throw cause;
    }
  };

export async function createKnowledgeBase(
  source: string | undefined,
  input: NewKnowledgeBaseInput,
): Promise<KnowledgeState> {
  try {
    const { createKnowledgeBase: next } = await graphqlRequest(
      source,
      CreateKnowledgeBaseDocument,
      { input },
    );
    return {
      bases: next.bases.map(mapKnowledgeBase),
      providers: next.providers.map((p) => ({ name: p.name, description: p.description })),
      model: next.model,
    };
  } catch (cause) {
    if (isRemoteGraphqlUnavailable(source, cause)) {
      return knowledgeRequest<KnowledgeState>(source, "/knowledge/base/create", input);
    }
    throw cause;
  }
}

export async function removeKnowledgeBase(
  source: string | undefined,
  base: string,
): Promise<KnowledgeState> {
  try {
    const { removeKnowledgeBase: next } = await graphqlRequest(
      source,
      RemoveKnowledgeBaseDocument,
      { base },
    );
    return {
      bases: next.bases.map(mapKnowledgeBase),
      providers: next.providers.map((p) => ({ name: p.name, description: p.description })),
      model: next.model,
    };
  } catch (cause) {
    if (isRemoteGraphqlUnavailable(source, cause)) {
      return knowledgeRequest<KnowledgeState>(source, "/knowledge/base/remove", { base });
    }
    throw cause;
  }
}

export async function addKnowledgeNote(
  source: string | undefined,
  input: NewKnowledgeNoteInput,
): Promise<KnowledgeSavedResponse> {
  try {
    const { addKnowledgeNote: saved } = await graphqlRequest(source, AddKnowledgeNoteDocument, {
      input,
    });
    return {
      note: mapKnowledgeNote(saved.note),
      embedded: saved.embedded,
      embed_error: saved.embedError,
    };
  } catch (cause) {
    if (isRemoteGraphqlUnavailable(source, cause)) {
      return knowledgeRequest<KnowledgeSavedResponse>(source, "/knowledge/note/add", input);
    }
    throw cause;
  }
}

export async function editKnowledgeNote(
  source: string | undefined,
  input: EditKnowledgeNoteInput,
): Promise<KnowledgeSavedResponse> {
  try {
    const { editKnowledgeNote: saved } = await graphqlRequest(source, EditKnowledgeNoteDocument, {
      input,
    });
    return {
      note: mapKnowledgeNote(saved.note),
      embedded: saved.embedded,
      embed_error: saved.embedError,
    };
  } catch (cause) {
    if (isRemoteGraphqlUnavailable(source, cause)) {
      return knowledgeRequest<KnowledgeSavedResponse>(source, "/knowledge/note/edit", input);
    }
    throw cause;
  }
}

export async function removeKnowledgeNote(
  source: string | undefined,
  base: string,
  id: string,
): Promise<KnowledgeNotesResponse> {
  try {
    const { removeKnowledgeNote: next } = await graphqlRequest(
      source,
      RemoveKnowledgeNoteDocument,
      { base, id },
    );
    return {
      base: next.base,
      notes: next.notes.map(mapKnowledgeNote),
    };
  } catch (cause) {
    if (isRemoteGraphqlUnavailable(source, cause)) {
      return knowledgeRequest<KnowledgeNotesResponse>(source, "/knowledge/note/remove", {
        base,
        id,
      });
    }
    throw cause;
  }
}

export async function reembedKnowledgeBase(
  source: string | undefined,
  base: string,
): Promise<KnowledgeReembedResponse> {
  try {
    const { reembedKnowledge: report } = await graphqlRequest(source, ReembedKnowledgeDocument, {
      base,
    });
    return {
      base: report.base,
      scanned: report.scanned,
      embedded: report.embedded,
      unchanged: report.unchanged,
      chunks: report.chunks,
      failed: report.failed,
    };
  } catch (cause) {
    if (isRemoteGraphqlUnavailable(source, cause)) {
      return knowledgeRequest<KnowledgeReembedResponse>(source, "/knowledge/reembed", { base });
    }
    throw cause;
  }
}

/** Human-readable name for a base within its group. */
export function baseDisplayName(
  base: Pick<KnowledgeBaseDto, "id" | "level" | "owner" | "name" | "memory">,
  projectNames?: ReadonlyMap<string, string>,
): string {
  if (base.level === "agent") {
    const owner = base.owner?.trim() || base.name;
    return base.memory || base.name === "memory" ? owner : `${owner} / ${base.name}`;
  }
  if (base.level === "project") {
    const ownerId = base.owner?.trim() || "";
    const ownerLabel = (ownerId && projectNames?.get(ownerId)) || ownerId;
    return ownerLabel ? `${ownerLabel} / ${base.name}` : base.name;
  }
  return base.name;
}

/** Single-letter badge initial for a base. */
export function baseInitial(displayName: string): string {
  const match = displayName.trim().match(/[A-Za-z0-9]/);
  return (match ? match[0] : displayName.trim()[0] || "?").toUpperCase();
}

/** Subtitle shown under the base heading in the notes column. */
export function baseSubtitle(
  base: Pick<
    KnowledgeBaseDto,
    "level" | "owner" | "name" | "memory" | "notes" | "stale" | "provider"
  >,
): string {
  const countLabel = `${base.notes} ${base.notes === 1 ? "note" : "notes"}`;
  const kindLabel =
    base.level === "agent"
      ? base.memory
        ? "agent memory"
        : "agent knowledge"
      : base.level === "project"
        ? `project · ${base.owner ?? base.name}`
        : "shared";
  const stalePart = base.stale > 0 ? ` · ${base.stale} stale` : "";
  return `${countLabel} · ${kindLabel}${stalePart}`;
}

export interface GroupedKnowledgeBases {
  agent: KnowledgeBaseDto[];
  project: KnowledgeBaseDto[];
  global: KnowledgeBaseDto[];
}

/** Group bases into Agents, Projects, and Shared (global), sorted cleanly within each group. */
export function groupKnowledgeBases(
  bases: readonly KnowledgeBaseDto[],
  projectNames?: ReadonlyMap<string, string>,
): GroupedKnowledgeBases {
  const agent: KnowledgeBaseDto[] = [];
  const project: KnowledgeBaseDto[] = [];
  const global: KnowledgeBaseDto[] = [];

  for (const base of bases) {
    if (base.level === "agent") agent.push(base);
    else if (base.level === "project") project.push(base);
    else global.push(base);
  }

  const byDisplay = (a: KnowledgeBaseDto, b: KnowledgeBaseDto) => {
    const labelA = baseDisplayName(a, projectNames).toLowerCase();
    const labelB = baseDisplayName(b, projectNames).toLowerCase();
    return (
      labelA.localeCompare(labelB) ||
      a.id.localeCompare(b.id) ||
      (a.node ?? "").localeCompare(b.node ?? "")
    );
  };

  agent.sort(byDisplay);
  project.sort(byDisplay);
  global.sort(byDisplay);

  return { agent, project, global };
}

/** Build a lookup map from project id to its display name. */
export function buildProjectNameMap(projects: readonly SettingsProject[]): Map<string, string> {
  const map = new Map<string, string>();
  for (const p of projects) {
    if (p.id) map.set(p.id, p.name || p.id);
  }
  return map;
}

/** Strip common markdown markers into a compact plain-text excerpt for list rows. */
export function noteExcerpt(body: string, maxChars = 180): string {
  const cleaned = body
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/!\[([^\]]*)\]\([^)]+\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/^>\s?/gm, "")
    .replace(/[*_~]+/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (cleaned.length <= maxChars) return cleaned;
  return `${cleaned.slice(0, maxChars - 1).trimEnd()}…`;
}

/** Filter already-loaded notes in a base by a local query across title, body, tags, and id. */
export function filterNotesLocally(
  notes: readonly KnowledgeNoteDto[],
  query: string,
): KnowledgeNoteDto[] {
  const q = query.trim().toLowerCase();
  if (!q) return [...notes];
  const terms = q.split(/\s+/).filter(Boolean);
  return notes.filter((note) => {
    const tags = Array.isArray(note.tags) ? note.tags : [];
    const haystack =
      `${note.title}\n${note.body}\n${tags.join(" ")}\n${note.id}\n${note.source ?? ""}`.toLowerCase();
    return terms.every((term) => haystack.includes(term));
  });
}

/** Parse a comma- or whitespace-separated tag list into normalized unique tags. */
export function parseTagInput(raw: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of raw.split(/[,\n]+/)) {
    const tag = part.trim().toLowerCase();
    if (tag && !seen.has(tag)) {
      seen.add(tag);
      out.push(tag);
    }
  }
  return out;
}

/** Format a base address from its scope inputs, matching `adi-knowledge::BaseId`. */
export function buildBaseAddress(level: KnowledgeLevel, owner: string, name: string): string {
  const cleanName = name.trim();
  const cleanOwner = owner.trim();
  if (level === "global") return `global/${cleanName}`;
  if (level === "project") return `project:${cleanOwner}/${cleanName}`;
  return `agent:${cleanOwner}/${cleanName}`;
}

/** Validate a single segment according to `adi_knowledge::scope::validate_segment`. */
export function isValidSegment(value: string): boolean {
  const trimmed = value.trim();
  return trimmed.length > 0 && !trimmed.startsWith(".") && /^[A-Za-z0-9._-]+$/.test(trimmed);
}

/** Whether a note source string is an http(s) URL that can be opened in a new tab. */
export function isHttpUrl(value?: string | null): boolean {
  if (!value) return false;
  try {
    const url = new URL(value.trim());
    return url.protocol === "http:" || url.protocol === "https:";
  } catch {
    return false;
  }
}

/** Normalize a unix timestamp (seconds or milliseconds) to milliseconds. */
function toMs(unixSecOrMs: number): number {
  if (!Number.isFinite(unixSecOrMs) || unixSecOrMs <= 0) return 0;
  return unixSecOrMs > 1e12 ? unixSecOrMs : unixSecOrMs * 1000;
}

/** Compact relative age: `now`, `5m`, `2h`, `3d`, `2mo`, `1y`. */
export function formatKnowledgeAge(unixSecOrMs: number, nowMs = Date.now()): string {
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

/** Human-friendly timestamp for tooltips. */
export function formatKnowledgeTimestamp(unixSecOrMs: number): string {
  const ms = toMs(unixSecOrMs);
  if (!ms) return "";
  return new Date(ms).toLocaleString(undefined, {
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

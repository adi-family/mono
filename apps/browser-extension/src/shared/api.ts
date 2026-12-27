import { dataUrlToBytes } from "./image";
import type {
  AgentChatOption,
  AgentChatsResponse,
  CreateTaskRequest,
  CreateTaskResult,
  DestinationOption,
  DestinationsResponse,
  ElementMeta,
  SendToChatRequest,
  SendToChatResult,
  TaskAssigneeOption,
  TaskContextResponse,
  TaskMachineOption,
  TaskProjectOption,
} from "./types";

export const DEFAULT_ADI_BASE_URLS = ["https://app.adi", "http://127.0.0.1:8000"] as const;

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export function normalizeBaseUrl(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, "");
  if (!trimmed) return "";
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  return `https://${trimmed}`;
}

/** Build an API URL targeting either this machine or a paired fleet node (`/api/node/<node>/api/...`). */
export function scopedApiUrl(baseUrl: string, apiPath: string, source?: string): string {
  const clean = baseUrl ? normalizeBaseUrl(baseUrl) : "";
  const normalizedPath = apiPath.startsWith("/") ? apiPath : `/${apiPath}`;
  if (source?.trim()) {
    return `${clean}/api/node/${encodeURIComponent(source.trim())}${normalizedPath}`;
  }
  return `${clean}${normalizedPath}`;
}

/** Parse a `UserConfig.featured_agents` entry (`"adi-agent"` or `"hetzner-nosh:ihor-base"`). */
export function parseFeaturedAgentId(raw: string): { source?: string; name: string } | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const colon = trimmed.indexOf(":");
  if (colon > 0) {
    const source = trimmed.slice(0, colon).trim();
    const name = trimmed.slice(colon + 1).trim();
    if (!name) return null;
    return source && source !== "local" ? { source, name } : { name };
  }
  return { name: trimmed };
}

export function agentDestinationKey(name: string, source?: string): string {
  return source?.trim() ? `agent:${source.trim()}:${name}` : `agent::${name}`;
}

export function customDestinationKey(roomId: string, source?: string): string {
  return source?.trim() ? `custom:${source.trim()}:${roomId}` : `custom::${roomId}`;
}

export interface HealthInfo {
  ok: boolean;
  baseUrl: string;
  version?: string;
}

/** Probe a single ADI base URL via `/api/health`. */
export async function probeAdiHealth(
  baseUrl: string,
  fetchImpl: FetchLike = fetch,
  timeoutMs = 2500,
): Promise<HealthInfo | null> {
  const clean = normalizeBaseUrl(baseUrl);
  if (!clean) return null;
  const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
  try {
    const res = await fetchImpl(`${clean}/api/health`, {
      method: "GET",
      signal: controller?.signal,
    });
    if (!res.ok) return null;
    const data = (await res.json()) as { ok?: boolean; version?: string };
    if (data.ok === false) return null;
    return { ok: true, baseUrl: clean, version: data.version };
  } catch {
    return null;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Resolve a reachable ADI control panel URL. Prefers a user-configured URL, then tries
 * `https://app.adi` followed by `http://127.0.0.1:8000`.
 */
export async function resolveAdiBaseUrl(
  preferred?: string | null,
  fetchImpl: FetchLike = fetch,
): Promise<string> {
  const candidates: string[] = [];
  if (preferred) {
    const normalized = normalizeBaseUrl(preferred);
    if (normalized) candidates.push(normalized);
  }
  for (const fallback of DEFAULT_ADI_BASE_URLS) {
    if (!candidates.includes(fallback)) candidates.push(fallback);
  }

  for (const candidate of candidates) {
    const health = await probeAdiHealth(candidate, fetchImpl);
    if (health) return health.baseUrl;
  }

  throw new Error(
    `Could not reach ADI (${candidates.join(", ")}). Make sure ADI is running on this machine.`,
  );
}

interface RawUserConfig {
  featured_agents?: string[];
}

interface RawAgent {
  name?: string;
  display_name?: string;
  displayName?: string;
  starred?: boolean;
  runnable?: boolean;
  running?: boolean;
  backend?: string;
  caps?: { answerable?: boolean };
}

interface RawAgentRun {
  run_id?: string;
  title?: string | null;
  agent_title?: string | null;
  message?: string | null;
  running?: boolean;
  starred?: boolean;
  hidden?: boolean;
  last_activity?: number;
  started_at?: number;
}

interface RawCustomChat {
  id?: string;
  title?: string;
  participants?: Array<{ label?: string; id?: string }>;
  running_agents?: string[];
  hidden?: boolean;
  updated_at?: number;
}

interface RawFleetNode {
  petname?: string;
  nickname?: string | null;
  grants?: string[];
  source?: boolean;
}

interface RawProject {
  id?: string;
  name?: string;
  parent?: string | null;
  archived_at?: number | null;
}

interface RawTaskRow {
  id?: string;
  title?: string;
  project?: string | null;
  details?: string | null;
  created_at?: number;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" ? (value as Record<string, unknown>) : {};
}

function oneLine(text: string | null | undefined, max = 72): string {
  const cleaned = (text ?? "")
    .replace(/\[\[adi:[^|\]]+\|([^\]]+)\]\]/g, "$1")
    .trim()
    .replace(/\s+/g, " ");
  if (cleaned.length <= max) return cleaned;
  return `${cleaned.slice(0, max - 1)}…`;
}

async function fetchJsonWithTimeout(
  url: string,
  init: RequestInit,
  fetchImpl: FetchLike,
  timeoutMs = 3000,
): Promise<Record<string, unknown> | null> {
  const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
  try {
    const res = await fetchImpl(url, { ...init, signal: controller?.signal });
    if (!res.ok) return null;
    return asRecord(await res.json());
  } catch {
    return null;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Load agents and custom chat rooms in the same priority order as the ADI chat sidebar:
 * 1. User's `featured_agents` (from `/api/user/me/config`) in their exact sidebar order, including
 *    paired remote fleet agents (`<node>:<agent>`).
 * 2. Starred local agents not already listed in `featured_agents`.
 * 3. Custom chat rooms (local + featured remote hubs), newest/running first.
 * 4. Remaining launchable agents alphabetically.
 */
export async function fetchAdiDestinations(
  baseUrl: string,
  fetchImpl: FetchLike = fetch,
): Promise<DestinationsResponse> {
  const clean = baseUrl ? normalizeBaseUrl(baseUrl) : "";

  const [configJson, localAgentsJson, localRoomsJson] = await Promise.all([
    fetchJsonWithTimeout(scopedApiUrl(clean, "/api/user/me/config"), { method: "GET" }, fetchImpl),
    fetchJsonWithTimeout(scopedApiUrl(clean, "/api/agents"), { method: "GET" }, fetchImpl),
    fetchJsonWithTimeout(scopedApiUrl(clean, "/api/custom-chats"), { method: "GET" }, fetchImpl),
  ]);

  const rawFeatured = Array.isArray((configJson as RawUserConfig | null)?.featured_agents)
    ? ((configJson as RawUserConfig).featured_agents as string[])
    : [];

  const featuredOrder = new Map<string, number>();
  const remoteSources = new Set<string>();
  const parsedFeatured: Array<{ source?: string; name: string; rank: number }> = [];

  for (const raw of rawFeatured) {
    const parsed = parseFeaturedAgentId(raw);
    if (!parsed) continue;
    const key = agentDestinationKey(parsed.name, parsed.source);
    if (featuredOrder.has(key)) continue;
    const rank = featuredOrder.size;
    featuredOrder.set(key, rank);
    parsedFeatured.push({ ...parsed, rank });
    if (parsed.source) remoteSources.add(parsed.source);
  }

  // Query remote hubs referenced in `featured_agents` in parallel with a tight timeout so an
  // offline peer never blocks opening the capture modal.
  const remoteMeta = new Map<string, { agents: Map<string, RawAgent>; rooms: RawCustomChat[] }>();
  await Promise.all(
    Array.from(remoteSources).map(async (source) => {
      const [agentsJson, roomsJson] = await Promise.all([
        fetchJsonWithTimeout(
          scopedApiUrl(clean, "/api/agents", source),
          { method: "GET" },
          fetchImpl,
          2500,
        ),
        fetchJsonWithTimeout(
          scopedApiUrl(clean, "/api/custom-chats", source),
          { method: "GET" },
          fetchImpl,
          2500,
        ),
      ]);
      const agentMap = new Map<string, RawAgent>();
      if (agentsJson && Array.isArray(agentsJson.agents)) {
        for (const a of agentsJson.agents as RawAgent[]) {
          if (a.name?.trim()) agentMap.set(a.name.trim(), a);
        }
      }
      const rooms =
        roomsJson && Array.isArray(roomsJson.rooms) ? (roomsJson.rooms as RawCustomChat[]) : [];
      remoteMeta.set(source, { agents: agentMap, rooms });
    }),
  );

  const byKey = new Map<string, DestinationOption>();

  const addAgent = (raw: RawAgent, source?: string) => {
    const name = raw.name?.trim();
    if (!name) return;
    if (raw.runnable === false || raw.caps?.answerable === false) return;
    const key = agentDestinationKey(name, source);
    const rank = featuredOrder.get(key);
    const label = (raw.display_name || raw.displayName || name).trim();
    const isStarred = rank !== undefined || Boolean(raw.starred);
    byKey.set(key, {
      key,
      kind: "agent",
      title: label,
      subtitle: source ? source : raw.backend || "Local",
      agent: name,
      ...(source ? { source } : {}),
      starred: isStarred,
      ...(rank !== undefined ? { featuredRank: rank } : {}),
      running: Boolean(raw.running),
    });
  };

  if (localAgentsJson && Array.isArray(localAgentsJson.agents)) {
    for (const agent of localAgentsJson.agents as RawAgent[]) {
      addAgent(agent, undefined);
    }
  }

  for (const [source, bundle] of remoteMeta.entries()) {
    for (const agent of bundle.agents.values()) {
      const key = agentDestinationKey(agent.name!.trim(), source);
      if (featuredOrder.has(key) || agent.starred) {
        addAgent(agent, source);
      }
    }
  }

  // Keep featured entries even if a remote hub didn't answer before the timeout.
  for (const entry of parsedFeatured) {
    const key = agentDestinationKey(entry.name, entry.source);
    if (!byKey.has(key)) {
      byKey.set(key, {
        key,
        kind: "agent",
        title: entry.name,
        subtitle: entry.source ?? "Local",
        agent: entry.name,
        ...(entry.source ? { source: entry.source } : {}),
        starred: true,
        featuredRank: entry.rank,
        running: false,
      });
    }
  }

  const rooms: DestinationOption[] = [];
  const addRooms = (list: RawCustomChat[], source?: string) => {
    for (const room of list) {
      const roomId = room.id?.trim();
      if (!roomId || room.hidden) continue;
      const key = customDestinationKey(roomId, source);
      const participants = (room.participants ?? [])
        .map((p) => (p.label || p.id || "").trim())
        .filter(Boolean)
        .slice(0, 3)
        .join(", ");
      rooms.push({
        key,
        kind: "custom",
        title: oneLine(room.title) || participants || "Custom chat",
        subtitle: source
          ? `${source} · ${participants || "Chat room"}`
          : participants || "Chat room",
        roomId,
        ...(source ? { source } : {}),
        starred: true,
        running: Boolean(room.running_agents && room.running_agents.length > 0),
        lastActivity: room.updated_at ?? 0,
      });
    }
  };

  if (localRoomsJson && Array.isArray(localRoomsJson.rooms)) {
    addRooms(localRoomsJson.rooms as RawCustomChat[], undefined);
  }
  for (const [source, bundle] of remoteMeta.entries()) {
    addRooms(bundle.rooms, source);
  }
  rooms.sort(
    (a, b) =>
      Number(b.running) - Number(a.running) || (b.lastActivity ?? 0) - (a.lastActivity ?? 0),
  );

  const agents = Array.from(byKey.values());
  const featured = agents
    .filter((a) => a.featuredRank !== undefined)
    .sort((a, b) => (a.featuredRank ?? 0) - (b.featuredRank ?? 0));
  const otherStarred = agents
    .filter((a) => a.featuredRank === undefined && a.starred)
    .sort((a, b) => Number(b.running) - Number(a.running) || a.title.localeCompare(b.title));
  const remaining = agents
    .filter((a) => !a.starred)
    .sort((a, b) => Number(b.running) - Number(a.running) || a.title.localeCompare(b.title));

  const destinations = [...featured, ...otherStarred, ...rooms, ...remaining];
  if (destinations.length === 0) {
    throw new Error("No ADI agents or chats found. Configure an agent in ADI first.");
  }

  return { baseUrl: clean, destinations };
}

/**
 * Fetch an agent's chats ordered by: live running -> starred -> latest active.
 */
export async function fetchAgentChats(
  baseUrl: string,
  agent: string,
  source?: string,
  fetchImpl: FetchLike = fetch,
): Promise<AgentChatsResponse> {
  const clean = baseUrl ? normalizeBaseUrl(baseUrl) : "";
  const res = await fetchImpl(scopedApiUrl(clean, "/api/agents/runs", source), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name: agent, limit: 30 }),
  });
  if (!res.ok) {
    throw new Error(`Could not load chats for ${agent}: ${await readErrorMessage(res)}`);
  }
  const json = asRecord(await res.json());
  const rawRuns = Array.isArray(json.runs) ? (json.runs as RawAgentRun[]) : [];

  const chats: AgentChatOption[] = rawRuns
    .filter((run) => Boolean(run.run_id?.trim()) && !run.hidden)
    .map((run) => {
      const runId = run.run_id!.trim();
      const title =
        oneLine(run.title) || oneLine(run.agent_title) || oneLine(run.message) || "Untitled chat";
      return {
        key: `thread:${runId}`,
        kind: "thread" as const,
        title,
        runId,
        running: Boolean(run.running),
        starred: Boolean(run.starred),
        lastActivity: run.last_activity ?? run.started_at ?? 0,
      };
    })
    .sort(
      (a, b) =>
        Number(b.running) - Number(a.running) ||
        Number(b.starred) - Number(a.starred) ||
        b.lastActivity - a.lastActivity,
    );

  return { chats };
}

function formatCaptureTargetLine(meta: ElementMeta): string | null {
  if (meta.kind === "area" || meta.selector === "region" || meta.selector === "area") {
    return `Area: ${meta.width}×${meta.height}`;
  }
  if (meta.selector) {
    return `Element: \`${meta.selector}\` (${meta.width}×${meta.height})`;
  }
  return null;
}

/** Compose the outgoing chat message, always including the page URL and captured target metadata. */
export function buildChatMessage(note: string, meta: ElementMeta): string {
  const parts: string[] = [];
  const trimmedNote = note.trim();
  if (trimmedNote) {
    parts.push(trimmedNote);
  }
  const contextLines: string[] = [];
  if (meta.url) contextLines.push(`Page: ${meta.url}`);
  const targetLine = formatCaptureTargetLine(meta);
  if (targetLine) {
    contextLines.push(targetLine);
  }
  if (contextLines.length > 0) {
    parts.push(contextLines.join("\n"));
  }
  if (parts.length === 0) {
    return "Captured screenshot from page.";
  }
  return parts.join("\n\n");
}

async function readErrorMessage(res: Response): Promise<string> {
  try {
    const text = await res.text();
    try {
      const parsed = JSON.parse(text) as { error?: string; message?: string };
      if (parsed.error) return parsed.error;
      if (parsed.message) return parsed.message;
    } catch {
      // Plain text body.
    }
    return text.trim() || `HTTP ${res.status}`;
  } catch {
    return `HTTP ${res.status}`;
  }
}

/** Upload raw PNG bytes to `POST /api/agents/attachment` (on the target hub) and return the id. */
export async function uploadAttachment(
  baseUrl: string,
  imageDataUrl: string,
  filename: string,
  source?: string,
  fetchImpl: FetchLike = fetch,
): Promise<string> {
  const clean = baseUrl ? normalizeBaseUrl(baseUrl) : "";
  const raw = dataUrlToBytes(imageDataUrl);
  const body = new Uint8Array(raw.byteLength);
  body.set(raw);
  const res = await fetchImpl(scopedApiUrl(clean, "/api/agents/attachment", source), {
    method: "POST",
    headers: {
      "Content-Type": "image/png",
      "X-Adi-Filename": filename,
    },
    body,
  });
  if (!res.ok) {
    throw new Error(`Upload failed: ${await readErrorMessage(res)}`);
  }
  const data = (await res.json()) as { id?: string };
  if (!data.id) {
    throw new Error("ADI did not return an attachment id");
  }
  return data.id;
}

function appendNodeQuery(path: string, source?: string): string {
  if (!source?.trim()) return path;
  const sep = path.includes("?") ? "&" : "?";
  return `${path}${sep}node=${encodeURIComponent(source.trim())}`;
}

/** Upload the captured PNG and deliver it straight to the chosen ADI chat target. */
export async function deliverToChat(
  baseUrl: string,
  request: SendToChatRequest,
  fetchImpl: FetchLike = fetch,
): Promise<SendToChatResult> {
  const clean = baseUrl ? normalizeBaseUrl(baseUrl) : "";
  const { target } = request;
  const source = target.source;
  const attachmentId = await uploadAttachment(
    clean,
    request.imageDataUrl,
    request.filename,
    source,
    fetchImpl,
  );
  const message = buildChatMessage(request.note, request.meta);

  if (target.kind === "thread" && target.agent && target.runId) {
    const res = await fetchImpl(scopedApiUrl(clean, "/api/agents/run/reply", source), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: target.agent,
        run_id: target.runId,
        message,
        attachments: [attachmentId],
      }),
    });
    if (!res.ok) {
      throw new Error(`Could not reply to chat: ${await readErrorMessage(res)}`);
    }
    const chatPath = appendNodeQuery(`/chats/${encodeURIComponent(target.runId)}`, source);
    return {
      chatPath,
      chatUrl: `${clean || window.location.origin}${chatPath}`,
      attachmentId,
      runId: target.runId,
    };
  }

  if (target.kind === "custom" && target.roomId) {
    const res = await fetchImpl(scopedApiUrl(clean, "/api/custom-chats/message", source), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        id: target.roomId,
        text: message,
        attachments: [attachmentId],
      }),
    });
    if (!res.ok) {
      throw new Error(`Could not send to chat room: ${await readErrorMessage(res)}`);
    }
    const chatPath = appendNodeQuery(`/chats/custom/${encodeURIComponent(target.roomId)}`, source);
    return {
      chatPath,
      chatUrl: `${clean || window.location.origin}${chatPath}`,
      attachmentId,
      roomId: target.roomId,
    };
  }

  if (target.kind === "agent" && target.agent) {
    const res = await fetchImpl(scopedApiUrl(clean, "/api/agents/run", source), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: target.agent,
        message,
        attachments: [attachmentId],
        launched_by: "human",
      }),
    });
    if (!res.ok) {
      throw new Error(`Could not start agent chat: ${await readErrorMessage(res)}`);
    }
    const data = (await res.json()) as { run_id?: string };
    const runId = data.run_id?.trim();
    const rawPath = runId
      ? `/chats/${encodeURIComponent(runId)}`
      : `/chats?agent=${encodeURIComponent(target.agent)}`;
    const chatPath = appendNodeQuery(rawPath, source);
    return {
      chatPath,
      chatUrl: `${clean || window.location.origin}${chatPath}`,
      attachmentId,
      runId,
    };
  }

  throw new Error("Invalid ADI chat target");
}

function buildProjectPathLabel(project: RawProject, byId: Map<string, RawProject>): string {
  const parts: string[] = [];
  const seen = new Set<string>();
  let current: RawProject | undefined = project;
  while (current) {
    const id = current.id?.trim() ?? "";
    if (id && seen.has(id)) break;
    if (id) seen.add(id);
    const label = (current.name || current.id || "").trim();
    if (label) parts.unshift(label);
    const parentId: string | undefined = current.parent?.trim();
    current = parentId ? byId.get(parentId) : undefined;
  }
  return parts.join(" / ");
}

/**
 * Load paired fleet machines, active projects, and launchable agents for creating a task on
 * `source` (or this local machine when `source` is omitted).
 */
export async function fetchTaskCreateContext(
  baseUrl: string,
  source?: string,
  fetchImpl: FetchLike = fetch,
): Promise<TaskContextResponse> {
  const clean = baseUrl ? normalizeBaseUrl(baseUrl) : "";
  const normalizedSource = source?.trim() || undefined;

  const [fleetJson, configJson, projectsJson, agentsJson] = await Promise.all([
    fetchJsonWithTimeout(scopedApiUrl(clean, "/api/fleet"), { method: "GET" }, fetchImpl, 2500),
    fetchJsonWithTimeout(
      scopedApiUrl(clean, "/api/user/me/config"),
      { method: "GET" },
      fetchImpl,
      2500,
    ),
    fetchJsonWithTimeout(
      scopedApiUrl(clean, "/api/projects", normalizedSource),
      { method: "GET" },
      fetchImpl,
      3000,
    ),
    fetchJsonWithTimeout(
      scopedApiUrl(clean, "/api/agents", normalizedSource),
      { method: "GET" },
      fetchImpl,
      3000,
    ),
  ]);

  if (!projectsJson && !agentsJson) {
    throw new Error(
      normalizedSource
        ? `Could not reach ${normalizedSource} to load projects and agents.`
        : "Could not reach ADI to load projects and agents.",
    );
  }

  const machines: TaskMachineOption[] = [];
  if (fleetJson && Array.isArray(fleetJson.nodes)) {
    const seen = new Set<string>();
    for (const node of fleetJson.nodes as RawFleetNode[]) {
      const petname = node.petname?.trim();
      if (!petname || seen.has(petname)) continue;
      if (node.source === false) continue;
      if (Array.isArray(node.grants) && !node.grants.includes("http:app")) continue;
      seen.add(petname);
      machines.push({
        source: petname,
        label: (node.nickname?.trim() || petname).trim(),
      });
    }
    machines.sort((a, b) => a.label.localeCompare(b.label));
  }

  const rawProjects =
    projectsJson && Array.isArray(projectsJson.projects)
      ? (projectsJson.projects as RawProject[])
      : [];
  const projectById = new Map<string, RawProject>();
  for (const project of rawProjects) {
    if (project.id?.trim()) projectById.set(project.id.trim(), project);
  }
  const projects: TaskProjectOption[] = rawProjects
    .filter((p) => Boolean(p.id?.trim()) && p.archived_at == null)
    .map((p) => {
      const id = p.id!.trim();
      const label = (p.name?.trim() || id).trim();
      const pathLabel = buildProjectPathLabel(p, projectById) || label;
      return { id, label, pathLabel };
    })
    .sort((a, b) => a.pathLabel.localeCompare(b.pathLabel));

  const rawFeatured = Array.isArray((configJson as RawUserConfig | null)?.featured_agents)
    ? ((configJson as RawUserConfig).featured_agents as string[])
    : [];
  const featuredRank = new Map<string, number>();
  for (const raw of rawFeatured) {
    const parsed = parseFeaturedAgentId(raw);
    if (!parsed) continue;
    if ((parsed.source ?? undefined) !== normalizedSource) continue;
    if (!featuredRank.has(parsed.name)) {
      featuredRank.set(parsed.name, featuredRank.size);
    }
  }

  const rawAgents =
    agentsJson && Array.isArray(agentsJson.agents) ? (agentsJson.agents as RawAgent[]) : [];
  const assignees: TaskAssigneeOption[] = rawAgents
    .filter((a) => Boolean(a.name?.trim()) && a.runnable !== false && a.caps?.answerable !== false)
    .map((a) => {
      const name = a.name!.trim();
      const label = (a.display_name || a.displayName || name).trim();
      const starred = featuredRank.has(name) || Boolean(a.starred);
      return { name, label, starred };
    })
    .sort((a, b) => {
      const rankA = featuredRank.get(a.name);
      const rankB = featuredRank.get(b.name);
      if (rankA !== undefined && rankB !== undefined) return rankA - rankB;
      if (rankA !== undefined) return -1;
      if (rankB !== undefined) return 1;
      return Number(b.starred) - Number(a.starred) || a.label.localeCompare(b.label);
    });

  return { baseUrl: clean, machines, projects, assignees };
}

/**
 * Compose task details markdown with the uploaded screenshot and captured page/element metadata.
 * Uses `/api/agents/attachment/<id>` so `ChatMarkdown` renders the screenshot on both local and
 * remote machines and the server claims the upload for the task's lifetime.
 */
export function buildTaskDetails(note: string, attachmentId: string, meta: ElementMeta): string {
  const parts: string[] = [];
  const trimmedNote = note.trim();
  if (trimmedNote) {
    parts.push(trimmedNote);
  }
  parts.push(`![Captured screenshot](/api/agents/attachment/${encodeURIComponent(attachmentId)})`);
  const contextLines: string[] = [];
  if (meta.url) contextLines.push(`Page: ${meta.url}`);
  const targetLine = formatCaptureTargetLine(meta);
  if (targetLine) {
    contextLines.push(targetLine);
  }
  if (contextLines.length > 0) {
    parts.push(contextLines.join("\n"));
  }
  return parts.join("\n\n");
}

/** Upload the captured PNG and create an ADI task referencing the screenshot and element. */
export async function createTaskFromCapture(
  baseUrl: string,
  request: CreateTaskRequest,
  fetchImpl: FetchLike = fetch,
): Promise<CreateTaskResult> {
  const clean = baseUrl ? normalizeBaseUrl(baseUrl) : "";
  const title = request.title.trim();
  if (!title) {
    throw new Error("Task title is required");
  }
  const source = request.source?.trim() || undefined;
  const project = request.project?.trim() || undefined;
  const assignee = request.assignee?.trim() || undefined;
  const tag = request.tag?.trim() || undefined;

  const attachmentId = await uploadAttachment(
    clean,
    request.imageDataUrl,
    request.filename,
    source,
    fetchImpl,
  );
  const details = buildTaskDetails(request.details, attachmentId, request.meta);

  const payload: Record<string, string> = { title, details };
  if (project) payload.project = project;
  if (assignee) payload.assignee = assignee;
  if (tag) payload.tag = tag;

  const res = await fetchImpl(scopedApiUrl(clean, "/api/tasks/create", source), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  if (!res.ok) {
    throw new Error(`Could not create task: ${await readErrorMessage(res)}`);
  }

  const data = asRecord(await res.json());
  const rows = Array.isArray(data.tasks) ? (data.tasks as RawTaskRow[]) : [];
  const attachmentNeedle = `/api/agents/attachment/${encodeURIComponent(attachmentId)}`;

  let created: RawTaskRow | undefined;
  for (let i = rows.length - 1; i >= 0; i -= 1) {
    if (rows[i].details?.includes(attachmentNeedle)) {
      created = rows[i];
      break;
    }
  }
  if (!created) {
    for (let i = rows.length - 1; i >= 0; i -= 1) {
      const row = rows[i];
      if (row.title === title && (!project || row.project === project)) {
        created = row;
        break;
      }
    }
  }

  const taskId = created?.id?.trim() || undefined;
  const rawPath = taskId ? `/tasks/${encodeURIComponent(taskId)}` : "/tasks";
  const taskPath = appendNodeQuery(rawPath, source);
  const origin = clean || (typeof window !== "undefined" ? window.location.origin : "");
  return {
    taskId,
    taskPath,
    taskUrl: `${origin}${taskPath}`,
    attachmentId,
    title,
    ...(source ? { source } : {}),
  };
}

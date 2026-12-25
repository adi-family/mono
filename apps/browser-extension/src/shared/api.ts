import { dataUrlToBytes } from "./image";
import type {
  ChatTarget,
  ElementMeta,
  SendToChatRequest,
  SendToChatResult,
  TargetsResponse,
} from "./types";

export const DEFAULT_ADI_BASE_URLS = ["https://app.adi", "http://127.0.0.1:8000"] as const;

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export function normalizeBaseUrl(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, "");
  if (!trimmed) return "";
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  return `https://${trimmed}`;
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
 * `https://app.adi` followed by `http://127.0.0.1:8000` (helpful in browsers that have not yet
 * trusted the local front-door CA).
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

interface RawRunsAllAgent {
  name?: string;
  display_name?: string;
  runs?: Array<{
    run_id?: string;
    title?: string;
    agent_title?: string;
    message?: string;
    running?: boolean;
    last_activity?: number;
    started_at?: number;
    hidden?: boolean;
  }>;
}

interface RawCustomChat {
  id?: string;
  title?: string;
  participants?: Array<{ label?: string; id?: string }>;
  running_agents?: string[];
  hidden?: boolean;
  updated_at?: number;
  last_message?: { text?: string };
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" ? (value as Record<string, unknown>) : {};
}

function oneLine(text: string | undefined, max = 72): string {
  const cleaned = (text ?? "").trim().replace(/\s+/g, " ");
  if (cleaned.length <= max) return cleaned;
  return `${cleaned.slice(0, max - 1)}…`;
}

/**
 * Fetch recent agent threads, custom chat rooms, and launchable agents from ADI.
 * Partial endpoint failures (e.g. an older node lacking `/api/custom-chats`) degrade gracefully.
 */
export async function fetchAdiTargets(
  baseUrl: string,
  fetchImpl: FetchLike = fetch,
): Promise<TargetsResponse> {
  const clean = baseUrl ? normalizeBaseUrl(baseUrl) : "";
  const api = (path: string) => `${clean}${path}`;

  const [agentsRes, runsRes, customRes] = await Promise.allSettled([
    fetchImpl(api("/api/agents"), { method: "GET" }),
    fetchImpl(api("/api/agents/runs/all?hidden=false&limit=30"), { method: "GET" }),
    fetchImpl(api("/api/custom-chats"), { method: "GET" }),
  ]);

  const targets: ChatTarget[] = [];
  const agentDisplay = new Map<string, string>();
  const agentTargets: ChatTarget[] = [];

  if (agentsRes.status === "fulfilled" && agentsRes.value.ok) {
    const json = asRecord(await agentsRes.value.json());
    const agents = Array.isArray(json.agents) ? (json.agents as RawAgent[]) : [];
    for (const agent of agents) {
      const name = agent.name?.trim();
      if (!name) continue;
      const label = (agent.display_name || agent.displayName || name).trim();
      agentDisplay.set(name, label);
      if (agent.runnable === false || agent.caps?.answerable === false) continue;
      agentTargets.push({
        key: `agent:${name}`,
        kind: "agent",
        title: label,
        subtitle: agent.backend ? `New chat · ${agent.backend}` : "New chat",
        agent: name,
        running: Boolean(agent.running),
        lastActivity: agent.starred ? 2 : name === "adi-agent" ? 1 : 0,
      });
    }
  }

  const recentChats: ChatTarget[] = [];

  if (runsRes.status === "fulfilled" && runsRes.value.ok) {
    const json = asRecord(await runsRes.value.json());
    const groups = Array.isArray(json.agents) ? (json.agents as RawRunsAllAgent[]) : [];
    for (const group of groups) {
      const agentName = group.name?.trim();
      if (!agentName || !Array.isArray(group.runs)) continue;
      const agentLabel = (group.display_name || agentDisplay.get(agentName) || agentName).trim();
      for (const run of group.runs) {
        const runId = run.run_id?.trim();
        if (!runId || run.hidden) continue;
        const title =
          oneLine(run.title) || oneLine(run.agent_title) || oneLine(run.message) || agentLabel;
        recentChats.push({
          key: `thread:${agentName}:${runId}`,
          kind: "thread",
          title,
          subtitle: agentLabel,
          agent: agentName,
          runId,
          running: Boolean(run.running),
          lastActivity: run.last_activity ?? run.started_at ?? 0,
        });
      }
    }
  }

  if (customRes.status === "fulfilled" && customRes.value.ok) {
    const json = asRecord(await customRes.value.json());
    const rooms = Array.isArray(json.rooms) ? (json.rooms as RawCustomChat[]) : [];
    for (const room of rooms) {
      const roomId = room.id?.trim();
      if (!roomId || room.hidden) continue;
      const participantNames = (room.participants ?? [])
        .map((p) => (p.label || p.id || "").trim())
        .filter(Boolean)
        .slice(0, 3)
        .join(", ");
      recentChats.push({
        key: `custom:${roomId}`,
        kind: "custom",
        title: oneLine(room.title) || participantNames || "Custom chat",
        subtitle: participantNames ? `Chat · ${participantNames}` : "Custom chat",
        roomId,
        running: Boolean(room.running_agents && room.running_agents.length > 0),
        lastActivity: room.updated_at ?? 0,
      });
    }
  }

  recentChats.sort((a, b) => (b.lastActivity ?? 0) - (a.lastActivity ?? 0));
  agentTargets.sort(
    (a, b) => (b.lastActivity ?? 0) - (a.lastActivity ?? 0) || a.title.localeCompare(b.title),
  );

  targets.push(...recentChats, ...agentTargets);

  if (targets.length === 0) {
    throw new Error("No ADI chats or agents found. Configure an agent in ADI first.");
  }

  return { baseUrl: clean, targets };
}

/** Compose the outgoing chat message with optional page URL + CSS selector context. */
export function buildChatMessage(note: string, includeContext: boolean, meta: ElementMeta): string {
  const parts: string[] = [];
  const trimmedNote = note.trim();
  if (trimmedNote) {
    parts.push(trimmedNote);
  }
  if (includeContext) {
    const contextLines: string[] = [];
    if (meta.url) contextLines.push(`Page: ${meta.url}`);
    if (meta.selector)
      contextLines.push(`Element: \`${meta.selector}\` (${meta.width}×${meta.height})`);
    if (contextLines.length > 0) {
      parts.push(contextLines.join("\n"));
    }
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

/** Upload raw PNG bytes to `POST /api/agents/attachment` and return the stored attachment id. */
export async function uploadAttachment(
  baseUrl: string,
  imageDataUrl: string,
  filename: string,
  fetchImpl: FetchLike = fetch,
): Promise<string> {
  const clean = baseUrl ? normalizeBaseUrl(baseUrl) : "";
  const raw = dataUrlToBytes(imageDataUrl);
  const body = new Uint8Array(raw.byteLength);
  body.set(raw);
  const res = await fetchImpl(`${clean}/api/agents/attachment`, {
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

/** Upload the captured PNG and deliver it straight to the chosen ADI chat target. */
export async function deliverToChat(
  baseUrl: string,
  request: SendToChatRequest,
  fetchImpl: FetchLike = fetch,
): Promise<SendToChatResult> {
  const clean = baseUrl ? normalizeBaseUrl(baseUrl) : "";
  const attachmentId = await uploadAttachment(
    clean,
    request.imageDataUrl,
    request.filename,
    fetchImpl,
  );
  const message = buildChatMessage(request.note, request.includeContext, request.meta);
  const { target } = request;

  if (target.kind === "thread" && target.agent && target.runId) {
    const res = await fetchImpl(`${clean}/api/agents/run/reply`, {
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
    const chatPath = `/chats/${encodeURIComponent(target.runId)}`;
    return {
      chatPath,
      chatUrl: `${clean || window.location.origin}${chatPath}`,
      attachmentId,
      runId: target.runId,
    };
  }

  if (target.kind === "custom" && target.roomId) {
    const res = await fetchImpl(`${clean}/api/custom-chats/message`, {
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
    const chatPath = `/chats/custom/${encodeURIComponent(target.roomId)}`;
    return {
      chatPath,
      chatUrl: `${clean || window.location.origin}${chatPath}`,
      attachmentId,
      roomId: target.roomId,
    };
  }

  if (target.kind === "agent" && target.agent) {
    const res = await fetchImpl(`${clean}/api/agents/run`, {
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
    const chatPath = runId
      ? `/chats/${encodeURIComponent(runId)}`
      : `/chats?agent=${encodeURIComponent(target.agent)}`;
    return {
      chatPath,
      chatUrl: `${clean || window.location.origin}${chatPath}`,
      attachmentId,
      runId,
    };
  }

  throw new Error("Invalid ADI chat target");
}

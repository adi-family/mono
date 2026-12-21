import { appApiBase } from "./app-api";

export type McpCapability =
  | "status"
  | "knowledge_read"
  | "knowledge_write"
  | "tasks_read"
  | "tasks_write"
  | "agents_read"
  | "agents_chat"
  | "agents_stop";

export type ScopeList = { mode: "none" } | { mode: "allow"; ids: string[] } | { mode: "all" };

export interface McpGrantManifest {
  label: string;
  client: string;
  capabilities: McpCapability[];
  allowed_agents: ScopeList;
  allowed_knowledge_bases: ScopeList;
  allowed_projects: ScopeList;
  paused: boolean;
  linked: boolean;
  created_at?: number;
  updated_at?: number;
}

export interface McpGrant {
  id: string;
  manifest: McpGrantManifest;
}

export interface McpBridgeStatus {
  ok: boolean;
  node_id: string;
  router_url: string;
  mcp_url: string;
  local_url: string;
  connected: boolean;
  has_token: boolean;
  grants_count: number;
}

export interface PairedMcpGrant {
  pairing_code: string;
  grant_id: string;
  expires_in: number;
  mcp_url: string;
  grant: McpGrant;
}

export interface InvitedMcpNode {
  join_code: string;
  grant_id: string;
  expires_in: number;
}

export interface JoinedMcpNode {
  grant_id: string;
  node_id: string;
  node_name: string;
  mcp_url: string;
  grant: McpGrant;
}

export interface GrantNodeInfo {
  node_id: string;
  node_name: string;
  is_default: boolean;
  online: boolean;
}

export interface AuthorizeSessionInfo {
  session_id: string;
  client_name: string;
  redirect_host: string;
  redirect_uri?: string;
  state?: string;
  scope: string;
  expires_in: number;
  approved: boolean;
}

export interface ApprovedMcpSession {
  grant_id: string;
  complete_url: string;
  mcp_url: string;
  grant: McpGrant;
}

export const READ_ONLY_CAPABILITIES: McpCapability[] = [
  "status",
  "knowledge_read",
  "tasks_read",
  "agents_read",
];

export const ALL_CAPABILITIES: McpCapability[] = [
  "status",
  "knowledge_read",
  "knowledge_write",
  "tasks_read",
  "tasks_write",
  "agents_read",
  "agents_chat",
  "agents_stop",
];

export function mcpBridgeStatusKey(source?: string) {
  return ["mcp-bridge", "status", source ?? "local"] as const;
}

export function mcpBridgeGrantsKey(source?: string) {
  return ["mcp-bridge", "grants", source ?? "local"] as const;
}

async function requestJson<T>(
  source: string | undefined,
  path: string,
  init?: RequestInit,
): Promise<T> {
  const url = `${appApiBase(source)}${path}`;
  const res = await fetch(url, {
    ...init,
    headers: {
      ...(init?.body ? { "content-type": "application/json" } : {}),
      ...(init?.headers ?? {}),
    },
  });
  const text = await res.text();
  if (!res.ok) {
    let message = text || `${res.status} ${res.statusText}`;
    try {
      const parsed = JSON.parse(text) as { error?: string; message?: string };
      message = parsed.message || parsed.error || message;
    } catch {
      // keep raw text
    }
    throw new Error(message);
  }
  return JSON.parse(text) as T;
}

export function loadMcpBridgeStatus(source?: string): Promise<McpBridgeStatus> {
  return requestJson<McpBridgeStatus>(source, "/mcp-bridge/status");
}

export async function loadMcpBridgeGrants(source?: string): Promise<McpGrant[]> {
  const data = await requestJson<{ grants: McpGrant[] }>(source, "/mcp-bridge/grants");
  return data.grants ?? [];
}

export function pairMcpGrant(
  source: string | undefined,
  manifest: McpGrantManifest,
  nodeName?: string,
): Promise<PairedMcpGrant> {
  return requestJson<PairedMcpGrant>(source, "/mcp-bridge/pair", {
    method: "POST",
    body: JSON.stringify({ manifest, node_name: nodeName }),
  });
}

export function inviteMcpNode(
  source: string | undefined,
  grantId: string,
): Promise<InvitedMcpNode> {
  return requestJson<InvitedMcpNode>(source, "/mcp-bridge/invite", {
    method: "POST",
    body: JSON.stringify({ grant_id: grantId }),
  });
}

export function joinMcpGrant(
  source: string | undefined,
  joinCode: string,
  manifest: McpGrantManifest,
  nodeName?: string,
  isDefault = false,
): Promise<JoinedMcpNode> {
  return requestJson<JoinedMcpNode>(source, "/mcp-bridge/join", {
    method: "POST",
    body: JSON.stringify({
      join_code: joinCode,
      node_name: nodeName,
      is_default: isDefault,
      manifest,
    }),
  });
}

export async function loadGrantNodes(
  source: string | undefined,
  grantId: string,
): Promise<GrantNodeInfo[]> {
  const data = await requestJson<{ nodes: GrantNodeInfo[] }>(
    source,
    `/mcp-bridge/nodes?grant_id=${encodeURIComponent(grantId)}`,
  );
  return data.nodes ?? [];
}

export function saveMcpGrant(
  source: string | undefined,
  id: string | undefined,
  manifest: McpGrantManifest,
): Promise<McpGrant> {
  return requestJson<McpGrant>(source, "/mcp-bridge/grants/save", {
    method: "POST",
    body: JSON.stringify({ id, manifest }),
  });
}

export function detachGrantNode(
  source: string | undefined,
  grantId: string,
  nodeId: string,
): Promise<{ detached: boolean; grant_id: string; node_id: string }> {
  return requestJson<{ detached: boolean; grant_id: string; node_id: string }>(
    source,
    "/mcp-bridge/nodes/detach",
    {
      method: "POST",
      body: JSON.stringify({ grant_id: grantId, node_id: nodeId }),
    },
  );
}

export function pauseMcpGrant(
  source: string | undefined,
  id: string,
  paused: boolean,
): Promise<McpGrant> {
  return requestJson<McpGrant>(source, "/mcp-bridge/grants/pause", {
    method: "POST",
    body: JSON.stringify({ id, paused }),
  });
}

export function revokeMcpGrant(
  source: string | undefined,
  id: string,
): Promise<{ deleted: boolean }> {
  return requestJson<{ deleted: boolean }>(source, "/mcp-bridge/grants/revoke", {
    method: "POST",
    body: JSON.stringify({ id }),
  });
}

export function loadAuthorizeSession(sessionId: string): Promise<AuthorizeSessionInfo> {
  return requestJson<AuthorizeSessionInfo>(
    undefined,
    `/mcp-bridge/session?id=${encodeURIComponent(sessionId)}`,
  );
}

export function approveAuthorizeSession(
  sessionId: string,
  manifest: McpGrantManifest,
  nodeName?: string,
): Promise<ApprovedMcpSession> {
  return requestJson<ApprovedMcpSession>(undefined, "/mcp-bridge/approve-session", {
    method: "POST",
    body: JSON.stringify({
      session_id: sessionId,
      manifest,
      node_name: nodeName,
    }),
  });
}

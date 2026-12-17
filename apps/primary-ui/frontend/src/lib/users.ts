import { settingsRequest } from "./settings-api";

export { settingsRequest } from "./settings-api";

/*
 * Paired users & mesh nodes (`/api/fleet*`): the people and devices paired with this machine,
 * their roles (`admin` or `member`), access grants, standing agent instructions, and open
 * single-use invites.
 */

export const MESH_CLIENT_URL = "https://mono-mesh-client.withadi.dev";
export const GRANT_PLACEHOLDER = "http:* — or http:app, http:nosh";

export type FleetRole = "admin" | "member";

export type FleetNode = {
  petname: string;
  key: string;
  nickname: string;
  paired_at: number;
  grants: string[];
  has_password: boolean;
  pending_nickname?: string | null;
  last_seen?: number | null;
  active?: boolean;
  last_reached?: number | null;
  agent_instructions?: string | null;
  source?: boolean;
  role: string;
  labels?: Record<string, string>;
};

export type FleetState = {
  nodes: FleetNode[];
};

export type FleetInviteRequest = {
  petname?: string;
  username?: string;
  role?: FleetRole;
  grants?: string[];
  labels?: Record<string, string>;
};

export type FleetInvite = {
  token: string;
  expires: number;
  ttl_secs: number;
  svg: string;
};

export type FleetPendingInvite = {
  nonce: string;
  expires: number;
  petname?: string | null;
  username?: string | null;
  role?: string | null;
  grants?: string[];
  labels?: Record<string, string>;
};

export type FleetInvites = {
  invites: FleetPendingInvite[];
};

export type InviteDraft = {
  petname: string;
  username: string;
  role: FleetRole;
  grants: string;
};

export const emptyInviteDraft: InviteDraft = {
  petname: "",
  username: "",
  role: "member",
  grants: "http:app",
};

export const usersKey = (source?: string) => ["settings-users", source ?? ""] as const;
export const userInvitesKey = (source?: string) => ["settings-user-invites", source ?? ""] as const;

export const loadUsers =
  (source?: string) =>
  ({ signal }: { signal: AbortSignal }) =>
    settingsRequest<FleetState>(source, "/fleet", undefined, signal);

export const loadUserInvites =
  (source?: string) =>
  ({ signal }: { signal: AbortSignal }) =>
    settingsRequest<FleetInvites>(source, "/fleet/invites", undefined, signal);

/** One lowercase DNS label — matches `adi_mesh::fleet` petname validation. */
const PETNAME_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

export function petnameError(value: string): string | null {
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (!PETNAME_PATTERN.test(trimmed)) {
    return "Use lowercase letters, digits, and hyphens (e.g. alice-laptop).";
  }
  return null;
}

/** Matches `FleetNode::key_short` in `adi-webapp-api`: head 8 + ellipsis + tail 4 when > 16 chars. */
export function shortKey(key: string): string {
  const chars = Array.from(key);
  if (chars.length <= 16) return key;
  return `${chars.slice(0, 8).join("")}…${chars.slice(-4).join("")}`;
}

export function normalizeRole(role?: string | null): FleetRole {
  return role?.trim().toLowerCase() === "member" ? "member" : "admin";
}

export function parseGrantsInput(raw: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of raw.split(/[\s,]+/)) {
    const grant = part.trim();
    if (!grant || seen.has(grant)) continue;
    seen.add(grant);
    out.push(grant);
  }
  return out;
}

export function buildInviteRequest(draft: InviteDraft): FleetInviteRequest {
  const req: FleetInviteRequest = { role: draft.role };
  const petname = draft.petname.trim();
  if (petname) req.petname = petname;
  const username = draft.username.trim();
  if (username) req.username = username;
  const grants = parseGrantsInput(draft.grants);
  if (grants.length > 0) req.grants = grants;
  return req;
}

export type RoleFilter = "all" | FleetRole;

export function filterUsers(
  nodes: readonly FleetNode[],
  query: string,
  roleFilter: RoleFilter = "all",
): FleetNode[] {
  const needle = query.trim().toLowerCase();
  return nodes.filter((node) => {
    if (roleFilter !== "all" && normalizeRole(node.role) !== roleFilter) return false;
    if (!needle) return true;
    const labelsText = Object.entries(node.labels ?? {})
      .map(([k, v]) => `${k}=${v}`)
      .join(" ");
    const haystack = [
      node.petname,
      node.nickname,
      node.pending_nickname ?? "",
      node.key,
      node.role,
      ...node.grants,
      labelsText,
    ]
      .join("\n")
      .toLowerCase();
    return haystack.includes(needle);
  });
}

export function formatRemaining(
  expiresUnix: number,
  nowUnix = Math.floor(Date.now() / 1000),
): string {
  const remaining = expiresUnix - nowUnix;
  if (remaining <= 0) return "Expired";
  const mins = Math.floor(remaining / 60);
  const secs = remaining % 60;
  if (mins >= 60) {
    const hours = Math.floor(mins / 60);
    const remMins = mins % 60;
    return remMins > 0 ? `${hours}h ${remMins}m` : `${hours}h`;
  }
  if (mins > 0) return `${mins}m ${String(secs).padStart(2, "0")}s`;
  return `${secs}s`;
}

export function formatRelativeTime(
  unixSeconds: number | null | undefined,
  nowUnix = Math.floor(Date.now() / 1000),
): string {
  if (!unixSeconds) return "Never";
  const delta = Math.max(0, nowUnix - unixSeconds);
  if (delta < 60) return "Just now";
  if (delta < 3600) return `${Math.floor(delta / 60)}m ago`;
  if (delta < 86400) return `${Math.floor(delta / 3600)}h ago`;
  return `${Math.floor(delta / 86400)}d ago`;
}

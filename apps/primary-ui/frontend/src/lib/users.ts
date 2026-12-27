import { normalizePolicy, type AclPolicy } from "./acl";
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

export type SiblingRequest = {
  from: string;
  to: string;
  created_at: number;
};

export type SiblingCandidate = {
  id: string;
  label: string;
  is_local: boolean;
  active: boolean;
};

export type SiblingsMe = {
  self_id: string;
  local_nickname: string;
  siblings: string[];
  outgoing: SiblingRequest[];
  incoming: SiblingRequest[];
  candidates: SiblingCandidate[];
  groups: string[][];
};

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
  acl?: AclPolicy;
  siblings?: string[];
};

export type FleetState = {
  nodes: FleetNode[];
  siblings?: string[][];
  sibling_requests?: SiblingRequest[];
};

export type FleetInviteRequest = {
  petname?: string;
  username?: string;
  role?: FleetRole;
  grants?: string[];
  labels?: Record<string, string>;
  acl?: AclPolicy;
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
  acl?: AclPolicy;
};

export type FleetInvites = {
  invites: FleetPendingInvite[];
};

export type FleetJoinRef = {
  token: string;
  grant_back: boolean;
};

export type FleetJoined = {
  petname: string;
  viewer: string;
  viewer_key: string;
  username: string;
  password: string;
  grants: string[];
  fleet: FleetState;
};

export type Reach = "reachable" | "refused" | "unreachable" | "mesh_off";

export type NodeReach = {
  node: string;
  reach: Reach;
};

export type FleetReach = {
  nodes: NodeReach[];
};

export type NodeDashboard = {
  id: string;
  name: string;
  description?: string | null;
  service?: string | null;
  running: boolean;
  allowed: boolean;
  url?: string | null;
  icon?: string | null;
  icon_url?: string | null;
  host?: string | null;
  project?: string | null;
};

export type NodeDashboards = {
  node: string;
  locked: boolean;
  error?: string | null;
  me?: string | null;
  dashboards: NodeDashboard[];
};

export type FleetDashboards = {
  nodes: NodeDashboards[];
};

export type UnlockNode = {
  node: string;
  username?: string | null;
  password: string;
};

export type NodeServiceRef = {
  node: string;
  service: string;
};

export type InviteDraft = {
  petname: string;
  username: string;
  role: FleetRole;
  grants: string;
  acl: AclPolicy;
};

export const emptyInviteDraft: InviteDraft = {
  petname: "",
  username: "",
  role: "member",
  grants: "http:app",
  acl: {},
};

export const usersKey = (source?: string) => ["settings-users", source ?? ""] as const;
export const userInvitesKey = (source?: string) => ["settings-user-invites", source ?? ""] as const;
export const fleetReachKey = (source?: string) => ["settings-fleet-reach", source ?? ""] as const;
export const fleetDashboardsKey = (source?: string) =>
  ["settings-fleet-dashboards", source ?? ""] as const;

export const loadUsers =
  (source?: string) =>
  ({ signal }: { signal: AbortSignal }) =>
    settingsRequest<FleetState>(source, "/fleet", undefined, signal);

export const siblingsKey = (source?: string) => ["siblings", source ?? ""] as const;

export const loadSiblings =
  (source?: string) =>
  ({ signal }: { signal?: AbortSignal } = {}) =>
    settingsRequest<SiblingsMe>(source, "/siblings", undefined, signal);

export const loadUserInvites =
  (source?: string) =>
  ({ signal }: { signal: AbortSignal }) =>
    settingsRequest<FleetInvites>(source, "/fleet/invites", undefined, signal);

export const loadFleetReach =
  (source?: string) =>
  ({ signal }: { signal?: AbortSignal } = {}) =>
    settingsRequest<FleetReach>(source, "/fleet/reach", undefined, signal);

export const loadFleetDashboards =
  (source?: string) =>
  ({ signal }: { signal?: AbortSignal } = {}) =>
    settingsRequest<FleetDashboards>(source, "/fleet/dashboards", undefined, signal);

export type ReachDisplay = {
  variant: "success" | "warning" | "destructive" | "muted";
  label: string;
};

export function reachDisplay(reach?: Reach | null): ReachDisplay {
  switch (reach) {
    case "reachable":
      return { variant: "success", label: "Reachable" };
    case "refused":
      return { variant: "warning", label: "Refuses this machine" };
    case "unreachable":
      return { variant: "destructive", label: "Unreachable" };
    case "mesh_off":
      return { variant: "destructive", label: "Mesh is off" };
    default:
      return { variant: "muted", label: "Not checked" };
  }
}

export function nodeAppHost(petname: string): string {
  return `app.${petname}.n.adi`;
}

export function nodeAppUrl(petname: string, protocol: "http:" | "https:" = "http:"): string {
  return `${protocol}//${nodeAppHost(petname)}/`;
}

export function indexReachByNode(reach?: FleetReach | null): Record<string, Reach> {
  const map: Record<string, Reach> = {};
  for (const entry of reach?.nodes ?? []) {
    map[entry.node] = entry.reach;
  }
  return map;
}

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
  const normAcl = normalizePolicy(draft.acl);
  if (normAcl.preset || normAcl.allow.length > 0 || normAcl.deny.length > 0) {
    req.acl = {
      ...(normAcl.preset ? { preset: normAcl.preset } : {}),
      ...(normAcl.allow.length > 0 ? { allow: normAcl.allow } : {}),
      ...(normAcl.deny.length > 0 ? { deny: normAcl.deny } : {}),
    };
  }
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

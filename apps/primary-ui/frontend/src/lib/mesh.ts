import { settingsRequest } from "./settings-api";

/*
 * Peer-to-peer mesh settings (`/api/mesh*`): this machine's iroh EndpointId, published ticket,
 * daemon running state, exposed local TCP ports, authorized peers, and local→peer forwards.
 *
 * Every `/api/mesh*` endpoint is always local (never proxied through a remote node), and every
 * mutation answers with the fresh `MeshState` in a single round-trip.
 */

export type MeshForward = {
  name: string;
  listen: number;
  peer: string;
  port: number;
};

export type MeshState = {
  id: string;
  ticket: string | null;
  running: boolean;
  enabled: boolean;
  allow: number[];
  authorized_peers: string[];
  forwards: MeshForward[];
};

export type MeshPortRef = {
  port: number;
};

export type MeshPeerRef = {
  peer: string;
};

export type MeshForwardRef = {
  listen: number;
  peer: string;
  port: number;
  name?: string | null;
};

export type MeshListenRef = {
  listen: number;
};

export type MeshStatusKind = "online" | "off" | "down" | "unknown";

export type MeshStatusInfo = {
  state: MeshStatusKind;
  label: string;
};

export const meshKey = ["settings-mesh"] as const;

export function loadMesh({ signal }: { signal?: AbortSignal } = {}): Promise<MeshState> {
  return settingsRequest<MeshState>(undefined, "/mesh", undefined, signal);
}

export function startMesh(): Promise<MeshState> {
  return settingsRequest<MeshState>(undefined, "/mesh/start", {});
}

export function stopMesh(): Promise<MeshState> {
  return settingsRequest<MeshState>(undefined, "/mesh/stop", {});
}

export function allowMeshPort(port: number): Promise<MeshState> {
  const body: MeshPortRef = { port };
  return settingsRequest<MeshState>(undefined, "/mesh/allow", body);
}

export function denyMeshPort(port: number): Promise<MeshState> {
  const body: MeshPortRef = { port };
  return settingsRequest<MeshState>(undefined, "/mesh/deny", body);
}

export function allowMeshPeer(peer: string): Promise<MeshState> {
  const body: MeshPeerRef = { peer: peer.trim() };
  return settingsRequest<MeshState>(undefined, "/mesh/peers/allow", body);
}

export function denyMeshPeer(peer: string): Promise<MeshState> {
  const body: MeshPeerRef = { peer: peer.trim() };
  return settingsRequest<MeshState>(undefined, "/mesh/peers/deny", body);
}

export function addMeshForward(forward: MeshForwardRef): Promise<MeshState> {
  const trimmedName = forward.name?.trim();
  const body: MeshForwardRef = {
    listen: forward.listen,
    peer: forward.peer.trim(),
    port: forward.port,
    name: trimmedName ? trimmedName : null,
  };
  return settingsRequest<MeshState>(undefined, "/mesh/forwards/add", body);
}

export function removeMeshForward(listen: number): Promise<MeshState> {
  const body: MeshListenRef = { listen };
  return settingsRequest<MeshState>(undefined, "/mesh/forwards/remove", body);
}

/** Parse a `1..=65535` TCP port from user input, rejecting blanks, decimals, and `0`. */
export function parsePort(raw: string): number | null {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const value = Number(trimmed);
  if (!Number.isInteger(value) || value < 1 || value > 65535) return null;
  return value;
}

/** Compact display for a peer token: `"ticket"` for an `adimesh:` ticket, else `head8…tail4`. */
export function shortPeerId(peer: string): string {
  if (peer.startsWith("adimesh:")) return "ticket";
  const chars = Array.from(peer);
  if (chars.length > 16) {
    return `${chars.slice(0, 8).join("")}…${chars.slice(-4).join("")}`;
  }
  return peer;
}

/** Map a `MeshState` to its display status kind and label, matching `pages/mesh.rs`. */
export function meshStatusInfo(mesh: MeshState | undefined): MeshStatusInfo {
  if (!mesh) return { state: "unknown", label: "Loading…" };
  if (mesh.running) return { state: "online", label: "Daemon up" };
  if (!mesh.enabled) return { state: "off", label: "Mesh is off" };
  return { state: "down", label: "Daemon down" };
}

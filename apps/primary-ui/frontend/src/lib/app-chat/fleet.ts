import { readSaved, writeSaved, type Saved } from "../saved-results";
import type { FleetNode, UserConfig } from "./types";
import { array, fromSaved, object, request, requiredText, type JsonObject } from "./wire";

const savedFleetKey = "adi.chat.fleet.v1";
const savedUserConfigKey = "adi.saved.user-config.v1";

/** Stable identifier for an agent in `UserConfig.featured_agents`. */
export function agentFeatureId(name: string, source?: string): string {
  return source ? `${source}:${name}` : name;
}

/** Stable identifier for a paired fleet user in `UserConfig.featured_users`. */
export function userFeatureId(petname: string, source?: string): string {
  return source ? `${source}:${petname}` : petname;
}

function fleetNodesOf(data: JsonObject): FleetNode[] {
  return array(data.nodes).map((value) => {
    const node = object(value);
    return { node: requiredText(node.node), locked: node.locked === true };
  });
}

export function fleetNodesFromWire(data: unknown): FleetNode[] {
  const nodes = fleetNodesOf(object(data));
  writeSaved(savedFleetKey, { nodes });
  return nodes;
}

export async function getFleetNodes(signal?: AbortSignal): Promise<FleetNode[]> {
  return fleetNodesFromWire(await request("/fleet/nodes", signal));
}

export function savedFleetNodes(storage?: Storage): Saved<FleetNode[]> | undefined {
  return readSaved(savedFleetKey, fromSaved(fleetNodesOf), storage);
}

function dedupeStrings(raw: unknown): string[] {
  const list = Array.isArray(raw) ? raw : [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of list) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

function userConfigOf(data: JsonObject): UserConfig {
  return {
    featured_agents: dedupeStrings(data.featured_agents),
    featured_users: dedupeStrings(data.featured_users),
    seen_find_agent: data.seen_find_agent === true,
  };
}

export async function getUserConfig(signal?: AbortSignal): Promise<UserConfig> {
  const config = userConfigOf(await request("/user/me/config", signal));
  writeSaved(savedUserConfigKey, {
    featured_agents: config.featured_agents,
    featured_users: config.featured_users,
    seen_find_agent: config.seen_find_agent === true,
  });
  return config;
}

export async function saveUserConfig(config: UserConfig): Promise<UserConfig> {
  const payload = {
    featured_agents: config.featured_agents,
    featured_users: config.featured_users,
    seen_find_agent: config.seen_find_agent === true,
  };
  writeSaved(savedUserConfigKey, payload);
  const saved = userConfigOf(await request("/user/me/config", undefined, payload));
  writeSaved(savedUserConfigKey, {
    featured_agents: saved.featured_agents,
    featured_users: saved.featured_users,
    seen_find_agent: saved.seen_find_agent === true,
  });
  return saved;
}

export function savedUserConfig(storage?: Storage): Saved<UserConfig> | undefined {
  return readSaved(savedUserConfigKey, fromSaved(userConfigOf), storage);
}

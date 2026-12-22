import { readSaved, writeSaved, type Saved } from "../saved-results";
import type { ChatFolder, ChatFolderItemType, FleetNode, UserConfig } from "./types";
import { array, fromSaved, isObject, object, request, requiredText, type JsonObject } from "./wire";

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

const VALID_FOLDER_TYPES = new Set<ChatFolderItemType>([
  "agents",
  "rooms",
  "users",
  "pinned",
  "threads",
]);

function normalizeChatFolders(raw: unknown): ChatFolder[] {
  const list = Array.isArray(raw) ? raw : [];
  const seen = new Set<string>();
  const out: ChatFolder[] = [];
  for (const entry of list) {
    if (out.length >= 24 || !isObject(entry)) continue;
    const id = typeof entry.id === "string" ? entry.id.trim() : "";
    if (!id || id.length > 64 || !/^[a-zA-Z0-9_-]+$/.test(id) || seen.has(id)) continue;
    const name = typeof entry.name === "string" ? entry.name.trim().slice(0, 32) : "";
    if (!name) continue;
    seen.add(id);
    const rawIcon = typeof entry.icon === "string" ? entry.icon.trim().toLowerCase() : "";
    const icon =
      rawIcon && rawIcon.length <= 24 && /^[a-z0-9-]+$/.test(rawIcon) ? rawIcon : undefined;
    const include_types = dedupeStrings(entry.include_types)
      .map((item) => item.toLowerCase())
      .filter((item): item is ChatFolderItemType =>
        VALID_FOLDER_TYPES.has(item as ChatFolderItemType),
      );
    const include_sources = dedupeStrings(entry.include_sources);
    const include_projects = dedupeStrings(entry.include_projects);
    const exclude_items = dedupeStrings(entry.exclude_items);
    const excludeSet = new Set(exclude_items);
    const include_items = dedupeStrings(entry.include_items).filter(
      (item) => !excludeSet.has(item),
    );
    const order = dedupeStrings(entry.order);
    out.push({
      id,
      name,
      ...(icon ? { icon } : {}),
      include_types,
      include_sources,
      include_projects,
      include_items,
      exclude_items,
      order,
    });
  }
  return out;
}

function serializeChatFolder(folder: ChatFolder): JsonObject {
  return {
    id: folder.id,
    name: folder.name,
    ...(folder.icon ? { icon: folder.icon } : {}),
    include_types: folder.include_types,
    include_sources: folder.include_sources,
    include_projects: folder.include_projects,
    include_items: folder.include_items,
    exclude_items: folder.exclude_items,
    order: folder.order,
  };
}

function userConfigOf(data: JsonObject): UserConfig {
  return {
    featured_agents: dedupeStrings(data.featured_agents),
    featured_users: dedupeStrings(data.featured_users),
    seen_find_agent: data.seen_find_agent === true,
    chat_folders: normalizeChatFolders(data.chat_folders),
  };
}

function userConfigPayload(config: UserConfig): JsonObject {
  const folders = normalizeChatFolders(config.chat_folders);
  return {
    featured_agents: config.featured_agents,
    featured_users: config.featured_users,
    seen_find_agent: config.seen_find_agent === true,
    chat_folders: folders.map(serializeChatFolder),
  };
}

export async function getUserConfig(signal?: AbortSignal): Promise<UserConfig> {
  const config = userConfigOf(await request("/user/me/config", signal));
  writeSaved(savedUserConfigKey, userConfigPayload(config));
  return config;
}

export async function saveUserConfig(config: UserConfig): Promise<UserConfig> {
  const payload = userConfigPayload(config);
  writeSaved(savedUserConfigKey, payload);
  const saved = userConfigOf(await request("/user/me/config", undefined, payload));
  writeSaved(savedUserConfigKey, userConfigPayload(saved));
  return saved;
}

export function savedUserConfig(storage?: Storage): Saved<UserConfig> | undefined {
  return readSaved(savedUserConfigKey, fromSaved(userConfigOf), storage);
}

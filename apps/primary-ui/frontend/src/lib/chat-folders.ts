import { jsonStorageCodec, type LocalStorageCodec } from "@design-system/ui";

import {
  agentFeatureId,
  userFeatureId,
  type Agent,
  type ChatFolder,
  type ChatFolderItemType,
  type ConversationRef,
} from "./app-chat";
import { PINNED_CHAT_KEY_PREFIX, pinnedChatItemKey } from "./app-chat-sidebar";
import {
  CUSTOM_CHAT_KEY_PREFIX,
  customChatItemKey,
} from "../components/chat-sidebar/CustomChatsSection";

export const ALL_FOLDER_ID = "all";
export const LOCAL_FOLDER_SOURCE = "local";
export const activeFolderPreferenceKey = "adi-chat-active-folder";

export const CHAT_FOLDER_TYPE_OPTIONS: ReadonlyArray<{
  value: ChatFolderItemType;
  label: string;
  description: string;
}> = [
  { value: "agents", label: "Agents", description: "Starred and active agents" },
  { value: "rooms", label: "Custom chats", description: "Multi-agent and group rooms" },
  { value: "users", label: "People", description: "Starred paired fleet users" },
  { value: "pinned", label: "Pinned chats", description: "Starred conversation threads" },
  { value: "threads", label: "Active threads", description: "Running and recent 12h chats" },
];

export const CHAT_FOLDER_ICON_KEYS = [
  "folder",
  "bot",
  "users",
  "briefcase",
  "code",
  "flame",
  "star",
  "server",
  "layers",
  "bookmark",
] as const;

export type ChatFolderIconKey = (typeof CHAT_FOLDER_ICON_KEYS)[number];

export interface ChatFolderMatchCandidate {
  /** Canonical folder item key (`agent:*`, `custom:*`, `pinned:*`, `user:*`, or `thread:*`). */
  folderKey: string;
  type: ChatFolderItemType;
  /** Owning agent's canonical folder key (`agent:...`) when this item is a thread or pinned chat. */
  agentFolderKey?: string;
  /** Machine petname (`undefined` means this local machine). */
  source?: string;
  /** Optional project id/name associated with this item (agents/pinned/threads). */
  project?: string;
  /** Optional human-readable project display name when different from `project`. */
  projectName?: string;
  /** Live urgency signals for folder tab badges. */
  needsAnswer?: boolean;
  running?: boolean;
  unreadCount?: number;
}

export interface ChatFolderBadge {
  attentionCount: number;
  runningCount: number;
  unreadCount: number;
  totalCount: number;
}

export interface RecommendedChatFolder {
  key: string;
  description: string;
  folder: Omit<ChatFolder, "id">;
}

export const activeFolderStorageCodec: LocalStorageCodec<string> = {
  ...jsonStorageCodec,
  parse: (stored) => {
    const value = jsonStorageCodec.parse(stored);
    if (typeof value !== "string") return undefined;
    const trimmed = value.trim();
    return trimmed || undefined;
  },
};

export function folderAgentItemKey(name: string, source?: string): string {
  return `agent:${agentFeatureId(name, source)}`;
}

export function folderRoomItemKey(roomId: string, source?: string): string {
  return customChatItemKey(roomId, source);
}

export function folderPinnedItemKey(ref: ConversationRef): string {
  return pinnedChatItemKey(ref);
}

export function folderUserItemKey(petname: string, source?: string): string {
  return `user:${userFeatureId(petname, source)}`;
}

export function folderThreadItemKey(ref: ConversationRef): string {
  return `thread:${ref.source ?? ""}:${ref.agent}:${ref.runId}`;
}

export function folderSourceToken(source?: string): string {
  const trimmed = source?.trim();
  return trimmed || LOCAL_FOLDER_SOURCE;
}

/**
 * Convert a sidebar drag/order key (`["source","agent"]`, `custom:...`, `pinned:...`) into
 * the canonical folder item key stored in `ChatFolder.include_items` / `exclude_items`.
 */
export function folderItemKeyFromSidebarKey(sidebarKey: string): string | null {
  if (
    sidebarKey.startsWith(CUSTOM_CHAT_KEY_PREFIX) ||
    sidebarKey.startsWith(PINNED_CHAT_KEY_PREFIX)
  ) {
    return sidebarKey;
  }
  if (sidebarKey.startsWith("[")) {
    try {
      const parsed = JSON.parse(sidebarKey) as unknown;
      if (
        Array.isArray(parsed) &&
        parsed.length === 2 &&
        typeof parsed[0] === "string" &&
        typeof parsed[1] === "string" &&
        parsed[1].trim()
      ) {
        return folderAgentItemKey(parsed[1], parsed[0] || undefined);
      }
    } catch {
      return null;
    }
  }
  return null;
}

/** Whether `item` matches the folder's rule filters alone (ignoring manual include/exclude lists). */
export function matchesChatFolderRules(
  folder: ChatFolder,
  item: ChatFolderMatchCandidate,
): boolean {
  const hasTypeRule = folder.include_types.length > 0;
  const hasSourceRule = folder.include_sources.length > 0;
  const hasProjectRule = folder.include_projects.length > 0;
  if (!hasTypeRule && !hasSourceRule && !hasProjectRule) return false;

  if (hasTypeRule && !folder.include_types.includes(item.type)) {
    return false;
  }
  if (hasSourceRule) {
    const token = folderSourceToken(item.source);
    if (!folder.include_sources.includes(token)) return false;
  }
  if (hasProjectRule) {
    const project = item.project?.trim();
    const projectName = item.projectName?.trim();
    const matchesProject = folder.include_projects.some(
      (wanted) => (project && wanted === project) || (projectName && wanted === projectName),
    );
    if (!matchesProject) return false;
  }
  return true;
}

/** Whether `item` belongs in `folder` after applying exclusions, manual includes, and rules. */
export function matchesChatFolder(folder: ChatFolder, item: ChatFolderMatchCandidate): boolean {
  if (folder.exclude_items.includes(item.folderKey)) return false;
  if (folder.include_items.includes(item.folderKey)) return true;
  if (item.agentFolderKey) {
    if (folder.exclude_items.includes(item.agentFolderKey)) return false;
    if (folder.include_items.includes(item.agentFolderKey)) return true;
  }
  if (matchesChatFolderRules(folder, item)) return true;
  if (
    item.agentFolderKey &&
    item.type === "threads" &&
    matchesChatFolderRules(folder, { ...item, folderKey: item.agentFolderKey, type: "agents" })
  ) {
    return true;
  }
  return false;
}

/**
 * Determine which agent names on `source` should be queried for Active Threads under `folder`.
 *
 * - `{ enabled: true, agents: undefined }`: query all agents on `source`.
 * - `{ enabled: true, agents: [...] }`: query only these specific agents on `source`.
 * - `{ enabled: false, agents: [] }`: `folder` cannot match any thread on `source`.
 */
export function folderThreadQueryAgentsForSource(
  folder: ChatFolder | null,
  source: string | undefined,
  agentsOnSource: readonly Pick<Agent, "name" | "source" | "project">[],
): { enabled: boolean; agents?: string[] } {
  if (!folder) return { enabled: true };

  const sourceToken = folderSourceToken(source);
  const sourcePrefix = source ? `${source}:` : "";
  const hasTypeRule = folder.include_types.length > 0;
  const hasSourceRule = folder.include_sources.length > 0;
  const hasProjectRule = folder.include_projects.length > 0;
  const ruleMatchesThreadsOrAgents =
    !hasTypeRule ||
    folder.include_types.includes("threads") ||
    folder.include_types.includes("agents");
  const ruleMatchesSource = !hasSourceRule || folder.include_sources.includes(sourceToken);
  const hasAnyRule = hasTypeRule || hasSourceRule || hasProjectRule;

  // Check if rules match all agents/threads on this source without per-agent narrowing.
  const excludesAgentOnSource = folder.exclude_items.some((key) => {
    if (!key.startsWith("agent:")) return false;
    const rest = key.slice("agent:".length);
    return source ? rest.startsWith(sourcePrefix) : !rest.includes(":");
  });
  if (
    hasAnyRule &&
    ruleMatchesThreadsOrAgents &&
    ruleMatchesSource &&
    !hasProjectRule &&
    !excludesAgentOnSource
  ) {
    return { enabled: true };
  }

  const matched = new Set<string>();
  for (const agent of agentsOnSource) {
    const agentKey = folderAgentItemKey(agent.name, source);
    if (
      matchesChatFolder(folder, {
        folderKey: agentKey,
        type: "agents",
        source,
        project: agent.project,
      }) ||
      matchesChatFolder(folder, {
        folderKey: `thread:${source ?? ""}:${agent.name}:*`,
        agentFolderKey: agentKey,
        type: "threads",
        source,
        project: agent.project,
      })
    ) {
      matched.add(agent.name);
    }
  }

  // Also include agents explicitly referenced by `include_items` even if the catalog hasn't loaded
  // them yet (e.g. `agent:<name>`, `agent:<source>:<name>`, or `thread:<source>:<agent>:<runId>`).
  for (const key of folder.include_items) {
    if (key.startsWith("agent:")) {
      const rest = key.slice("agent:".length);
      if (source) {
        if (rest.startsWith(sourcePrefix)) {
          const name = rest.slice(sourcePrefix.length);
          if (name && !folder.exclude_items.includes(key)) matched.add(name);
        }
      } else if (rest && !rest.includes(":") && !folder.exclude_items.includes(key)) {
        matched.add(rest);
      }
    } else if (key.startsWith("thread:")) {
      const rest = key.slice("thread:".length);
      const firstColon = rest.indexOf(":");
      const secondColon = firstColon === -1 ? -1 : rest.indexOf(":", firstColon + 1);
      if (firstColon !== -1 && secondColon !== -1) {
        const keySource = rest.slice(0, firstColon);
        const agentName = rest.slice(firstColon + 1, secondColon);
        if (keySource === (source ?? "") && agentName && !folder.exclude_items.includes(key)) {
          matched.add(agentName);
        }
      }
    }
  }

  if (matched.size === 0) return { enabled: false, agents: [] };
  return { enabled: true, agents: [...matched].sort() };
}

/**
 * Add or remove `item` from `folder` while preserving rule-based membership semantics:
 * - Adding removes any exclusion and adds to `include_items` when rules don't already include it.
 * - Removing drops from `include_items` and adds to `exclude_items` if rules would still match it.
 */
export function setItemInChatFolder(
  folder: ChatFolder,
  item: ChatFolderMatchCandidate,
  included: boolean,
): ChatFolder {
  const key = item.folderKey;
  const ruleMatches = matchesChatFolderRules(folder, item);
  if (included) {
    const exclude_items = folder.exclude_items.filter((entry) => entry !== key);
    const include_items =
      ruleMatches || folder.include_items.includes(key)
        ? folder.include_items
        : [...folder.include_items, key];
    return { ...folder, include_items, exclude_items };
  }
  const include_items = folder.include_items.filter((entry) => entry !== key);
  const exclude_items =
    ruleMatches && !folder.exclude_items.includes(key)
      ? [...folder.exclude_items, key]
      : folder.exclude_items;
  return { ...folder, include_items, exclude_items };
}

/** Compute live attention/running/unread badge counts for a folder across all candidate sidebar items. */
export function computeFolderBadge(
  folder: ChatFolder,
  items: readonly ChatFolderMatchCandidate[],
): ChatFolderBadge {
  const matchedAgentKeys = new Set<string>();
  const matched: ChatFolderMatchCandidate[] = [];
  for (const item of items) {
    if (!matchesChatFolder(folder, item)) continue;
    matched.push(item);
    if (item.type === "agents") matchedAgentKeys.add(item.folderKey);
  }
  let attentionCount = 0;
  let runningCount = 0;
  let unreadCount = 0;
  let totalCount = 0;
  for (const item of matched) {
    totalCount += 1;
    // Avoid double-counting a running/attention/unread thread when its owning agent is already counted.
    const ownedByMatchedAgent =
      (item.type === "threads" || item.type === "pinned") &&
      Boolean(item.agentFolderKey && matchedAgentKeys.has(item.agentFolderKey));
    if (!ownedByMatchedAgent) {
      if (item.unreadCount && item.unreadCount > 0) unreadCount += item.unreadCount;
    }
    if (
      item.type === "threads" &&
      item.agentFolderKey &&
      matchedAgentKeys.has(item.agentFolderKey)
    ) {
      continue;
    }
    if (item.needsAnswer) attentionCount += 1;
    if (item.running) runningCount += 1;
  }
  return { attentionCount, runningCount, unreadCount, totalCount };
}

/** Generate a unique, backend-valid folder id derived from `name`. */
export function makeChatFolderId(name: string, existingIds: Iterable<string>): string {
  const existing = new Set(existingIds);
  const slug = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  const base = slug && slug !== ALL_FOLDER_ID ? slug : "folder";
  if (!existing.has(base)) return base;
  for (let suffix = 2; suffix < 10_000; suffix += 1) {
    const candidate = `${base}-${suffix}`;
    if (!existing.has(candidate)) return candidate;
  }
  return `folder-${Date.now()}`;
}

/** Reorder a folder in the tab bar left (`-1`) or right (`+1`). */
export function moveChatFolder(
  folders: readonly ChatFolder[],
  folderId: string,
  delta: -1 | 1,
): ChatFolder[] {
  const idx = folders.findIndex((f) => f.id === folderId);
  if (idx === -1) return [...folders];
  const nextIdx = idx + delta;
  if (nextIdx < 0 || nextIdx >= folders.length) return [...folders];
  const copy = [...folders];
  const [moved] = copy.splice(idx, 1);
  copy.splice(nextIdx, 0, moved);
  return copy;
}

/** Short human-readable summary of what a folder includes (for the folder manager list). */
export function summarizeChatFolder(folder: ChatFolder): string {
  const parts: string[] = [];
  if (folder.include_types.length > 0) {
    const labelByType = new Map(CHAT_FOLDER_TYPE_OPTIONS.map((o) => [o.value, o.label]));
    parts.push(folder.include_types.map((t) => labelByType.get(t) ?? t).join(", "));
  }
  if (folder.include_sources.length > 0) {
    const labels = folder.include_sources.map((s) =>
      s === LOCAL_FOLDER_SOURCE ? "This machine" : s,
    );
    parts.push(labels.join(", "));
  }
  if (folder.include_projects.length > 0) {
    parts.push(folder.include_projects.join(", "));
  }
  if (folder.include_items.length > 0) {
    const n = folder.include_items.length;
    parts.push(`+${n} ${n === 1 ? "chat" : "chats"}`);
  }
  if (folder.exclude_items.length > 0) {
    const n = folder.exclude_items.length;
    parts.push(`−${n} excluded`);
  }
  return parts.length > 0 ? parts.join(" · ") : "Empty folder";
}

/** Telegram-style recommended folders tailored to the user's current machines and projects. */
export function recommendedChatFolders(
  existing: readonly ChatFolder[],
  options: {
    remoteNodes?: readonly string[];
    projects?: readonly string[];
  } = {},
): RecommendedChatFolder[] {
  const existingNames = new Set(existing.map((f) => f.name.trim().toLowerCase()));
  const candidates: RecommendedChatFolder[] = [
    {
      key: "preset:agents",
      description: "Starred agents, pinned chats, and active threads",
      folder: {
        name: "Agents",
        icon: "bot",
        include_types: ["agents", "pinned", "threads"],
        include_sources: [],
        include_projects: [],
        include_items: [],
        exclude_items: [],
        order: [],
      },
    },
    {
      key: "preset:people",
      description: "Custom group chats and paired fleet users",
      folder: {
        name: "Groups & People",
        icon: "users",
        include_types: ["rooms", "users"],
        include_sources: [],
        include_projects: [],
        include_items: [],
        exclude_items: [],
        order: [],
      },
    },
    {
      key: "preset:active",
      description: "Running & recent threads plus pinned conversations",
      folder: {
        name: "Active",
        icon: "flame",
        include_types: ["pinned", "threads"],
        include_sources: [],
        include_projects: [],
        include_items: [],
        exclude_items: [],
        order: [],
      },
    },
  ];

  for (const node of options.remoteNodes ?? []) {
    const trimmed = node.trim();
    if (!trimmed) continue;
    candidates.push({
      key: `preset:node:${trimmed}`,
      description: `Chats and agents on ${trimmed}`,
      folder: {
        name: trimmed.slice(0, 32),
        icon: "server",
        include_types: ["agents", "rooms", "pinned", "threads"],
        include_sources: [trimmed],
        include_projects: [],
        include_items: [],
        exclude_items: [],
        order: [],
      },
    });
  }

  for (const project of (options.projects ?? []).slice(0, 3)) {
    const trimmed = project.trim();
    if (!trimmed) continue;
    candidates.push({
      key: `preset:project:${trimmed}`,
      description: `Agents and threads in project ${trimmed}`,
      folder: {
        name: trimmed.slice(0, 32),
        icon: "code",
        include_types: ["agents", "pinned", "threads"],
        include_sources: [],
        include_projects: [trimmed],
        include_items: [],
        exclude_items: [],
        order: [],
      },
    });
  }

  return candidates.filter((c) => !existingNames.has(c.folder.name.trim().toLowerCase()));
}

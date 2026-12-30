import type { Agent, Conversation, ConversationRef } from "./app-chat";
import { conversationKey, sameConversation, sourceKey } from "./app-chat-sources";
import {
  isConversationStartedByMe,
  isLaunchedByOtherHuman,
  parseHumanLauncher,
} from "./notifications-api";

export const conversationFilters = [
  { value: "all", label: "All sessions" },
  { value: "starred", label: "Only starred" },
  { value: "mine", label: "Only started by any user" },
  { value: "me", label: "Only started by me" },
] as const;

export const conversationGroups = [{ value: "agent", label: "Agent" }] as const;

export type ConversationFilter = (typeof conversationFilters)[number]["value"];
export type ConversationGroup = (typeof conversationGroups)[number]["value"];

/** The run index supplies Unix timestamps in milliseconds. */
export function conversationAge(lastActivity: number, now = Date.now()): string | null {
  if (!Number.isFinite(lastActivity) || lastActivity <= 0) return null;
  const seconds = Math.max(0, Math.floor((now - lastActivity) / 1000));
  if (seconds < 60) return "Just now";
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ago`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)}h ago`;
  if (seconds < 604800) return `${Math.floor(seconds / 86400)}d ago`;
  if (seconds < 2592000) return `${Math.floor(seconds / 604800)}w ago`;
  if (seconds < 31536000) return `${Math.floor(seconds / 2592000)}mo ago`;
  return `${Math.floor(seconds / 31536000)}y ago`;
}

export interface SidebarSourceState {
  source?: string;
  conversations: Conversation[];
  total: number;
  loaded?: number;
  groups?: {
    project?: string;
    agent?: string;
    label: string;
    conversations: Conversation[];
    total: number;
    loaded?: number;
  }[];
  isLoading: boolean;
  error: string | null;
}

interface SidebarPage {
  source?: string;
  project?: string;
  agent?: string;
  total: number;
  loaded: number;
}

export type AgentSectionStatus =
  "needs-answer" | "running" | "awaiting" | "active" | "read-only" | "unavailable";

export interface AgentSectionMeta {
  name: string;
  displayName: string;
  source?: string;
  starred: boolean;
  launchable: boolean;
  status: AgentSectionStatus;
  statusLabel: string;
  attentionCount: number;
  activeCount: number;
  unreadCount?: number;
  record?: Agent;
}

export interface ConversationSection {
  key: string;
  label?: string;
  conversations: Conversation[];
  pages: SidebarPage[];
  agent?: AgentSectionMeta;
}

export interface ConversationSectionsOptions {
  agents?: Agent[];
  filter?: ConversationFilter;
  agentOrder?: string[];
  /** Sidebar section keys (`JSON.stringify([sourceKey, agentName])`) to keep even under `filter: "starred"`. */
  includeAgentKeys?: ReadonlySet<string>;
  /** Optional unread message counts keyed by sidebar agent key (`JSON.stringify([sourceKey, agentName])`). */
  unreadByAgent?: ReadonlyMap<string, number>;
}

export type PageToken = number | "ellipsis-left" | "ellipsis-right";

/** Builds a compact, stable list of page buttons with ellipses for paginated thread lists. */
export function paginationTokens(currentPage: number, totalPages: number): PageToken[] {
  if (totalPages <= 0) return [];
  if (totalPages <= 7) {
    return Array.from({ length: totalPages }, (_, index) => index + 1);
  }
  const page = Math.min(Math.max(1, Math.floor(currentPage)), totalPages);
  const tokens: PageToken[] = [1];
  let start: number;
  let end: number;
  if (page <= 3) {
    start = 2;
    end = 4;
  } else if (page >= totalPages - 2) {
    start = totalPages - 3;
    end = totalPages - 1;
  } else {
    start = page - 1;
    end = page + 1;
  }
  if (start > 2) tokens.push("ellipsis-left");
  for (let p = start; p <= end; p += 1) tokens.push(p);
  if (end < totalPages - 1) tokens.push("ellipsis-right");
  tokens.push(totalPages);
  return tokens;
}

export function reorderAgentKeys(
  currentKeys: readonly string[],
  draggedKey: string,
  targetKey: string,
  position: "before" | "after",
): string[] {
  if (draggedKey === targetKey) return [...currentKeys];
  const without = currentKeys.filter((key) => key !== draggedKey);
  const targetIndex = without.indexOf(targetKey);
  if (targetIndex === -1) return [...currentKeys];
  const insertAt = position === "before" ? targetIndex : targetIndex + 1;
  without.splice(insertAt, 0, draggedKey);
  return without;
}

/** Mirror the server over the open conversation, whose history is fetched separately. */
export function matchesConversationFilter(
  conversation: Conversation,
  filter: ConversationFilter,
  active: ConversationRef | null,
  viewerMachine?: string | null,
  viewerSiblings?: readonly string[] | null,
): boolean {
  if (sameConversation(conversation, active) || filter === "all") return true;
  if (isLaunchedByOtherHuman(conversation, viewerMachine, viewerSiblings)) {
    return filter === "mine";
  }
  if (filter === "starred") return conversation.agentStarred === true;
  const parsed = parseHumanLauncher(conversation.launchedBy);
  if (!parsed.isHuman) return false;
  if (filter === "mine") return true;
  return isConversationStartedByMe(conversation, viewerMachine, viewerSiblings);
}

function activity(conversation: Conversation): number {
  if (conversation.pendingQuestion) return 0;
  if (conversation.running) return 1;
  if (conversation.awaiting) return 2;
  return conversation.starred ? 3 : 4;
}

function compareRecency(left: Conversation, right: Conversation): number {
  if (right.lastActivity !== left.lastActivity) return right.lastActivity - left.lastActivity;
  if (right.runId !== left.runId) return right.runId < left.runId ? -1 : 1;
  return 0;
}

function sorted(conversations: Conversation[]): Conversation[] {
  return [...conversations].sort(
    (left, right) => activity(left) - activity(right) || compareRecency(left, right),
  );
}

export const ACTIVE_THREAD_RECENT_MS = 12 * 60 * 60 * 1000;
export const ACTIVE_THREADS_MIN_COUNT = 15;
export const ACTIVE_THREADS_PAGE_SIZE = 20;
export const PINNED_CHAT_KEY_PREFIX = "pinned:";

export interface ThreadPageCursor {
  beforeLastActivity: number;
  beforeId?: string;
}

/**
 * Compute the keyset cursor `(beforeLastActivity, beforeId)` for fetching the next delta page of
 * older inactive unstarred threads for a single source.
 */
export function nextOlderThreadsCursor(
  headRows: readonly Conversation[],
  olderRows: readonly Conversation[] = [],
  now = Date.now(),
): ThreadPageCursor {
  const pool =
    olderRows.length > 0
      ? olderRows
      : headRows.filter(
          (row) => !row.starred && !row.pendingQuestion && !row.running && !row.awaiting,
        );
  if (pool.length === 0) {
    return { beforeLastActivity: Math.floor(now) + 60_000 };
  }
  let oldest = pool[0];
  for (let i = 1; i < pool.length; i += 1) {
    const row = pool[i];
    if (
      row.lastActivity < oldest.lastActivity ||
      (row.lastActivity === oldest.lastActivity && row.runId < oldest.runId)
    ) {
      oldest = row;
    }
  }
  return { beforeLastActivity: oldest.lastActivity, beforeId: oldest.runId };
}

/**
 * Merge live Page 0 (`headRows`) with appended delta pages (`olderRows`), deduplicating by
 * `conversationKey` so live updates in `headRows` always win over older copies.
 */
export function mergeThreadPages(
  headRows: readonly Conversation[],
  olderRows: readonly Conversation[],
): Conversation[] {
  if (olderRows.length === 0) return [...headRows];
  const seen = new Set<string>();
  const out: Conversation[] = [];
  for (const row of headRows) {
    const key = conversationKey(row);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(row);
  }
  for (const row of olderRows) {
    const key = conversationKey(row);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(row);
  }
  return out;
}

/** Whether a single source may still have older threads beyond its currently loaded pages. */
export function sourceHasMoreOlderThreads(
  headRows: readonly Conversation[] | undefined,
  exhausted: boolean,
  minCount = ACTIVE_THREADS_MIN_COUNT,
): boolean {
  if (exhausted || !headRows) return false;
  const inactiveUnstarredCount = headRows.filter(
    (row) => !row.starred && !row.pendingQuestion && !row.running && !row.awaiting,
  ).length;
  return inactiveUnstarredCount >= minCount;
}

export function pinnedChatItemKey(ref: ConversationRef): string {
  return `${PINNED_CHAT_KEY_PREFIX}${conversationKey(ref)}`;
}

function matchesConversationSearch(conversation: Conversation, search: string): boolean {
  if (!search) return true;
  return [
    conversation.title,
    conversation.agent,
    conversation.agentDisplayName ?? "",
    conversation.source ?? "This machine",
    conversation.projectName ?? conversation.project ?? "",
  ]
    .join(" ")
    .toLocaleLowerCase()
    .includes(search);
}

/** Starred (pinned) conversations matching the current search, deduplicated across active threads and loaded index rows. */
export function pinnedConversations(
  activeThreads: Conversation[],
  conversations: Conversation[],
  query: string,
): Conversation[] {
  const search = query.trim().toLocaleLowerCase();
  const byKey = new Map<string, Conversation>();
  for (const conversation of activeThreads) {
    byKey.set(conversationKey(conversation), conversation);
  }
  for (const conversation of conversations) {
    const key = conversationKey(conversation);
    if (!byKey.has(key)) byKey.set(key, conversation);
  }
  return sorted(
    [...byKey.values()].filter(
      (conversation) =>
        Boolean(conversation.starred) && matchesConversationSearch(conversation, search),
    ),
  );
}

/**
 * Running, waiting, and recently finished (within 12h) unstarred chats matching the current
 * search, ordered by urgency then recency. Starred chats are pinned in the top list instead.
 *
 * When `minCount` is provided (e.g. `15` by default or a higher lazy-loaded target), older
 * inactive unstarred threads are kept in descending `lastActivity` order until at least `minCount`
 * inactive threads are included below any live active threads (pending question, running, awaiting).
 */
export function activeThreadConversations(
  conversations: Conversation[],
  query: string,
  now = Date.now(),
  options?: { minCount?: number },
): Conversation[] {
  const search = query.trim().toLocaleLowerCase();
  const cutoff = now - ACTIVE_THREAD_RECENT_MS;
  const minCount = options?.minCount ?? 0;
  const unstarredMatching = conversations.filter(
    (conversation) => !conversation.starred && matchesConversationSearch(conversation, search),
  );
  const liveActive: Conversation[] = [];
  const recentInactive: Conversation[] = [];
  const olderInactive: Conversation[] = [];
  for (const conversation of unstarredMatching) {
    if (conversation.pendingQuestion || conversation.running || conversation.awaiting) {
      liveActive.push(conversation);
    } else if (Number.isFinite(conversation.lastActivity) && conversation.lastActivity >= cutoff) {
      recentInactive.push(conversation);
    } else {
      olderInactive.push(conversation);
    }
  }
  const orderedActive = sorted(liveActive);
  const orderedRecent = [...recentInactive].sort(compareRecency);
  if (minCount <= orderedRecent.length || olderInactive.length === 0) {
    return [...orderedActive, ...orderedRecent];
  }
  const orderedOlder = [...olderInactive].sort(compareRecency);
  const needed = minCount - orderedRecent.length;
  return [...orderedActive, ...orderedRecent, ...orderedOlder.slice(0, needed)];
}

export interface OrderableSidebarItem {
  kind: "room" | "pinned" | "section";
  key: string;
  updatedAt?: number;
}

/**
 * Orders top-list sidebar items (`room`, `pinned`, `section`) according to persisted `activeOrder`.
 */
export function orderUnifiedSidebarItems<T extends OrderableSidebarItem>(
  items: readonly T[],
  activeOrder: readonly string[],
  _group: ConversationGroup = "agent",
): T[] {
  const orderIndex = new Map(activeOrder.map((key, idx) => [key, idx]));

  const rankOf = (item: T): number => {
    if (orderIndex.has(item.key)) return 1;
    // Brand-new unordered custom chats and pinned chats surface at the top until placed.
    return item.kind === "section" ? 2 : 0;
  };

  const compareTop = (left: T, right: T): number => {
    const leftRank = rankOf(left);
    const rightRank = rankOf(right);
    if (leftRank !== rightRank) return leftRank - rightRank;
    if (leftRank === 1) {
      return (orderIndex.get(left.key) ?? 0) - (orderIndex.get(right.key) ?? 0);
    }
    if (leftRank === 0) {
      if (left.kind !== right.kind) return left.kind === "room" ? -1 : 1;
      if (left.kind === "room" && right.kind === "room") {
        return (right.updatedAt ?? 0) - (left.updatedAt ?? 0);
      }
    }
    return 0;
  };

  return [...items].sort(compareTop);
}

function agentIsLaunchable(agent: Agent | undefined): boolean {
  return Boolean(agent && agent.runnable !== false && agent.caps?.answerable !== false);
}

function agentStatus(
  record: Agent | undefined,
  conversations: Conversation[],
  attentionCount: number,
  launchable: boolean,
  trustRecordRunning = true,
): { status: AgentSectionStatus; statusLabel: string } {
  if (attentionCount > 0) return { status: "needs-answer", statusLabel: "Needs answer" };
  if (
    (trustRecordRunning && record?.running) ||
    conversations.some((conversation) => conversation.running)
  )
    return { status: "running", statusLabel: "Running" };
  if (conversations.some((conversation) => conversation.awaiting))
    return { status: "awaiting", statusLabel: "Awaiting" };
  if (record?.caps?.answerable === false) return { status: "read-only", statusLabel: "Read only" };
  if (!launchable) return { status: "unavailable", statusLabel: "Unavailable" };
  return { status: "active", statusLabel: "Idle" };
}

function agentSectionPriority(section: ConversationSection): number {
  const status = section.agent?.status;
  if (status === "needs-answer") return 0;
  if (status === "running") return 1;
  if (status === "awaiting") return 2;
  if (section.conversations.length > 0) return 3;
  if (section.agent?.starred) return 4;
  return 5;
}

/** Builds agent-grouped sidebar sections across all selected sources. */
export function conversationSections(
  conversations: Conversation[],
  sources: SidebarSourceState[],
  _group: ConversationGroup,
  query: string,
  options: ConversationSectionsOptions = {},
): ConversationSection[] {
  const search = query.trim().toLocaleLowerCase();
  const projectLabel = (conversation: Conversation) =>
    conversation.projectName ?? conversation.project ?? "No project";
  const matches = (conversation: Conversation) =>
    [
      conversation.title,
      conversation.agent,
      conversation.agentDisplayName ?? "",
      conversation.source ?? "This machine",
      projectLabel(conversation),
    ]
      .join(" ")
      .toLocaleLowerCase()
      .includes(search);
  const visible = sorted(conversations.filter(matches));

  const agentGroupPages = new Map<string, SidebarPage>();
  const loadedSourceKeys = new Set<string>();
  for (const source of sources) {
    if (!source.isLoading && ((source.loaded ?? 0) > 0 || source.conversations.length > 0)) {
      loadedSourceKeys.add(sourceKey(source.source));
    }
    for (const serverGroup of source.groups ?? []) {
      const agentName = serverGroup.agent;
      if (!agentName) continue;
      agentGroupPages.set(JSON.stringify([sourceKey(source.source), agentName]), {
        source: source.source,
        agent: agentName,
        total: serverGroup.total,
        loaded: serverGroup.loaded ?? serverGroup.conversations.length,
      });
    }
  }
  const entries = new Map<
    string,
    {
      key: string;
      name: string;
      displayName: string;
      source?: string;
      starred: boolean;
      record?: Agent;
      conversations: Conversation[];
    }
  >();
  const filter = options.filter ?? "all";
  for (const agent of options.agents ?? []) {
    const key = JSON.stringify([sourceKey(agent.source), agent.name]);
    if (filter === "starred" && !agent.starred && !search && !options.includeAgentKeys?.has(key)) {
      continue;
    }
    entries.set(key, {
      key,
      name: agent.name,
      displayName: agent.displayName ?? agent.name,
      source: agent.source,
      starred: Boolean(agent.starred),
      record: agent,
      conversations: [],
    });
  }
  for (const conversation of visible) {
    const key = JSON.stringify([sourceKey(conversation.source), conversation.agent]);
    const existing = entries.get(key);
    if (existing) {
      existing.conversations.push(conversation);
    } else {
      entries.set(key, {
        key,
        name: conversation.agent,
        displayName: conversation.agentDisplayName ?? conversation.agent,
        source: conversation.source,
        starred: Boolean(conversation.agentStarred),
        conversations: [conversation],
      });
    }
  }
  const agentMatchesSearch = (entry: {
    name: string;
    displayName: string;
    source?: string;
    record?: Agent;
  }) =>
    !search ||
    [entry.displayName, entry.name, entry.source ?? "This machine", entry.record?.project ?? ""]
      .join(" ")
      .toLocaleLowerCase()
      .includes(search);

  const sections: ConversationSection[] = [];
  for (const entry of entries.values()) {
    if (search && entry.conversations.length === 0 && !agentMatchesSearch(entry)) continue;
    const ordered = sorted(entry.conversations);
    const attentionCount = ordered.filter((conversation) => conversation.pendingQuestion).length;
    const activeCount = ordered.filter(
      (conversation) =>
        !conversation.pendingQuestion && (conversation.running || conversation.awaiting),
    ).length;
    const launchable = agentIsLaunchable(entry.record);
    const agentPage = agentGroupPages.get(entry.key);
    // On shared remote nodes, `record.running` reflects *any* peer's active run. Once this
    // history-backed agent's runs have been loaded and filtered for the current viewer, derive
    // running status from the visible conversations so another peer's run doesn't mark it running.
    const trustRecordRunning =
      entry.source === undefined ||
      entry.record?.caps?.history === false ||
      (!agentPage && !loadedSourceKeys.has(sourceKey(entry.source)));
    const { status, statusLabel } = agentStatus(
      entry.record,
      ordered,
      attentionCount,
      launchable,
      trustRecordRunning,
    );
    const unreadCount = options.unreadByAgent?.get(entry.key) ?? 0;
    sections.push({
      key: entry.key,
      label: entry.displayName,
      conversations: ordered,
      pages: agentPage ? [agentPage] : [],
      agent: {
        name: entry.name,
        displayName: entry.displayName,
        source: entry.source,
        starred: entry.starred,
        launchable,
        status,
        statusLabel,
        attentionCount,
        activeCount,
        ...(unreadCount > 0 ? { unreadCount } : {}),
        record: entry.record,
      },
    });
  }
  const orderIndex = new Map<string, number>(
    (options.agentOrder ?? []).map((key, index) => [key, index]),
  );
  return sections.sort((left, right) => {
    const leftOrder = orderIndex.get(left.key);
    const rightOrder = orderIndex.get(right.key);
    if (leftOrder !== undefined && rightOrder !== undefined) return leftOrder - rightOrder;
    if (leftOrder !== undefined) return -1;
    if (rightOrder !== undefined) return 1;
    const priorityDiff = agentSectionPriority(left) - agentSectionPriority(right);
    if (priorityDiff !== 0) return priorityDiff;
    const leftLatest = left.conversations[0]?.lastActivity ?? 0;
    const rightLatest = right.conversations[0]?.lastActivity ?? 0;
    if (leftLatest !== rightLatest) return rightLatest - leftLatest;
    const nameDiff = (left.label ?? "").localeCompare(right.label ?? "");
    if (nameDiff !== 0) return nameDiff;
    return sourceKey(left.agent?.source).localeCompare(sourceKey(right.agent?.source));
  });
}

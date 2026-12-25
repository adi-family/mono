import type { Agent, Conversation, ConversationRef } from "./app-chat";
import { conversationKey, sameConversation, sourceKey } from "./app-chat-sources";

export const conversationFilters = [
  { value: "all", label: "All sessions" },
  { value: "starred", label: "Only starred" },
  { value: "mine", label: "Only started by any user" },
  { value: "me", label: "Only started by me" },
] as const;

export const conversationGroups = [
  { value: "agent", label: "Agent" },
  { value: "project", label: "Project" },
  { value: "machine", label: "Machine" },
  { value: "flat", label: "Disabled" },
] as const;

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
): boolean {
  if (sameConversation(conversation, active) || conversation.pendingQuestion || filter === "all")
    return true;
  if (filter === "starred") return conversation.agentStarred === true;
  const launcher = conversation.launchedBy ?? "";
  const human = launcher === "human" || launcher.startsWith("human:");
  if (!human) return false;
  if (filter === "mine") return true;
  const user = launcher === "human" ? null : launcher.slice("human:".length) || null;
  return user === (conversation.askingUser ?? null);
}

function activity(conversation: Conversation): number {
  if (conversation.pendingQuestion) return 0;
  if (conversation.running) return 1;
  if (conversation.awaiting) return 2;
  return conversation.starred ? 3 : 4;
}

function sorted(conversations: Conversation[]): Conversation[] {
  return [...conversations].sort(
    (left, right) => activity(left) - activity(right) || right.lastActivity - left.lastActivity,
  );
}

export const ACTIVE_THREAD_RECENT_MS = 12 * 60 * 60 * 1000;
export const ACTIVE_THREADS_MIN_COUNT = 10;
export const ACTIVE_THREADS_PAGE_SIZE = 20;
export const PINNED_CHAT_KEY_PREFIX = "pinned:";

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
 * When `minCount` is provided (e.g. `10` by default or a higher lazy-loaded target), older
 * unstarred threads are kept in descending `lastActivity` order until at least `minCount`
 * threads are included.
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
  const active: Conversation[] = [];
  const older: Conversation[] = [];
  for (const conversation of unstarredMatching) {
    const isActive =
      conversation.pendingQuestion ||
      conversation.running ||
      conversation.awaiting ||
      (Number.isFinite(conversation.lastActivity) && conversation.lastActivity >= cutoff);
    if (isActive) active.push(conversation);
    else older.push(conversation);
  }
  const orderedActive = sorted(active);
  if (minCount <= orderedActive.length || older.length === 0) {
    return orderedActive;
  }
  const orderedOlder = [...older].sort((left, right) => right.lastActivity - left.lastActivity);
  const needed = minCount - orderedActive.length;
  return [...orderedActive, ...orderedOlder.slice(0, needed)];
}

export interface OrderableSidebarItem {
  kind: "room" | "pinned" | "section";
  key: string;
  updatedAt?: number;
}

/**
 * Orders top-list sidebar items (`room`, `pinned`, `section`) according to persisted `activeOrder`.
 * In `"agent"` mode all three kinds interleave freely; in other group modes `room` and `pinned`
 * stay draggable at the top while non-agent `section` groups follow below.
 */
export function orderUnifiedSidebarItems<T extends OrderableSidebarItem>(
  items: readonly T[],
  activeOrder: readonly string[],
  group: ConversationGroup,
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

  if (group === "agent") {
    return [...items].sort(compareTop);
  }
  const top = items.filter((item) => item.kind !== "section").sort(compareTop);
  const rest = items.filter((item) => item.kind === "section");
  return [...top, ...rest];
}

function agentIsLaunchable(agent: Agent | undefined): boolean {
  return Boolean(agent && agent.runnable !== false && agent.caps?.answerable !== false);
}

function agentStatus(
  record: Agent | undefined,
  conversations: Conversation[],
  attentionCount: number,
  launchable: boolean,
): { status: AgentSectionStatus; statusLabel: string } {
  if (attentionCount > 0) return { status: "needs-answer", statusLabel: "Needs answer" };
  if (record?.running || conversations.some((conversation) => conversation.running))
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

/** Project headings come from each source's index, including its own display names. */
export function conversationSections(
  conversations: Conversation[],
  sources: SidebarSourceState[],
  group: ConversationGroup,
  query: string,
  options: ConversationSectionsOptions = {},
): ConversationSection[] {
  const search = query.trim().toLocaleLowerCase();
  const projectFor = (conversation: Conversation) =>
    sources
      .find((source) => source.source === conversation.source)
      ?.groups?.find((project) =>
        project.conversations.some((item) => item.agent === conversation.agent),
      );
  const projectLabel = (conversation: Conversation) =>
    projectFor(conversation)?.label ??
    conversation.projectName ??
    conversation.project ??
    "No project";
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
  const pages = sources.map((source) => ({
    source: source.source,
    total: source.total,
    loaded: source.loaded ?? source.conversations.length,
  }));

  if (group === "flat") {
    return [{ key: "all", conversations: visible, pages }];
  }
  if (group === "agent") {
    const agentGroupPages = new Map<string, SidebarPage>();
    for (const source of sources) {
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
      if (
        filter === "starred" &&
        !agent.starred &&
        !search &&
        !options.includeAgentKeys?.has(key)
      ) {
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
      const { status, statusLabel } = agentStatus(
        entry.record,
        ordered,
        attentionCount,
        launchable,
      );
      const agentPage = agentGroupPages.get(entry.key);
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
  if (group === "machine") {
    return sources
      .map((source) => ({
        key: JSON.stringify([source.source ?? ""]),
        label: source.source ?? "This machine",
        conversations: visible.filter((conversation) => conversation.source === source.source),
        pages: [
          {
            source: source.source,
            total: source.total,
            loaded: source.loaded ?? source.conversations.length,
          },
        ],
      }))
      .filter(
        (section) =>
          section.conversations.length > 0 ||
          (!search && section.pages.some((page) => page.total > page.loaded)),
      );
  }

  const sections = new Map<string, ConversationSection>();
  for (const source of sources) {
    for (const project of source.groups ?? []) {
      const section = sections.get(project.label) ?? {
        key: `project:${project.label}`,
        label: project.label,
        conversations: [],
        pages: [],
      };
      section.pages.push({
        source: source.source,
        project: project.project ?? "~",
        total: project.total,
        loaded: project.loaded ?? project.conversations.length,
      });
      sections.set(project.label, section);
    }
  }
  for (const conversation of visible) {
    const label = projectLabel(conversation);
    const section = sections.get(label) ?? {
      key: `project:${label}`,
      label,
      conversations: [],
      pages: [],
    };
    section.conversations.push(conversation);
    sections.set(label, section);
  }
  // Keep the server's source order, with the unfiled section last across the merged list.
  const unfiled = sections.get("No project");
  sections.delete("No project");
  if (unfiled) sections.set("No project", unfiled);
  return [...sections.values()].filter(
    (section) =>
      section.conversations.length > 0 ||
      (!search && section.pages.some((page) => page.total > page.loaded)),
  );
}

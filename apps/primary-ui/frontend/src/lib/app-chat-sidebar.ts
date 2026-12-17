import type { Agent, Conversation, ConversationRef } from "./app-chat";
import { sameConversation, sourceKey } from "./app-chat-sources";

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

/** Running, waiting, starred, and recently finished (within 12h) chats matching the current search, ordered by urgency then recency. */
export function activeThreadConversations(
  conversations: Conversation[],
  query: string,
  now = Date.now(),
): Conversation[] {
  const search = query.trim().toLocaleLowerCase();
  const cutoff = now - ACTIVE_THREAD_RECENT_MS;
  return sorted(
    conversations.filter((conversation) => {
      const isActive =
        conversation.pendingQuestion ||
        conversation.running ||
        conversation.awaiting ||
        conversation.starred ||
        (Number.isFinite(conversation.lastActivity) && conversation.lastActivity >= cutoff);
      if (!isActive) return false;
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
    }),
  );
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
      if (filter === "starred" && !agent.starred) continue;
      const key = JSON.stringify([sourceKey(agent.source), agent.name]);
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

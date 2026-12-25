import type { PointerEvent as ReactPointerEvent, RefObject } from "react";

import type { Conversation } from "../../lib/app-chat";
import type { AgentSectionStatus, ConversationSection } from "../../lib/app-chat-sidebar";
import type { AgentContextTarget } from "../AgentContextMenu";
import type { ChatContextTarget } from "../ChatContextMenu";

export interface HoveredAgentState {
  key: string;
  machine: string;
  left: number;
  top: number;
}

export interface AgentMachinePopoverHandle {
  show: (next: HoveredAgentState) => void;
  hide: (key?: string) => void;
}

export interface AgentDragState {
  key: string;
  collapsed: boolean;
  rect: { left: number; top: number; width: number; height: number };
  dx: number;
  dy: number;
  previewOrder: string[];
}

export interface SidebarSectionActions {
  sectionRefs: RefObject<Map<string, HTMLElement>>;
  suppressClickKeyRef: RefObject<string | null>;
  hoverPopoverRef: RefObject<AgentMachinePopoverHandle | null>;
  isDraggingAny: () => boolean;
  beginAgentDrag: (
    event: ReactPointerEvent<HTMLElement>,
    sectionKey: string,
    isCollapsed: boolean,
  ) => void;
  setContextTarget: (target: ChatContextTarget | null) => void;
  setAgentContextTarget: (target: AgentContextTarget | null) => void;
  openConversation: (conversation: Conversation) => void;
  openAgent: (source: string | undefined, agent: string) => void;
  newConversationOn: (source: string | undefined, agent: string) => void;
  hideChat: (conversation: Conversation, hidden?: boolean) => Promise<void>;
  loadMore: (source?: string, groupKey?: string) => void;
}

export function agentStatusDotClass(status: AgentSectionStatus): string {
  switch (status) {
    case "needs-answer":
      return "bg-orange-500";
    case "running":
      return "bg-blue-500 motion-safe:animate-pulse";
    case "awaiting":
      return "bg-muted-foreground";
    case "active":
    case "read-only":
    case "unavailable":
      return "bg-muted-foreground/50";
  }
}

export function conversationStatusDotClass(
  conversation: Pick<Conversation, "pendingQuestion" | "running" | "awaiting">,
  { includePendingQuestion = true }: { includePendingQuestion?: boolean } = {},
): string {
  if (includePendingQuestion && conversation.pendingQuestion) return "bg-orange-500";
  if (conversation.running) return "bg-blue-500 motion-safe:animate-pulse";
  if (conversation.awaiting) return "bg-muted-foreground";
  return "bg-muted-foreground/50";
}

export function isContextMenuKey(event: { key: string; shiftKey: boolean }): boolean {
  return event.key === "ContextMenu" || (event.shiftKey && event.key === "F10");
}

export function isPlainPrimaryClick(event: {
  defaultPrevented: boolean;
  button: number;
  metaKey: boolean;
  ctrlKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
}): boolean {
  return (
    !event.defaultPrevented &&
    event.button === 0 &&
    !event.metaKey &&
    !event.ctrlKey &&
    !event.shiftKey &&
    !event.altKey
  );
}

export function sameSection(prev: ConversationSection, next: ConversationSection): boolean {
  if (prev.key !== next.key || prev.label !== next.label) return false;
  if (prev.pages.length !== next.pages.length) return false;
  for (let i = 0; i < prev.pages.length; i += 1) {
    const a = prev.pages[i];
    const b = next.pages[i];
    if (
      a.source !== b.source ||
      a.agent !== b.agent ||
      a.project !== b.project ||
      a.total !== b.total ||
      a.loaded !== b.loaded
    )
      return false;
  }
  const pa = prev.agent;
  const na = next.agent;
  if (Boolean(pa) !== Boolean(na)) return false;
  if (pa && na) {
    if (
      pa.name !== na.name ||
      pa.displayName !== na.displayName ||
      pa.source !== na.source ||
      pa.starred !== na.starred ||
      pa.launchable !== na.launchable ||
      pa.status !== na.status ||
      pa.statusLabel !== na.statusLabel ||
      pa.attentionCount !== na.attentionCount ||
      pa.activeCount !== na.activeCount ||
      (pa.unreadCount ?? 0) !== (na.unreadCount ?? 0) ||
      pa.record?.avatar !== na.record?.avatar
    )
      return false;
  }
  if (prev.conversations.length !== next.conversations.length) return false;
  for (let i = 0; i < prev.conversations.length; i += 1) {
    const a = prev.conversations[i];
    const b = next.conversations[i];
    if (
      a.agent !== b.agent ||
      a.runId !== b.runId ||
      a.source !== b.source ||
      a.title !== b.title ||
      a.lastActivity !== b.lastActivity ||
      a.running !== b.running ||
      a.awaiting !== b.awaiting ||
      a.pendingQuestion !== b.pendingQuestion ||
      a.hidden !== b.hidden ||
      a.starred !== b.starred ||
      a.agentDisplayName !== b.agentDisplayName
    )
      return false;
  }
  return true;
}

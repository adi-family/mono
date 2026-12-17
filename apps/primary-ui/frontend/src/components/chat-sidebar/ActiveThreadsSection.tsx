import { useMemo, useState } from "react";

import type { Conversation } from "../../lib/app-chat";
import { useChatList } from "../../lib/app-chat-list";
import { useChatSelection } from "../../lib/app-chat-selection";
import { activeThreadConversations, conversationAge } from "../../lib/app-chat-sidebar";
import { sameConversation } from "../../lib/app-chat-sources";
import { conversationHref } from "../../lib/app-chat-transcript";
import type { ChatContextTarget } from "../ChatContextMenu";
import type { ActiveThreadItem } from "./ActiveThreadRow";
import { ActiveThreadsView } from "./ActiveThreadsView";
import { conversationStatusDotClass } from "./sidebar-utils";

function activeThreadStatusLabel(conversation: Conversation): string | null {
  if (conversation.pendingQuestion) return "Waiting for answer";
  if (conversation.running) return "Running";
  if (conversation.awaiting) return "Waiting";
  return null;
}

export interface ActiveThreadsSectionProps {
  query: string;
  now: number;
  onOpenContextMenu: (target: ChatContextTarget) => void;
  onDismissMenus: () => void;
}

export function ActiveThreadsSection({
  query,
  now,
  onOpenContextMenu,
  onDismissMenus,
}: ActiveThreadsSectionProps) {
  const { active, group, filter, agentsLoading, newChatAgents, sources, openConversation } =
    useChatSelection();
  const { activeThreads: loadedActiveThreads, hideChat } = useChatList();
  const [collapsed, setCollapsed] = useState(false);

  const noStarredAgents =
    group === "agent" &&
    filter === "starred" &&
    !agentsLoading &&
    !newChatAgents.some((item) => item.starred);

  const activeThreads = useMemo(
    () =>
      group === "agent" && !noStarredAgents
        ? activeThreadConversations(loadedActiveThreads, query, now)
        : [],
    [group, noStarredAgents, loadedActiveThreads, query, now],
  );

  const sourceCount = Number(sources.local) + sources.nodes.length;

  const items = useMemo<ActiveThreadItem[]>(
    () =>
      activeThreads.map((conversation) => {
        const href = conversationHref(conversation);
        const lastActivityDate = new Date(conversation.lastActivity);
        return {
          key: `active:${href}`,
          href,
          title: conversation.title,
          agentLabel: conversation.agentDisplayName ?? conversation.agent,
          machineLabel: sourceCount > 1 ? (conversation.source ?? "This machine") : null,
          statusLabel: activeThreadStatusLabel(conversation),
          statusDotClass: conversationStatusDotClass(conversation),
          age: conversationAge(conversation.lastActivity, now),
          lastActivityIso: lastActivityDate.toISOString(),
          lastActivityTitle: `Last activity: ${lastActivityDate.toLocaleString()}`,
          isActive: sameConversation(conversation, active),
          starred: Boolean(conversation.starred),
          pendingQuestion: Boolean(conversation.pendingQuestion),
          hidden: Boolean(conversation.hidden),
          source: conversation.source ?? "",
          agent: conversation.agent,
          runId: conversation.runId,
        };
      }),
    [activeThreads, active, sourceCount, now],
  );

  return (
    <ActiveThreadsView
      items={items}
      collapsed={collapsed}
      onToggleCollapse={() => setCollapsed((current) => !current)}
      onOpen={(index) => {
        const conversation = activeThreads[index];
        if (conversation) openConversation(conversation);
      }}
      onHide={(index) => {
        const conversation = activeThreads[index];
        if (!conversation) return;
        onDismissMenus();
        void hideChat(conversation);
      }}
      onContextMenu={(index, coords) => {
        const conversation = activeThreads[index];
        if (!conversation) return;
        onOpenContextMenu({ conversation, ...coords });
      }}
    />
  );
}

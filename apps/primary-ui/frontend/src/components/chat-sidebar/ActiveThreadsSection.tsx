import { memo, useCallback, useMemo, useRef, type RefObject } from "react";

import type { Agent, Conversation } from "../../lib/app-chat";
import { conversationAge } from "../../lib/app-chat-sidebar";
import { conversationHref } from "../../lib/app-chat-transcript";
import { agentRunningKey } from "../../lib/custom-chats";
import { useStableList } from "../../lib/local-model-store";
import type { ActiveThreadItem } from "./ActiveThreadRow";
import { ActiveThreadsView } from "./ActiveThreadsView";
import { conversationStatusDotClass, type SidebarSectionActions } from "./sidebar-utils";

function activeThreadStatusLabel(conversation: Conversation): string | null {
  if (conversation.pendingQuestion) return "Waiting for answer";
  if (conversation.running) return "Running";
  if (conversation.awaiting) return "Waiting";
  return null;
}

export interface ActiveThreadsSectionProps {
  activeThreads: Conversation[];
  agentsByKey: ReadonlyMap<string, Agent>;
  activeHref: string | null;
  sourceCount: number;
  now: number;
  showDragSpacer?: boolean;
  showDivider?: boolean;
  conversationUnread?: (agent: string, runId: string, source?: string) => number;
  hasMore?: boolean;
  loadingMore?: boolean;
  onLoadMore?: () => void;
  actionsRef: RefObject<SidebarSectionActions>;
}

export const ActiveThreadsSection = memo(function ActiveThreadsSection({
  activeThreads,
  agentsByKey,
  activeHref,
  sourceCount: _sourceCount,
  now,
  showDragSpacer = false,
  showDivider = false,
  conversationUnread,
  hasMore,
  loadingMore,
  onLoadMore,
  actionsRef,
}: ActiveThreadsSectionProps) {
  const activeThreadsRef = useRef(activeThreads);
  activeThreadsRef.current = activeThreads;

  const rawItems = useMemo<ActiveThreadItem[]>(
    () =>
      activeThreads.map((conversation) => {
        const href = conversationHref(conversation);
        const lastActivityDate = new Date(conversation.lastActivity);
        const matchedAgent = agentsByKey.get(
          agentRunningKey(conversation.agent, conversation.source),
        );
        return {
          key: `active:${href}`,
          href,
          title: conversation.title,
          agentLabel: conversation.agentDisplayName ?? conversation.agent,
          agentAvatar: matchedAgent?.avatar ?? null,
          statusLabel: activeThreadStatusLabel(conversation),
          statusDotClass: conversationStatusDotClass(conversation),
          age: conversationAge(conversation.lastActivity, now),
          lastActivityIso: lastActivityDate.toISOString(),
          lastActivityTitle: `Last activity: ${lastActivityDate.toLocaleString()}`,
          isActive: activeHref !== null && href === activeHref,
          starred: Boolean(conversation.starred),
          running: Boolean(conversation.running),
          pendingQuestion: Boolean(conversation.pendingQuestion),
          hidden: Boolean(conversation.hidden),
          unreadCount: conversationUnread
            ? conversationUnread(conversation.agent, conversation.runId, conversation.source)
            : 0,
          source: conversation.source ?? "",
          agent: conversation.agent,
          runId: conversation.runId,
        };
      }),
    [activeThreads, agentsByKey, activeHref, now, conversationUnread],
  );
  const items = useStableList(rawItems, (item) => item.key);

  const handleOpen = useCallback(
    (index: number) => {
      const conversation = activeThreadsRef.current[index];
      if (conversation) actionsRef.current.openConversation(conversation);
    },
    [actionsRef],
  );

  const handleHide = useCallback(
    (index: number) => {
      const conversation = activeThreadsRef.current[index];
      if (!conversation) return;
      actionsRef.current.setContextTarget(null);
      actionsRef.current.setAgentContextTarget(null);
      void actionsRef.current.hideChat(conversation);
    },
    [actionsRef],
  );

  const handleContextMenu = useCallback(
    (index: number, coords: { x: number; y: number; trigger: HTMLElement }) => {
      const conversation = activeThreadsRef.current[index];
      if (!conversation) return;
      actionsRef.current.setAgentContextTarget(null);
      actionsRef.current.setContextTarget({ conversation, ...coords });
    },
    [actionsRef],
  );

  return (
    <ActiveThreadsView
      items={items}
      showDragSpacer={showDragSpacer}
      showDivider={showDivider}
      hasMore={hasMore}
      loadingMore={loadingMore}
      onLoadMore={onLoadMore}
      onOpen={handleOpen}
      onHide={handleHide}
      onContextMenu={handleContextMenu}
    />
  );
});

import { useEffect, useMemo, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Activity,
  ArrowUpRight,
  LoaderCircle,
  MessageSquare,
  Pencil,
  Sparkles,
} from "lucide-react";
import { Link } from "react-router-dom";

import { formatAdiRef, type KnowledgeAdiRef } from "../../lib/adi-refs";
import { getConversationIndex, savedConversationIndex } from "../../lib/app-chat";
import { newChatHref } from "../../lib/app-chat-model";
import { buildKnowledgeNoteFeedItems } from "../../lib/knowledge-feed";
import type { KnowledgeBaseDto, KnowledgeNoteDto } from "../../lib/knowledge";
import { formatFullTimestamp, formatTimelineStamp } from "../../lib/tasks";
import {
  ConversationCommentCard,
  InlineAgentComposer,
  useSourceAgents,
  type EntityConversationSummary,
} from "../EntityActivityFeed";

const FEED_PAGE_SIZE = 15;

const knowledgeConversationsKey = (source: string | undefined) =>
  ["knowledge-note-conversations", source ?? ""] as const;

export interface KnowledgeNoteActivityFeedProps {
  note: KnowledgeNoteDto;
  noteBase: KnowledgeBaseDto | null;
  noteRef: KnowledgeAdiRef;
  source?: string;
}

/**
 * Comment-thread-style unified activity log + inline `@agent` composer for a knowledge note.
 * Lists note lifecycle events and linked conversations mentioning this note, polls while any
 * run is active, and lets the user ask any agent about the note directly via `@agent <prompt>`.
 */
export function KnowledgeNoteActivityFeed({
  note,
  noteBase,
  noteRef,
  source,
}: KnowledgeNoteActivityFeedProps) {
  const queryClient = useQueryClient();
  const [optimisticConvs, setOptimisticConvs] = useState<EntityConversationSummary[]>([]);
  const [visibleLimit, setVisibleLimit] = useState(FEED_PAGE_SIZE);

  useEffect(() => {
    setOptimisticConvs([]);
    setVisibleLimit(FEED_PAGE_SIZE);
  }, [note.base, note.id, source]);

  const { agents, launchableAgents, agentsByName } = useSourceAgents(source);

  const hasOptimisticRunning = optimisticConvs.some((c) => c.running);

  const conversationsQuery = useQuery({
    queryKey: knowledgeConversationsKey(source),
    // The feed looks for the note in all chats, as one that mentions it may be of any age.
    queryFn: ({ signal }) => getConversationIndex(signal, source, { limit: 5_000 }),
    staleTime: 10_000,
    refetchInterval: (query) => {
      if (hasOptimisticRunning) return 3_000;
      const items = buildKnowledgeNoteFeedItems(
        note,
        query.state.data?.conversations ?? [],
        optimisticConvs,
      );
      return items.some((item) => item.type === "conversation" && item.conversation.running)
        ? 3_000
        : 30_000;
    },
    retry: false,
    initialData: () => savedConversationIndex(source, {})?.data,
    // The saved list has only the newest chats, so however recent it is, it is not the answer.
    initialDataUpdatedAt: 0,
  });

  // Drop optimistic entries once the server index has caught up with them.
  useEffect(() => {
    const serverConvs = conversationsQuery.data?.conversations;
    if (!serverConvs || optimisticConvs.length === 0) return;
    const serverKeys = new Set(serverConvs.map((c) => `${c.agent}:${c.runId}`));
    if (optimisticConvs.some((c) => serverKeys.has(`${c.agent}:${c.run_id}`))) {
      setOptimisticConvs((prev) => prev.filter((c) => !serverKeys.has(`${c.agent}:${c.run_id}`)));
    }
  }, [conversationsQuery.data?.conversations, optimisticConvs]);

  const preferredAgent = noteBase?.level === "agent" ? noteBase.owner : null;
  const newChatUrl = newChatHref(preferredAgent ?? "", source, `${formatAdiRef(noteRef)} `);

  const feedItems = useMemo(
    () =>
      buildKnowledgeNoteFeedItems(
        note,
        conversationsQuery.data?.conversations ?? [],
        optimisticConvs,
      ),
    [note, conversationsQuery.data?.conversations, optimisticConvs],
  );

  const conversationCount = useMemo(
    () => feedItems.filter((item) => item.type === "conversation").length,
    [feedItems],
  );

  const visibleItems = feedItems.slice(0, visibleLimit);
  const remainingCount = Math.max(0, feedItems.length - visibleItems.length);

  return (
    <section
      data-region="knowledge-note-activity"
      aria-label="Note activity and conversations"
      className="flex max-w-[680px] flex-col gap-3"
    >
      {/* Header */}
      <div className="text-muted-foreground flex items-center gap-2">
        <Activity aria-hidden="true" strokeWidth={1.75} className="size-3.5" />
        <h3 className="text-[13px] font-medium">Activity</h3>
        {conversationCount > 0 && (
          <span className="bg-muted text-muted-foreground inline-flex items-center gap-1 rounded-full px-2 py-0.5 font-mono text-[11px] tabular-nums">
            <MessageSquare aria-hidden="true" className="size-2.5" />
            {conversationCount}
          </span>
        )}
        <Link
          to={newChatUrl}
          data-slot="knowledge-new-conversation"
          className="text-muted-foreground hover:text-foreground hover:bg-muted/60 ml-auto inline-flex h-7 items-center gap-1 rounded-md px-2 text-xs transition-colors"
          title="Open a full-page chat prefilled with this knowledge note"
        >
          Open in Chats
          <ArrowUpRight aria-hidden="true" className="size-3" />
        </Link>
      </div>

      {/* Inline @agent comment composer at top */}
      <InlineAgentComposer
        resetKey={`${source ?? ""}:${note.base}/${note.id}`}
        entityRef={noteRef}
        source={source}
        agents={agents}
        launchableAgents={launchableAgents}
        preferredAgent={preferredAgent}
        preferredBadgeLabel="Owner"
        inputLabel="Ask an agent about this knowledge note"
        placeholderForAgent={(agent) =>
          agent
            ? `@${agent} ask about or update this note… (type @ to pick an agent)`
            : "Type @agent and your question…"
        }
        dataSlot="knowledge-comment-composer"
        menuPlacement="below"
        onStarted={(conv) => {
          setOptimisticConvs((prev) => [
            conv,
            ...prev.filter((c) => !(c.agent === conv.agent && c.run_id === conv.run_id)),
          ]);
          void queryClient.invalidateQueries({ queryKey: knowledgeConversationsKey(source) });
        }}
      />

      {/* Reverse-chronological comment-like feed (newest first) */}
      {conversationsQuery.isPending && feedItems.length === 0 ? (
        <div className="text-muted-foreground flex items-center gap-2 py-2 text-xs">
          <LoaderCircle aria-hidden="true" className="size-3.5 motion-safe:animate-spin" />
          Loading activity…
        </div>
      ) : feedItems.length > 0 ? (
        <div className="flex flex-col gap-2.5">
          {visibleItems.map((item) =>
            item.type === "conversation" ? (
              <ConversationCommentCard
                key={item.key}
                conv={item.conversation}
                agent={agentsByName.get(item.conversation.agent)}
                source={source}
                dataSlot="knowledge-conversation-link"
                onStopped={() => {
                  setOptimisticConvs((prev) =>
                    prev.map((c) =>
                      c.agent === item.conversation.agent && c.run_id === item.conversation.run_id
                        ? { ...c, running: false }
                        : c,
                    ),
                  );
                  void queryClient.invalidateQueries({
                    queryKey: knowledgeConversationsKey(source),
                  });
                }}
              />
            ) : (
              <div
                key={item.key}
                className="text-muted-foreground grid grid-cols-[16px_minmax(0,1fr)_auto] items-center gap-2.5 px-1 py-0.5 text-xs"
              >
                {item.kind === "created" ? (
                  <Sparkles aria-hidden="true" className="size-3.5 shrink-0" />
                ) : (
                  <Pencil aria-hidden="true" className="size-3.5 shrink-0" />
                )}
                <span className="leading-snug">{item.what}</span>
                <span
                  className="text-muted-foreground/80 font-mono text-[11px] tabular-nums"
                  title={formatFullTimestamp(item.at)}
                >
                  {formatTimelineStamp(item.at)}
                </span>
              </div>
            ),
          )}
          {remainingCount > 0 && (
            <button
              type="button"
              onClick={() => setVisibleLimit((prev) => prev + FEED_PAGE_SIZE)}
              className="border-border text-muted-foreground hover:bg-muted/50 hover:text-foreground mt-1 self-center rounded-md border px-3 py-1.5 text-xs font-medium transition-colors"
            >
              Show more ({remainingCount} remaining)
            </button>
          )}
        </div>
      ) : (
        <p className="text-muted-foreground py-1 text-xs">No activity recorded yet</p>
      )}
    </section>
  );
}

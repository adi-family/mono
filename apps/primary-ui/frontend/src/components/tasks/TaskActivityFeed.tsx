import { useEffect, useMemo, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import {
  Activity,
  ArrowUpRight,
  CheckCircle2,
  ListTree,
  LoaderCircle,
  MessageSquare,
  MessageSquareText,
  Pencil,
  Sparkles,
  Trash2,
} from "lucide-react";
import { Link } from "react-router-dom";

import { ChatMarkdown } from "../ChatMarkdown";
import type { TaskAdiRef } from "../../lib/adi-refs";
import { conversationHref } from "../../lib/app-chat-transcript";
import {
  addTaskComment,
  buildTaskFeedItems,
  deleteTaskComment,
  formatFullTimestamp,
  formatTimelineStamp,
  parseAssignees,
  taskConversationsKey,
  taskDetailKey,
  tasksWorkspaceKey,
  wholeTaskKey,
  type TaskActivity,
  type TaskComment,
  type TaskConversation,
  type TaskRow,
} from "../../lib/tasks";
import {
  ConversationCommentCard,
  InlineAgentComposer,
  useSourceAgents,
} from "../EntityActivityFeed";

const FEED_PAGE_SIZE = 15;

function ActivityEventIcon({ kind }: { kind: string }) {
  switch (kind) {
    case "created":
      return <Sparkles aria-hidden="true" className="size-3.5 shrink-0" />;
    case "subtask":
      return <ListTree aria-hidden="true" className="size-3.5 shrink-0" />;
    case "message":
      return <MessageSquare aria-hidden="true" className="size-3.5 shrink-0" />;
    case "status":
      return <CheckCircle2 aria-hidden="true" className="size-3.5 shrink-0" />;
    default:
      return <Pencil aria-hidden="true" className="size-3.5 shrink-0" />;
  }
}

export interface TaskActivityFeedProps {
  row: TaskRow;
  taskRef: TaskAdiRef;
  source?: string;
  conversations: readonly TaskConversation[];
  activity: readonly TaskActivity[];
  comments?: readonly TaskComment[];
  detailLoading: boolean;
  newChatUrl: string;
  onOpenSubtask: (id: string) => void;
}

/**
 * Comment-thread-style unified task activity log + inline `@agent` prompt composer.
 * Shows lifecycle events, comments, and rich conversation cards in reverse-chronological order,
 * lets the user kick off a new linked conversation via `@agent <prompt>` or post a comment,
 * and polls while runs are active.
 */
export function TaskActivityFeed({
  row,
  taskRef,
  source,
  conversations,
  activity,
  comments = [],
  detailLoading,
  newChatUrl,
  onOpenSubtask,
}: TaskActivityFeedProps) {
  const queryClient = useQueryClient();
  const [optimisticConvs, setOptimisticConvs] = useState<TaskConversation[]>([]);
  const [deletingCommentId, setDeletingCommentId] = useState<string | null>(null);
  const [visibleLimit, setVisibleLimit] = useState(FEED_PAGE_SIZE);

  useEffect(() => {
    setOptimisticConvs([]);
    setVisibleLimit(FEED_PAGE_SIZE);
  }, [row.id, source]);

  const { agents, launchableAgents, agentsByName } = useSourceAgents(source);

  const feedItems = useMemo(
    () => buildTaskFeedItems(conversations, activity, optimisticConvs, comments),
    [conversations, activity, optimisticConvs, comments],
  );
  const conversationCount = useMemo(
    () => feedItems.filter((item) => item.type === "conversation").length,
    [feedItems],
  );
  const commentCount = comments.length;
  const hasRunning = useMemo(
    () => feedItems.some((item) => item.type === "conversation" && item.conversation.running),
    [feedItems],
  );

  // Poll task detail while any linked conversation is running so cards settle once finished.
  useEffect(() => {
    if (!hasRunning) return;
    const timer = window.setInterval(() => {
      void queryClient.invalidateQueries({ queryKey: taskDetailKey(source, row.id) });
    }, 3_000);
    return () => window.clearInterval(timer);
  }, [hasRunning, queryClient, row.id, source]);

  const visibleItems = feedItems.slice(0, visibleLimit);
  const remainingCount = Math.max(0, feedItems.length - visibleItems.length);

  async function handleAddNote(noteText: string) {
    await addTaskComment(source, row.id, noteText);
    void queryClient.invalidateQueries({ queryKey: tasksWorkspaceKey(source) });
    void queryClient.invalidateQueries({ queryKey: taskDetailKey(source, row.id) });
    // A comment moves the task's `updated_at`, and an edit waits for a read as recent as the list.
    void queryClient.invalidateQueries({ queryKey: wholeTaskKey(source, row.id) });
  }

  async function handleDeleteComment(commentId: string) {
    setDeletingCommentId(commentId);
    try {
      await deleteTaskComment(source, row.id, commentId);
      void queryClient.invalidateQueries({ queryKey: taskDetailKey(source, row.id) });
    } finally {
      setDeletingCommentId((cur) => (cur === commentId ? null : cur));
    }
  }

  return (
    <section
      data-region="task-activity"
      aria-label="Task activity and conversations"
      className="flex flex-col gap-3"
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
        {commentCount > 0 && (
          <span className="bg-muted text-muted-foreground inline-flex items-center gap-1 rounded-full px-2 py-0.5 font-mono text-[11px] tabular-nums">
            <MessageSquareText aria-hidden="true" className="size-2.5" />
            {commentCount}
          </span>
        )}
        <Link
          to={newChatUrl}
          data-slot="task-new-conversation"
          className="text-muted-foreground hover:text-foreground hover:bg-muted/60 ml-auto inline-flex h-7 items-center gap-1 rounded-md px-2 text-xs transition-colors"
          title="Open a full-page chat prefilled with this task"
        >
          Open in Chats
          <ArrowUpRight aria-hidden="true" className="size-3" />
        </Link>
      </div>

      {/* Inline @agent comment composer + plain note mode at top */}
      <InlineAgentComposer
        resetKey={`${source ?? ""}:${row.id}`}
        entityRef={taskRef}
        source={source}
        agents={agents}
        launchableAgents={launchableAgents}
        preferredAgent={
          parseAssignees(row.assignee).find((name) => agentsByName.has(name)) ??
          parseAssignees(row.assignee)[0] ??
          row.assignee
        }
        preferredBadgeLabel="Assignee"
        inputLabel="Ask an agent about this task"
        placeholderForAgent={(agent) =>
          agent
            ? `@${agent} what can we do next? (type @ to pick an agent)`
            : "Type @agent and your question…"
        }
        notePlaceholder="Add a comment to this task (no agent run)…"
        dataSlot="task-comment-composer"
        menuPlacement="below"
        onAddNote={handleAddNote}
        onStarted={(conv) => {
          const full: TaskConversation = {
            ...conv,
            turn_count: conv.turn_count ?? 1,
          };
          setOptimisticConvs((prev) => [
            full,
            ...prev.filter((c) => !(c.agent === full.agent && c.run_id === full.run_id)),
          ]);
          void queryClient.invalidateQueries({ queryKey: taskDetailKey(source, row.id) });
          void queryClient.invalidateQueries({ queryKey: taskConversationsKey(source) });
          void queryClient.invalidateQueries({ queryKey: tasksWorkspaceKey(source) });
        }}
      />

      {/* Reverse-chronological comment-like feed (newest first) */}
      {detailLoading && feedItems.length === 0 ? (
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
                dataSlot="task-conversation-link"
                onStopped={() => {
                  setOptimisticConvs((prev) =>
                    prev.map((c) =>
                      c.agent === item.conversation.agent && c.run_id === item.conversation.run_id
                        ? { ...c, running: false }
                        : c,
                    ),
                  );
                  void queryClient.invalidateQueries({ queryKey: taskDetailKey(source, row.id) });
                  void queryClient.invalidateQueries({ queryKey: taskConversationsKey(source) });
                  void queryClient.invalidateQueries({ queryKey: tasksWorkspaceKey(source) });
                }}
              />
            ) : item.type === "comment" ? (
              <article
                key={item.key}
                data-slot="task-comment-card"
                className="border-border/80 bg-card/60 rounded-lg border px-3 py-2.5 text-xs"
              >
                <div className="text-muted-foreground mb-1.5 flex items-center gap-2">
                  <MessageSquareText aria-hidden="true" className="size-3.5 shrink-0" />
                  <span className="text-foreground font-medium">
                    {item.comment.author?.trim() || "Comment"}
                  </span>
                  <span className="font-mono text-[11px] opacity-70">{item.comment.id}</span>
                  <span
                    className="ml-auto font-mono text-[11px] tabular-nums"
                    title={formatFullTimestamp(item.comment.created_at)}
                  >
                    {formatTimelineStamp(item.comment.created_at)}
                  </span>
                  <button
                    type="button"
                    onClick={() => void handleDeleteComment(item.comment.id)}
                    disabled={deletingCommentId === item.comment.id}
                    aria-label={`Delete comment ${item.comment.id}`}
                    className="text-muted-foreground/70 hover:text-destructive inline-flex size-5 items-center justify-center rounded transition-colors disabled:opacity-40"
                    title="Delete comment"
                  >
                    <Trash2 aria-hidden="true" className="size-3" />
                  </button>
                </div>
                <div className="text-foreground text-[13px] leading-relaxed">
                  <ChatMarkdown source={source}>{item.comment.body}</ChatMarkdown>
                </div>
              </article>
            ) : (
              <div
                key={item.key}
                className="text-muted-foreground grid grid-cols-[16px_minmax(0,1fr)_auto] items-center gap-2.5 px-1 py-0.5 text-xs"
              >
                <ActivityEventIcon kind={item.event.kind} />
                {item.event.agent && item.event.run_id ? (
                  <Link
                    to={conversationHref({
                      agent: item.event.agent,
                      runId: item.event.run_id,
                      source,
                    })}
                    className="hover:text-foreground truncate leading-snug underline-offset-2 hover:underline"
                  >
                    {item.event.what}
                  </Link>
                ) : item.event.related_task_id ? (
                  <button
                    type="button"
                    onClick={() => onOpenSubtask(item.event.related_task_id!)}
                    className="hover:text-foreground truncate text-left leading-snug underline-offset-2 hover:underline"
                  >
                    {item.event.what}
                  </button>
                ) : (
                  <span className="leading-snug">{item.event.what}</span>
                )}
                <span
                  className="text-muted-foreground/80 font-mono text-[11px] tabular-nums"
                  title={formatFullTimestamp(item.event.at)}
                >
                  {formatTimelineStamp(item.event.at)}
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

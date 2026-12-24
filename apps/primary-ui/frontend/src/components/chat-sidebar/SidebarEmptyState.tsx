import type { ReactNode } from "react";
import { Link } from "react-router-dom";

import type { ConversationFilter, ConversationGroup } from "../../lib/app-chat-sidebar";
import { useChatThread } from "../../lib/app-chat-thread";

function SidebarRetryButton() {
  const { refresh } = useChatThread();
  return (
    <button
      type="button"
      className="focus-visible:ring-ring rounded underline underline-offset-4 outline-none focus-visible:ring-2"
      onClick={refresh}
    >
      Retry
    </button>
  );
}

export function SidebarEmptyState({
  isLoading,
  conversationCount,
  hasQuery,
  indexFailing,
  filter,
  group,
  onOpenFindAgent,
  onChangeFilter,
}: {
  isLoading: boolean;
  conversationCount: number;
  hasQuery: boolean;
  indexFailing: boolean;
  filter: ConversationFilter;
  group: ConversationGroup;
  onOpenFindAgent: () => void;
  onChangeFilter: () => void;
}) {
  // A machine that never answered is loading again at every poll.
  const loading = isLoading && !indexFailing;
  let message: ReactNode;
  if (loading && conversationCount === 0) {
    message = "Loading conversations…";
  } else if (hasQuery) {
    message = "No conversations match your search.";
  } else if (indexFailing) {
    message = "Conversations are unavailable.";
  } else if (filter === "starred" && group === "agent") {
    message = (
      <>
        No agents starred yet,{" "}
        <button
          type="button"
          data-slot="app-empty-find-agent"
          className="text-foreground focus-visible:ring-ring rounded underline underline-offset-4 outline-none focus-visible:ring-2"
          onClick={onOpenFindAgent}
        >
          find an agent
        </button>
        .
      </>
    );
  } else if (filter === "all") {
    message = "No conversations yet. Start a new chat.";
  } else {
    message = "No sessions match this filter.";
  }

  return (
    <p
      className="text-muted-foreground px-2 py-3 text-xs leading-relaxed"
      role={loading ? "status" : undefined}
    >
      {message}
      {!hasQuery && indexFailing && (
        <span className="mt-1 flex flex-wrap gap-x-3">
          <SidebarRetryButton />
          <Link
            to="/events"
            data-slot="app-chat-open-event-log"
            className="focus-visible:ring-ring rounded underline underline-offset-4 outline-none focus-visible:ring-2"
          >
            Open event log
          </Link>
        </span>
      )}
      {!loading && !hasQuery && !indexFailing && filter !== "all" && (
        <button
          type="button"
          className="focus-visible:ring-ring mt-1 block rounded underline underline-offset-4 outline-none focus-visible:ring-2"
          onClick={onChangeFilter}
        >
          Change filter
        </button>
      )}
    </p>
  );
}

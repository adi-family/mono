import type { ReactNode } from "react";

import type { ConversationFilter, ConversationGroup } from "../../lib/app-chat-sidebar";
import { useChatThread } from "../../lib/app-chat-thread";
import { setEventLogOpen } from "../../lib/event-log";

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
  let message: ReactNode;
  if (isLoading && conversationCount === 0) {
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
      role={isLoading ? "status" : undefined}
    >
      {message}
      {!isLoading && !hasQuery && indexFailing && (
        <span className="mt-1 flex flex-wrap gap-x-3">
          <SidebarRetryButton />
          <button
            type="button"
            data-slot="app-chat-open-event-log"
            className="focus-visible:ring-ring rounded underline underline-offset-4 outline-none focus-visible:ring-2"
            onClick={() => setEventLogOpen(true)}
          >
            Open event log
          </button>
        </span>
      )}
      {!isLoading && !hasQuery && !indexFailing && filter !== "all" && (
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

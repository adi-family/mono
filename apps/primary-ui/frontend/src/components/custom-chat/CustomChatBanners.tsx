import { Link } from "react-router-dom";
import { AlertCircle, ArrowUpRight, HelpCircle } from "lucide-react";

import { Button } from "@design-system/ui";

import { conversationHref } from "../../lib/app-chat-transcript";
import { agentRunningKey, type CustomChatPendingQuestion } from "../../lib/custom-chats";

export function CustomChatBanners({
  source,
  showRefreshError,
  roomErrorText,
  onRetryRefresh,
  syncErrors,
  pendingQuestions,
}: {
  source?: string;
  showRefreshError: boolean;
  roomErrorText: string;
  onRetryRefresh: () => void;
  syncErrors: readonly string[];
  pendingQuestions: readonly CustomChatPendingQuestion[];
}) {
  return (
    <>
      {showRefreshError && (
        <div
          role="alert"
          className="border-destructive/30 bg-destructive/8 text-destructive flex shrink-0 items-center justify-between gap-2 border-b px-4 py-1.5 text-xs"
        >
          <span className="flex min-w-0 items-center gap-1.5">
            <AlertCircle aria-hidden="true" className="size-3.5 shrink-0" />
            <span className="truncate">Could not refresh chat: {roomErrorText}</span>
          </span>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="h-6 px-2 text-xs"
            onClick={onRetryRefresh}
          >
            Retry
          </Button>
        </div>
      )}

      {syncErrors.length > 0 && (
        <div
          role="status"
          className="border-amber-500/30 bg-amber-500/10 text-amber-800 dark:text-amber-300 flex shrink-0 items-center gap-2 border-b px-4 py-1.5 text-xs"
        >
          <AlertCircle aria-hidden="true" className="size-3.5 shrink-0" />
          <span className="min-w-0 flex-1 truncate">
            Some remote agents could not be reached: {syncErrors.join("; ")}
          </span>
        </div>
      )}

      {pendingQuestions.length > 0 && (
        <div className="border-orange-500/30 bg-orange-500/10 text-orange-800 dark:text-orange-200 flex shrink-0 flex-wrap items-center gap-2 border-b px-4 py-1.5 text-xs">
          <HelpCircle aria-hidden="true" className="size-3.5 shrink-0" />
          <span className="font-medium">Needs input:</span>
          {pendingQuestions.map((pq) => {
            const href = conversationHref({
              agent: pq.agent,
              runId: pq.run_id,
              ...((pq.source ?? source) ? { source: pq.source ?? source } : {}),
            });
            const handle = agentRunningKey(pq.agent, pq.source);
            return (
              <Link
                key={`${handle}:${pq.run_id}`}
                to={href}
                className="border-orange-500/40 bg-background/70 hover:bg-background inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-medium transition-colors"
              >
                <span>@{handle}</span>
                {pq.headline && (
                  <span className="max-w-48 truncate font-normal opacity-80">· {pq.headline}</span>
                )}
                <ArrowUpRight aria-hidden="true" className="size-3" />
              </Link>
            );
          })}
        </div>
      )}
    </>
  );
}

import { memo, useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { AlertCircle, ArrowUpRight, HelpCircle } from "lucide-react";

import { Button, cn } from "@design-system/ui";

import { conversationHref } from "../../lib/app-chat-transcript";
import { agentRunningKey, type CustomChatPendingQuestion } from "../../lib/custom-chats";
import {
  cancelEscalation,
  fetchEscalation,
  type Escalation,
  type EscalationStatus,
} from "../../lib/escalations";

function escalationStatusLabel(status: EscalationStatus): string {
  switch (status) {
    case "open":
      return "Waiting for reply";
    case "resolved":
      return "Resolved";
    case "rejected":
      return "Rejected";
    case "timed_out":
      return "Timed out";
    case "cancelled":
      return "Cancelled";
  }
}

function escalationDotClass(status: EscalationStatus): string {
  switch (status) {
    case "open":
      return "bg-amber-500";
    case "resolved":
      return "bg-emerald-500";
    case "rejected":
    case "timed_out":
      return "bg-destructive";
    case "cancelled":
      return "bg-muted-foreground/60";
  }
}

export const CustomChatBanners = memo(function CustomChatBanners({
  source,
  escalationId,
  showRefreshError,
  roomErrorText,
  onRetryRefresh,
  syncErrors,
  pendingQuestions,
}: {
  source?: string;
  escalationId?: string;
  showRefreshError: boolean;
  roomErrorText: string;
  onRetryRefresh: () => void;
  syncErrors: readonly string[];
  pendingQuestions: readonly CustomChatPendingQuestion[];
}) {
  const [escalation, setEscalation] = useState<Escalation | null>(null);
  const [cancelling, setCancelling] = useState(false);

  useEffect(() => {
    if (!escalationId) {
      setEscalation(null);
      return;
    }
    let active = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const poll = async () => {
      const detail = await fetchEscalation(escalationId, source);
      if (!active) return;
      setEscalation(detail?.escalation ?? null);
      if (detail?.escalation.status === "open") {
        timer = setTimeout(() => void poll(), 5000);
      }
    };
    void poll();
    return () => {
      active = false;
      if (timer) clearTimeout(timer);
    };
  }, [escalationId, source]);

  const handleCancelEscalation = async () => {
    if (!escalation || escalation.status !== "open" || cancelling) return;
    setCancelling(true);
    try {
      const updated = await cancelEscalation(escalation.id, "Cancelled from chat", source);
      setEscalation(updated);
    } finally {
      setCancelling(false);
    }
  };

  return (
    <>
      {escalation && (
        <div
          data-slot="escalation-status-strip"
          className="border-border bg-muted/30 flex shrink-0 flex-col gap-1.5 border-b px-4 py-2 text-xs"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2">
              <span className="inline-flex items-center gap-1.5 font-medium">
                <span
                  aria-hidden="true"
                  className={cn(
                    "inline-block size-1.5 rounded-full",
                    escalationDotClass(escalation.status),
                  )}
                />
                {escalationStatusLabel(escalation.status)}
              </span>
              <span className="text-muted-foreground font-mono text-[11px]">{escalation.id}</span>
              <span className="text-muted-foreground">
                To <span className="text-foreground">{escalation.recipient}</span>
                {escalation.handler_agent ? (
                  <>
                    {" · "}Handler{" "}
                    <span className="text-foreground">{escalation.handler_agent}</span>
                  </>
                ) : null}
              </span>
            </div>
            {escalation.status === "open" && (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="h-6 px-2 text-xs"
                disabled={cancelling}
                disabledReason="Cancelling escalation…"
                onClick={() => void handleCancelEscalation()}
              >
                {cancelling ? "Cancelling…" : "Cancel escalation"}
              </Button>
            )}
          </div>
          {escalation.criteria && escalation.status === "open" && (
            <p className="text-muted-foreground">
              <span className="text-foreground/80 font-medium">Required:</span>{" "}
              {escalation.criteria}
            </p>
          )}
          {escalation.status !== "open" && escalation.resolution_summary && (
            <p className="text-muted-foreground">
              <span className="text-foreground/80 font-medium">
                {escalation.resolution_outcome ?? escalation.status}:
              </span>{" "}
              {escalation.resolution_summary}
            </p>
          )}
          {escalation.status !== "open" && escalation.resolution_payload !== undefined && (
            <pre className="border-border bg-background/60 text-foreground/90 max-h-28 overflow-auto rounded border px-2.5 py-1.5 font-mono text-[11px]">
              {JSON.stringify(escalation.resolution_payload, null, 2)}
            </pre>
          )}
        </div>
      )}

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
});

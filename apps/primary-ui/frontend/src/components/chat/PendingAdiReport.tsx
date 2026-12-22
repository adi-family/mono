import { useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { Bug, Lightbulb, LoaderCircle, MessageSquarePlus, Send, X } from "lucide-react";
import { Badge, Button } from "@design-system/ui";

import { approveAdiReport, declineAdiReport } from "../../lib/agents";
import type { AgentAwait } from "../../lib/app-chat";
import { chatQueryKeys } from "../../lib/app-chat-queries";

export interface PendingAdiReportProps {
  item: AgentAwait;
  agent: string;
  runId: string;
  source?: string;
}

function kindMeta(kind: string) {
  switch (kind.toLowerCase()) {
    case "bug":
      return { label: "Bug report", Icon: Bug, variant: "warning" as const };
    case "feature":
      return { label: "Feature request", Icon: Lightbulb, variant: "outline" as const };
    default:
      return { label: "Feedback", Icon: MessageSquarePlus, variant: "outline" as const };
  }
}

export function PendingAdiReport({ item, agent, runId, source }: PendingAdiReportProps) {
  const report = item.adiReport;
  const queryClient = useQueryClient();
  const [busy, setBusy] = useState<"approve" | "decline" | null>(null);
  const [error, setError] = useState<string | null>(null);

  if (!report) return null;

  const { label, Icon, variant } = kindMeta(report.kind);

  async function handleAction(action: "approve" | "decline") {
    if (busy !== null) return;
    setBusy(action);
    setError(null);
    try {
      if (action === "approve") {
        await approveAdiReport(agent, runId, item.id, source);
      } else {
        await declineAdiReport(agent, runId, item.id, source);
      }
      await queryClient.invalidateQueries({ queryKey: chatQueryKeys.all });
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setBusy(null);
    }
  }

  return (
    <div
      data-slot="chat-adi-report-confirm"
      className="border-border border-t-brand bg-card mb-2 space-y-2.5 rounded-lg border border-t-2 px-3.5 py-3 text-sm"
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex flex-wrap items-center gap-1.5">
            <Icon aria-hidden="true" className="text-muted-foreground size-3.5 shrink-0" />
            <span className="font-medium text-foreground">Confirm sending report to ADI</span>
            <Badge variant={variant}>{label}</Badge>
            {report.severity && (
              <Badge variant="outline" className="text-[11px]">
                {report.severity}
              </Badge>
            )}
            {report.component && (
              <Badge variant="muted" className="font-mono text-[11px]">
                {report.component}
              </Badge>
            )}
          </div>
          <p className="font-medium text-foreground">{report.title}</p>
        </div>
      </div>

      <p className="text-muted-foreground max-h-40 overflow-y-auto whitespace-pre-wrap wrap-anywhere text-xs leading-relaxed">
        {report.description}
      </p>

      {report.context && (
        <pre className="bg-muted/50 text-muted-foreground max-h-28 overflow-auto rounded-md border px-2.5 py-1.5 font-mono text-[11px]">
          {report.context}
        </pre>
      )}

      {error && (
        <p role="alert" className="text-destructive text-xs">
          {error}
        </p>
      )}

      <div className="flex flex-wrap items-center justify-end gap-1.5 pt-0.5">
        <Button
          type="button"
          size="sm"
          variant="ghost"
          disabled={busy !== null}
          disabledReason="Processing confirmation…"
          onClick={() => void handleAction("decline")}
        >
          {busy === "decline" ? (
            <LoaderCircle aria-hidden="true" className="size-3.5 animate-spin" />
          ) : (
            <X aria-hidden="true" className="size-3.5" />
          )}
          {busy === "decline" ? "Declining…" : "Decline"}
        </Button>
        <Button
          type="button"
          variant="brand"
          size="sm"
          disabled={busy !== null}
          disabledReason="Processing confirmation…"
          onClick={() => void handleAction("approve")}
        >
          {busy === "approve" ? (
            <LoaderCircle aria-hidden="true" className="size-3.5 animate-spin" />
          ) : (
            <Send aria-hidden="true" className="size-3.5" />
          )}
          {busy === "approve" ? "Sending…" : "Send report"}
        </Button>
      </div>
    </div>
  );
}

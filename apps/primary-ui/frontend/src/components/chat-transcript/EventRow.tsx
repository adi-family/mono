import {
  Activity as ActivityIcon,
  Archive,
  ArrowUpRight,
  BookOpen,
  Bot,
  CircleCheck,
  CircleX,
  ListTree,
  Play,
  RotateCcw,
  Square,
  Timer,
  Trash2,
  Workflow,
} from "lucide-react";

import type { ConversationRef } from "../../lib/app-chat";
import type { EventStep } from "../../lib/app-chat-transcript";

export function metaString(meta: Record<string, unknown> | undefined, key: string): string | null {
  const value = meta?.[key];
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed || null;
}

export function formatUnixTime(unix: number): string {
  const d = new Date(unix * 1000);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

export function EventRow({
  step,
  conversation,
  onOpenConversation,
  inline = false,
}: {
  step: EventStep;
  conversation: ConversationRef;
  onOpenConversation: (ref: ConversationRef) => void;
  /** True when rendered inside an expanded compacted actions group (matches tool call rows without a left rule). */
  inline?: boolean;
}) {
  const meta = step.metadata;
  const iconClass = "text-muted-foreground size-3.5 shrink-0";
  let icon = <ActivityIcon aria-hidden="true" className={iconClass} />;
  let detail: string | null = null;
  let targetRef: ConversationRef | null = null;

  switch (step.type) {
    case "turn.started": {
      icon = <Play aria-hidden="true" className={iconClass} />;
      const unix = typeof meta?.unix === "number" ? meta.unix : null;
      detail = unix !== null ? formatUnixTime(unix) : metaString(meta, "at");
      break;
    }
    case "agent.started": {
      icon = <Bot aria-hidden="true" className={iconClass} />;
      const agent = metaString(meta, "agent");
      const runId = metaString(meta, "run_id");
      detail = runId ?? metaString(meta, "session");
      if (agent && runId) {
        targetRef = {
          agent,
          runId,
          ...(conversation.source ? { source: conversation.source } : {}),
        };
      }
      break;
    }
    case "agent.created":
    case "agent.updated":
      icon = <Bot aria-hidden="true" className={iconClass} />;
      break;
    case "agent.stopped":
      icon = <Square aria-hidden="true" className={iconClass} />;
      break;
    case "agent.deleted":
      icon = <Trash2 aria-hidden="true" className={iconClass} />;
      break;
    case "await.registered":
      icon = <Timer aria-hidden="true" className={iconClass} />;
      detail = metaString(meta, "id");
      break;
    case "workflow.started":
    case "workflow.created":
    case "workflow.enabled":
    case "workflow.disabled":
      icon = <Workflow aria-hidden="true" className={iconClass} />;
      detail = metaString(meta, "run_key");
      break;
    case "task.created":
    case "task.updated":
    case "task.completed":
    case "task.gave_up":
    case "task.archived":
    case "task.reopened":
    case "task.deleted": {
      const taskIcons: Record<string, typeof ListTree> = {
        "task.completed": CircleCheck,
        "task.gave_up": CircleX,
        "task.archived": Archive,
        "task.reopened": RotateCcw,
        "task.deleted": Trash2,
      };
      const TaskIcon = taskIcons[step.type] ?? ListTree;
      icon = <TaskIcon aria-hidden="true" className={iconClass} />;
      detail = metaString(meta, "id");
      break;
    }
    case "knowledge.created":
    case "knowledge.updated":
    case "knowledge.base_created":
      icon = <BookOpen aria-hidden="true" className={iconClass} />;
      detail = metaString(meta, "id") ?? metaString(meta, "base");
      break;
    case "knowledge.deleted":
    case "knowledge.base_deleted":
      icon = <Trash2 aria-hidden="true" className={iconClass} />;
      detail = metaString(meta, "id") ?? metaString(meta, "base");
      break;
  }

  const content = (
    <>
      {icon}
      <span className="truncate">{step.name}</span>
      {detail && (
        <span className="text-muted-foreground ml-auto shrink-0 pl-3 font-mono text-[11px]">
          {detail}
        </span>
      )}
      {targetRef && <ArrowUpRight aria-hidden="true" className={iconClass} />}
    </>
  );

  const baseClass = inline
    ? "text-muted-foreground flex w-full min-w-0 items-center gap-1.5 py-1 text-xs leading-5"
    : "border-border text-muted-foreground flex w-full items-center gap-2 border-l-2 py-1 pl-3 pr-2 text-xs";

  if (targetRef) {
    const ref = targetRef;
    return (
      <button
        type="button"
        data-slot="app-chat-event"
        data-type={step.type}
        className={`${baseClass} ${inline ? "hover:text-foreground rounded-sm" : "hover:bg-muted/50 hover:text-foreground rounded-r"} focus-visible:ring-ring/50 text-left transition-colors outline-none focus-visible:ring-2`}
        onClick={() => onOpenConversation(ref)}
      >
        {content}
      </button>
    );
  }

  return (
    <div data-slot="app-chat-event" data-type={step.type} className={baseClass}>
      {content}
    </div>
  );
}

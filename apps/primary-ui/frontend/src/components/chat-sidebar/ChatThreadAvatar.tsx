import { memo } from "react";
import { MessageSquare } from "lucide-react";

import { cn } from "@design-system/ui";

import { AgentAvatar } from "../AgentAvatar";

/** Chat icon tile with a mini agent avatar badged on its bottom-right corner so threads read distinctly from agent rows. */
export const ChatThreadAvatar = memo(function ChatThreadAvatar({
  agentAvatar,
  source,
  active = false,
  className,
}: {
  agentAvatar?: string | null;
  source?: string;
  active?: boolean;
  className?: string;
}) {
  return (
    <span
      data-slot="app-chat-thread-avatar"
      aria-hidden="true"
      className={cn("relative flex size-8 shrink-0 items-center justify-center", className)}
    >
      <span
        className={cn(
          "border-border/60 flex size-8 items-center justify-center rounded-lg border transition-colors",
          active
            ? "bg-foreground/10 text-foreground"
            : "bg-foreground/5 text-muted-foreground group-hover:text-foreground",
        )}
      >
        <MessageSquare className="size-4 -translate-x-0.5 -translate-y-0.5" strokeWidth={1.5} />
      </span>
      <AgentAvatar
        avatar={agentAvatar}
        source={source}
        size="2xs"
        data-slot="app-chat-thread-agent-badge"
        className="ring-background absolute -right-0.5 -bottom-0.5 ring-2"
      />
    </span>
  );
});

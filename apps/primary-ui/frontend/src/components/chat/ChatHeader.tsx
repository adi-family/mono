import { ArrowLeft, Bell, BellRing, LoaderCircle, SlidersHorizontal, Square } from "lucide-react";
import { Link } from "react-router-dom";
import { Button } from "@design-system/ui";

import type { Agent, ConversationRef } from "../../lib/app-chat";
import { useExpertMode } from "../../lib/expert-mode";
import { useChatNotifications } from "../../lib/notifications";
import { AgentAvatar } from "../AgentAvatar";
import { ChatTitle } from "../ChatTitle";

export interface ChatHeaderProps {
  selectionKey: string;
  title: string;
  active: ConversationRef | null;
  selected: Agent | undefined;
  activeAgent: Agent | undefined;
  starred: boolean;
  running: boolean;
  isStopping: boolean;
  onRename: (conversation: ConversationRef, title: string) => Promise<void>;
  onStar: (conversation: ConversationRef, starred: boolean) => Promise<void>;
  onStop: () => void;
  onOpenTools?: () => void;
}

export function ChatHeader({
  selectionKey,
  title,
  active,
  selected,
  activeAgent,
  starred,
  running,
  isStopping,
  onRename,
  onStar,
  onStop,
  onOpenTools,
}: ChatHeaderProps) {
  const notifications = useChatNotifications();
  const expertMode = useExpertMode();
  return (
    <header className="flex min-w-0 shrink-0 items-center justify-between gap-3 border-b px-3 py-2 sm:px-4">
      <Button asChild variant="ghost" size="icon" className="shrink-0 md:hidden">
        <Link to="/chats" aria-label="Back to chats">
          <ArrowLeft aria-hidden="true" className="size-5" />
        </Link>
      </Button>
      {(active || selected) && (
        <AgentAvatar
          avatar={activeAgent?.avatar}
          source={active ? active.source : selected?.source}
          size="md"
        />
      )}
      <div className="min-w-0 flex-1">
        <ChatTitle
          key={selectionKey}
          title={title}
          conversation={active}
          onRename={onRename}
          starred={starred}
          onStar={onStar}
        />
        {active ? (
          <p className="text-muted-foreground mt-0.5 truncate text-xs">
            {active.agent}
            {active.source ? ` · ${active.source}` : ""}
          </p>
        ) : (
          selected && (
            <p className="text-muted-foreground mt-0.5 truncate text-xs">
              New thread{selected.source ? ` · ${selected.source}` : ""}
            </p>
          )
        )}
      </div>
      <div className="flex shrink-0 items-center gap-1">
        {expertMode.enabled && active && onOpenTools && (
          <Button
            type="button"
            size="icon"
            variant="ghost"
            aria-label="Conversation tools (goals, review, tokens, prompt, timeline, terminal)"
            title="Conversation tools (goals, review, tokens, prompt, timeline, terminal)"
            data-slot="chat-open-tools"
            onClick={onOpenTools}
          >
            <SlidersHorizontal className="size-3.5" aria-hidden="true" />
          </Button>
        )}
        <Button
          type="button"
          size="icon"
          variant="ghost"
          aria-label={
            notifications.armed
              ? "Disable chime & desktop notification on stop"
              : "Notify me when agent stops"
          }
          title={
            notifications.armed
              ? "Notifications armed — click to mute"
              : "Notify me with a chime when the agent stops"
          }
          aria-pressed={notifications.armed}
          data-slot="chat-notify-bell"
          onClick={() => notifications.setArmed(!notifications.armed)}
        >
          {notifications.armed ? (
            <BellRing className="text-brand size-3.5" aria-hidden="true" />
          ) : (
            <Bell className="size-3.5" aria-hidden="true" />
          )}
        </Button>
        {active && running && (
          <Button
            type="button"
            size="icon"
            variant="ghost"
            aria-label="Stop response"
            disabled={isStopping}
            disabledReason="The response is being stopped."
            onClick={onStop}
          >
            {isStopping ? (
              <LoaderCircle className="size-3.5 motion-safe:animate-spin" aria-hidden="true" />
            ) : (
              <Square className="size-3 fill-current" aria-hidden="true" />
            )}
          </Button>
        )}
      </div>
    </header>
  );
}

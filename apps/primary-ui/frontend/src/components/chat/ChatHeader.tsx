import {
  ArrowLeft,
  Bell,
  BellRing,
  ChartGantt,
  ExternalLink,
  LoaderCircle,
  RefreshCw,
  SlidersHorizontal,
  Square,
} from "lucide-react";
import { Link } from "react-router-dom";
import { Button } from "@design-system/ui";

import type { Agent, ConversationRef } from "../../lib/app-chat";
import { appConversationHref, conversationHref } from "../../lib/app-chat-transcript";
import { callRoomKeyForConversation } from "../../lib/call-protocol";
import { useChatNotifications } from "../../lib/notifications";
import { AgentAvatar } from "../AgentAvatar";
import { CallButton } from "../call/CallButton";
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
  isLoading: boolean;
  onRename: (conversation: ConversationRef, title: string) => Promise<void>;
  onStar: (conversation: ConversationRef, starred: boolean) => Promise<void>;
  onStop: () => void;
  onRefresh: () => void;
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
  isLoading,
  onRename,
  onStar,
  onStop,
  onRefresh,
  onOpenTools,
}: ChatHeaderProps) {
  const notifications = useChatNotifications();
  const traceHref = active
    ? (() => {
        const params = new URLSearchParams();
        if (active.source) params.set("node", active.source);
        params.set("agent", active.agent);
        return `/chats/${encodeURIComponent(active.runId)}/trace?${params.toString()}`;
      })()
    : null;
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
        {traceHref && (
          <Button asChild size="icon" variant="ghost">
            <Link
              to={traceHref}
              aria-label="Execution timeline (timings, spawns, waits, problems)"
              title="Execution timeline (timings, spawns, waits, problems)"
              data-slot="chat-open-trace"
            >
              <ChartGantt className="size-3.5" aria-hidden="true" />
            </Link>
          </Button>
        )}
        {active && onOpenTools && (
          <Button
            type="button"
            size="icon"
            variant="ghost"
            aria-label="Conversation tools (goals, review, tokens, prompt, terminal)"
            title="Conversation tools (goals, review, tokens, prompt, terminal)"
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
        {active && (
          <CallButton
            roomKey={callRoomKeyForConversation(active)}
            source={active.source}
            title={title}
            href={conversationHref(active)}
          />
        )}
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
        <Button
          type="button"
          size="icon"
          variant="ghost"
          aria-label="Refresh chat"
          disabled={isLoading}
          disabledReason="The chat is loading."
          onClick={onRefresh}
        >
          <RefreshCw
            className={`size-3.5${isLoading ? " motion-safe:animate-spin" : ""}`}
            aria-hidden="true"
          />
        </Button>
        {active && (
          <Button asChild size="icon" variant="ghost" className="hidden md:inline-flex">
            <a
              href={appConversationHref(active)}
              target="_blank"
              rel="noreferrer"
              aria-label="Open in ADI"
            >
              <ExternalLink className="size-3.5" aria-hidden="true" />
            </a>
          </Button>
        )}
      </div>
    </header>
  );
}

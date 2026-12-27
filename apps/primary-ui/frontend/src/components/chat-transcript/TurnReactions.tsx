import { useState } from "react";
import { Bot, SmilePlus } from "lucide-react";
import { cn } from "@design-system/ui";

import type { MessageReaction } from "../../lib/app-chat";
import {
  formatAgentReactorLabel,
  hasAgentReactor,
  isAgentReactorId,
  parseAgentReactorId,
} from "../../lib/message-reactions";
import { MessageReactionPicker } from "../MessageReactionPicker";

export interface TurnReactionsProps {
  reactions?: readonly MessageReaction[];
  align?: "start" | "end";
  placement?: "top" | "bottom";
  onToggle?: (emoji: string) => void;
}

export interface TurnReactTriggerProps {
  reactions?: readonly MessageReaction[];
  placement?: "top" | "bottom";
  onToggle: (emoji: string) => void;
  className?: string;
}

function formatReactorTooltip(users: readonly string[]): string {
  return users
    .map((reactorId) => {
      const parsedAgent = parseAgentReactorId(reactorId);
      if (parsedAgent) {
        return formatAgentReactorLabel(parsedAgent);
      }
      if (reactorId.trim().toLowerCase() === "local") return "You";
      return reactorId;
    })
    .join(", ");
}

function reactedByLocalUser(users: readonly string[]): boolean {
  return users.some((u) => !isAgentReactorId(u) && u.trim().toLowerCase() === "local");
}

function activeLocalEmojis(reactions?: readonly MessageReaction[]): Set<string> {
  return new Set((reactions ?? []).filter((r) => reactedByLocalUser(r.users)).map((r) => r.emoji));
}

/**
 * Compact hover trigger button that opens the emoji reaction picker without adding vertical
 * spacing to messages that have no reactions yet.
 */
export function TurnReactTrigger({
  reactions,
  placement = "top",
  onToggle,
  className,
}: TurnReactTriggerProps) {
  const [open, setOpen] = useState(false);
  return (
    <div className={cn("relative shrink-0", open && "z-30", className)}>
      <button
        type="button"
        aria-label="Add reaction"
        title="Add reaction"
        aria-expanded={open}
        data-slot="turn-react-trigger"
        className={cn(
          "text-muted-foreground hover:bg-muted/80 hover:text-foreground focus-visible:ring-ring inline-flex size-7 items-center justify-center rounded-md transition-opacity outline-none focus-visible:opacity-100 focus-visible:ring-2",
          open
            ? "opacity-100"
            : "opacity-0 group-focus-within/chat-message:opacity-100 group-hover/chat-message:opacity-100 pointer-coarse:opacity-100",
        )}
        onClick={() => setOpen((cur) => !cur)}
      >
        <SmilePlus aria-hidden="true" strokeWidth={1.5} className="size-3.5" />
      </button>
      {open && (
        <MessageReactionPicker
          placement={placement}
          activeEmojis={activeLocalEmojis(reactions)}
          onSelect={(emoji) => onToggle(emoji)}
          onClose={() => setOpen(false)}
        />
      )}
    </div>
  );
}

/**
 * Reaction pills rendered directly below a 1:1 agent conversation turn when reactions exist.
 */
export function TurnReactions({
  reactions,
  align = "start",
  placement = "top",
  onToggle,
}: TurnReactionsProps) {
  const [pickerOpen, setPickerOpen] = useState(false);
  const list = reactions ?? [];
  if (list.length === 0) return null;

  return (
    <div
      data-slot="turn-reactions"
      className={cn(
        "relative mt-1.5 flex flex-wrap items-center gap-1",
        align === "end" ? "justify-end" : "justify-start",
      )}
    >
      {list.map((reaction) => {
        const byMe = reactedByLocalUser(reaction.users);
        const byAgent = hasAgentReactor(reaction.users);
        const tooltip = formatReactorTooltip(reaction.users);
        return (
          <button
            key={reaction.emoji}
            type="button"
            data-slot="turn-reaction-pill"
            data-reacted={byMe ? "true" : undefined}
            data-agent-reacted={byAgent ? "true" : undefined}
            aria-pressed={byMe}
            aria-label={`${reaction.emoji} ${reaction.users.length} (${tooltip})`}
            title={tooltip}
            disabled={!onToggle}
            className={cn(
              "focus-visible:ring-ring inline-flex h-6 items-center gap-1 rounded-full border px-2 text-xs leading-none transition-colors outline-none focus-visible:ring-2",
              byMe
                ? "border-brand/50 bg-brand/12 text-foreground hover:bg-brand/18"
                : "border-border/70 bg-muted/40 text-muted-foreground hover:bg-muted/80 hover:text-foreground",
              !onToggle && "cursor-default",
            )}
            onClick={() => onToggle?.(reaction.emoji)}
          >
            <span aria-hidden="true" className="text-[13px] leading-none">
              {reaction.emoji}
            </span>
            {byAgent && (
              <Bot
                aria-hidden="true"
                strokeWidth={1.5}
                className="text-muted-foreground size-3 shrink-0"
              />
            )}
            <span className="text-[11px] font-medium tabular-nums">{reaction.users.length}</span>
          </button>
        );
      })}
      {onToggle && (
        <div className={cn("relative", pickerOpen && "z-30")}>
          <button
            type="button"
            aria-label="Add reaction"
            title="Add reaction"
            aria-expanded={pickerOpen}
            data-slot="turn-react-add"
            className={cn(
              "border-border/60 text-muted-foreground hover:bg-muted/80 hover:text-foreground focus-visible:ring-ring inline-flex size-6 items-center justify-center rounded-full border transition-opacity outline-none focus-visible:opacity-100 focus-visible:ring-2",
              pickerOpen
                ? "opacity-100"
                : "opacity-0 group-focus-within/chat-message:opacity-100 group-hover/chat-message:opacity-100 pointer-coarse:opacity-100",
            )}
            onClick={() => setPickerOpen((open) => !open)}
          >
            <SmilePlus aria-hidden="true" strokeWidth={1.5} className="size-3.5" />
          </button>
          {pickerOpen && (
            <MessageReactionPicker
              placement={placement}
              activeEmojis={activeLocalEmojis(list)}
              onSelect={(emoji) => onToggle(emoji)}
              onClose={() => setPickerOpen(false)}
            />
          )}
        </div>
      )}
    </div>
  );
}

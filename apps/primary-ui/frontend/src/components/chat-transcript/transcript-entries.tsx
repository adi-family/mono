import type { ReactNode } from "react";
import { Pencil } from "lucide-react";

import {
  Button,
  ChatMessage,
  ChatMessageContent,
  ChatToolOutput,
  ChatTypingIndicator,
} from "@design-system/ui";

import { sentWithPrevious } from "../../lib/app-chat";
import { platformNote, transcriptParts } from "../../lib/app-chat-transcript";
import { eventDisplayMode, readChatPreferences } from "../../lib/chat-preferences";
import { ChatMarkdown } from "../ChatMarkdown";
import { AppChatAttachments } from "./AppChatAttachments";
import { EventRow } from "./EventRow";
import { Activity } from "./FoldedActivity";
import { PlatformNoteRow } from "./PlatformNoteRow";
import { TurnReactions, TurnReactTrigger } from "./TurnReactions";
import type { AppChatTranscriptProps } from "./types";

/** Pass these entries directly to ChatThread to let it control message direction. */
export function appChatTranscriptEntries({
  conversation,
  snapshot,
  conversations,
  onOpenConversation,
  onEditMessage,
  onReactMessage,
  editDisabledReason,
  preferences,
  mcpAppServers,
  adiTools,
  onSendMessage,
  onUpdateModelContext,
}: AppChatTranscriptProps): ReactNode[] {
  const prefs = preferences ?? readChatPreferences();
  const entries: ReactNode[] = [];
  // An answer in flight belongs to the newest message, so nothing can be cut out from under it.
  const editable =
    onEditMessage &&
    snapshot.caps.rewind === true &&
    !snapshot.running &&
    !snapshot.turns.some((turn) => turn.pending);
  snapshot.turns.forEach((turn, index) => {
    if (turn.queued) return;
    const key = JSON.stringify([conversation.agent, conversation.runId, turn.seq]);
    if (turn.role === "user") {
      const note = platformNote(turn, conversation.source);
      if (note) {
        entries.push(
          <ChatMessage
            key={key}
            from="system"
            className="w-full justify-start self-start"
            data-queued={turn.queued || undefined}
          >
            <PlatformNoteRow
              key={`${key}:${prefs.compactPlatformNotes ? "compact" : "expanded"}`}
              note={note}
              turn={turn}
              source={conversation.source}
              compact={prefs.compactPlatformNotes}
              onOpenConversation={onOpenConversation}
            />
          </ChatMessage>,
        );
        return;
      }
      entries.push(
        <ChatMessage key={key} from="user" data-queued={turn.queued || undefined}>
          <div className="min-w-0">
            {turn.text && (
              <ChatMessageContent className="whitespace-normal">
                <ChatMarkdown source={conversation.source}>{turn.text}</ChatMarkdown>
              </ChatMessageContent>
            )}
            <AppChatAttachments turn={turn} source={conversation.source} />
            <TurnReactions
              reactions={turn.reactions}
              align="end"
              placement={index < 2 ? "bottom" : "top"}
              onToggle={onReactMessage ? (emoji) => onReactMessage(turn, emoji) : undefined}
            />
          </div>
          {onReactMessage && !turn.queued && !(turn.reactions && turn.reactions.length > 0) && (
            <TurnReactTrigger
              reactions={turn.reactions}
              placement={index < 2 ? "bottom" : "top"}
              onToggle={(emoji) => onReactMessage(turn, emoji)}
              className="self-end"
            />
          )}
          {/* Messages sent as one batch reached the agent as one message: only the first can be cut back to. */}
          {editable && !sentWithPrevious(snapshot.turns, index) && (
            <Button
              type="button"
              size="icon"
              variant="ghost"
              aria-label="Edit message"
              title="Edit message"
              data-slot="chat-message-edit"
              className="text-muted-foreground shrink-0 self-end opacity-0 transition-opacity group-focus-within/chat-message:opacity-100 group-hover/chat-message:opacity-100 pointer-coarse:opacity-100"
              disabled={Boolean(editDisabledReason)}
              disabledReason={editDisabledReason ?? ""}
              onClick={() => onEditMessage(turn)}
            >
              <Pencil aria-hidden="true" className="size-3.5" />
            </Button>
          )}
        </ChatMessage>,
      );
      return;
    }
    const parts = transcriptParts(turn, (eventType) => eventDisplayMode(prefs, eventType));
    if (!parts.length && !turn.pending && !turn.images.length) return;
    entries.push(
      <ChatMessage
        key={key}
        from="assistant"
        className="relative w-full"
        data-pending={turn.pending || undefined}
      >
        <div className="min-w-0 flex-1 space-y-3">
          {parts.map((part) =>
            part.kind === "message" ? (
              <ChatMessageContent key={part.key} className="whitespace-normal">
                <ChatMarkdown
                  source={conversation.source}
                  allowSnippets
                  onSendMessage={onSendMessage}
                  onUpdateModelContext={onUpdateModelContext}
                >
                  {part.text}
                </ChatMarkdown>
              </ChatMessageContent>
            ) : part.kind === "event" ? (
              <EventRow
                key={part.key}
                step={part.step}
                conversation={conversation}
                onOpenConversation={onOpenConversation}
              />
            ) : (
              <div key={part.key} className="min-w-0">
                {part.steps.map(({ step, index }) => (
                  <Activity
                    key={index}
                    conversation={conversation}
                    conversations={conversations}
                    onOpenConversation={onOpenConversation}
                    mcpAppServers={mcpAppServers}
                    adiTools={adiTools}
                    onSendMessage={onSendMessage}
                    onUpdateModelContext={onUpdateModelContext}
                    turn={turn.seq}
                    stats={snapshot.stats}
                    preferences={prefs}
                    step={step}
                  />
                ))}
              </div>
            ),
          )}
          <AppChatAttachments turn={turn} source={conversation.source} />
          {!turn.pending && (
            <TurnReactions
              reactions={turn.reactions}
              align="start"
              placement={index < 2 ? "bottom" : "top"}
              onToggle={onReactMessage ? (emoji) => onReactMessage(turn, emoji) : undefined}
            />
          )}
          {turn.pending && <ChatTypingIndicator label="Agent is responding" />}
        </div>
        {onReactMessage && !turn.pending && !(turn.reactions && turn.reactions.length > 0) && (
          <TurnReactTrigger
            reactions={turn.reactions}
            placement={index < 2 ? "bottom" : "top"}
            onToggle={(emoji) => onReactMessage(turn, emoji)}
            className="absolute top-full left-0"
          />
        )}
      </ChatMessage>,
    );
  });
  if (!entries.length && !snapshot.turns.some((turn) => turn.queued))
    entries.push(
      <ChatMessage key="empty" from={snapshot.output ? "assistant" : "system"} className="w-full">
        {snapshot.output ? (
          <ChatToolOutput label="Agent output">{snapshot.output}</ChatToolOutput>
        ) : (
          <ChatMessageContent>
            {snapshot.running ? "Working…" : "No messages yet."}
          </ChatMessageContent>
        )}
      </ChatMessage>,
    );
  return entries;
}

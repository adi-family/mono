import { LoaderCircle } from "lucide-react";
import { Button, ChatMessage, ChatMessageContent, ChatThread } from "@design-system/ui";

import type { ToolDto } from "../../lib/agents";
import type {
  AgentAsk,
  AgentPeek,
  AgentTurn,
  Conversation,
  ConversationRef,
} from "../../lib/app-chat";
import type { OptimisticSend } from "../../lib/app-chat-composer";
import type { ChatPreferences } from "../../lib/chat-preferences";
import type { McpAppModelContext, McpAppServerCatalogDto } from "../../lib/mcp-apps";
import { appChatTranscriptEntries } from "../AppChatTranscript";
import { ChatMarkdown } from "../ChatMarkdown";
import { NewChatSetup } from "../NewChatSetup";
import { PendingQuestion } from "./PendingQuestion";

export interface ChatBodyProps {
  selectionKey: string;
  active: ConversationRef | null;
  snapshot: AgentPeek | undefined;
  conversations: Conversation[];
  pendingSend: OptimisticSend | null;
  ask: AgentAsk | undefined;
  loading: boolean;
  conversationError: string | null;
  isLoadingEarlier: boolean;
  isRewinding: boolean;
  preferences: ChatPreferences;
  onLoadEarlier: () => void;
  onOpenConversation: (conversation: ConversationRef) => void;
  onEditMessage: (turn: AgentTurn) => void;
  onReactMessage?: (turn: AgentTurn, emoji: string) => void;
  onSubmitAnswer: (id: string, replies: string[]) => Promise<void>;
  onRetry: () => void;
  mcpAppServers?: McpAppServerCatalogDto[];
  adiTools?: ToolDto[];
  onSendMessage?: (text: string) => void | Promise<void>;
  onUpdateModelContext?: (context: McpAppModelContext | null, frameKey?: string) => void;
}

export function ChatBody({
  selectionKey,
  active,
  snapshot,
  conversations,
  pendingSend,
  ask,
  loading,
  conversationError,
  isLoadingEarlier,
  isRewinding,
  preferences,
  onLoadEarlier,
  onOpenConversation,
  onEditMessage,
  onReactMessage,
  onSubmitAnswer,
  onRetry,
  mcpAppServers,
  adiTools,
  onSendMessage,
  onUpdateModelContext,
}: ChatBodyProps) {
  if ((active && snapshot) || (!active && pendingSend?.isNewThread)) {
    return (
      <ChatThread
        key={selectionKey}
        label="Chat messages"
        aria-live="off"
        contentClassName="mx-auto w-full max-w-4xl"
      >
        {active && snapshot ? (
          <>
            {snapshot.total_turns > snapshot.turns.length && (
              <div key="earlier" className="flex justify-center">
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  onClick={onLoadEarlier}
                  disabled={isLoadingEarlier}
                  disabledReason="Earlier messages are loading."
                >
                  {isLoadingEarlier ? "Loading earlier messages…" : "Load earlier messages"}
                </Button>
              </div>
            )}
            {appChatTranscriptEntries({
              conversation: active,
              snapshot,
              conversations,
              onOpenConversation,
              onEditMessage,
              onReactMessage,
              editDisabledReason: isRewinding
                ? "The chat is being reset to an earlier message."
                : undefined,
              preferences,
              mcpAppServers,
              adiTools,
              onSendMessage,
              onUpdateModelContext,
            })}
            {pendingSend && !pendingSend.isNewThread && (
              <ChatMessage key="optimistic-reply" from="user">
                <div className="min-w-0">
                  {pendingSend.text && (
                    <ChatMessageContent className="whitespace-normal">
                      <ChatMarkdown source={active.source}>{pendingSend.text}</ChatMarkdown>
                    </ChatMessageContent>
                  )}
                </div>
              </ChatMessage>
            )}
            {ask && (
              <PendingQuestion
                key={`${selectionKey}:${ask.id}`}
                ask={ask}
                onAnswer={onSubmitAnswer}
              />
            )}
          </>
        ) : (
          pendingSend && (
            <>
              <ChatMessage key="optimistic-start-user" from="user">
                <div className="min-w-0">
                  {pendingSend.text && (
                    <ChatMessageContent className="whitespace-normal">
                      <ChatMarkdown source={pendingSend.source}>{pendingSend.text}</ChatMarkdown>
                    </ChatMessageContent>
                  )}
                </div>
              </ChatMessage>
              <ChatMessage
                key="optimistic-start-assistant"
                from="assistant"
                className="w-full"
                data-pending="true"
              >
                <div className="text-muted-foreground flex items-center gap-2 text-xs">
                  <LoaderCircle className="size-3.5 motion-safe:animate-spin" aria-hidden="true" />
                  Starting thread…
                </div>
              </ChatMessage>
            </>
          )
        )}
      </ChatThread>
    );
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col items-center overflow-y-auto px-6 py-8 text-center">
      {loading ? (
        <p role="status" className="text-muted-foreground my-auto text-sm">
          {active ? "Loading conversation…" : "Loading agents…"}
        </p>
      ) : active ? (
        <div className="my-auto flex flex-col items-center gap-2">
          {/* With no transcript to show, the failure is the content. */}
          <p className="text-muted-foreground text-sm">This conversation could not be loaded.</p>
          {conversationError && (
            <p role="alert" className="text-destructive max-w-md text-xs wrap-anywhere">
              {conversationError}
            </p>
          )}
          <Button type="button" size="sm" variant="ghost" onClick={onRetry}>
            Retry
          </Button>
        </div>
      ) : (
        <NewChatSetup />
      )}
    </div>
  );
}

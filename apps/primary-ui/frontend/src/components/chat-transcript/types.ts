import type {
  AgentPeek,
  AgentStep,
  AgentTurn,
  Conversation,
  ConversationRef,
} from "../../lib/app-chat";
import type { ChatPreferences } from "../../lib/chat-preferences";

export interface AppChatTranscriptProps {
  conversation: ConversationRef;
  snapshot: AgentPeek;
  conversations: Conversation[];
  onOpenConversation: (ref: ConversationRef) => void;
  /** Offers an edit button on sent messages; the handler resets the chat to that message. */
  onEditMessage?: (turn: AgentTurn) => void;
  /** Set while a reset is in flight, when no other message can be edited. */
  editDisabledReason?: string;
  /** Transcript compaction preferences; defaults to the browser's saved preferences. */
  preferences?: ChatPreferences;
}

export type ActivityProps = Pick<
  AppChatTranscriptProps,
  "conversation" | "conversations" | "onOpenConversation"
> & { turn: number; stats?: AgentPeek["stats"]; preferences: ChatPreferences };

export type ToolStep = Extract<AgentStep, { kind: "tool" }>;
export type FoldedStep = Extract<AgentStep, { kind: "calls" }>;

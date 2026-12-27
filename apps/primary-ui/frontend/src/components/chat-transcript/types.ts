import type { ToolDto } from "../../lib/agents";
import type {
  AgentPeek,
  AgentStep,
  AgentTurn,
  Conversation,
  ConversationRef,
} from "../../lib/app-chat";
import type { ChatPreferences } from "../../lib/chat-preferences";
import type { McpAppModelContext, McpAppServerCatalogDto } from "../../lib/mcp-apps";

export interface AppChatTranscriptProps {
  conversation: ConversationRef;
  snapshot: AgentPeek;
  conversations: Conversation[];
  onOpenConversation: (ref: ConversationRef) => void;
  /** Offers an edit button on sent messages; the handler resets the chat to that message. */
  onEditMessage?: (turn: AgentTurn) => void;
  /** Toggle an emoji reaction on a transcript turn. */
  onReactMessage?: (turn: AgentTurn, emoji: string) => void;
  /** Set while a reset is in flight, when no other message can be edited. */
  editDisabledReason?: string;
  /** Transcript compaction preferences; defaults to the browser's saved preferences. */
  preferences?: ChatPreferences;
  /** Discovered MCP App UI bindings for this agent's attached MCP servers. */
  mcpAppServers?: McpAppServerCatalogDto[];
  /** Registered ADI CLI tools (`adi-tools`) so tools with `ui.html` render their snippets. */
  adiTools?: ToolDto[];
  /** Send a user message into this conversation (triggered by MCP App / snippet `ui/message`). */
  onSendMessage?: (text: string) => void | Promise<void>;
  /** Attach/clear pending model context for the next message (`ui/update-model-context`). */
  onUpdateModelContext?: (context: McpAppModelContext | null, frameKey?: string) => void;
}

export type ActivityProps = Pick<
  AppChatTranscriptProps,
  | "conversation"
  | "conversations"
  | "onOpenConversation"
  | "mcpAppServers"
  | "adiTools"
  | "onSendMessage"
  | "onUpdateModelContext"
> & { turn: number; stats?: AgentPeek["stats"]; preferences: ChatPreferences };

export type ToolStep = Extract<AgentStep, { kind: "tool" }>;
export type FoldedStep = Extract<AgentStep, { kind: "calls" }>;

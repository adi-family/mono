export interface ConversationRef {
  agent: string;
  runId: string;
  /** A paired node's petname; omitted for this machine. */
  source?: string;
}

export interface FleetNode {
  node: string;
  locked: boolean;
}

export type ChatFolderItemType = "agents" | "rooms" | "users" | "pinned" | "threads";

export interface ChatFolder {
  id: string;
  name: string;
  icon?: string;
  include_types: ChatFolderItemType[];
  include_sources: string[];
  include_projects: string[];
  include_items: string[];
  exclude_items: string[];
  order: string[];
}

export interface UserConfig {
  featured_agents: string[];
  featured_users: string[];
  seen_find_agent?: boolean;
  chat_folders?: ChatFolder[];
}

export interface AgentCapabilities {
  answerable?: boolean;
  interactive?: boolean;
  images?: boolean;
  /** The conversation can be cut back to an earlier message and continued from there. */
  rewind?: boolean;
  /** Messages that queue behind an answer are asked together when it ends; absent from an older server. */
  batches?: boolean;
  [key: string]: unknown;
}

export interface Agent {
  name: string;
  displayName?: string;
  source?: string;
  starred?: boolean;
  project?: string;
  avatar?: string;
  createdBy?: string;
  runnable?: boolean;
  running: boolean;
  backend?: string;
  caps?: AgentCapabilities;
}

export interface Conversation extends ConversationRef {
  title: string;
  agentTitle?: string;
  message: string;
  running: boolean;
  lastActivity: number;
  answerable: boolean;
  interactive: boolean;
  state?: string;
  launchedBy?: string;
  pendingQuestion?: boolean;
  awaiting?: boolean;
  hidden?: boolean;
  starred?: boolean;
  agentStarred?: boolean;
  agentDisplayName?: string;
  askingUser?: string | null;
  project?: string;
  projectName?: string;
}

export interface ConversationIndexOptions {
  /** Explicit list of agent names/ids to load (e.g. from `featured_agents`). */
  agents?: string[];
  /** Whether the view is about starred agents. Its saved copy must not pass for that of all agents. */
  starredOnly?: boolean;
  /** `true` asks for the put-away conversations alone; `"include"` for those beside the listed ones. */
  hidden?: boolean | "include";
  filter?: "all" | "starred" | "mine" | "me";
  limit?: number;
  group?: "project" | "agent";
  groupLimit?: number;
  groupMore?: Record<string, number>;
  /** The projects that the page can name, for a machine that refuses to list its own. */
  projects?: ProjectName[];
}

/** A project, and what its machine calls it. */
export interface ProjectName {
  id: string;
  name: string;
}

export interface AgentConversationsPageOptions {
  /** `true` asks for hidden conversations alone; `"include"` includes hidden alongside listed ones. */
  hidden?: boolean | "include";
  filter?: "all" | "starred" | "mine" | "me";
  limit: number;
  offset: number;
}

export interface AgentConversationsPage {
  conversations: Conversation[];
  total: number;
  limit: number;
  offset: number;
  hasNext: boolean;
  hasPrev: boolean;
}

export interface ConversationGroup {
  project?: string;
  agent?: string;
  label: string;
  conversations: Conversation[];
  total: number;
}

export interface ConversationIndex {
  conversations: Conversation[];
  total: number;
  askingUser: string | null;
  groups: ConversationGroup[];
  /** Embedded agent metadata returned by GraphQL `conversations`, avoiding a separate `agents` fetch. */
  agentsInfo?: Agent[];
  /** All projects of the machine that could be named, if the list itself had only their ids. */
  projects?: ProjectName[];
  /** Restored from this browser's saved copy, not read from the machine on this visit. */
  saved?: true;
  /** Read with hidden conversations included, so hiding one of its rows marks the row instead of removing it. */
  includesHidden?: true;
}

export type AgentToolStatus = "running" | "ok" | "error" | "unanswered";

export type AgentStep =
  | { kind: "message"; text: string }
  | { kind: "thinking"; text: string }
  | { kind: "tool"; name: string; input: string; status: AgentToolStatus; output: string }
  | {
      kind: "calls";
      from: number;
      to: number;
      count: number;
      tools: string[];
      preview: string;
      status: AgentToolStatus;
      status_text?: string;
    }
  | {
      kind: "event";
      name: string;
      type: string;
      metadata?: Record<string, unknown>;
    }
  | { kind: "unknown" };

export interface AgentAttachment {
  id: string;
  name: string;
  media_type: string;
  size: number;
}

export type TurnMarker =
  | { kind: "from"; node: string; user: string }
  | { kind: "await-woken"; id: string; cause: string; event: string; check: boolean }
  | { kind: "ask-answered"; id: string; by: string }
  | { kind: "goal-check"; open: number }
  | { kind: "pre-run"; ran: number; dropped: number }
  | { kind: "unknown" };

export interface MessageReaction {
  emoji: string;
  users: string[];
}

export interface AgentTurn {
  role: string;
  text: string;
  seq: number;
  at: number;
  pending: boolean;
  queued: boolean;
  mode?: "regular" | "asap";
  images: AgentAttachment[];
  steps: AgentStep[];
  markers?: TurnMarker[];
  reactions?: MessageReaction[];
}

export interface AgentQuestion {
  header: string;
  question: string;
  options: { label: string; description: string }[];
  multi_select: boolean;
}

export interface AgentAsk {
  id: string;
  note: string;
  headline: string;
  questions: AgentQuestion[];
  asked_at: number;
  deadline?: number | null;
}

export interface AgentAwaitMcpAuth {
  server: string;
  agent?: string | null;
  serverName?: string | null;
}

export interface AgentAwaitAdiReport {
  reportId: string;
  kind: string;
  title: string;
  description: string;
  severity?: string | null;
  component?: string | null;
  context?: string | null;
}

export interface AgentAwait {
  id: string;
  note: string;
  summary: string;
  events?: string[];
  when?: Record<string, string>;
  at?: number;
  every?: number;
  expiresAt?: number;
  createdAt?: number;
  check?: string;
  mcpAuth?: AgentAwaitMcpAuth | null;
  adiReport?: AgentAwaitAdiReport | null;
  targetTitle?: string;
  targetLastAction?: string;
}

/** The server caps failure references, but the per-tool totals cover the whole chat. */
export interface AgentChatStats {
  failed: { turn: number; step: number }[];
  by_tool: { tool: string; calls: number; failed: number }[];
}

export interface AgentPeek {
  name: string;
  run_id: string;
  running: boolean;
  answerable: boolean;
  interactive: boolean;
  caps: AgentCapabilities;
  cwd: string;
  output: string;
  turns: AgentTurn[];
  total_turns: number;
  state?: string;
  pending_question?: AgentAsk;
  awaits: AgentAwait[];
  stats?: AgentChatStats;
  /** Restored from this browser's saved copy, not read from the machine on this visit. */
  saved?: true;
}

export class AppChatError extends Error {
  readonly status: number;

  constructor(message: string, status: number) {
    super(message);
    this.name = "AppChatError";
    this.status = status;
  }
}

export interface ActiveThreadsOptions {
  recentMs?: number;
  hidden?: boolean | "include";
  filter?: "all" | "starred" | "mine" | "me";
  agents?: string[];
  minCount?: number;
  limit?: number;
  beforeLastActivity?: number;
  beforeId?: string;
}

export interface StartConversationOptions {
  signal?: AbortSignal;
  source?: string;
  attachments?: string[];
}

export interface ReplyOptions {
  signal?: AbortSignal;
  attachments?: string[];
  mode?: "regular" | "asap";
}

export interface VoiceEngine {
  id: string;
  label: string;
  ready: boolean;
  in_browser: boolean;
  detail: string;
}

export interface VoiceAgent {
  id: string;
  label: string;
  ready: boolean;
  model: string;
  detail: string;
}

export interface VoiceState {
  engines: VoiceEngine[];
  default_engine: string;
  agents: VoiceAgent[];
  default_agent: string;
}

export interface RealtimeSessionRequest {
  provider?: string;
  agent?: string;
  context?: string;
}

export interface RealtimeSession {
  provider: string;
  transport: "webrtc" | "websocket";
  client_secret: string;
  model: string;
  webrtc_url: string;
  ws_url: string;
  ws_protocols: string[];
  initial_events: Record<string, unknown>[];
  input_sample_rate?: number;
  output_sample_rate?: number;
  expires_at?: number;
}

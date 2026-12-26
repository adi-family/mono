import { sourceKey } from "./app-chat-sources";
import { isObject, number, request, type JsonObject } from "./app-chat/wire";

export interface ChatUnreadState {
  initialized: boolean;
  rooms: Record<string, number>;
  conversations: Record<string, number>;
  total: number;
  server_now: number;
}

export interface MarkChatReadRequest {
  room_id?: string;
  agent?: string;
  run_id?: string;
  message_id?: string;
  seq?: number;
  read_at?: number;
}

export type MarkAllChatsReadScope = "all" | "rooms" | "conversations" | "init_conversations";

export function emptyChatUnreadState(): ChatUnreadState {
  return {
    initialized: true,
    rooms: {},
    conversations: {},
    total: 0,
    server_now: 0,
  };
}

export function chatConversationUnreadKey(agent: string, runId: string): string {
  return `${agent}:${runId}`;
}

function parseCountMap(value: unknown): Record<string, number> {
  if (!isObject(value)) return {};
  const out: Record<string, number> = {};
  for (const [key, raw] of Object.entries(value)) {
    const count = Math.max(0, Math.floor(number(raw)));
    if (key && count > 0) out[key] = count;
  }
  return out;
}

export function normalizeChatUnreadState(value: unknown): ChatUnreadState {
  if (!isObject(value)) return emptyChatUnreadState();
  const rooms = parseCountMap(value.rooms);
  const conversations = parseCountMap(value.conversations);
  const computedTotal =
    Object.values(rooms).reduce((sum, n) => sum + n, 0) +
    Object.values(conversations).reduce((sum, n) => sum + n, 0);
  return {
    initialized: value.initialized === true,
    rooms,
    conversations,
    total: computedTotal,
    server_now: Math.max(0, number(value.server_now)),
  };
}

export function formatUnreadBadge(count: number): string {
  if (!Number.isFinite(count) || count <= 0) return "";
  if (count > 99) return "99+";
  return String(Math.floor(count));
}

export function unreadMessagesAriaLabel(count: number): string {
  const n = Math.max(0, Math.floor(count));
  return `${n} ${n === 1 ? "unread message" : "unread messages"}`;
}

export function roomUnreadFromStates(
  statesBySource: Readonly<Record<string, ChatUnreadState>>,
  roomId: string,
  source?: string,
  summaryUnread?: number,
): number {
  const key = sourceKey(source);
  const state = statesBySource[key];
  if (state) {
    return state.rooms[roomId] ?? 0;
  }
  return typeof summaryUnread === "number" && Number.isFinite(summaryUnread) && summaryUnread > 0
    ? Math.floor(summaryUnread)
    : 0;
}

export function conversationUnreadFromStates(
  statesBySource: Readonly<Record<string, ChatUnreadState>>,
  agent: string,
  runId: string,
  source?: string,
): number {
  const state = statesBySource[sourceKey(source)];
  if (!state) return 0;
  return state.conversations[chatConversationUnreadKey(agent, runId)] ?? 0;
}

export function agentUnreadFromStates(
  statesBySource: Readonly<Record<string, ChatUnreadState>>,
  agent: string,
  source?: string,
): number {
  const state = statesBySource[sourceKey(source)];
  if (!state) return 0;
  const prefix = `${agent}:`;
  let total = 0;
  for (const [key, count] of Object.entries(state.conversations)) {
    if (key.startsWith(prefix)) total += count;
  }
  return total;
}

export interface TotalUnreadFilter {
  /** Whether to include a conversation (`agent`, `runId`) on `sourceKey` (`""` for local). */
  includeConversation?: (sourceKey: string, agent: string, runId: string) => boolean;
}

export function totalUnreadFromStates(
  statesBySource: Readonly<Record<string, ChatUnreadState>>,
  filter?: TotalUnreadFilter,
): number {
  const includeConversation = filter?.includeConversation;
  let total = 0;
  for (const [srcKey, state] of Object.entries(statesBySource)) {
    if (!includeConversation) {
      total += state.total;
      continue;
    }
    for (const count of Object.values(state.rooms)) {
      total += count;
    }
    for (const [convKey, count] of Object.entries(state.conversations)) {
      const sep = convKey.indexOf(":");
      if (sep <= 0) continue;
      const agent = convKey.slice(0, sep);
      const runId = convKey.slice(sep + 1);
      if (includeConversation(srcKey, agent, runId)) {
        total += count;
      }
    }
  }
  return total;
}

function recalcTotal(state: ChatUnreadState): ChatUnreadState {
  const total =
    Object.values(state.rooms).reduce((sum, n) => sum + n, 0) +
    Object.values(state.conversations).reduce((sum, n) => sum + n, 0);
  return { ...state, total };
}

export function applyOptimisticRoomRead(
  state: ChatUnreadState | undefined,
  roomId: string,
): ChatUnreadState | undefined {
  if (!state || !(roomId in state.rooms)) return state;
  const { [roomId]: _removed, ...rooms } = state.rooms;
  return recalcTotal({ ...state, rooms });
}

export function applyOptimisticConversationRead(
  state: ChatUnreadState | undefined,
  agent: string,
  runId: string,
): ChatUnreadState | undefined {
  const key = chatConversationUnreadKey(agent, runId);
  if (!state || !(key in state.conversations)) return state;
  const { [key]: _removed, ...conversations } = state.conversations;
  return recalcTotal({ ...state, conversations });
}

export function applyOptimisticAllRead(
  state: ChatUnreadState | undefined,
  scope: MarkAllChatsReadScope,
): ChatUnreadState | undefined {
  if (!state) return state;
  if (scope === "rooms") {
    return recalcTotal({ ...state, rooms: {} });
  }
  if (scope === "conversations" || scope === "init_conversations") {
    return recalcTotal({ ...state, initialized: true, conversations: {} });
  }
  return { ...state, initialized: true, rooms: {}, conversations: {}, total: 0 };
}

export async function fetchChatUnread(
  source?: string,
  signal?: AbortSignal,
): Promise<ChatUnreadState> {
  const data = await request("/chats/unread", signal, undefined, source);
  return normalizeChatUnreadState(data);
}

export async function markChatReadRequest(
  payload: MarkChatReadRequest,
  source?: string,
): Promise<ChatUnreadState> {
  const data = await request("/chats/read", undefined, payload as JsonObject, source);
  return normalizeChatUnreadState(data);
}

export async function markAllChatsReadRequest(
  scope: MarkAllChatsReadScope = "all",
  source?: string,
): Promise<ChatUnreadState> {
  const data = await request("/chats/read-all", undefined, { scope }, source);
  return normalizeChatUnreadState(data);
}

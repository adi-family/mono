import { findAdiRefMatches } from "./adi-refs";
import { AppChatError, type AgentAttachment } from "./app-chat/types";
import { browserStorage, readSaved, writeSaved, type Saved } from "./saved-results";
import { sourceKey } from "./app-chat-sources";
import { resolveUserDisplay, type UserProfile } from "./user-profiles";
import {
  array,
  fromSaved,
  isObject,
  number,
  object,
  request,
  requiredText,
  text,
  type JsonObject,
} from "./app-chat/wire";

function optionalText(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined;
}

export type CustomChatParticipantKind = "agent" | "user";

export interface CustomChatParticipant {
  kind: CustomChatParticipantKind;
  id: string;
  label: string;
  source?: string;
}

export interface CustomChatReplyRef {
  id: string;
  sender_kind: CustomChatParticipantKind;
  sender_id: string;
  sender_label: string;
  sender_source?: string;
  text: string;
}

export interface CustomChatReaction {
  emoji: string;
  users: string[];
}

export interface CustomChatMessage {
  id: string;
  sender_kind: CustomChatParticipantKind;
  sender_id: string;
  sender_label: string;
  sender_source?: string;
  text: string;
  at: number;
  run_id?: string;
  reply_to?: CustomChatReplyRef;
  edited_at?: number;
  attachments?: AgentAttachment[];
  reactions?: CustomChatReaction[];
}

export interface CustomChatAgentLink {
  agent: string;
  source?: string;
  run_id: string;
  synced_turn_seq: number;
  last_prompted_msg_idx: number;
}

export interface CustomChatPendingQuestion {
  agent: string;
  source?: string;
  run_id: string;
  headline: string;
}

export interface CustomChatRoom {
  id: string;
  title: string;
  participants: CustomChatParticipant[];
  messages: CustomChatMessage[];
  agent_links?: CustomChatAgentLink[];
  hidden?: boolean;
  escalation_id?: string;
  created_at: number;
  updated_at: number;
}

export interface CustomChatSummary {
  id: string;
  title: string;
  participants: CustomChatParticipant[];
  message_count: number;
  unread_count?: number;
  last_message?: CustomChatMessage;
  running_agents: string[];
  hidden?: boolean;
  escalation_id?: string;
  created_at: number;
  updated_at: number;
  /** Paired remote machine hosting this custom chat; `undefined` means this machine. */
  source?: string;
}

export interface CustomChatRoomView {
  room: CustomChatRoom;
  running_agents: string[];
  dispatch_errors?: string[];
  sync_errors?: string[];
  pending_questions?: CustomChatPendingQuestion[];
  viewer_id?: string;
  viewer_siblings?: string[];
}

function savedListKey(source?: string): string {
  return `adi.custom-chats.list.v1:${sourceKey(source)}`;
}

function savedRoomKey(id: string, source?: string): string {
  return `adi.custom-chats.room.v1:${sourceKey(source)}:${id}`;
}

export function customChatHref(id: string, source?: string): string {
  const base = `/chats/custom/${encodeURIComponent(id)}`;
  return source ? `${base}?node=${encodeURIComponent(source)}` : base;
}

export function participantKey(
  participant: Pick<CustomChatParticipant, "kind" | "id" | "source">,
): string {
  return `${participant.kind}:${participant.source ?? ""}:${participant.id.toLowerCase()}`;
}

/**
 * Pick the machine that should host a new custom chat for `participants`:
 * - If all selected users belong to a single hub `H`, host on `H` so those users can access it.
 * - Otherwise, if no users are selected and all selected agents belong to a single remote hub `H`,
 *   host on `H` so teammates on `H` can be added directly later.
 * - Otherwise host on this local machine (`undefined`).
 */
export function resolveCustomChatTargetHub(
  participants: readonly CustomChatParticipant[],
): string | undefined {
  const users = participants.filter((p) => p.kind === "user");
  if (users.length > 0) {
    const userHubs = new Set(users.map((u) => u.source ?? ""));
    if (userHubs.size === 1) {
      const only = users[0]?.source?.trim();
      return only || undefined;
    }
    return undefined;
  }
  if (participants.length > 0) {
    const agentHubs = new Set(participants.map((p) => p.source ?? ""));
    if (agentHubs.size === 1) {
      const only = participants[0]?.source?.trim();
      return only || undefined;
    }
  }
  return undefined;
}

/**
 * Strip `source` from participants that live directly on `targetHub` (since they are local to that
 * hub), preserving `source` for participants on other machines.
 */
export function normalizeParticipantsForHub(
  participants: readonly CustomChatParticipant[],
  targetHub: string | undefined,
): CustomChatParticipant[] {
  if (!targetHub) return participants.map((p) => ({ ...p }));
  return participants.map((p) => {
    if (p.source === targetHub) {
      const { source: _stripped, ...rest } = p;
      return rest;
    }
    return { ...p };
  });
}

export function findDirectUserRoom(
  rooms: readonly CustomChatSummary[],
  userId: string,
): CustomChatSummary | undefined {
  const target = userId.trim().toLowerCase();
  if (!target) return undefined;
  return rooms.find(
    (room) =>
      room.participants.length === 1 &&
      room.participants[0]?.kind === "user" &&
      room.participants[0].id.toLowerCase() === target,
  );
}

export interface DirectUserChatDisplay {
  participant: CustomChatParticipant;
  displayName: string;
  username?: string;
  avatar?: string;
  senderSource?: string;
}

type CustomChatRoomLike = {
  title: string;
  participants: readonly CustomChatParticipant[];
  messages?: readonly CustomChatMessage[];
  last_message?: CustomChatMessage;
};

/**
 * Resolve the peer user and display details (name, avatar, deterministic senderSource) for a
 * 1-on-1 personal user chat, matching how messages render that user in the transcript.
 *
 * Returns `undefined` for agent chats or multi-member group rooms.
 */
export function resolveDirectUserChat(
  room: CustomChatRoomLike | undefined,
  userProfiles?: ReadonlyMap<string, UserProfile>,
  viewerId?: string | null,
): DirectUserChatDisplay | undefined {
  if (!room || room.participants.length === 0) return undefined;
  const normalizedViewer = viewerId?.trim().toLowerCase() || "";

  let participant: CustomChatParticipant | undefined;
  if (room.participants.length === 1 && room.participants[0]?.kind === "user") {
    participant = room.participants[0];
    // If the viewer is the sole listed participant (e.g. a peer viewing a DM created for them on
    // a shared hub), check whether a single other human authored messages in the room and show
    // that peer instead of the viewer's own name.
    if (normalizedViewer && participant.id.trim().toLowerCase() === normalizedViewer) {
      if (room.messages && room.messages.length > 0) {
        const otherUsers = new Map<string, CustomChatMessage>();
        for (const msg of room.messages) {
          if (msg.sender_kind !== "user" || msg.sender_id === "system") continue;
          const key = msg.sender_id.trim().toLowerCase();
          if (!key || key === normalizedViewer) continue;
          otherUsers.set(key, msg);
        }
        if (otherUsers.size === 1) {
          const [otherMsg] = Array.from(otherUsers.values());
          participant = {
            kind: "user",
            id: otherMsg.sender_id,
            label: otherMsg.sender_label || otherMsg.sender_id,
            ...(otherMsg.sender_source ? { source: otherMsg.sender_source } : {}),
          };
        }
      } else if (
        room.last_message &&
        room.last_message.sender_kind === "user" &&
        room.last_message.sender_id !== "system" &&
        room.last_message.sender_id.trim().toLowerCase() !== normalizedViewer
      ) {
        participant = {
          kind: "user",
          id: room.last_message.sender_id,
          label: room.last_message.sender_label || room.last_message.sender_id,
          ...(room.last_message.sender_source ? { source: room.last_message.sender_source } : {}),
        };
      }
    }
  } else if (
    room.participants.length === 2 &&
    room.participants.every((p) => p.kind === "user") &&
    normalizedViewer
  ) {
    const others = room.participants.filter((p) => p.id.trim().toLowerCase() !== normalizedViewer);
    if (others.length === 1) {
      participant = others[0];
    }
  }

  if (!participant) return undefined;

  const targetLower = participant.id.trim().toLowerCase();
  let latestUserMsg: CustomChatMessage | undefined;
  if (room.messages && room.messages.length > 0) {
    for (let i = room.messages.length - 1; i >= 0; i -= 1) {
      const msg = room.messages[i];
      if (msg && msg.sender_kind === "user" && msg.sender_id.trim().toLowerCase() === targetLower) {
        latestUserMsg = msg;
        break;
      }
    }
  } else if (
    room.last_message &&
    room.last_message.sender_kind === "user" &&
    room.last_message.sender_id.trim().toLowerCase() === targetLower
  ) {
    latestUserMsg = room.last_message;
  }

  const profile = userProfiles?.get(targetLower);
  const fallbackLabel = latestUserMsg?.sender_label?.trim() || participant.label || participant.id;
  const resolved = resolveUserDisplay(participant.id, fallbackLabel, profile);
  const senderSource =
    latestUserMsg?.sender_source ??
    participant.source ??
    (targetLower && targetLower !== "local" ? participant.id : undefined);

  return {
    participant,
    displayName: resolved.displayName,
    ...(resolved.username ? { username: resolved.username } : {}),
    ...(resolved.avatar ? { avatar: resolved.avatar } : {}),
    ...(senderSource ? { senderSource } : {}),
  };
}

/**
 * Display title for a custom chat room: uses the peer user's resolved chat display name for
 * personal 1-on-1 user chats, and `room.title` for group/agent rooms.
 */
export function customChatDisplayTitle(
  room: CustomChatRoomLike | undefined,
  userProfiles?: ReadonlyMap<string, UserProfile>,
  viewerId?: string | null,
): string {
  if (!room) return "";
  const direct = resolveDirectUserChat(room, userProfiles, viewerId);
  return direct?.displayName || room.title;
}

export function agentRunningKey(id: string, source?: string): string {
  const trimmedSource = source?.trim();
  return trimmedSource ? `${trimmedSource}:${id}` : id;
}

/**
 * Preferred `@mention` handle for a participant in a room. Uses `<source>:<id>` for remote agents
 * and `local:<id>` for local agents when an agent's id collides with another agent in the same
 * room (e.g. local `adi-agent` + `hetzner-nosh:adi-agent`); otherwise keeps the short `<id>`.
 */
export function participantMentionHandle(
  participant: CustomChatParticipant,
  participants: readonly CustomChatParticipant[],
): string {
  if (participant.kind === "agent") {
    const idLower = participant.id.toLowerCase();
    const sameIdCount = participants.filter(
      (p) => p.kind === "agent" && p.id.toLowerCase() === idLower,
    ).length;
    if (sameIdCount > 1) {
      return participant.source
        ? `${participant.source}:${participant.id}`
        : `local:${participant.id}`;
    }
  }
  return participant.id;
}

/**
 * Determine whether a custom chat message was authored by the current viewer (supports both local
 * hub viewers and remote paired peers viewing a hub).
 */
export function isOwnCustomChatMessage(
  msg: Pick<CustomChatMessage, "sender_kind" | "sender_id">,
  context: {
    viewerId?: string | null;
    viewerSiblings?: readonly string[] | null;
    source?: string;
    askingUser?: string | null;
  },
): boolean {
  if (msg.sender_kind !== "user") return false;
  const senderId = msg.sender_id.trim().toLowerCase();
  if (!senderId) return false;
  if (context.viewerSiblings?.some((id) => id.trim().toLowerCase() === senderId)) {
    return true;
  }
  const viewerId = context.viewerId?.trim().toLowerCase();
  if (viewerId) return senderId === viewerId;
  if (!context.source && !context.askingUser) return senderId === "local";
  return false;
}

/**
 * Detect an active `@...` mention at `caretOffset` (default end of text) in a custom chat
 * composer (supports `@local:agent` and `@node:agent`, ignores `[[adi:...]]`).
 */
export function detectCustomChatAtMention(
  text: string,
  caretOffset = text.length,
): { start: number; end: number; query: string } | null {
  if (!text) return null;
  const limit = Math.max(0, Math.min(caretOffset, text.length));
  const beforeCaret = text.slice(0, limit);
  const refs = findAdiRefMatches(beforeCaret);
  const lastRefEnd = refs.length > 0 ? refs[refs.length - 1].end : 0;
  const tail = beforeCaret.slice(lastRefEnd);
  const match = tail.match(/(?:^|\s)@([a-zA-Z0-9._:-]*)$/);
  if (!match || match.index === undefined) return null;
  const atOffset = match[0].startsWith("@") ? 0 : 1;
  return {
    start: lastRefEnd + match.index + atOffset,
    end: limit,
    query: match[1] ?? "",
  };
}

export function roomReplyRuleHint(participants: readonly CustomChatParticipant[]): string {
  const agents = participants.filter((p) => p.kind === "agent");
  if (agents.length === 0) {
    return "Messages are saved to this room for participants.";
  }
  if (agents.length === 1) {
    const handle = agentRunningKey(agents[0].id, agents[0].source);
    return `@${handle} replies automatically to new messages.`;
  }
  return "Mention @agent (or @node:agent) or @all to ask agents in this room to reply.";
}

function participantKindOf(value: unknown): CustomChatParticipantKind {
  return value === "user" ? "user" : "agent";
}

function participantOf(value: unknown): CustomChatParticipant {
  const item = object(value);
  const id = requiredText(item.id);
  const label = optionalText(item.label) ?? id;
  const source = optionalText(item.source);
  return {
    kind: participantKindOf(item.kind),
    id,
    label,
    ...(source ? { source } : {}),
  };
}

function replyRefOf(value: unknown): CustomChatReplyRef | null {
  if (!isObject(value)) return null;
  const id = optionalText(value.id);
  if (!id) return null;
  const senderSource = optionalText(value.sender_source);
  return {
    id,
    sender_kind: participantKindOf(value.sender_kind),
    sender_id: text(value.sender_id),
    sender_label: optionalText(value.sender_label) ?? text(value.sender_id) ?? "Unknown",
    ...(senderSource ? { sender_source: senderSource } : {}),
    text: text(value.text),
  };
}

export function formatAttachmentsPreview(attachments?: readonly AgentAttachment[]): string {
  if (!attachments || attachments.length === 0) return "";
  if (attachments.length === 1) {
    const name = attachments[0]?.name.trim();
    return name ? `📎 ${name}` : "📎 Attachment";
  }
  return `📎 ${attachments.length} files`;
}

function attachmentOf(value: unknown): AgentAttachment | null {
  if (!isObject(value)) return null;
  const id = optionalText(value.id);
  if (!id) return null;
  return {
    id,
    name: optionalText(value.name) ?? "Attached file",
    media_type: optionalText(value.media_type) ?? "application/octet-stream",
    size: number(value.size),
  };
}

function reactionOf(value: unknown): CustomChatReaction | null {
  if (!isObject(value)) return null;
  const emoji = optionalText(value.emoji)?.trim();
  if (!emoji) return null;
  const users = Array.isArray(value.users)
    ? value.users
        .filter((entry): entry is string => typeof entry === "string")
        .map((entry) => entry.trim())
        .filter(Boolean)
    : [];
  if (users.length === 0) return null;
  return { emoji, users };
}

function messageOf(value: unknown): CustomChatMessage {
  const item = object(value);
  const runId = optionalText(item.run_id);
  const senderSource = optionalText(item.sender_source);
  const replyTo = replyRefOf(item.reply_to);
  const editedAt =
    typeof item.edited_at === "number" && Number.isFinite(item.edited_at) && item.edited_at > 0
      ? item.edited_at
      : undefined;
  const attachments = Array.isArray(item.attachments)
    ? item.attachments.map(attachmentOf).filter((entry): entry is AgentAttachment => entry !== null)
    : [];
  const reactions = Array.isArray(item.reactions)
    ? item.reactions.map(reactionOf).filter((entry): entry is CustomChatReaction => entry !== null)
    : [];
  return {
    id: requiredText(item.id),
    sender_kind: participantKindOf(item.sender_kind),
    sender_id: text(item.sender_id),
    sender_label: optionalText(item.sender_label) ?? text(item.sender_id) ?? "Unknown",
    ...(senderSource ? { sender_source: senderSource } : {}),
    text: text(item.text),
    at: number(item.at),
    ...(runId ? { run_id: runId } : {}),
    ...(replyTo ? { reply_to: replyTo } : {}),
    ...(editedAt ? { edited_at: editedAt } : {}),
    ...(attachments.length > 0 ? { attachments } : {}),
    ...(reactions.length > 0 ? { reactions } : {}),
  };
}

function stringListOf(value: unknown): string[] {
  return array(value)
    .filter((entry): entry is string => typeof entry === "string")
    .map((entry) => entry.trim())
    .filter(Boolean);
}

function summaryOf(value: unknown): CustomChatSummary {
  const item = object(value);
  const lastRaw = item.last_message;
  const unreadCount = Math.max(0, Math.floor(number(item.unread_count)));
  const escalationId = optionalText(item.escalation_id);
  return {
    id: requiredText(item.id),
    title: optionalText(item.title) ?? "Custom chat",
    participants: array(item.participants).map(participantOf),
    message_count: number(item.message_count),
    ...(unreadCount > 0 ? { unread_count: unreadCount } : {}),
    ...(lastRaw && typeof lastRaw === "object" ? { last_message: messageOf(lastRaw) } : {}),
    running_agents: stringListOf(item.running_agents),
    ...(item.hidden === true ? { hidden: true } : {}),
    ...(escalationId ? { escalation_id: escalationId } : {}),
    created_at: number(item.created_at),
    updated_at: number(item.updated_at),
  };
}

function agentLinkOf(value: unknown): CustomChatAgentLink | null {
  if (!isObject(value)) return null;
  const agent = optionalText(value.agent);
  const runId = optionalText(value.run_id);
  if (!agent || !runId) return null;
  const source = optionalText(value.source);
  return {
    agent,
    ...(source ? { source } : {}),
    run_id: runId,
    synced_turn_seq: number(value.synced_turn_seq),
    last_prompted_msg_idx: number(value.last_prompted_msg_idx),
  };
}

function pendingQuestionOf(value: unknown): CustomChatPendingQuestion | null {
  if (!isObject(value)) return null;
  const agent = optionalText(value.agent);
  const runId = optionalText(value.run_id);
  if (!agent || !runId) return null;
  const source = optionalText(value.source);
  return {
    agent,
    ...(source ? { source } : {}),
    run_id: runId,
    headline: text(value.headline),
  };
}

function roomOf(value: unknown): CustomChatRoom {
  const item = object(value);
  const links = Array.isArray(item.agent_links)
    ? item.agent_links.map(agentLinkOf).filter((link): link is CustomChatAgentLink => link !== null)
    : undefined;
  const escalationId = optionalText(item.escalation_id);
  return {
    id: requiredText(item.id),
    title: optionalText(item.title) ?? "Custom chat",
    participants: array(item.participants).map(participantOf),
    messages: array(item.messages).map(messageOf),
    ...(links && links.length > 0 ? { agent_links: links } : {}),
    ...(item.hidden === true ? { hidden: true } : {}),
    ...(escalationId ? { escalation_id: escalationId } : {}),
    created_at: number(item.created_at),
    updated_at: number(item.updated_at),
  };
}

function listFromWire(data: JsonObject, source?: string): CustomChatSummary[] {
  return array(data.rooms).map((entry) => {
    const summary = summaryOf(entry);
    return source ? { ...summary, source } : summary;
  });
}

export function isUnsupportedCustomChatsError(error: unknown): boolean {
  if (!(error instanceof AppChatError)) return false;
  return (
    error.status === 404 ||
    error.status === 501 ||
    /has no \/api\/custom-chats endpoint/i.test(error.message)
  );
}

export function roomViewFromWire(data: JsonObject): CustomChatRoomView {
  const dispatchErrors = Array.isArray(data.dispatch_errors)
    ? stringListOf(data.dispatch_errors)
    : [];
  const syncErrors = Array.isArray(data.sync_errors) ? stringListOf(data.sync_errors) : [];
  const pendingQuestions = Array.isArray(data.pending_questions)
    ? data.pending_questions
        .map(pendingQuestionOf)
        .filter((q): q is CustomChatPendingQuestion => q !== null)
    : [];
  const viewerId = optionalText(data.viewer_id);
  const viewerSiblings = Array.isArray(data.viewer_siblings)
    ? stringListOf(data.viewer_siblings)
    : [];
  return {
    room: roomOf(data.room),
    running_agents: stringListOf(data.running_agents),
    ...(dispatchErrors.length > 0 ? { dispatch_errors: dispatchErrors } : {}),
    ...(syncErrors.length > 0 ? { sync_errors: syncErrors } : {}),
    ...(pendingQuestions.length > 0 ? { pending_questions: pendingQuestions } : {}),
    ...(viewerId ? { viewer_id: viewerId } : {}),
    ...(viewerSiblings.length > 0 ? { viewer_siblings: viewerSiblings } : {}),
  };
}

export async function listCustomChats(
  signal?: AbortSignal,
  source?: string,
): Promise<CustomChatSummary[]> {
  try {
    const raw = await request("/custom-chats", signal, undefined, source);
    const rooms = listFromWire(raw, source);
    writeSaved(savedListKey(source), { rooms });
    return rooms;
  } catch (error) {
    if (source && isUnsupportedCustomChatsError(error)) {
      return [];
    }
    throw error;
  }
}

export function savedCustomChats(
  source?: string,
  storage?: Storage,
): Saved<CustomChatSummary[]> | undefined {
  return readSaved(
    savedListKey(source),
    fromSaved((data) => listFromWire(data, source)),
    storage,
  );
}

export async function getCustomChat(
  id: string,
  signal?: AbortSignal,
  source?: string,
): Promise<CustomChatRoomView> {
  const raw = await request(
    `/custom-chats/get?id=${encodeURIComponent(id)}`,
    signal,
    undefined,
    source,
  );
  const view = roomViewFromWire(raw);
  writeSaved(savedRoomKey(id, source), view);
  return view;
}

export function savedCustomChat(
  id: string,
  source?: string,
  storage?: Storage,
): Saved<CustomChatRoomView> | undefined {
  return readSaved(savedRoomKey(id, source), fromSaved(roomViewFromWire), storage);
}

export function removeSavedCustomChat(
  id: string,
  source?: string,
  storage = browserStorage(),
): void {
  try {
    storage?.removeItem(savedRoomKey(id, source));
  } catch {
    /* Ignore storage errors in private mode. */
  }
}

export async function createCustomChat(
  payload: { title?: string; participants: CustomChatParticipant[] },
  source?: string,
): Promise<CustomChatRoomView> {
  const raw = await request(
    "/custom-chats/create",
    undefined,
    {
      title: payload.title?.trim() ?? "",
      participants: payload.participants,
    },
    source,
  );
  const view = roomViewFromWire(raw);
  writeSaved(savedRoomKey(view.room.id, source), view);
  return view;
}

export async function sendCustomChatMessage(
  payload: {
    id: string;
    text: string;
    sender_label?: string;
    reply_to_id?: string;
    attachments?: string[];
  },
  source?: string,
): Promise<CustomChatRoomView> {
  const raw = await request("/custom-chats/message", undefined, payload, source);
  const view = roomViewFromWire(raw);
  writeSaved(savedRoomKey(view.room.id, source), view);
  return view;
}

export async function editCustomChatMessage(
  payload: { id: string; message_id: string; text: string },
  source?: string,
): Promise<CustomChatRoomView> {
  const raw = await request("/custom-chats/message/edit", undefined, payload, source);
  const view = roomViewFromWire(raw);
  writeSaved(savedRoomKey(view.room.id, source), view);
  return view;
}

export async function reactToCustomChatMessage(
  payload: { id: string; message_id: string; emoji: string },
  source?: string,
): Promise<CustomChatRoomView> {
  const raw = await request("/custom-chats/message/react", undefined, payload, source);
  const view = roomViewFromWire(raw);
  writeSaved(savedRoomKey(view.room.id, source), view);
  return view;
}

/**
 * Apply an optimistic emoji reaction toggle to `messageId` in a cached `CustomChatRoomView` so
 * clicking a reaction updates immediately before the network round trip settles.
 */
export function toggleMessageReactionOptimistically(
  view: CustomChatRoomView,
  messageId: string,
  emoji: string,
  viewerId: string,
): CustomChatRoomView {
  const trimmedEmoji = emoji.trim();
  const normalizedViewer = viewerId.trim();
  if (!trimmedEmoji || !normalizedViewer) return view;
  const viewerLower = normalizedViewer.toLowerCase();
  let changed = false;
  const messages = view.room.messages.map((msg) => {
    if (msg.id !== messageId) return msg;
    changed = true;
    const prev = msg.reactions ?? [];
    const idx = prev.findIndex((r) => r.emoji === trimmedEmoji);
    let next: CustomChatReaction[];
    if (idx >= 0) {
      const target = prev[idx]!;
      const hasViewer = target.users.some((u) => u.trim().toLowerCase() === viewerLower);
      const nextUsers = hasViewer
        ? target.users.filter((u) => u.trim().toLowerCase() !== viewerLower)
        : [...target.users, normalizedViewer];
      if (nextUsers.length === 0) {
        next = [...prev.slice(0, idx), ...prev.slice(idx + 1)];
      } else {
        next = [...prev.slice(0, idx), { ...target, users: nextUsers }, ...prev.slice(idx + 1)];
      }
    } else {
      next = [...prev, { emoji: trimmedEmoji, users: [normalizedViewer] }];
    }
    if (next.length === 0) {
      const { reactions: _removed, ...rest } = msg;
      return rest;
    }
    return { ...msg, reactions: next };
  });
  if (!changed) return view;
  return { ...view, room: { ...view.room, messages } };
}

export async function updateCustomChat(
  payload: {
    id: string;
    title?: string;
    participants?: CustomChatParticipant[];
    hidden?: boolean;
  },
  source?: string,
): Promise<CustomChatRoomView> {
  const raw = await request("/custom-chats/update", undefined, payload, source);
  const view = roomViewFromWire(raw);
  writeSaved(savedRoomKey(view.room.id, source), view);
  return view;
}

export async function deleteCustomChat(id: string, source?: string): Promise<void> {
  await request("/custom-chats/delete", undefined, { id }, source);
  removeSavedCustomChat(id, source);
}

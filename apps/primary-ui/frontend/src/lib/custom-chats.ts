import { findAdiRefMatches } from "./adi-refs";
import { readSaved, writeSaved, type Saved } from "./saved-results";
import { sourceKey } from "./app-chat-sources";
import {
  array,
  fromSaved,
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

export interface CustomChatMessage {
  id: string;
  sender_kind: CustomChatParticipantKind;
  sender_id: string;
  sender_label: string;
  sender_source?: string;
  text: string;
  at: number;
  run_id?: string;
}

export interface CustomChatRoom {
  id: string;
  title: string;
  participants: CustomChatParticipant[];
  messages: CustomChatMessage[];
  hidden?: boolean;
  created_at: number;
  updated_at: number;
}

export interface CustomChatSummary {
  id: string;
  title: string;
  participants: CustomChatParticipant[];
  message_count: number;
  last_message?: CustomChatMessage;
  running_agents: string[];
  hidden?: boolean;
  created_at: number;
  updated_at: number;
}

export interface CustomChatRoomView {
  room: CustomChatRoom;
  running_agents: string[];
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

export function agentRunningKey(id: string, source?: string): string {
  const trimmedSource = source?.trim();
  return trimmedSource ? `${trimmedSource}:${id}` : id;
}

/**
 * Preferred `@mention` handle for a participant in a room. Uses `<source>:<id>` when a remote
 * agent's id collides with another agent in the same room (e.g. local `adi-agent` +
 * `hetzner-nosh:adi-agent`); otherwise keeps the short `<id>`.
 */
export function participantMentionHandle(
  participant: CustomChatParticipant,
  participants: readonly CustomChatParticipant[],
): string {
  if (participant.kind === "agent" && participant.source) {
    const idLower = participant.id.toLowerCase();
    const sameIdCount = participants.filter(
      (p) => p.kind === "agent" && p.id.toLowerCase() === idLower,
    ).length;
    if (sameIdCount > 1) return `${participant.source}:${participant.id}`;
  }
  return participant.id;
}

/** Detect a trailing `@...` mention in a custom chat composer (supports `@node:agent`, ignores `[[adi:...]]`). */
export function detectCustomChatAtMention(
  text: string,
): { start: number; end: number; query: string } | null {
  if (!text) return null;
  const refs = findAdiRefMatches(text);
  const lastRefEnd = refs.length > 0 ? refs[refs.length - 1].end : 0;
  const tail = text.slice(lastRefEnd);
  const match = tail.match(/(?:^|\s)@([a-zA-Z0-9._:-]*)$/);
  if (!match || match.index === undefined) return null;
  const atOffset = match[0].startsWith("@") ? 0 : 1;
  return {
    start: lastRefEnd + match.index + atOffset,
    end: text.length,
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

function messageOf(value: unknown): CustomChatMessage {
  const item = object(value);
  const runId = optionalText(item.run_id);
  const senderSource = optionalText(item.sender_source);
  return {
    id: requiredText(item.id),
    sender_kind: participantKindOf(item.sender_kind),
    sender_id: text(item.sender_id),
    sender_label: optionalText(item.sender_label) ?? text(item.sender_id) ?? "Unknown",
    ...(senderSource ? { sender_source: senderSource } : {}),
    text: text(item.text),
    at: number(item.at),
    ...(runId ? { run_id: runId } : {}),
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
  return {
    id: requiredText(item.id),
    title: optionalText(item.title) ?? "Custom chat",
    participants: array(item.participants).map(participantOf),
    message_count: number(item.message_count),
    ...(lastRaw && typeof lastRaw === "object" ? { last_message: messageOf(lastRaw) } : {}),
    running_agents: stringListOf(item.running_agents),
    ...(item.hidden === true ? { hidden: true } : {}),
    created_at: number(item.created_at),
    updated_at: number(item.updated_at),
  };
}

function roomOf(value: unknown): CustomChatRoom {
  const item = object(value);
  return {
    id: requiredText(item.id),
    title: optionalText(item.title) ?? "Custom chat",
    participants: array(item.participants).map(participantOf),
    messages: array(item.messages).map(messageOf),
    ...(item.hidden === true ? { hidden: true } : {}),
    created_at: number(item.created_at),
    updated_at: number(item.updated_at),
  };
}

function listFromWire(data: JsonObject): CustomChatSummary[] {
  return array(data.rooms).map(summaryOf);
}

function roomViewFromWire(data: JsonObject): CustomChatRoomView {
  return {
    room: roomOf(data.room),
    running_agents: stringListOf(data.running_agents),
  };
}

export async function listCustomChats(
  signal?: AbortSignal,
  source?: string,
): Promise<CustomChatSummary[]> {
  const raw = await request("/custom-chats", signal, undefined, source);
  const rooms = listFromWire(raw);
  writeSaved(savedListKey(source), { rooms });
  return rooms;
}

export function savedCustomChats(
  source?: string,
  storage?: Storage,
): Saved<CustomChatSummary[]> | undefined {
  return readSaved(savedListKey(source), fromSaved(listFromWire), storage);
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
  payload: { id: string; text: string; sender_label?: string },
  source?: string,
): Promise<CustomChatRoomView> {
  const raw = await request("/custom-chats/message", undefined, payload, source);
  const view = roomViewFromWire(raw);
  writeSaved(savedRoomKey(view.room.id, source), view);
  return view;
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
}

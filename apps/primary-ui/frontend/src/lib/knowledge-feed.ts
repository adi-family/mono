import { findAdiRefMatches } from "./adi-refs";
import type { Conversation } from "./app-chat";
import type { KnowledgeNoteDto } from "./knowledge";
import type { EntityConversationSummary } from "../components/EntityActivityFeed";

export type KnowledgeNoteFeedItem =
  | {
      type: "conversation";
      key: string;
      atMs: number;
      conversation: EntityConversationSummary;
    }
  | {
      type: "event";
      key: string;
      atMs: number;
      kind: "created" | "updated";
      what: string;
      at: number;
    };

function toMillis(ts: number): number {
  if (!Number.isFinite(ts) || ts <= 0) return 0;
  return ts > 10_000_000_000 ? ts : ts * 1000;
}

function textMentionsNote(text: string, base: string, noteId: string): boolean {
  if (!text) return false;
  // 1. Exact [[adi:knowledge:...]] reference token match.
  for (const match of findAdiRefMatches(text)) {
    if (match.ref.kind === "knowledge" && match.ref.base === base && match.ref.noteId === noteId) {
      return true;
    }
  }
  // 2. Direct `<base>/<noteId>` address mention (bounded so prefix collisions don't match).
  const address = `${base}/${noteId}`;
  let idx = text.indexOf(address);
  while (idx >= 0) {
    const after = text[idx + address.length];
    if (!after || !/[a-zA-Z0-9._-]/.test(after)) return true;
    idx = text.indexOf(address, idx + address.length);
  }
  // 3. Direct `/knowledge?base=...&note=...` URL mention.
  const encodedBase = encodeURIComponent(base);
  const encodedNote = encodeURIComponent(noteId);
  if (
    (text.includes(`base=${encodedBase}`) || text.includes(`base=${base}`)) &&
    (text.includes(`note=${encodedNote}`) || text.includes(`note=${noteId}`))
  ) {
    return true;
  }
  return false;
}

/** Whether a conversation's title or opening message references the given knowledge note. */
export function conversationMentionsKnowledgeNote(
  conv: Pick<Conversation, "title" | "message">,
  note: Pick<KnowledgeNoteDto, "base" | "id">,
): boolean {
  return (
    textMentionsNote(conv.title, note.base, note.id) ||
    textMentionsNote(conv.message, note.base, note.id)
  );
}

/**
 * Build a chronological comment-style feed for a knowledge note: note creation/update
 * events + linked conversations (from the machine's conversation index and optimistic starts).
 */
export function buildKnowledgeNoteFeedItems(
  note: Pick<KnowledgeNoteDto, "base" | "id" | "created_at" | "updated_at">,
  conversations: readonly Conversation[],
  optimisticConversations: readonly EntityConversationSummary[] = [],
): KnowledgeNoteFeedItem[] {
  const byRun = new Map<string, EntityConversationSummary>();

  for (const conv of conversations) {
    if (!conversationMentionsKnowledgeNote(conv, note)) continue;
    byRun.set(`${conv.agent}:${conv.runId}`, {
      agent: conv.agent,
      run_id: conv.runId,
      title: conv.title,
      preview: conv.message,
      last_activity: conv.lastActivity,
      running: conv.running,
    });
  }

  for (const conv of optimisticConversations) {
    const key = `${conv.agent}:${conv.run_id}`;
    if (!byRun.has(key)) {
      byRun.set(key, conv);
    }
  }

  const items: KnowledgeNoteFeedItem[] = [];

  if (note.created_at > 0) {
    items.push({
      type: "event",
      key: `ev:created:${note.created_at}`,
      atMs: toMillis(note.created_at),
      kind: "created",
      what: "Note created",
      at: note.created_at,
    });
  }

  if (note.updated_at > 0 && note.updated_at !== note.created_at) {
    items.push({
      type: "event",
      key: `ev:updated:${note.updated_at}`,
      atMs: toMillis(note.updated_at),
      kind: "updated",
      what: "Note updated",
      at: note.updated_at,
    });
  }

  for (const [key, conv] of byRun.entries()) {
    items.push({
      type: "conversation",
      key: `conv:${key}`,
      atMs: toMillis(conv.last_activity),
      conversation: conv,
    });
  }

  items.sort((a, b) => {
    if (a.atMs !== b.atMs) return a.atMs - b.atMs;
    const aCreated = a.type === "event" && a.kind === "created" ? 0 : 1;
    const bCreated = b.type === "event" && b.kind === "created" ? 0 : 1;
    if (aCreated !== bCreated) return aCreated - bCreated;
    return a.key.localeCompare(b.key);
  });

  return items;
}

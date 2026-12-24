import { findAdiRefMatches, type AdiRef } from "../adi-refs";
import type { Agent } from "../app-chat";
import { isLaunchable } from "../app-chat-model";
import type { TaskActivity, TaskComment, TaskConversation } from "./types";

export type TaskFeedItem =
  | {
      type: "conversation";
      key: string;
      atMs: number;
      conversation: TaskConversation;
    }
  | {
      type: "comment";
      key: string;
      atMs: number;
      comment: TaskComment;
    }
  | {
      type: "event";
      key: string;
      atMs: number;
      event: TaskActivity;
    };

function toMillis(ts: number): number {
  if (!Number.isFinite(ts) || ts <= 0) return 0;
  return ts > 10_000_000_000 ? ts : ts * 1000;
}

/**
 * Merge task conversations (including optimistic just-started threads) and lifecycle
 * activity events into one reverse-chronological comment-style stream (newest -> oldest).
 */
export function buildTaskFeedItems(
  conversations: readonly TaskConversation[],
  activity: readonly TaskActivity[],
  optimisticConversations: readonly TaskConversation[] = [],
  comments: readonly TaskComment[] = [],
): TaskFeedItem[] {
  const byRun = new Map<string, TaskConversation>();
  for (const conv of conversations) {
    byRun.set(`${conv.agent}:${conv.run_id}`, conv);
  }
  for (const conv of optimisticConversations) {
    const key = `${conv.agent}:${conv.run_id}`;
    if (!byRun.has(key)) {
      byRun.set(key, conv);
    }
  }

  const items: TaskFeedItem[] = [];

  for (const [key, conv] of byRun.entries()) {
    items.push({
      type: "conversation",
      key: `conv:${key}`,
      atMs: toMillis(conv.last_activity),
      conversation: conv,
    });
  }

  for (const comment of comments) {
    items.push({
      type: "comment",
      key: `comment:${comment.id}`,
      atMs: toMillis(comment.created_at),
      comment,
    });
  }

  activity.forEach((event, idx) => {
    if (event.kind === "message" && event.agent && event.run_id) {
      const convKey = `${event.agent}:${event.run_id}`;
      if (byRun.has(convKey)) return;
    }
    items.push({
      type: "event",
      key: `ev:${event.kind}:${event.at}:${idx}`,
      atMs: toMillis(event.at),
      event,
    });
  });

  items.sort((a, b) => {
    if (a.atMs !== b.atMs) return b.atMs - a.atMs;
    const aCreated = a.type === "event" && a.event.kind === "created" ? 1 : 0;
    const bCreated = b.type === "event" && b.event.kind === "created" ? 1 : 0;
    if (aCreated !== bCreated) return aCreated - bCreated;
    return a.key.localeCompare(b.key);
  });

  return items;
}

export interface ActiveAtMention {
  /** Character index of `@` in the text. */
  start: number;
  /** End index of the mention token in the text. */
  end: number;
  /** Partial agent name typed after `@`. */
  query: string;
}

/**
 * Detect an active `@agent` mention being typed at `caretOffset` (defaults to end of string),
 * ignoring `@node` suffixes inside `[[adi:...]]` tokens.
 */
export function detectTrailingAtMention(
  text: string,
  caretOffset = text.length,
): ActiveAtMention | null {
  if (!text) return null;
  const cursor = Math.max(0, Math.min(text.length, caretOffset));
  const refs = findAdiRefMatches(text);
  let lastRefEnd = 0;
  for (const ref of refs) {
    if (ref.start < cursor && cursor <= ref.end) {
      return null;
    }
    if (ref.end <= cursor) {
      lastRefEnd = ref.end;
    }
  }
  const beforeCaret = text.slice(lastRefEnd, cursor);
  const match = beforeCaret.match(/(?:^|\s)@([a-zA-Z0-9._-]*)$/);
  if (!match || match.index === undefined) return null;
  const atOffset = match[0].startsWith("@") ? 0 : 1;
  const start = lastRefEnd + match.index + atOffset;
  const afterTail = text.slice(cursor).match(/^[a-zA-Z0-9._-]*/)?.[0] ?? "";
  return {
    start,
    end: cursor + afterTail.length,
    query: match[1] ?? "",
  };
}

function hasBoundedToken(text: string, token: string): boolean {
  if (!text || !token) return false;
  let idx = text.indexOf(token);
  while (idx >= 0) {
    const before = idx > 0 ? text[idx - 1] : "";
    const after = text[idx + token.length] ?? "";
    const beforeOk = !before || !/[a-zA-Z0-9._-]/.test(before);
    const afterOk = !after || !/[a-zA-Z0-9._-]/.test(after);
    if (beforeOk && afterOk) return true;
    idx = text.indexOf(token, idx + token.length);
  }
  return false;
}

/**
 * Determine whether `prompt` already carries an explicit reference to `entityRef` so we don't
 * redundantly prepend `[[adi:...]]`, while avoiding false positives on common words or prefix
 * collisions (e.g. `"check pulse status"` for `app:pulse`, or `"T-420"` for `task:T-42`).
 */
export function promptReferencesEntity(prompt: string, entityRef: AdiRef): boolean {
  if (!prompt) return false;
  for (const match of findAdiRefMatches(prompt)) {
    const ref = match.ref;
    if (ref.kind !== entityRef.kind) continue;
    switch (entityRef.kind) {
      case "task":
        if (ref.kind === "task" && ref.id === entityRef.id) return true;
        break;
      case "app":
        if (ref.kind === "app" && ref.id.toLowerCase() === entityRef.id.toLowerCase()) return true;
        break;
      case "knowledge":
        if (
          ref.kind === "knowledge" &&
          ref.base === entityRef.base &&
          (ref.noteId ?? "") === (entityRef.noteId ?? "")
        ) {
          return true;
        }
        break;
      case "chat":
        if (ref.kind === "chat" && ref.runId === entityRef.runId) return true;
        break;
      case "custom-chat":
        if (ref.kind === "custom-chat" && ref.roomId === entityRef.roomId) return true;
        break;
      case "agent":
        if (ref.kind === "agent" && ref.name.toLowerCase() === entityRef.name.toLowerCase()) {
          return true;
        }
        break;
      case "file":
        if (ref.kind === "file" && ref.path === entityRef.path) return true;
        break;
    }
  }

  // Only allow bare bounded IDs for unambiguous structured identifiers (tasks and knowledge note addresses).
  if (entityRef.kind === "task") {
    return hasBoundedToken(prompt, entityRef.id);
  }
  if (entityRef.kind === "knowledge" && entityRef.noteId) {
    return hasBoundedToken(prompt, `${entityRef.base}/${entityRef.noteId}`);
  }
  return false;
}

/** Sort and filter launchable agents for `@mention` suggestions (assignee first, then starred). */
export function filterMentionAgents(
  agents: readonly Agent[],
  query: string,
  assignee?: string | null,
): Agent[] {
  const needle = query.trim().toLowerCase();
  const assigneeName = assignee?.trim().toLowerCase() || "";
  const launchable = agents.filter(isLaunchable);

  const filtered = needle
    ? launchable.filter((agent) => {
        const name = agent.name.toLowerCase();
        const display = (agent.displayName ?? "").toLowerCase();
        return name.includes(needle) || display.includes(needle);
      })
    : launchable;

  return [...filtered].sort((a, b) => {
    if (needle) {
      const aStarts = a.name.toLowerCase().startsWith(needle) ? 0 : 1;
      const bStarts = b.name.toLowerCase().startsWith(needle) ? 0 : 1;
      if (aStarts !== bStarts) return aStarts - bStarts;
    }
    const aAssignee = assigneeName && a.name.toLowerCase() === assigneeName ? 0 : 1;
    const bAssignee = assigneeName && b.name.toLowerCase() === assigneeName ? 0 : 1;
    if (aAssignee !== bAssignee) return aAssignee - bAssignee;
    const aStar = a.starred ? 0 : 1;
    const bStar = b.starred ? 0 : 1;
    if (aStar !== bStar) return aStar - bStar;
    const aAdi = a.name === "adi-agent" ? 0 : 1;
    const bAdi = b.name === "adi-agent" ? 0 : 1;
    if (aAdi !== bAdi) return aAdi - bAdi;
    return a.name.localeCompare(b.name);
  });
}

function maskAdiRefs(text: string): string {
  const matches = findAdiRefMatches(text);
  if (matches.length === 0) return text;
  let out = "";
  let cursor = 0;
  for (const m of matches) {
    out += text.slice(cursor, m.start);
    out += " ".repeat(m.end - m.start);
    cursor = m.end;
  }
  out += text.slice(cursor);
  return out;
}

export type ParsedTaskPrompt =
  | {
      ok: true;
      agent: string;
      prompt: string;
      mentioned: boolean;
    }
  | {
      ok: false;
      error: string;
    };

/**
 * Parse a task comment-composer prompt like `@agenta what we can do?` into the target
 * agent name and prompt body. Ignores `@node` suffixes inside `[[adi:...]]` tokens.
 */
export function parseTaskAgentPrompt(
  rawInput: string,
  agents: readonly Agent[],
  fallbackAgent: string,
): ParsedTaskPrompt {
  const trimmed = rawInput.trim();
  if (!trimmed) {
    return { ok: false, error: "Write a message to start a conversation." };
  }

  const launchable = agents.filter(isLaunchable);
  const byName = new Map<string, Agent>();
  for (const agent of launchable) {
    byName.set(agent.name.toLowerCase(), agent);
  }

  const masked = maskAdiRefs(trimmed);

  // 1. Check for a leading `@agent` mention (e.g. `@agenta what we can do?`).
  const leading = masked.match(/^@([a-zA-Z0-9._-]+)(?:\s+([\s\S]*))?$/);
  if (leading) {
    const rawMention = leading[1];
    const matched = byName.get(rawMention.toLowerCase());
    const rest = trimmed.slice(rawMention.length + 1).trim();

    if (matched) {
      if (!rest) {
        return { ok: false, error: `Add a message after @${matched.name}.` };
      }
      return { ok: true, agent: matched.name, prompt: rest, mentioned: true };
    }

    if (launchable.length > 0) {
      return {
        ok: false,
        error: `Agent "@${rawMention}" is not available on this machine.`,
      };
    }

    // Agents list hasn't loaded yet; trust the explicit @mention.
    if (!rest) {
      return { ok: false, error: `Add a message after @${rawMention}.` };
    }
    return { ok: true, agent: rawMention, prompt: rest, mentioned: true };
  }

  // 2. Check for an inline `@agent` mention anywhere in the text matching a known launchable agent.
  const inlineMatches = masked.matchAll(/(?:^|\s)@([a-zA-Z0-9._-]+)/g);
  for (const m of inlineMatches) {
    const matched = byName.get(m[1].toLowerCase());
    if (matched) {
      return { ok: true, agent: matched.name, prompt: trimmed, mentioned: true };
    }
  }

  // 3. Fall back to the selected/default agent.
  const target = fallbackAgent.trim();
  if (!target) {
    return { ok: false, error: "Choose an agent or mention one with @agent." };
  }
  return { ok: true, agent: target, prompt: trimmed, mentioned: false };
}

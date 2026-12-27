import { formatAdiRefsAsText } from "./adi-refs";
import type { CustomChatMessage } from "./custom-chats";
import { stripMarkdown } from "./strip-markdown";

export const MESSENGER_GROUP_WINDOW_MS = 5 * 60 * 1000;

export interface SenderAccent {
  name: string;
  text: string;
  avatarBg: string;
  border: string;
  quoteBg: string;
}

const SENDER_PALETTE: readonly SenderAccent[] = [
  {
    name: "sky",
    text: "text-sky-600 dark:text-sky-400",
    avatarBg: "bg-sky-500/18",
    border: "border-sky-500",
    quoteBg: "bg-sky-500/[0.09] hover:bg-sky-500/[0.14]",
  },
  {
    name: "rose",
    text: "text-rose-600 dark:text-rose-400",
    avatarBg: "bg-rose-500/18",
    border: "border-rose-500",
    quoteBg: "bg-rose-500/[0.09] hover:bg-rose-500/[0.14]",
  },
  {
    name: "emerald",
    text: "text-emerald-600 dark:text-emerald-400",
    avatarBg: "bg-emerald-500/18",
    border: "border-emerald-500",
    quoteBg: "bg-emerald-500/[0.09] hover:bg-emerald-500/[0.14]",
  },
  {
    name: "violet",
    text: "text-violet-600 dark:text-violet-400",
    avatarBg: "bg-violet-500/18",
    border: "border-violet-500",
    quoteBg: "bg-violet-500/[0.09] hover:bg-violet-500/[0.14]",
  },
  {
    name: "amber",
    text: "text-amber-600 dark:text-amber-400",
    avatarBg: "bg-amber-500/18",
    border: "border-amber-500",
    quoteBg: "bg-amber-500/[0.09] hover:bg-amber-500/[0.14]",
  },
  {
    name: "cyan",
    text: "text-cyan-600 dark:text-cyan-400",
    avatarBg: "bg-cyan-500/18",
    border: "border-cyan-500",
    quoteBg: "bg-cyan-500/[0.09] hover:bg-cyan-500/[0.14]",
  },
  {
    name: "fuchsia",
    text: "text-fuchsia-600 dark:text-fuchsia-400",
    avatarBg: "bg-fuchsia-500/18",
    border: "border-fuchsia-500",
    quoteBg: "bg-fuchsia-500/[0.09] hover:bg-fuchsia-500/[0.14]",
  },
];

/** Deterministic Telegram-style accent palette for a sender key (`kind:source:id`). */
export function senderAccent(key: string): SenderAccent {
  const normalized = key.trim().toLowerCase();
  if (!normalized) return SENDER_PALETTE[0];
  let hash = 2166136261;
  for (let i = 0; i < normalized.length; i += 1) {
    hash ^= normalized.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return SENDER_PALETTE[Math.abs(hash) % SENDER_PALETTE.length];
}

export function senderAccentKey(sender: {
  sender_kind: string;
  sender_id: string;
  sender_source?: string;
}): string {
  return `${sender.sender_kind}:${sender.sender_source ?? ""}:${sender.sender_id.toLowerCase()}`;
}

export function initialsOf(label: string): string {
  const words = label
    .trim()
    .split(/[\s._-]+/)
    .filter(Boolean);
  if (words.length >= 2) return `${words[0][0]}${words[1][0]}`.toUpperCase();
  return label.trim().slice(0, 2).toUpperCase() || "U";
}

export function sameCalendarDay(aMs: number, bMs: number): boolean {
  if (!Number.isFinite(aMs) || !Number.isFinite(bMs) || aMs <= 0 || bMs <= 0) return false;
  const a = new Date(aMs);
  const b = new Date(bMs);
  return (
    a.getFullYear() === b.getFullYear() &&
    a.getMonth() === b.getMonth() &&
    a.getDate() === b.getDate()
  );
}

/** Whether `curr` should visually collapse into `prev`'s sender block (no repeated avatar/name). */
export function shouldGroupWithPrevious(
  prev: Pick<CustomChatMessage, "sender_kind" | "sender_id" | "sender_source" | "at"> | undefined,
  curr: Pick<CustomChatMessage, "sender_kind" | "sender_id" | "sender_source" | "at">,
  windowMs = MESSENGER_GROUP_WINDOW_MS,
): boolean {
  if (!prev) return false;
  if (prev.sender_id === "system" || curr.sender_id === "system") return false;
  if (prev.sender_kind !== curr.sender_kind) return false;
  if (prev.sender_id.toLowerCase() !== curr.sender_id.toLowerCase()) return false;
  if ((prev.sender_source ?? "") !== (curr.sender_source ?? "")) return false;
  if (prev.at <= 0 || curr.at <= 0) return false;
  if (!sameCalendarDay(prev.at, curr.at)) return false;
  const delta = curr.at - prev.at;
  return delta >= 0 && delta <= windowMs;
}

export function formatMessageClock(atMs: number): string {
  if (!Number.isFinite(atMs) || atMs <= 0) return "";
  const date = new Date(atMs);
  const hours = String(date.getHours()).padStart(2, "0");
  const minutes = String(date.getMinutes()).padStart(2, "0");
  return `${hours}:${minutes}`;
}

export function formatDayDivider(atMs: number, nowMs = Date.now()): string {
  if (!Number.isFinite(atMs) || atMs <= 0) return "";
  const date = new Date(atMs);
  const now = new Date(nowMs);
  if (sameCalendarDay(atMs, nowMs)) return "Today";
  const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
  if (sameCalendarDay(atMs, yesterday.getTime())) return "Yesterday";
  const sameYear = date.getFullYear() === now.getFullYear();
  return date.toLocaleDateString(undefined, {
    month: "long",
    day: "numeric",
    ...(sameYear ? {} : { year: "numeric" }),
  });
}

export function formatFullTimestamp(atMs: number): string {
  if (!Number.isFinite(atMs) || atMs <= 0) return "";
  return new Date(atMs).toLocaleString(undefined, {
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

export function formatSidebarTimestamp(atMs: number, nowMs = Date.now()): string {
  if (!Number.isFinite(atMs) || atMs <= 0) return "";
  if (sameCalendarDay(atMs, nowMs)) return formatMessageClock(atMs);
  const diffDays = Math.floor((nowMs - atMs) / 86_400_000);
  if (diffDays >= 0 && diffDays < 7) {
    return new Date(atMs).toLocaleDateString(undefined, { weekday: "short" });
  }
  const date = new Date(atMs);
  const sameYear = date.getFullYear() === new Date(nowMs).getFullYear();
  return date.toLocaleDateString(undefined, {
    month: "short",
    day: "numeric",
    ...(sameYear ? {} : { year: "2-digit" }),
  });
}

export function replyPreviewText(text: string, maxLength = 140): string {
  const collapsed = stripMarkdown(formatAdiRefsAsText(text)).replace(/\s+/g, " ").trim();
  if (collapsed.length <= maxLength) return collapsed;
  return `${collapsed.slice(0, maxLength - 1).trimEnd()}…`;
}

const FENCED_CODE_RE = /```[\s\S]*?```|~~~[\s\S]*?~~~/g;
const INLINE_CODE_RE = /`[^`]*`/g;
const MENTION_TOKEN_RE = /(?:^|[^a-zA-Z0-9._:-])@([a-zA-Z0-9][a-zA-Z0-9._:-]*)/g;

/**
 * Returns true if `text` contains an `@mention` (outside code blocks/inline code) matching any
 * handle in `handles` (case-insensitive).
 */
export function messageMentionsAny(text: string, handles: readonly string[]): boolean {
  if (!text || handles.length === 0) return false;
  const targets = new Set(handles.map((h) => h.trim().toLowerCase()).filter(Boolean));
  if (targets.size === 0) return false;
  const stripped = text.replace(FENCED_CODE_RE, " ").replace(INLINE_CODE_RE, " ");
  MENTION_TOKEN_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = MENTION_TOKEN_RE.exec(stripped)) !== null) {
    const raw = match[1]?.replace(/[.,!?;:)\]]+$/, "").toLowerCase();
    if (raw && targets.has(raw)) return true;
  }
  return false;
}

/**
 * Only explicit `@mention`s in shared rooms highlight the whole message row.
 * Replies already render an inline quote block and 1-on-1 DMs are already addressed to the viewer,
 * so neither should draw a row-level alert highlight.
 */
export function shouldHighlightMessageRow(opts: {
  isOwnUser: boolean;
  isDirectUserChat: boolean;
  text: string;
  mentionHandles: readonly string[];
}): boolean {
  if (opts.isOwnUser || opts.isDirectUserChat) return false;
  return messageMentionsAny(opts.text, opts.mentionHandles);
}

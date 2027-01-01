import type { AgentAwait, ConversationRef } from "./app-chat";

export interface FormattedAwait {
  id: string;
  /** Concise label: chat title for watched agent runs, or short description for non-agent awaits. */
  label: string;
  /** Short one-line label shown in the collapsed waiting bar. */
  summaryLabel: string;
  /** Concise live activity indicator for watched runs (e.g. "PyCode", "Running unit tests"). */
  lastAction?: string;
  /** Compact timer or schedule metadata (e.g. "21m", "45s", "1h 5m", "in 2m", "due now"). */
  meta?: string;
  /** Clickable target conversation when this await is watching another agent run. */
  target?: ConversationRef;
}

const FALLBACK_LABEL = "Waiting for a background task to finish.";
const MAX_EXCERPT_CHARS = 140;
const MAX_SUMMARY_CHARS = 90;
const MAX_SUMMARY_TITLE_WITH_ACTION = 60;
const MAX_SUMMARY_ACTION_CHARS = 28;

const STARTED_AGENT_RE = /^You started agent\s+([^\s(]+)\s+\(run\s+([^)]+)\)(?:\s+with:)?\s*/i;
const WAKE_BOILERPLATE_RE =
  /(?:\r?\n){1,2}This wake fires on\b[\s\S]*$|\s+This wake fires on any of four things:[\s\S]*$/i;

function compactText(text: string): string {
  return text.trim().replace(/\s+/g, " ");
}

function truncateText(text: string, maxChars: number): string {
  const flat = compactText(text);
  if (flat.length <= maxChars) return flat;
  const slice = flat.slice(0, maxChars);
  const lastSpace = slice.lastIndexOf(" ");
  const cut = lastSpace >= Math.floor(maxChars * 0.6) ? slice.slice(0, lastSpace) : slice;
  return `${cut.replace(/[.,;:—–-]+$/, "").trimEnd()}…`;
}

function formatShortDuration(seconds: number): string {
  const s = Math.max(0, Math.round(seconds));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 86400) {
    const hours = Math.floor(s / 3600);
    const mins = Math.floor((s % 3600) / 60);
    return mins > 0 ? `${hours}h ${mins}m` : `${hours}h`;
  }
  return `${Math.floor(s / 86400)}d`;
}

function extractAgentTarget(item: AgentAwait, source?: string): ConversationRef | null {
  let agent = item.when?.agent?.trim();
  let runId = item.when?.run_id?.trim();

  if (!agent || !runId) {
    const carryingIdx = item.summary.indexOf("carrying ");
    if (carryingIdx !== -1) {
      const carrying = item.summary.slice(carryingIdx + "carrying ".length);
      const agentMatch = /\bagent=([^\s,]+)/.exec(carrying);
      const runMatch = /\brun_id=([^\s,]+)/.exec(carrying);
      agent ||= agentMatch?.[1];
      runId ||= runMatch?.[1];
    }
  }

  if (!agent || !runId) {
    const match = STARTED_AGENT_RE.exec(item.note.trim());
    if (match) {
      agent ||= match[1];
      runId ||= match[2];
    }
  }

  if (!agent || !runId) return null;
  return { agent, runId, ...(source ? { source } : {}) };
}

function stripWakeBoilerplate(note: string): string {
  return note.trim().replace(WAKE_BOILERPLATE_RE, "").trim();
}

function cleanSummary(summary: string): string {
  return compactText(summary.replace(/,\s*if the check passes$/i, ""));
}

function buildTargetTimer(item: AgentAwait, nowSec: number): string | undefined {
  if (typeof item.at === "number") {
    const remaining = item.at - nowSec;
    return remaining <= 0 ? "due now" : `in ${formatShortDuration(remaining)}`;
  }
  if (typeof item.createdAt === "number" && item.createdAt > 0) {
    return formatShortDuration(Math.max(0, nowSec - item.createdAt));
  }
  return undefined;
}

function buildNonAgentMeta(
  item: AgentAwait,
  nowSec: number,
  includeEventSummary: boolean,
): string | undefined {
  const parts: string[] = [];
  const hasSchedule =
    typeof item.at === "number" || (typeof item.every === "number" && item.every > 0);

  if (typeof item.at === "number") {
    const remaining = item.at - nowSec;
    parts.push(remaining <= 0 ? "due now" : `in ${formatShortDuration(remaining)}`);
  }

  if (typeof item.every === "number" && item.every > 0) {
    parts.push(`every ${formatShortDuration(item.every)}`);
  }

  if (!hasSchedule) {
    if (includeEventSummary) {
      if (item.events && item.events.length > 0) {
        const eventText =
          item.events.length <= 2
            ? item.events.join(", ")
            : `${item.events[0]} +${item.events.length - 1}`;
        parts.push(`on ${eventText}`);
      } else {
        const cleaned = cleanSummary(item.summary);
        if (cleaned) parts.push(cleaned);
      }
    }

    if (typeof item.createdAt === "number" && item.createdAt > 0) {
      parts.push(formatShortDuration(Math.max(0, nowSec - item.createdAt)));
    }
  }

  return parts.length > 0 ? parts.join(" · ") : undefined;
}

/**
 * Turns a raw `AgentAwait` into concise, human-friendly fields for `ChatWaitingStatus`.
 * Strips LLM-facing wake boilerplate and never exposes `item.check` (which may hold secrets).
 */
export function formatAwait(
  item: AgentAwait,
  source?: string,
  nowSec = Math.floor(Date.now() / 1000),
): FormattedAwait {
  const target = extractAgentTarget(item, source);
  if (target) {
    const rawTitle = item.targetTitle ? compactText(item.targetTitle) : "";
    const title = rawTitle || target.agent;
    const label = truncateText(title, MAX_EXCERPT_CHARS);
    const lastAction = item.targetLastAction
      ? compactText(item.targetLastAction) || undefined
      : undefined;
    const summaryTitle = truncateText(
      title,
      lastAction ? MAX_SUMMARY_TITLE_WITH_ACTION : MAX_SUMMARY_CHARS,
    );
    const summaryLabel = lastAction
      ? `${summaryTitle} · ${truncateText(lastAction, MAX_SUMMARY_ACTION_CHARS)}`
      : summaryTitle;
    const meta = buildTargetTimer(item, nowSec);

    return {
      id: item.id,
      label,
      summaryLabel,
      ...(lastAction ? { lastAction } : {}),
      ...(meta ? { meta } : {}),
      target,
    };
  }

  const cleanedNote = stripWakeBoilerplate(item.note);
  const hasNote = cleanedNote.length > 0;
  const cleanedSummary = cleanSummary(item.summary);
  const primary = hasNote ? cleanedNote : cleanedSummary || FALLBACK_LABEL;
  const label = truncateText(primary, MAX_EXCERPT_CHARS);
  const summaryLabel = truncateText(primary, MAX_SUMMARY_CHARS);
  const includeEventSummary = hasNote && cleanedSummary.length > 0 && cleanedSummary !== label;
  const meta = buildNonAgentMeta(item, nowSec, includeEventSummary);

  return {
    id: item.id,
    label,
    summaryLabel,
    ...(meta ? { meta } : {}),
  };
}

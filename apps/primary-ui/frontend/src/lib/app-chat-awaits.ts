import type { AgentAwait, ConversationRef } from "./app-chat";

export interface FormattedAwait {
  id: string;
  /** Concise label used for accessibility and non-agent row headlines. */
  label: string;
  /** Short one-line label shown in the collapsed waiting bar. */
  summaryLabel: string;
  /** Optional concise secondary description shown when expanded. */
  detail?: string;
  /** Optional concise metadata (schedule, event, elapsed time) shown when expanded. */
  meta?: string;
  /** Clickable target conversation when this await is watching another agent run. */
  target?: ConversationRef;
}

const FALLBACK_LABEL = "Waiting for a background task to finish.";
const MAX_EXCERPT_CHARS = 140;
const MAX_SUMMARY_CHARS = 90;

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
  if (s < 3600) return `${Math.round(s / 60)}m`;
  if (s < 86400) {
    const hours = Math.floor(s / 3600);
    const mins = Math.round((s % 3600) / 60);
    return mins >= 5 && mins < 60 ? `${hours}h ${mins}m` : `${hours}h`;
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

function extractAgentPrompt(note: string): string {
  const stripped = stripWakeBoilerplate(note).replace(STARTED_AGENT_RE, "").trim();
  return stripped;
}

function buildTimingMeta(
  item: AgentAwait,
  nowSec: number,
  includeEventSummary: boolean,
): string | undefined {
  const parts: string[] = [];

  if (typeof item.at === "number") {
    const remaining = item.at - nowSec;
    parts.push(remaining <= 0 ? "due now" : `next in ${formatShortDuration(remaining)}`);
  }

  if (typeof item.every === "number" && item.every > 0) {
    parts.push(`every ${formatShortDuration(item.every)}`);
  }

  if (includeEventSummary) {
    if (item.events && item.events.length > 0) {
      const eventText =
        item.events.length <= 2
          ? item.events.join(", ")
          : `${item.events[0]} +${item.events.length - 1}`;
      parts.push(`on ${eventText}`);
    } else if (item.summary.trim()) {
      const cleanedSummary = compactText(item.summary.replace(/,\s*if the check passes$/i, ""));
      if (cleanedSummary) parts.push(cleanedSummary);
    }
  }

  if (typeof item.createdAt === "number" && item.createdAt > 0) {
    const elapsed = nowSec - item.createdAt;
    if (elapsed >= 60) {
      parts.push(`waiting ${formatShortDuration(elapsed)}`);
    }
  }

  if (typeof item.expiresAt === "number" && item.expiresAt > nowSec) {
    const untilExpiry = item.expiresAt - nowSec;
    if (untilExpiry < 6 * 3600) {
      parts.push(`expires in ${formatShortDuration(untilExpiry)}`);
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
    const prompt = extractAgentPrompt(item.note);
    const detail = prompt ? truncateText(prompt, MAX_EXCERPT_CHARS) : undefined;
    const summaryExcerpt = prompt ? truncateText(prompt, MAX_SUMMARY_CHARS) : "";
    const summaryLabel = summaryExcerpt
      ? `${target.agent} — ${summaryExcerpt}`
      : `Agent ${target.agent}`;
    const label = `Agent ${target.agent}`;
    const meta = buildTimingMeta(item, nowSec, false);
    return {
      id: item.id,
      label,
      summaryLabel,
      ...(detail ? { detail } : {}),
      ...(meta ? { meta } : {}),
      target,
    };
  }

  const cleanedNote = stripWakeBoilerplate(item.note);
  const hasNote = cleanedNote.length > 0;
  const rawSummary = compactText(item.summary);
  const primary = hasNote ? cleanedNote : rawSummary || FALLBACK_LABEL;
  const label = truncateText(primary, MAX_EXCERPT_CHARS);
  const summaryLabel = truncateText(primary, MAX_SUMMARY_CHARS);
  const includeEventSummary =
    hasNote &&
    rawSummary.length > 0 &&
    rawSummary !== label &&
    typeof item.at !== "number" &&
    typeof item.every !== "number";
  const meta = buildTimingMeta(item, nowSec, includeEventSummary);

  return {
    id: item.id,
    label,
    summaryLabel,
    ...(meta ? { meta } : {}),
  };
}

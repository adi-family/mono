import type { CodeLanguage } from "@design-system/ui";
import type {
  AgentStep,
  AgentToolStatus,
  AgentTurn,
  ConversationRef,
  TurnMarker,
} from "./app-chat";
import { appHref, IS_PRIMARY_APP } from "./app-api";
import { chatRoute } from "./app-chat-queries";

export interface ToolArgument {
  name: string;
  value: string;
}

function argumentText(value: unknown, depth = 0): string {
  if (typeof value === "string") return value;
  if (value === null) return "None";
  if (typeof value !== "object") return String(value);
  if (depth > 8) return "…";
  if (Array.isArray(value)) return value.map((item) => argumentText(item, depth + 1)).join("\n");
  return Object.entries(value)
    .map(([name, item]) => `${name}: ${argumentText(item, depth + 1)}`)
    .join("\n");
}

/** Arguments remain readable text, including the actual newlines in edits and commands. */
export function toolArguments(input: string): ToolArgument[] {
  if (!input.trim()) return [];
  try {
    const value: unknown = JSON.parse(input);
    if (value !== null && typeof value === "object" && !Array.isArray(value)) {
      return Object.entries(value).map(([name, item]) => ({ name, value: argumentText(item) }));
    }
    return [{ name: "Input", value: argumentText(value) }];
  } catch {
    return [{ name: "Input", value: input }];
  }
}

export function activityStatus(
  status: AgentToolStatus,
): "running" | "completed" | "error" | "cancelled" {
  switch (status) {
    case "running":
      return "running";
    case "error":
      return "error";
    case "unanswered":
      return "cancelled";
    default:
      return "completed";
  }
}

export function toolDisplayName(name: string): string {
  if (/\s/.test(name)) return name;
  return (
    name
      .split(/__|[.:/]/)
      .filter(Boolean)
      .at(-1) || name
  );
}

/** The tools whose `code` argument is a program, and the language each one runs. A Map, so a tool named `constructor` is not one of them. */
const CODE_TOOLS = new Map<string, CodeLanguage>([
  ["pycode", "py"],
  ["tscode", "ts"],
]);

/**
 * The argument of a tool that is a program, and the language to read it as. Such an argument is
 * shown as code rather than as one more value in the list: it is the whole of what was asked.
 */
export function toolCode(name: string): { argument: string; language: CodeLanguage } | null {
  const language = CODE_TOOLS.get(toolDisplayName(name).toLowerCase());
  return language ? { argument: "code", language } : null;
}

export function toolSummary(
  name: string,
  input: string,
): { title: string; kind: "git" | "terminal" | "code" | "edit" | "tool" } {
  const args = toolArguments(input);
  const command = args.find((arg) => ["command", "cmd"].includes(arg.name))?.value;
  const code = Boolean(toolCode(name));
  const terminal =
    !code && (/(?:bash|shell|terminal|exec_command|exec)$/i.test(name) || Boolean(command));
  const edit = /(?:edit|write|apply_patch|patch)$/i.test(name);
  const git = terminal && /(?:^|[;&|]\s*)git\s/.test(command?.trim() || "");
  return {
    title: toolDisplayName(name),
    kind: code ? "code" : git ? "git" : edit ? "edit" : terminal ? "terminal" : "tool",
  };
}

/** Only the CLI's successful launch receipt identifies a particular child conversation. */
export function startedAgents(output: string): ConversationRef[] {
  const receipts =
    /^Started agent ([^\s]+) (?:as background process \d+\.|through its lease at \S+\.)\r?\n[\t ]+run:[\t ]+([^\s]+)[\t ]*$/gm;
  const refs: ConversationRef[] = [];
  const seen = new Set<string>();
  for (const match of output.matchAll(receipts)) {
    const [, agent, runId] = match;
    const key = JSON.stringify([agent, runId]);
    if (!seen.has(key)) {
      refs.push({ agent, runId });
      seen.add(key);
    }
  }
  return refs;
}

/** A receipt inside a file read is still file content, not an agent launch. */
export function agentLaunches(step: Extract<AgentStep, { kind: "tool" }>): ConversationRef[] {
  if (
    step.status === "error" ||
    !/(?:^|[._:-])(?:bash|shell|terminal|exec_command|exec|pycode|tscode)$/i.test(step.name)
  )
    return [];
  const args = toolArguments(step.input);
  const command =
    args.find((arg) => ["command", "cmd", "code", "Input"].includes(arg.name))?.value ?? "";
  // In a code cell the launch is an argument to `sh`: a string, or a list whose words are quoted and comma-separated.
  const launch = toolCode(step.name)
    ? /(?:^|[\s/'"])(?:adi(?:-mono)?["',\s]+agents["',\s]+run|adi-agents["',\s]+run)(?=[\s"',]|$)/
    : /(?:^|[\s/'"])(?:adi(?:-mono)?\s+agents\s+run|adi-agents\s+run)(?=\s|$)/;
  if (!launch.test(command)) return [];
  return startedAgents(step.output);
}

export function conversationHref({ runId, source }: ConversationRef): string {
  return `${chatRoute}/${encodeURIComponent(runId)}${source ? `?node=${encodeURIComponent(source)}` : ""}`;
}

export function appConversationHref(ref: ConversationRef): string {
  if (IS_PRIMARY_APP) return conversationHref(ref);
  const { agent, runId, source } = ref;
  return appHref(
    `/chat/${source ? `@${encodeURIComponent(source)}/` : ""}${encodeURIComponent(agent)}/${encodeURIComponent(runId)}`,
  );
}

export type EventStep = Extract<AgentStep, { kind: "event" }>;
type ActivityStep = Exclude<AgentStep, { kind: "message" } | { kind: "unknown" }>;

export const DEFAULT_HIDDEN_EVENT_TYPES = [
  "agent.stopped",
  "agent.updated",
  "message.reaction",
  "session.status",
] as const;

/**
 * Event type prefixes that remain visible outside compacted action groups by default (unless
 * listed in `DEFAULT_HIDDEN_EVENT_TYPES`). Empty by default so all non-hidden events compact into
 * one actions group.
 */
export const DEFAULT_VISIBLE_EVENT_PREFIXES: readonly string[] = [];

export type EventVisibilityMode = "visible" | "compacted" | "hidden";

export function defaultEventVisibility(eventType: string): EventVisibilityMode {
  if ((DEFAULT_HIDDEN_EVENT_TYPES as readonly string[]).includes(eventType)) return "hidden";
  return DEFAULT_VISIBLE_EVENT_PREFIXES.some((prefix) => eventType.startsWith(prefix))
    ? "visible"
    : "compacted";
}

export function isVisibleEvent(eventType: string, visibleRules?: readonly string[]): boolean {
  if (!visibleRules) return defaultEventVisibility(eventType) === "visible";
  return visibleRules.some((rule) =>
    rule.endsWith(".") ? eventType.startsWith(rule) : eventType === rule,
  );
}

export function foldedActivityTitle(
  step: { tools: readonly string[]; status_text?: string },
  actionCount: number,
): string {
  const custom = step.status_text?.trim();
  if (custom) return custom;
  const names = [...new Set(step.tools.map(toolDisplayName))].join(", ");
  const countLabel = `${actionCount} ${actionCount === 1 ? "action" : "actions"}`;
  return [countLabel, names].filter(Boolean).join(" · ");
}

export function eventActionLabel(step: Pick<EventStep, "type" | "name">): string {
  if (step.type === "await.registered") return "Waiting";
  if (step.type === "turn.started") return "Turn started";
  if (step.type.startsWith("workflow.")) return "Workflow";
  if (step.type.startsWith("agent.")) return "Agent";
  if (step.type.startsWith("task.")) return "Task";
  if (step.type.startsWith("knowledge.")) return "Knowledge";
  return step.name.trim() || step.type || "Event";
}

export type TranscriptPart =
  | { kind: "message"; text: string; key: string }
  | { kind: "event"; step: EventStep; key: string }
  | { kind: "activity"; steps: { step: ActivityStep; index: number }[]; key: string };

/**
 * Preserve text and visible platform events as dividers between runs of actions; compacted events
 * stay with surrounding actions, hidden events are omitted, and final text lives outside steps.
 */
export function transcriptParts(
  turn: AgentTurn,
  eventVisibility: (eventType: string) => EventVisibilityMode = defaultEventVisibility,
): TranscriptPart[] {
  const parts: TranscriptPart[] = [];
  let activity: { step: ActivityStep; index: number }[] = [];
  const finishActivity = () => {
    if (activity.length)
      parts.push({ kind: "activity", steps: activity, key: `activity-${activity[0].index}` });
    activity = [];
  };
  turn.steps.forEach((step, index) => {
    if (step.kind === "message") {
      finishActivity();
      if (step.text.trim())
        parts.push({ kind: "message", text: step.text, key: `message-${index}` });
    } else if (step.kind === "event") {
      const mode = eventVisibility(step.type);
      if (mode === "hidden") return;
      if (mode === "visible") {
        finishActivity();
        parts.push({ kind: "event", step, key: `event-${index}` });
      } else {
        activity.push({ step, index });
      }
    } else if (step.kind === "tool") {
      if (eventVisibility("tool.call") === "hidden") return;
      activity.push({ step, index });
    } else if (step.kind === "thinking") {
      if (eventVisibility("thinking") === "hidden") return;
      activity.push({ step, index });
    } else if (step.kind === "calls") {
      activity.push({ step, index });
    }
  });
  finishActivity();
  if (turn.text.trim()) parts.push({ kind: "message", text: turn.text, key: "final" });
  return parts;
}

export interface WakeMessage {
  headline: string;
  /** Whether the headline carries explanation beyond the marker header (expired, dead, broken). */
  explainHeadline: boolean;
  note: string | null;
  payload: string | null;
  payloadJson: Record<string, unknown> | null;
  checkOutput: string | null;
  checkOutputLabel: string;
}

export interface PlatformNote {
  kind: "await-woken" | "ask-answered" | "goal-check";
  label: string;
  code: string | null;
  qualifier: string | null;
  preview: string | null;
  id: string | null;
  wake: WakeMessage | null;
  targetRef: ConversationRef | null;
  runMeta: string | null;
  resultHead: string | null;
}

const SPENT_AWAIT_LINE =
  "This await is spent. Register another one if you still need to be woken later.";

function oneLine(text: string): string | null {
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim().replace(/\s+/g, " ");
    if (trimmed) return trimmed;
  }
  return null;
}

function stringField(record: Record<string, unknown>, key: string): string | null {
  const value = record[key];
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed || null;
}

function formatDurationMs(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return "";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const totalSeconds = Math.round(ms / 1000);
  if (totalSeconds < 60) return `${totalSeconds}s`;
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  if (minutes < 60) return seconds ? `${minutes}m ${seconds}s` : `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  const remMinutes = minutes % 60;
  return remMinutes ? `${hours}h ${remMinutes}m` : `${hours}h`;
}

function formatMicroUsd(micro: number): string {
  if (!Number.isFinite(micro) || micro <= 0) return "";
  const usd = micro / 1_000_000;
  return usd < 0.01 ? `$${usd.toFixed(4)}` : `$${usd.toFixed(2)}`;
}

/**
 * Splits a wake turn written by `adi_agents::awaits::wake_message` into its sections so the
 * transcript can show a one-line summary and expand structured details without raw boilerplate.
 */
export function parseWakeMessage(text: string, cause = ""): WakeMessage | null {
  const trimmed = text.trim();
  if (!trimmed) return null;

  let body = trimmed;
  let hasSpentFooter = false;
  if (body.endsWith(SPENT_AWAIT_LINE)) {
    hasSpentFooter = true;
    body = body.slice(0, body.length - SPENT_AWAIT_LINE.length).trimEnd();
  }

  const lines = body.split(/\r?\n/);
  type Section = "headline" | "note" | "payload" | "check";
  let section: Section = "headline";
  let checkOutputLabel = "Check output";
  let matchedHeading = false;
  const buckets: Record<Section, string[]> = { headline: [], note: [], payload: [], check: [] };

  for (const line of lines) {
    const heading = line.trim();
    if (section === "headline" && heading === "What you asked to be told:") {
      section = "note";
      matchedHeading = true;
      continue;
    }
    if ((section === "headline" || section === "note") && heading === "The event's payload:") {
      section = "payload";
      matchedHeading = true;
      continue;
    }
    if (heading === "What your check printed:" || heading === "What went wrong:") {
      section = "check";
      checkOutputLabel = heading === "What went wrong:" ? "What went wrong" : "Check output";
      matchedHeading = true;
      continue;
    }
    buckets[section].push(line);
  }

  if (!matchedHeading && !hasSpentFooter) return null;

  const headline = buckets.headline.join("\n").trim();
  const note = buckets.note.join("\n").trim() || null;
  const payload = buckets.payload.join("\n").trim() || null;
  const checkOutput = buckets.check.join("\n").trim() || null;

  let payloadJson: Record<string, unknown> | null = null;
  if (payload) {
    try {
      const parsed: unknown = JSON.parse(payload);
      if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
        payloadJson = parsed as Record<string, unknown>;
      }
    } catch {
      payloadJson = null;
    }
  }

  return {
    headline,
    explainHeadline:
      Boolean(headline) && (cause === "expired" || cause === "dead" || cause === "broken"),
    note,
    payload,
    payloadJson,
    checkOutput,
    checkOutputLabel,
  };
}

function senderOf(markers: TurnMarker[] = []): string | null {
  const from = markers.find((marker) => marker.kind === "from");
  if (!from || from.kind !== "from") return null;
  return from.user ? `${from.node}/${from.user}` : from.node || null;
}

function firstReplyLine(text: string): string | null {
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed.startsWith(">")) {
      const answer = trimmed.slice(1).trim();
      if (answer && answer !== "(no answer)") return answer;
    }
  }
  return null;
}

/** Summarizes a platform-stamped user turn (await wake, settled ask, goal check) into a compact row. */
export function platformNote(turn: AgentTurn, source?: string): PlatformNote | null {
  const sender = senderOf(turn.markers);
  for (const marker of turn.markers ?? []) {
    if (marker.kind === "await-woken") {
      let label: string;
      let code: string | null = null;
      if (marker.cause === "event" && marker.event) {
        label = "Woken by";
        code = marker.event;
      } else if (marker.cause === "event") {
        label = "Woken by an event";
      } else if (marker.cause === "expired") {
        label = "Expired without firing";
      } else if (marker.cause === "dead") {
        label = "Await retired";
      } else if (marker.cause === "broken") {
        label = "Await check failed";
      } else {
        label = "Woken by timer";
      }

      const wake = parseWakeMessage(turn.text, marker.cause);
      const json = wake?.payloadJson ?? null;
      let targetRef: ConversationRef | null = null;
      let runMeta: string | null = null;
      let resultHead: string | null = null;
      let preview: string | null = null;

      if (json) {
        const agent = stringField(json, "agent");
        const runId = stringField(json, "run_id");
        const terminalReason = stringField(json, "terminal_reason");
        const isError = json.is_error === true;
        resultHead = stringField(json, "result_head");
        if (agent && runId) {
          targetRef = { agent, runId, ...(source ? { source } : {}) };
        }
        const status = isError ? "error" : terminalReason;
        const metaParts: string[] = [];
        if (status) metaParts.push(status);
        if (typeof json.duration_ms === "number") {
          const duration = formatDurationMs(json.duration_ms);
          if (duration) metaParts.push(duration);
        }
        if (typeof json.cost_micro_usd === "number") {
          const cost = formatMicroUsd(json.cost_micro_usd);
          if (cost) metaParts.push(cost);
        }
        if (metaParts.length) runMeta = metaParts.join(" · ");

        if (agent) {
          preview = status ? `${agent} ${status}` : agent;
        } else {
          preview =
            stringField(json, "title") ?? stringField(json, "name") ?? stringField(json, "id");
        }
      }

      if (!preview && wake?.note) preview = oneLine(wake.note);
      if (!preview && wake?.payload) preview = oneLine(wake.payload);
      if (!preview && wake?.explainHeadline) preview = oneLine(wake.headline);

      return {
        kind: "await-woken",
        label,
        code,
        qualifier: marker.check ? "check passed" : null,
        preview,
        id: marker.id || null,
        wake,
        targetRef,
        runMeta,
        resultHead,
      };
    }

    if (marker.kind === "ask-answered") {
      return {
        kind: "ask-answered",
        label: marker.by === "default" ? "Answered by default" : "Question answered",
        code: null,
        qualifier: sender,
        preview: firstReplyLine(turn.text),
        id: marker.id || null,
        wake: null,
        targetRef: null,
        runMeta: null,
        resultHead: null,
      };
    }

    if (marker.kind === "goal-check") {
      return {
        kind: "goal-check",
        label: "Goal check",
        code: null,
        qualifier: marker.open > 0 ? `${marker.open} open` : null,
        preview: null,
        id: null,
        wake: null,
        targetRef: null,
        runMeta: null,
        resultHead: null,
      };
    }
  }
  return null;
}

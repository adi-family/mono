import { appApiBase } from "../app-api";
import {
  AppChatError,
  type Agent,
  type AgentAsk,
  type AgentAwait,
  type AgentAwaitAdiReport,
  type AgentAwaitMcpAuth,
  type AgentCapabilities,
  type AgentChatStats,
  type AgentPeek,
  type AgentStep,
  type AgentToolStatus,
  type AgentTurn,
  type ConversationRef,
  type MessageReaction,
  type TurnMarker,
} from "./types";

export type JsonObject = Record<string, unknown>;

export function isObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function object(value: unknown): JsonObject {
  if (!isObject(value)) throw new Error("The app returned an invalid response.");
  return value;
}

export function array(value: unknown): unknown[] {
  if (!Array.isArray(value)) throw new Error("The app returned an invalid response.");
  return value;
}

export function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

export function requiredText(value: unknown): string {
  const result = text(value);
  if (!result) throw new Error("The app returned an invalid response.");
  return result;
}

export function number(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

export function caps(value: unknown): AgentCapabilities {
  return isObject(value) ? value : {};
}

function isCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function statsOf(value: unknown): AgentChatStats | undefined {
  if (!isObject(value) || !Array.isArray(value.failed) || !Array.isArray(value.by_tool)) return;
  const failed: AgentChatStats["failed"] = [];
  const by_tool: AgentChatStats["by_tool"] = [];
  const seen = new Set<string>();
  for (const ref of value.failed) {
    if (!isObject(ref) || !isCount(ref.turn) || !isCount(ref.step)) return;
    const key = `${ref.turn}:${ref.step}`;
    if (seen.has(key)) return;
    seen.add(key);
    failed.push({ turn: ref.turn, step: ref.step });
  }
  let total = 0;
  for (const use of value.by_tool) {
    if (
      !isObject(use) ||
      typeof use.tool !== "string" ||
      !isCount(use.calls) ||
      !isCount(use.failed) ||
      use.failed > use.calls
    )
      return;
    total += use.failed;
    if (!Number.isSafeInteger(total)) return;
    by_tool.push({ tool: use.tool, calls: use.calls, failed: use.failed });
  }
  if (failed.length > total) return;
  return { failed, by_tool };
}

export async function request(
  path: string,
  signal?: AbortSignal,
  body?: JsonObject,
  source?: string,
): Promise<JsonObject> {
  const response = await fetch(`${appApiBase(source)}${path}`, {
    method: body === undefined ? "GET" : "POST",
    ...(body === undefined
      ? {}
      : {
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        }),
    signal,
  });
  const raw = await response.text();
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    throw new AppChatError(
      response.ok
        ? "The app returned an invalid response."
        : `The app returned HTTP ${response.status}.`,
      response.status,
    );
  }
  if (!response.ok || (isObject(data) && data.ok === false)) {
    throw new AppChatError(
      (isObject(data) && text(data.error)) ||
        (response.ok
          ? "The app could not complete the request."
          : `The app returned HTTP ${response.status}.`),
      response.status,
    );
  }
  return object(data);
}

export function runBody(ref: ConversationRef): JsonObject {
  return { name: ref.agent, run_id: ref.runId };
}

function toolStatus(value: unknown): AgentToolStatus {
  return value === "running" || value === "error" || value === "unanswered" ? value : "ok";
}

export function stepOf(value: unknown): AgentStep {
  const step = object(value);
  switch (step.kind) {
    case "message":
    case "thinking":
      return { kind: step.kind, text: text(step.text) };
    case "tool":
      return {
        kind: "tool",
        name: text(step.name),
        input: text(step.input),
        status: toolStatus(step.status),
        output: text(step.output),
      };
    case "calls": {
      const statusText = text(step.status_text).trim();
      return {
        kind: "calls",
        from: number(step.from),
        to: number(step.to),
        count: number(step.count),
        tools: Array.isArray(step.tools)
          ? step.tools.filter((tool): tool is string => typeof tool === "string")
          : [],
        preview: text(step.preview),
        status: toolStatus(step.status),
        ...(statusText ? { status_text: statusText } : {}),
      };
    }
    case "event":
      return {
        kind: "event",
        name: text(step.name),
        type: text(step.type),
        ...(isObject(step.metadata) ? { metadata: step.metadata } : {}),
      };
    default:
      return { kind: "unknown" };
  }
}

export function askOf(value: unknown): AgentAsk {
  const ask = object(value);
  return {
    id: requiredText(ask.id),
    note: text(ask.note),
    headline: text(ask.headline),
    asked_at: number(ask.asked_at),
    ...(ask.deadline === null || typeof ask.deadline === "number"
      ? { deadline: ask.deadline }
      : {}),
    questions: array(ask.questions).map((value) => {
      const question = object(value);
      return {
        header: text(question.header),
        question: text(question.question),
        multi_select: question.multi_select === true,
        options: (Array.isArray(question.options) ? question.options : []).map((value) => {
          const option = object(value);
          return { label: text(option.label), description: text(option.description) };
        }),
      };
    }),
  };
}

export function markerOf(value: unknown): TurnMarker {
  const marker = object(value);
  switch (marker.kind) {
    case "from":
      return { kind: "from", node: text(marker.node), user: text(marker.user) };
    case "await-woken":
      return {
        kind: "await-woken",
        id: text(marker.id),
        cause: text(marker.cause),
        event: text(marker.event),
        check: marker.check === true,
      };
    case "ask-answered":
      return { kind: "ask-answered", id: text(marker.id), by: text(marker.by) };
    case "goal-check":
      return { kind: "goal-check", open: number(marker.open) };
    case "pre-run":
      return { kind: "pre-run", ran: number(marker.ran), dropped: number(marker.dropped) };
    default:
      return { kind: "unknown" };
  }
}

export function awaitOf(value: unknown): AgentAwait {
  const item = object(value);
  const rawAuth = item.mcp_auth ? object(item.mcp_auth) : null;
  const mcpAuth: AgentAwaitMcpAuth | undefined =
    rawAuth && text(rawAuth.server)
      ? {
          server: text(rawAuth.server),
          agent: typeof rawAuth.agent === "string" ? rawAuth.agent : null,
          serverName: typeof rawAuth.server_name === "string" ? rawAuth.server_name : null,
        }
      : undefined;
  const rawReport = item.adi_report ? object(item.adi_report) : null;
  const adiReport: AgentAwaitAdiReport | undefined =
    rawReport && text(rawReport.report_id)
      ? {
          reportId: text(rawReport.report_id),
          kind: text(rawReport.kind) || "feedback",
          title: text(rawReport.title),
          description: text(rawReport.description),
          severity: typeof rawReport.severity === "string" ? rawReport.severity : null,
          component: typeof rawReport.component === "string" ? rawReport.component : null,
          context: typeof rawReport.context === "string" ? rawReport.context : null,
        }
      : undefined;
  const events = Array.isArray(item.events)
    ? item.events.filter((e): e is string => typeof e === "string" && e.length > 0)
    : undefined;
  const when = isObject(item.when)
    ? Object.fromEntries(
        Object.entries(item.when).filter(
          (entry): entry is [string, string] => typeof entry[1] === "string",
        ),
      )
    : undefined;
  const targetTitle = text(item.target_title).trim();
  const targetLastAction = text(item.target_last_action).trim();
  return {
    id: text(item.id),
    note: text(item.note),
    summary: text(item.summary),
    ...(events && events.length > 0 ? { events } : {}),
    ...(when && Object.keys(when).length > 0 ? { when } : {}),
    ...(typeof item.at === "number" && Number.isFinite(item.at) ? { at: item.at } : {}),
    ...(typeof item.every === "number" && Number.isFinite(item.every) ? { every: item.every } : {}),
    ...(typeof item.expires_at === "number" && Number.isFinite(item.expires_at)
      ? { expiresAt: item.expires_at }
      : {}),
    ...(typeof item.created_at === "number" &&
    Number.isFinite(item.created_at) &&
    item.created_at > 0
      ? { createdAt: item.created_at }
      : {}),
    ...(typeof item.check === "string" ? { check: item.check } : {}),
    ...(mcpAuth ? { mcpAuth } : {}),
    ...(adiReport ? { adiReport } : {}),
    ...(targetTitle ? { targetTitle } : {}),
    ...(targetLastAction ? { targetLastAction } : {}),
  };
}

function reactionsOf(value: unknown): MessageReaction[] | undefined {
  if (!Array.isArray(value) || value.length === 0) return undefined;
  const out: MessageReaction[] = [];
  for (const item of value) {
    if (!isObject(item)) continue;
    const emoji = text(item.emoji).trim();
    if (!emoji) continue;
    const users = Array.isArray(item.users)
      ? item.users.filter((u): u is string => typeof u === "string" && u.trim().length > 0)
      : [];
    if (users.length === 0) continue;
    out.push({ emoji, users });
  }
  return out.length > 0 ? out : undefined;
}

export function peekOf(data: JsonObject): AgentPeek {
  const stats = statsOf(data.stats);
  const turns = (Array.isArray(data.turns) ? data.turns : []).map((value, position): AgentTurn => {
    const turn = object(value);
    const reactions = reactionsOf(turn.reactions);
    return {
      role: text(turn.role),
      text: text(turn.text),
      seq: number(turn.seq) || position,
      at: number(turn.at),
      pending: turn.pending === true,
      queued: turn.queued === true,
      ...(turn.mode === "regular" || turn.mode === "asap" ? { mode: turn.mode } : {}),
      images: (Array.isArray(turn.images) ? turn.images : []).map((value) => {
        const image = object(value);
        return {
          id: requiredText(image.id),
          name: text(image.name),
          media_type: text(image.media_type),
          size: number(image.size),
        };
      }),
      steps: (Array.isArray(turn.steps) ? turn.steps : []).map(stepOf),
      ...(Array.isArray(turn.markers) ? { markers: turn.markers.map(markerOf) } : {}),
      ...(reactions ? { reactions } : {}),
    };
  });
  return {
    name: text(data.name),
    run_id: text(data.run_id),
    running: data.running === true,
    answerable: data.answerable === true,
    interactive: data.interactive === true,
    caps: caps(data.caps),
    cwd: text(data.cwd),
    output: text(data.output),
    turns,
    total_turns: number(data.total_turns) || turns.length,
    ...(typeof data.state === "string" ? { state: data.state } : {}),
    ...(isObject(data.pending_question) ? { pending_question: askOf(data.pending_question) } : {}),
    awaits: (Array.isArray(data.awaits) ? data.awaits : []).map(awaitOf),
    ...(stats ? { stats } : {}),
  };
}

export const kept = (value: unknown, fields: readonly string[]): JsonObject =>
  isObject(value)
    ? Object.fromEntries(
        fields.filter((field) => Object.hasOwn(value, field)).map((field) => [field, value[field]]),
      )
    : {};

export const fromSaved =
  <T>(parse: (data: JsonObject) => T) =>
  (payload: unknown) =>
    parse(object(payload));

export function agentsOf(data: JsonObject, source?: string): Agent[] {
  return array(data.agents).map((value) => {
    const agent = object(value);
    return {
      name: requiredText(agent.name),
      running: agent.running === true,
      starred: agent.starred === true,
      ...(source === undefined ? {} : { source }),
      ...(typeof agent.project === "string" ? { project: agent.project } : {}),
      ...(typeof agent.avatar === "string" && agent.avatar ? { avatar: agent.avatar } : {}),
      ...(typeof agent.created_by === "string" ? { createdBy: agent.created_by } : {}),
      ...(typeof agent.runnable === "boolean" ? { runnable: agent.runnable } : {}),
      ...(typeof agent.backend === "string" ? { backend: agent.backend } : {}),
      ...(isObject(agent.caps) ? { caps: caps(agent.caps) } : {}),
    };
  });
}

import { appApiBase, IS_PRIMARY_APP } from "./app-api";
import { foldEventRulesForRequest, readChatPreferences } from "./chat-preferences";
import type {
  ActiveThreadsQuery,
  AgentsQuery,
  ConversationQuery,
  ConversationsQuery,
} from "../graphql/generated/graphql";
import {
  conversationsIndexToWire,
  conversationToWire,
  graphqlActiveThreads,
  graphqlAgentsWire,
  graphqlAnswerQuestionWire,
  graphqlCancelQueuedMessageWire,
  graphqlConversationsWire,
  graphqlConversationWire,
  graphqlHideConversation,
  graphqlIgnoreAwaitWire,
  graphqlMessageStepsWire,
  graphqlRenameConversation,
  graphqlRewindConversationWire,
  graphqlSendMessageWire,
  graphqlStarConversation,
  graphqlStartConversation,
  graphqlStopConversation,
  isRemoteGraphqlUnavailable,
} from "./graphql-chat";
import {
  readSaved,
  readSavedIn,
  writeSaved,
  writeSavedIn,
  type Saved,
  type SavedFamily,
} from "./saved-results";
import { createLocalListStore } from "./local-model-store";

export interface ConversationRef {
  agent: string;
  runId: string;
  /** A paired node's petname; omitted for this machine. */
  source?: string;
}

export interface FleetNode {
  node: string;
  locked: boolean;
}

export interface UserConfig {
  featured_agents: string[];
}

/** Stable identifier for an agent in `UserConfig.featured_agents`. */
export function agentFeatureId(name: string, source?: string): string {
  return source ? `${source}:${name}` : name;
}

export interface AgentCapabilities {
  answerable?: boolean;
  interactive?: boolean;
  images?: boolean;
  /** The conversation can be cut back to an earlier message and continued from there. */
  rewind?: boolean;
  /** Messages that queue behind an answer are asked together when it ends; absent from an older server. */
  batches?: boolean;
  [key: string]: unknown;
}

export interface Agent {
  name: string;
  displayName?: string;
  source?: string;
  starred?: boolean;
  project?: string;
  avatar?: string;
  createdBy?: string;
  runnable?: boolean;
  running: boolean;
  backend?: string;
  caps?: AgentCapabilities;
}

export interface Conversation extends ConversationRef {
  title: string;
  message: string;
  running: boolean;
  lastActivity: number;
  answerable: boolean;
  interactive: boolean;
  state?: string;
  launchedBy?: string;
  pendingQuestion?: boolean;
  awaiting?: boolean;
  hidden?: boolean;
  starred?: boolean;
  agentStarred?: boolean;
  agentDisplayName?: string;
  askingUser?: string | null;
  project?: string;
  projectName?: string;
}

export interface ConversationIndexOptions {
  /** Explicit list of agent names/ids to load (e.g. from `featured_agents`). */
  agents?: string[];
  /** `true` asks for the put-away conversations alone; `"include"` for those beside the listed ones. */
  hidden?: boolean | "include";
  filter?: "all" | "starred" | "mine" | "me";
  limit?: number;
  group?: "project" | "agent";
  groupLimit?: number;
  groupMore?: Record<string, number>;
}

export interface ConversationGroup {
  project?: string;
  agent?: string;
  label: string;
  conversations: Conversation[];
  total: number;
}

export interface ConversationIndex {
  conversations: Conversation[];
  total: number;
  askingUser: string | null;
  groups: ConversationGroup[];
  /** Embedded agent metadata returned by GraphQL `conversations`, avoiding a separate `agents` fetch. */
  agentsInfo?: Agent[];
  /** Restored from this browser's saved copy, not read from the machine on this visit. */
  saved?: true;
  /** Read with hidden conversations included, so hiding one of its rows marks the row instead of removing it. */
  includesHidden?: true;
}

export type AgentToolStatus = "running" | "ok" | "error" | "unanswered";

export type AgentStep =
  | { kind: "message"; text: string }
  | { kind: "thinking"; text: string }
  | { kind: "tool"; name: string; input: string; status: AgentToolStatus; output: string }
  | {
      kind: "calls";
      from: number;
      to: number;
      count: number;
      tools: string[];
      preview: string;
      status: AgentToolStatus;
    }
  | {
      kind: "event";
      name: string;
      type: string;
      metadata?: Record<string, unknown>;
    }
  | { kind: "unknown" };

export interface AgentAttachment {
  id: string;
  name: string;
  media_type: string;
  size: number;
}

export type TurnMarker =
  | { kind: "from"; node: string; user: string }
  | { kind: "await-woken"; id: string; cause: string; event: string; check: boolean }
  | { kind: "ask-answered"; id: string; by: string }
  | { kind: "goal-check"; open: number }
  | { kind: "pre-run"; ran: number; dropped: number }
  | { kind: "unknown" };

export interface AgentTurn {
  role: string;
  text: string;
  seq: number;
  at: number;
  pending: boolean;
  queued: boolean;
  mode?: "regular" | "asap";
  images: AgentAttachment[];
  steps: AgentStep[];
  markers?: TurnMarker[];
}

export interface AgentQuestion {
  header: string;
  question: string;
  options: { label: string; description: string }[];
  multi_select: boolean;
}

export interface AgentAsk {
  id: string;
  note: string;
  headline: string;
  questions: AgentQuestion[];
  asked_at: number;
  deadline?: number | null;
}

export interface AgentAwaitMcpAuth {
  server: string;
  agent?: string | null;
  serverName?: string | null;
}

export interface AgentAwait {
  id: string;
  note: string;
  summary: string;
  events?: string[];
  when?: Record<string, string>;
  at?: number;
  every?: number;
  expiresAt?: number;
  createdAt?: number;
  check?: string;
  mcpAuth?: AgentAwaitMcpAuth | null;
}

/** The server caps failure references, but the per-tool totals cover the whole chat. */
export interface AgentChatStats {
  failed: { turn: number; step: number }[];
  by_tool: { tool: string; calls: number; failed: number }[];
}

export interface AgentPeek {
  name: string;
  run_id: string;
  running: boolean;
  answerable: boolean;
  interactive: boolean;
  caps: AgentCapabilities;
  cwd: string;
  output: string;
  turns: AgentTurn[];
  total_turns: number;
  state?: string;
  pending_question?: AgentAsk;
  awaits: AgentAwait[];
  stats?: AgentChatStats;
  /** Restored from this browser's saved copy, not read from the machine on this visit. */
  saved?: true;
}

export class AppChatError extends Error {
  readonly status: number;

  constructor(message: string, status: number) {
    super(message);
    this.name = "AppChatError";
    this.status = status;
  }
}

type JsonObject = Record<string, unknown>;

function isObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function object(value: unknown): JsonObject {
  if (!isObject(value)) throw new Error("The app returned an invalid response.");
  return value;
}

function array(value: unknown): unknown[] {
  if (!Array.isArray(value)) throw new Error("The app returned an invalid response.");
  return value;
}

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function requiredText(value: unknown): string {
  const result = text(value);
  if (!result) throw new Error("The app returned an invalid response.");
  return result;
}

function number(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function caps(value: unknown): AgentCapabilities {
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

async function request(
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

function runBody(ref: ConversationRef): JsonObject {
  return { name: ref.agent, run_id: ref.runId };
}

function toolStatus(value: unknown): AgentToolStatus {
  return value === "running" || value === "error" || value === "unanswered" ? value : "ok";
}

function stepOf(value: unknown): AgentStep {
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
    case "calls":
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
      };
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

function askOf(value: unknown): AgentAsk {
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

function markerOf(value: unknown): TurnMarker {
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

function awaitOf(value: unknown): AgentAwait {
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
  };
}

function peekOf(data: JsonObject): AgentPeek {
  const stats = statsOf(data.stats);
  const turns = (Array.isArray(data.turns) ? data.turns : []).map((value, position): AgentTurn => {
    const turn = object(value);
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

/*
 * The reads the chat page opens with are saved as they arrive (lib/saved-results): the paired
 * machines, each machine's agents, each list of conversations in its first-page form, and the
 * latest page of the conversations opened most recently. The page starts from them and refreshes
 * in the background, so it does not fill in piece by piece as each machine answers.
 *
 * Each copy holds only what the parsers below read and goes back through the same parser, so a
 * stored value means exactly what the same answer from the machine would mean.
 */
const savedFleetKey = "adi.chat.fleet.v1";
const savedVoiceKey = "adi.chat.voice.v1";
const savedAgentLists: SavedFamily = { prefix: "adi.chat.agents.v1:", keep: 12 };
const savedIndexes: SavedFamily = { prefix: "adi.chat.index.v1:", keep: 24 };
const savedActiveThreadLists: SavedFamily = {
  prefix: "adi.chat.active-threads.v1:",
  keep: 12,
};
const savedThreads: SavedFamily = { prefix: "adi.chat.thread.v1:", keep: 8 };
/** The list's first message is only ever shown as a preview; a stored copy needs no more of it. */
const savedMessageLength = 600;

const kept = (value: unknown, fields: readonly string[]): JsonObject =>
  isObject(value)
    ? Object.fromEntries(
        fields.filter((field) => Object.hasOwn(value, field)).map((field) => [field, value[field]]),
      )
    : {};
const fromSaved =
  <T>(parse: (data: JsonObject) => T) =>
  (payload: unknown) =>
    parse(object(payload));

function fleetNodesOf(data: JsonObject): FleetNode[] {
  return array(data.nodes).map((value) => {
    const node = object(value);
    return { node: requiredText(node.node), locked: node.locked === true };
  });
}

export function fleetNodesFromWire(data: unknown): FleetNode[] {
  const nodes = fleetNodesOf(object(data));
  writeSaved(savedFleetKey, { nodes });
  return nodes;
}

export async function getFleetNodes(signal?: AbortSignal): Promise<FleetNode[]> {
  return fleetNodesFromWire(await request("/fleet/nodes", signal));
}

export function savedFleetNodes(storage?: Storage): Saved<FleetNode[]> | undefined {
  return readSaved(savedFleetKey, fromSaved(fleetNodesOf), storage);
}

const savedUserConfigKey = "adi.saved.user-config.v1";

function userConfigOf(data: JsonObject): UserConfig {
  const list = Array.isArray(data.featured_agents) ? data.featured_agents : [];
  const seen = new Set<string>();
  const featured_agents: string[] = [];
  for (const item of list) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    featured_agents.push(trimmed);
  }
  return { featured_agents };
}

export async function getUserConfig(signal?: AbortSignal): Promise<UserConfig> {
  const config = userConfigOf(await request("/user/me/config", signal));
  writeSaved(savedUserConfigKey, { featured_agents: config.featured_agents });
  return config;
}

export async function saveUserConfig(config: UserConfig): Promise<UserConfig> {
  const payload = { featured_agents: config.featured_agents };
  writeSaved(savedUserConfigKey, payload);
  const saved = userConfigOf(await request("/user/me/config", undefined, payload));
  writeSaved(savedUserConfigKey, { featured_agents: saved.featured_agents });
  return saved;
}

export function savedUserConfig(storage?: Storage): Saved<UserConfig> | undefined {
  return readSaved(savedUserConfigKey, fromSaved(userConfigOf), storage);
}

const agentFields = [
  "name",
  "running",
  "starred",
  "project",
  "avatar",
  "created_by",
  "runnable",
  "backend",
  "caps",
];

function agentsOf(data: JsonObject, source?: string): Agent[] {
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

export function agentsFromGraphql(data: AgentsQuery, source?: string): Agent[] {
  return agentsOf(
    {
      agents: data.agents.map((a) => ({
        name: a.name,
        project: a.project,
        avatar: a.avatar,
        avatar_url: a.avatarUrl,
        created_by: a.createdBy,
        runnable: a.runnable,
        backend: a.backend,
        caps: a.caps,
        starred: a.starred,
        running: a.running,
        state: a.state,
        tags: a.tags,
      })),
    },
    source,
  );
}

export function agentsFromWire(data: unknown, source?: string): Agent[] {
  const obj = object(data);
  const agents = agentsOf(obj, source);
  // An agent's full definition is hundreds of times the few fields the chat reads.
  writeSavedIn(savedAgentLists, source ?? "", {
    agents: array(obj.agents).map((agent) => kept(agent, agentFields)),
  });
  return agents;
}

export async function getAgents(signal?: AbortSignal, source?: string): Promise<Agent[]> {
  let data: JsonObject;
  if (IS_PRIMARY_APP) {
    try {
      data = await graphqlAgentsWire(source, signal);
    } catch (cause) {
      if (isRemoteGraphqlUnavailable(source, cause)) {
        data = await request("/agents", signal, undefined, source);
      } else {
        throw cause;
      }
    }
  } else {
    data = await request("/agents", signal, undefined, source);
  }
  return agentsFromWire(data, source);
}

export function savedAgents(source?: string, storage?: Storage): Saved<Agent[]> | undefined {
  return readSavedIn(
    savedAgentLists,
    source ?? "",
    fromSaved((data) => agentsOf(data, source)),
    storage,
  );
}

function conversationIndexOf(data: JsonObject, source?: string): ConversationIndex {
  const askingUser = typeof data.asking_user === "string" ? data.asking_user : null;
  const groupData = (Array.isArray(data.groups) ? data.groups : []).map((value) => {
    const group = object(value);
    return {
      ...(typeof group.project === "string" ? { project: group.project } : {}),
      ...(typeof group.agent === "string" ? { agent: group.agent } : {}),
      label: text(group.label),
      agents: new Set(
        (Array.isArray(group.agents) ? group.agents : []).filter(
          (agent): agent is string => typeof agent === "string",
        ),
      ),
      total: number(group.total),
    };
  });
  const conversations = array(data.agents)
    .flatMap((value) => {
      const agent = object(value);
      const agentName = requiredText(agent.name);
      const agentCaps = caps(agent.caps);
      const project = groupData.find((group) => !group.agent && group.agents.has(agentName));
      return array(agent.runs).map((value): Conversation => {
        const run = object(value);
        // A historical session keeps its own backend even if the agent definition changed.
        const runCaps = isObject(run.caps) ? caps(run.caps) : agentCaps;
        const message = text(run.message);
        return {
          agent: agentName,
          runId: requiredText(run.run_id),
          ...(source === undefined ? {} : { source }),
          title:
            text(run.title).trim() ||
            message.trim().replace(/\s+/g, " ").slice(0, 120) ||
            "Untitled chat",
          message,
          running: run.running === true,
          lastActivity: number(run.last_activity) || number(run.started_at),
          answerable:
            typeof runCaps.answerable === "boolean"
              ? runCaps.answerable
              : agent.answerable === true,
          interactive:
            typeof runCaps.interactive === "boolean"
              ? runCaps.interactive
              : agent.interactive === true,
          launchedBy: text(run.launched_by),
          pendingQuestion: isObject(run.pending_question),
          awaiting: Array.isArray(run.awaits) && run.awaits.length > 0,
          hidden: run.hidden === true,
          starred: run.starred === true,
          askingUser,
          ...(typeof agent.starred === "boolean" ? { agentStarred: agent.starred } : {}),
          ...(project ? { project: project.project, projectName: project.label } : {}),
          ...(typeof run.state === "string" ? { state: run.state } : {}),
        };
      });
    })
    .sort((a, b) => b.lastActivity - a.lastActivity);
  return {
    conversations,
    total: typeof data.total === "number" ? number(data.total) : conversations.length,
    askingUser,
    groups: groupData.map(({ agents, ...group }) => ({
      ...group,
      conversations: conversations.filter((conversation) => agents.has(conversation.agent)),
    })),
  };
}

const indexCaps = ["answerable", "interactive"];
const indexRunFields = [
  "run_id",
  "title",
  "running",
  "last_activity",
  "started_at",
  "launched_by",
  "hidden",
  "starred",
  "state",
];

/** The list's answer cut down to what `conversationIndexOf` reads; the parser gives it the same meaning. */
function keptIndex(data: JsonObject): JsonObject {
  return {
    ...kept(data, ["total", "asking_user"]),
    ...(Array.isArray(data.groups)
      ? {
          groups: data.groups.map((group) =>
            kept(group, ["project", "agent", "label", "agents", "total"]),
          ),
        }
      : {}),
    agents: array(data.agents).map((value) => {
      const agent = object(value);
      return {
        ...kept(agent, ["name", "answerable", "interactive", "starred"]),
        ...(isObject(agent.caps) ? { caps: kept(agent.caps, indexCaps) } : {}),
        runs: array(agent.runs).map((value) => {
          const run = object(value);
          return {
            ...kept(run, indexRunFields),
            message: text(run.message).slice(0, savedMessageLength),
            ...(isObject(run.caps) ? { caps: kept(run.caps, indexCaps) } : {}),
            // Only whether there is a question, or anything awaited, is read from these two.
            ...(isObject(run.pending_question) ? { pending_question: {} } : {}),
            ...(Array.isArray(run.awaits) && run.awaits.length > 0 ? { awaits: [0] } : {}),
          };
        }),
      };
    }),
  };
}

const includesHidden = (options: ConversationIndexOptions) => options.hidden === "include";
const savedIndexId = (source: string | undefined, options: ConversationIndexOptions) =>
  JSON.stringify([
    source ?? "",
    options.filter ?? "all",
    options.group ?? "flat",
    ...(includesHidden(options) ? ["hidden"] : []),
  ]);
/** A view a page can open with: a first page of the list, with no group expanded further. */
function isFirstPage(options: ConversationIndexOptions): boolean {
  return (
    options.hidden !== true &&
    (options.limit ?? 100) === 100 &&
    (options.groupLimit ?? 3) === 3 &&
    !Object.values(options.groupMore ?? {}).some((count) => count > 0)
  );
}

export async function getConversationIndex(
  signal?: AbortSignal,
  source?: string,
  options: ConversationIndexOptions = {},
): Promise<ConversationIndex> {
  // Without the parameter the machine answers with hidden and listed conversations alike.
  const params = new URLSearchParams(
    includesHidden(options) ? {} : { hidden: String(options.hidden ?? false) },
  );
  // Hidden alone is deliberately unpaged in the main app, so every put-away conversation is reachable.
  if (options.hidden !== true || options.limit !== undefined)
    params.set("limit", String(options.limit ?? 100));
  if (options.filter && options.filter !== "all") params.set("filter", options.filter);
  if (options.group === "project" || options.group === "agent") {
    params.set("group", options.group);
    params.set("group_limit", String(options.groupLimit ?? 3));
    const more = Object.entries(options.groupMore ?? {})
      .filter(([, count]) => Number.isSafeInteger(count) && count > 0)
      .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
      .map(([key, count]) => `${key}:${count}`)
      .join(",");
    if (more) params.set("group_more", more);
  }
  let data: JsonObject;
  let agentsInfo: Agent[] | undefined;
  if (IS_PRIMARY_APP) {
    const extraPerGroup = Object.values(options.groupMore ?? {}).reduce(
      (max, n) => (Number.isSafeInteger(n) && n > max ? n : max),
      0,
    );
    const chatLimit =
      options.group === "agent" || options.group === "project"
        ? (options.groupLimit ?? 5) + extraPerGroup
        : options.hidden === true && options.limit === undefined
          ? undefined
          : (options.limit ?? 100);
    try {
      const gql = await graphqlConversationsWire(
        source,
        {
          ...(options.agents ? { agents: options.agents } : {}),
          ...(includesHidden(options) ? {} : { hidden: options.hidden === true }),
          ...(options.filter && options.filter !== "all" ? { filter: options.filter } : {}),
          ...(chatLimit !== undefined ? { chatLimit } : {}),
        },
        signal,
        options.group ?? "agent",
      );
      data = gql.wire;
      agentsInfo = agentsOf({ agents: gql.agentsInfo }, source);
    } catch (cause) {
      if (isRemoteGraphqlUnavailable(source, cause)) {
        data = await request(`/agents/runs/all?${params}`, signal, undefined, source);
      } else {
        throw cause;
      }
    }
  } else {
    data = await request(`/agents/runs/all?${params}`, signal, undefined, source);
  }
  const index: ConversationIndex = {
    ...conversationIndexOf(data, source),
    ...(agentsInfo && agentsInfo.length > 0 ? { agentsInfo } : {}),
    ...(includesHidden(options) ? { includesHidden: true } : {}),
  };
  if (isFirstPage(options))
    writeSavedIn(savedIndexes, savedIndexId(source, options), keptIndex(data));
  return index;
}

/** One machine's list as this browser last read it, marked `saved`. Only the first page is ever kept. */
export function savedConversationIndex(
  source: string | undefined,
  options: ConversationIndexOptions,
  storage?: Storage,
): Saved<ConversationIndex> | undefined {
  if (!isFirstPage(options)) return undefined;
  return readSavedIn(
    savedIndexes,
    savedIndexId(source, options),
    fromSaved((data): ConversationIndex => ({
      ...conversationIndexOf(data, source),
      saved: true,
      ...(includesHidden(options) ? { includesHidden: true } : {}),
    })),
    storage,
  );
}

export async function getConversations(
  signal?: AbortSignal,
  source?: string,
  options?: ConversationIndexOptions,
): Promise<Conversation[]> {
  return (await getConversationIndex(signal, source, options)).conversations;
}

/** Turns in the first transcript page. A reply's response always carries exactly this page. */
export const snapshotPageSize = 20;

type ThreadView = { limit?: number; before?: number };
const savedThreadId = (ref: ConversationRef) =>
  JSON.stringify([ref.source ?? "", ref.agent, ref.runId]);
const isLatestPage = (view: ThreadView) =>
  view.before === undefined && (view.limit ?? snapshotPageSize) === snapshotPageSize;

function foldViewBody(): { fold: true; visible_events?: string[]; hidden_events?: string[] } {
  return { fold: true, ...foldEventRulesForRequest(readChatPreferences()) };
}

export function agentsFromConversationsGraphql(data: ConversationsQuery, source?: string): Agent[] {
  const rawAgents = data.agents.map((a) => ({
    name: a.name,
    project: a.project,
    avatar: a.avatar,
    avatar_url: a.avatarUrl,
    created_by: a.createdBy,
    runnable: a.runnable,
    backend: a.backend,
    caps: a.caps,
    starred: a.starred,
    running: a.running,
    state: a.state,
    tags: a.tags,
  }));
  return agentsOf({ agents: rawAgents }, source);
}

export interface ActiveThreadsOptions {
  recentMs?: number;
  hidden?: boolean | "include";
  filter?: "all" | "starred" | "mine" | "me";
  limit?: number;
}

export function activeThreadsFromGraphql(
  data: ActiveThreadsQuery,
  source?: string,
): Conversation[] {
  return data.activeThreads.map((item): Conversation => {
    const message = text(item.message);
    const runCaps = caps(item.caps);
    const title =
      text(item.title).trim() ||
      message.trim().replace(/\s+/g, " ").slice(0, 120) ||
      "Untitled chat";
    return {
      ...(source ? { source } : {}),
      agent: item.agent.name,
      runId: item.id,
      title,
      message,
      running: item.running === true,
      lastActivity: number(item.lastActivity) || number(item.startedAt),
      answerable:
        typeof runCaps.answerable === "boolean" ? runCaps.answerable : item.answerable === true,
      interactive:
        typeof runCaps.interactive === "boolean" ? runCaps.interactive : item.interactive === true,
      launchedBy: text(item.launchedBy),
      pendingQuestion: isObject(item.pendingQuestion),
      awaiting: Array.isArray(item.awaits) && item.awaits.length > 0,
      hidden: item.hidden === true,
      starred: item.starred === true,
      askingUser: item.askingUser ?? null,
      agentStarred: item.agent.starred === true,
      ...(typeof item.agent.project === "string" && item.agent.project
        ? { project: item.agent.project }
        : {}),
      ...(typeof item.state === "string" ? { state: item.state } : {}),
    };
  });
}

export const activeThreadsViewId = (
  source: string | undefined,
  options: Pick<ActiveThreadsOptions, "filter" | "hidden">,
) =>
  JSON.stringify([
    source ?? "",
    options.filter ?? "all",
    ...(options.hidden === "include" ? ["hidden"] : []),
  ]);

function activeThreadRowFromSaved(value: unknown, source?: string): Conversation | null {
  if (!isObject(value)) return null;
  const agent = text(value.agent);
  const runId = text(value.runId);
  if (!agent || !runId) return null;
  const message = text(value.message);
  const title =
    text(value.title).trim() ||
    message.trim().replace(/\s+/g, " ").slice(0, 120) ||
    "Untitled chat";
  return {
    ...(source ? { source } : {}),
    agent,
    runId,
    title,
    message,
    running: value.running === true,
    lastActivity: number(value.lastActivity),
    answerable: value.answerable === true,
    interactive: value.interactive === true,
    ...(typeof value.launchedBy === "string" ? { launchedBy: value.launchedBy } : {}),
    ...(value.pendingQuestion === true ? { pendingQuestion: true } : {}),
    ...(value.awaiting === true ? { awaiting: true } : {}),
    ...(value.hidden === true ? { hidden: true } : {}),
    ...(value.starred === true ? { starred: true } : {}),
    ...(value.agentStarred === true ? { agentStarred: true } : {}),
    ...(typeof value.agentDisplayName === "string"
      ? { agentDisplayName: value.agentDisplayName }
      : {}),
    ...(value.askingUser === null || typeof value.askingUser === "string"
      ? { askingUser: value.askingUser }
      : {}),
    ...(typeof value.project === "string" && value.project ? { project: value.project } : {}),
    ...(typeof value.projectName === "string" && value.projectName
      ? { projectName: value.projectName }
      : {}),
    ...(typeof value.state === "string" ? { state: value.state } : {}),
  };
}

/**
 * Transport-agnostic local model store for active threads (fed by GraphQL, REST fallback,
 * `/api/ws` live push, or local optimistic edits).
 */
export const activeThreadsStore = createLocalListStore<Conversation>({
  family: savedActiveThreadLists,
  getKey: (row) => JSON.stringify([row.source ?? "", row.agent, row.runId]),
  parse: (payload, viewId) => {
    let source: string | undefined;
    try {
      const parsed = JSON.parse(viewId) as unknown;
      if (Array.isArray(parsed) && typeof parsed[0] === "string" && parsed[0]) {
        source = parsed[0];
      }
    } catch {
      // Ignore malformed viewId; source stays undefined (local).
    }
    return array(payload)
      .map((item) => activeThreadRowFromSaved(item, source))
      .filter((item): item is Conversation => item !== null);
  },
  serialize: (rows) =>
    rows.map((row) => ({
      ...row,
      message: row.message.slice(0, savedMessageLength),
    })),
});

export async function getActiveThreads(
  signal?: AbortSignal,
  source?: string,
  options: ActiveThreadsOptions = {},
): Promise<Conversation[]> {
  if (!IS_PRIMARY_APP) {
    return (
      await getConversationIndex(signal, source, {
        ...(options.hidden !== undefined ? { hidden: options.hidden } : {}),
        ...(options.filter ? { filter: options.filter } : {}),
        ...(options.limit !== undefined ? { limit: options.limit } : {}),
      })
    ).conversations;
  }
  const activeThreads = await graphqlActiveThreads(
    source,
    {
      ...(options.recentMs !== undefined ? { recentMs: options.recentMs } : {}),
      ...(options.hidden === "include" ? {} : { hidden: options.hidden === true }),
      ...(options.filter && options.filter !== "all" ? { filter: options.filter } : {}),
      ...(options.limit !== undefined ? { limit: options.limit } : {}),
    },
    signal,
  );
  return activeThreadsFromGraphql({ activeThreads }, source);
}

export function conversationIndexFromGraphql(
  data: ConversationsQuery,
  source?: string,
  includeHidden = false,
  group: "agent" | "project" | "flat" | "machine" = "agent",
): ConversationIndex {
  const agentsInfo = agentsFromConversationsGraphql(data, source);
  return {
    ...conversationIndexOf(conversationsIndexToWire(data.agents, group), source),
    ...(agentsInfo.length > 0 ? { agentsInfo } : {}),
    ...(includeHidden ? { includesHidden: true } : {}),
  };
}

export function peekFromGraphql(data: ConversationQuery): AgentPeek {
  return peekOf(conversationToWire(data.conversation));
}

export function foldViewGql(): { fold: true; visibleEvents?: string[]; hiddenEvents?: string[] } {
  const rules = foldEventRulesForRequest(readChatPreferences());
  return {
    fold: true,
    ...(rules.visible_events ? { visibleEvents: rules.visible_events } : {}),
    ...(rules.hidden_events ? { hiddenEvents: rules.hidden_events } : {}),
  };
}

export async function getConversation(
  ref: ConversationRef,
  signal?: AbortSignal,
  view: ThreadView = {},
): Promise<AgentPeek> {
  let raw: JsonObject;
  if (IS_PRIMARY_APP) {
    try {
      raw = await graphqlConversationWire(
        ref.source,
        {
          agent: ref.agent,
          runId: ref.runId,
          limit: view.limit ?? snapshotPageSize,
          ...foldViewGql(),
          ...(view.before === undefined ? {} : { before: view.before }),
        },
        signal,
      );
    } catch (cause) {
      if (isRemoteGraphqlUnavailable(ref.source, cause)) {
        raw = await request(
          "/agents/run/peek",
          signal,
          {
            ...runBody(ref),
            limit: view.limit ?? snapshotPageSize,
            ...foldViewBody(),
            ...(view.before === undefined ? {} : { before: view.before }),
          },
          ref.source,
        );
      } else {
        throw cause;
      }
    }
  } else {
    raw = await request(
      "/agents/run/peek",
      signal,
      {
        ...runBody(ref),
        limit: view.limit ?? snapshotPageSize,
        ...foldViewBody(),
        ...(view.before === undefined ? {} : { before: view.before }),
      },
      ref.source,
    );
  }
  const peek = peekOf(raw);
  // The parsed page is the server's own field names, so it is stored as it is and parsed again.
  if (isLatestPage(view)) writeSavedIn(savedThreads, savedThreadId(ref), peek);
  return peek;
}

/** A conversation as this browser last read it, marked `saved`. Only its latest page is ever kept. */
export function savedConversation(
  ref: ConversationRef,
  view: ThreadView = {},
  storage?: Storage,
): Saved<AgentPeek> | undefined {
  if (!isLatestPage(view)) return undefined;
  return readSavedIn(
    savedThreads,
    savedThreadId(ref),
    fromSaved((data): AgentPeek => ({ ...peekOf(data), saved: true })),
    storage,
  );
}

export async function getSteps(
  ref: ConversationRef,
  turn: number,
  from: number,
  to: number,
  signal?: AbortSignal,
): Promise<AgentStep[]> {
  let data: JsonObject;
  if (IS_PRIMARY_APP) {
    try {
      data = await graphqlMessageStepsWire(
        ref.source,
        ref.agent,
        ref.runId,
        turn,
        from,
        to,
        signal,
      );
    } catch (cause) {
      if (isRemoteGraphqlUnavailable(ref.source, cause)) {
        data = await request(
          "/agents/run/steps",
          signal,
          { ...runBody(ref), turn, from, to },
          ref.source,
        );
      } else {
        throw cause;
      }
    }
  } else {
    data = await request(
      "/agents/run/steps",
      signal,
      { ...runBody(ref), turn, from, to },
      ref.source,
    );
  }
  return array(data.steps).map(stepOf);
}

export interface StartConversationOptions {
  signal?: AbortSignal;
  source?: string;
  attachments?: string[];
}

export interface ReplyOptions {
  signal?: AbortSignal;
  attachments?: string[];
  mode?: "regular" | "asap";
}

export async function startConversation(
  agent: string,
  message: string,
  { signal, source, attachments = [] }: StartConversationOptions = {},
): Promise<ConversationRef> {
  if (IS_PRIMARY_APP) {
    try {
      const started = await graphqlStartConversation(
        source,
        { agent, message, attachments, launchedBy: "human" },
        signal,
      );
      if (!started.runId) throw new Error("This agent did not open a conversation.");
      return { agent, runId: started.runId, ...(source === undefined ? {} : { source }) };
    } catch (cause) {
      if (!isRemoteGraphqlUnavailable(source, cause)) throw cause;
    }
  }
  const data = await request(
    "/agents/run",
    signal,
    { name: agent, message, attachments, launched_by: "human" },
    source,
  );
  if (!text(data.run_id)) throw new Error("This agent did not open a conversation.");
  return { agent, runId: text(data.run_id), ...(source === undefined ? {} : { source }) };
}

export async function replyToConversation(
  ref: ConversationRef,
  message: string,
  { signal, attachments = [], mode = "regular" }: ReplyOptions = {},
): Promise<AgentPeek> {
  if (IS_PRIMARY_APP) {
    try {
      return peekOf(
        await graphqlSendMessageWire(
          ref.source,
          {
            agent: ref.agent,
            runId: ref.runId,
            message,
            attachments,
            mode,
            limit: snapshotPageSize,
            ...foldViewGql(),
          },
          signal,
        ),
      );
    } catch (cause) {
      if (!isRemoteGraphqlUnavailable(ref.source, cause)) throw cause;
    }
  }
  return peekOf(
    await request(
      "/agents/run/reply",
      signal,
      {
        ...runBody(ref),
        message,
        attachments,
        mode,
        limit: snapshotPageSize,
        ...foldViewBody(),
      },
      ref.source,
    ),
  );
}

export async function stopConversation(ref: ConversationRef, signal?: AbortSignal): Promise<void> {
  if (IS_PRIMARY_APP) {
    try {
      await graphqlStopConversation(ref.source, ref.agent, ref.runId, signal);
      return;
    } catch (cause) {
      if (!isRemoteGraphqlUnavailable(ref.source, cause)) throw cause;
    }
  }
  await request("/agents/run/stop", signal, runBody(ref), ref.source);
}

/** The queued turns of a snapshot, in the order the app counts its queue. */
export function queuedTurns(snapshot: AgentPeek): AgentTurn[] {
  return snapshot.turns.filter((turn) => turn.queued);
}

/**
 * Whether the user message at `index` was asked in the same turn as the message before it.
 * Messages that queued up are handed to the agent together, as one message, so the app can cut a
 * conversation back to the first of them only and refuses the rest.
 */
export function sentWithPrevious(turns: AgentTurn[], index: number): boolean {
  const [before, turn] = [turns[index - 1], turns[index]];
  return (
    Boolean(before && turn) &&
    turn.role === "user" &&
    !turn.queued &&
    before.role === "user" &&
    !before.queued
  );
}

function sameQueuedMessage(left: AgentTurn, right: AgentTurn): boolean {
  return (
    left.text === right.text &&
    left.mode === right.mode &&
    left.images.length === right.images.length &&
    left.images.every((image, position) => image.id === right.images[position].id)
  );
}

/**
 * Where a queued message sits now, given where it sat in an older snapshot.
 * Messages join at the back and leave from anywhere, so a waiting one's position can only fall.
 */
export function queuedPosition(
  snapshot: AgentPeek,
  target: AgentTurn,
  lastKnown: number,
): number | null {
  const queue = queuedTurns(snapshot);
  for (let position = Math.min(lastKnown, queue.length - 1); position >= 0; position -= 1) {
    if (sameQueuedMessage(queue[position], target)) return position;
  }
  return null;
}

/**
 * Takes a queued message back before the agent sees it.
 * The app addresses its queue by position, and a position read a second ago can name a
 * different message by now, so the position is read again immediately before the write.
 */
export async function cancelQueuedMessage(
  ref: ConversationRef,
  target: AgentTurn,
  lastKnown: number,
  signal?: AbortSignal,
): Promise<AgentPeek> {
  const current = await getConversation(ref, signal);
  const index = queuedPosition(current, target, lastKnown);
  // Already asked: there is nothing left to cancel, and the fresh snapshot says so.
  if (index === null) return current;
  if (IS_PRIMARY_APP) {
    try {
      return peekOf(
        await graphqlCancelQueuedMessageWire(
          ref.source,
          {
            agent: ref.agent,
            runId: ref.runId,
            index,
            limit: snapshotPageSize,
            ...foldViewGql(),
          },
          signal,
        ),
      );
    } catch (cause) {
      if (!isRemoteGraphqlUnavailable(ref.source, cause)) throw cause;
    }
  }
  return peekOf(
    await request(
      "/agents/run/unqueue",
      signal,
      {
        ...runBody(ref),
        index,
        limit: snapshotPageSize,
        ...foldViewBody(),
      },
      ref.source,
    ),
  );
}

/**
 * Cuts the conversation back to just before the user message numbered `seq`.
 * That message and everything after it are dropped, in the transcript and in the agent's memory.
 */
export async function rewindConversation(
  ref: ConversationRef,
  seq: number,
  signal?: AbortSignal,
): Promise<AgentPeek> {
  if (IS_PRIMARY_APP) {
    try {
      return peekOf(
        await graphqlRewindConversationWire(
          ref.source,
          {
            agent: ref.agent,
            runId: ref.runId,
            seq,
            limit: snapshotPageSize,
            ...foldViewGql(),
          },
          signal,
        ),
      );
    } catch (cause) {
      if (!isRemoteGraphqlUnavailable(ref.source, cause)) throw cause;
    }
  }
  return peekOf(
    await request(
      "/agents/run/rewind",
      signal,
      {
        ...runBody(ref),
        seq,
        limit: snapshotPageSize,
        ...foldViewBody(),
      },
      ref.source,
    ),
  );
}

/** Drops one pending await and returns what the conversation is still waiting on. */
export async function cancelAwait(
  ref: ConversationRef,
  id: string,
  signal?: AbortSignal,
): Promise<AgentAwait[]> {
  if (IS_PRIMARY_APP) {
    try {
      const data = await graphqlIgnoreAwaitWire(ref.source, ref.agent, ref.runId, id, signal);
      return (Array.isArray(data.awaits) ? data.awaits : []).map(awaitOf);
    } catch (cause) {
      if (!isRemoteGraphqlUnavailable(ref.source, cause)) throw cause;
    }
  }
  const data = await request("/agents/await/ignore", signal, { ...runBody(ref), id }, ref.source);
  return (Array.isArray(data.awaits) ? data.awaits : []).map(awaitOf);
}

export async function answerQuestion(
  ref: ConversationRef,
  ask: string,
  replies: string[],
  signal?: AbortSignal,
): Promise<AgentPeek> {
  if (IS_PRIMARY_APP) {
    try {
      return peekOf(
        await graphqlAnswerQuestionWire(
          ref.source,
          {
            agent: ref.agent,
            runId: ref.runId,
            ask,
            replies,
            limit: 20,
            ...foldViewGql(),
          },
          signal,
        ),
      );
    } catch (cause) {
      if (!isRemoteGraphqlUnavailable(ref.source, cause)) throw cause;
    }
  }
  return peekOf(
    await request(
      "/agents/run/answer",
      signal,
      {
        ...runBody(ref),
        ask,
        replies,
        limit: 20,
        ...foldViewBody(),
      },
      ref.source,
    ),
  );
}

export function attachmentUrl(id: string, source?: string): string {
  return `${appApiBase(source)}/agents/attachment/${encodeURIComponent(id)}`;
}

export async function uploadImage(file: File, source?: string): Promise<AgentAttachment> {
  const mediaType = file.type || "application/octet-stream";
  const isImage = ["image/png", "image/jpeg", "image/webp", "image/gif"].includes(mediaType);
  const limit = isImage ? 5 : 25;
  if (file.size > limit * 1024 * 1024)
    throw new Error(`${isImage ? "Images" : "Files"} must be ${limit} MB or smaller.`);
  const response = await fetch(`${appApiBase(source)}/agents/attachment`, {
    method: "POST",
    headers: {
      "Content-Type": mediaType,
      "X-Adi-Filename": file.name.replace(/[^\x20-\x7e]/g, "_"),
    },
    body: file,
  });
  const data = await response.json();
  if (!response.ok || data.ok === false)
    throw new Error(data.error || "File could not be uploaded. Try again.");
  if (typeof data.id !== "string" || !data.id)
    throw new Error("The app returned an invalid attachment reference.");
  return { id: data.id, name: file.name, media_type: mediaType, size: file.size };
}

/** Puts a conversation away, or with `hidden` false brings it back to the list. */
export async function hideConversation(ref: ConversationRef, hidden = true): Promise<void> {
  if (IS_PRIMARY_APP) {
    try {
      await graphqlHideConversation(ref.source, ref.agent, ref.runId, hidden);
      return;
    } catch (cause) {
      if (!isRemoteGraphqlUnavailable(ref.source, cause)) throw cause;
    }
  }
  await request("/agents/run/hide", undefined, { ...runBody(ref), hidden }, ref.source);
}

export async function starConversation(ref: ConversationRef, starred: boolean): Promise<void> {
  if (IS_PRIMARY_APP) {
    try {
      await graphqlStarConversation(ref.source, ref.agent, ref.runId, starred);
      return;
    } catch (cause) {
      if (!isRemoteGraphqlUnavailable(ref.source, cause)) throw cause;
    }
  }
  await request("/agents/run/star", undefined, { ...runBody(ref), starred }, ref.source);
}

export async function renameConversation(ref: ConversationRef, title: string): Promise<void> {
  if (IS_PRIMARY_APP) {
    try {
      await graphqlRenameConversation(ref.source, ref.agent, ref.runId, title.trim());
      return;
    } catch (cause) {
      if (!isRemoteGraphqlUnavailable(ref.source, cause)) throw cause;
    }
  }
  await request(
    "/agents/run/rename",
    undefined,
    { ...runBody(ref), title: title.trim() },
    ref.source,
  );
}

export interface VoiceEngine {
  id: string;
  label: string;
  ready: boolean;
  in_browser: boolean;
  detail: string;
}
type Voice = { engines: VoiceEngine[]; default_engine: string };
function voiceOf(data: JsonObject): Voice {
  return {
    engines: array(data.engines).map((value) => {
      const item = object(value);
      return {
        id: text(item.id),
        label: text(item.label),
        ready: item.ready === true,
        in_browser: item.in_browser === true,
        detail: text(item.detail),
      };
    }),
    default_engine: text(data.default_engine) || "browser",
  };
}
export async function getVoice(): Promise<Voice> {
  const voice = voiceOf(await request("/voice"));
  writeSaved(savedVoiceKey, voice);
  return voice;
}
export function savedVoice(storage?: Storage): Saved<Voice> | undefined {
  return readSaved(savedVoiceKey, fromSaved(voiceOf), storage);
}
export async function transcribeAudio(
  audio: Blob,
  engine: string,
  signal?: AbortSignal,
): Promise<string> {
  const response = await fetch(
    `${appApiBase()}/voice/transcribe?engine=${encodeURIComponent(engine)}`,
    {
      method: "POST",
      headers: { "Content-Type": audio.type || "audio/webm" },
      body: audio,
      signal,
    },
  );
  const data = await response.json();
  if (!response.ok || data.ok === false)
    throw new Error(data.error || "Could not transcribe this recording.");
  if (typeof data.text !== "string") throw new Error("The app returned an invalid transcript.");
  return data.text;
}

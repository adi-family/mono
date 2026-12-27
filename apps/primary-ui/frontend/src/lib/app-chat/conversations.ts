import type {
  ActiveThreadsQuery,
  ConversationQuery,
  ConversationsQuery,
  LegacyConversationQuery,
} from "../../graphql/generated/graphql";
import { formatAdiRefsAsText } from "../adi-refs";
import { stripMarkdown } from "../strip-markdown";
import { appApiBase, IS_PRIMARY_APP } from "../app-api";
import { foldEventRulesForRequest, readChatPreferences } from "../chat-preferences";
import {
  conversationsIndexToWire,
  conversationToWire,
  graphqlActiveThreads,
  graphqlAgentConversationsPage,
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
} from "../graphql-chat";
import { createLocalListStore } from "../local-model-store";
import { readSavedIn, writeSavedIn, type Saved, type SavedFamily } from "../saved-results";
import type {
  ActiveThreadsOptions,
  Agent,
  AgentAttachment,
  AgentAwait,
  AgentConversationsPage,
  AgentConversationsPageOptions,
  AgentPeek,
  AgentStep,
  AgentTurn,
  Conversation,
  ConversationIndex,
  ConversationIndexOptions,
  ConversationRef,
  ProjectName,
  ReplyOptions,
  StartConversationOptions,
} from "./types";
import {
  agentsOf,
  array,
  awaitOf,
  caps,
  fromSaved,
  isObject,
  kept,
  number,
  object,
  peekOf,
  request,
  requiredText,
  runBody,
  stepOf,
  text,
  type JsonObject,
} from "./wire";

/*
 * The reads the chat page opens with are saved as they arrive (lib/saved-results): the paired
 * machines, each machine's agents, each list of conversations in its first-page form, and the
 * latest page of the conversations opened most recently. The page starts from them and refreshes
 * in the background, so it does not fill in piece by piece as each machine answers.
 *
 * Each copy holds only what the parsers below read and goes back through the same parser, so a
 * stored value means exactly what the same answer from the machine would mean.
 */
const savedIndexes: SavedFamily = { prefix: "adi.chat.index.v1:", keep: 24 };
const savedActiveThreadLists: SavedFamily = {
  prefix: "adi.chat.active-threads.v1:",
  keep: 12,
};
const savedThreads: SavedFamily = { prefix: "adi.chat.thread.v1:", keep: 8 };
/** The list's first message is only ever shown as a preview; a stored copy needs no more of it. */
const savedMessageLength = 600;
const derivedTitleLength = 120;

function cleanConversationTitle(raw: string): string {
  return stripMarkdown(formatAdiRefsAsText(raw)).trim().replace(/\s+/g, " ");
}

function conversationTitleOf(
  rawTitle: string,
  agentTitle: string,
  message: string,
  fromSaved = false,
): string {
  const trimmedRaw = rawTitle.trim();
  // Earlier cached rows stored the uncleaned 120-char slice of `message` as `title`, which could
  // cut an opening `[[adi:...]]` token in half. Re-derive from `message` when that matches.
  if (
    fromSaved &&
    trimmedRaw.includes("[[adi:") &&
    message &&
    message.trim().replace(/\s+/g, " ").startsWith(trimmedRaw)
  ) {
    return (
      cleanConversationTitle(agentTitle) ||
      cleanConversationTitle(message).slice(0, derivedTitleLength) ||
      "Untitled chat"
    );
  }
  return (
    cleanConversationTitle(trimmedRaw) ||
    cleanConversationTitle(agentTitle) ||
    cleanConversationTitle(message).slice(0, derivedTitleLength) ||
    "Untitled chat"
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
        const agentTitle = cleanConversationTitle(text(run.agent_title));
        return {
          agent: agentName,
          runId: requiredText(run.run_id),
          ...(source === undefined ? {} : { source }),
          title: conversationTitleOf(text(run.title), agentTitle, message),
          ...(agentTitle ? { agentTitle } : {}),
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
  "agent_title",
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
    ...(options.starredOnly ? ["starred"] : []),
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

/**
 * Whether the main app reads this list over GraphQL. That gives each agent `limit` chats of its
 * own, so a list that names no agents would be the whole history of the machine. The REST route
 * gives that many for all agents together.
 */
export const isReadPerAgent = (options: ConversationIndexOptions): boolean =>
  options.agents !== undefined || options.group === "agent";

/** The address of the list on the REST route, which knows nothing of `options.agents`. */
export function conversationIndexPath(options: ConversationIndexOptions): string {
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
  return `/agents/runs/all?${params}`;
}

export async function getConversationIndex(
  signal?: AbortSignal,
  source?: string,
  options: ConversationIndexOptions = {},
): Promise<ConversationIndex> {
  const path = conversationIndexPath(options);
  let data: JsonObject;
  let agentsInfo: Agent[] | undefined;
  let projects: ProjectName[] | undefined;
  if (IS_PRIMARY_APP && isReadPerAgent(options)) {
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
        options.projects,
      );
      data = gql.wire;
      agentsInfo = agentsOf({ agents: gql.agentsInfo }, source);
      projects = gql.projects;
    } catch (cause) {
      if (isRemoteGraphqlUnavailable(source, cause)) {
        data = await request(path, signal, undefined, source);
      } else {
        throw cause;
      }
    }
  } else {
    data = await request(path, signal, undefined, source);
  }
  const index: ConversationIndex = {
    ...conversationIndexFromWire(data, source, includesHidden(options)),
    ...(agentsInfo && agentsInfo.length > 0 ? { agentsInfo } : {}),
    ...(projects ? { projects } : {}),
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

function matchesAgentPageFilter(
  conversation: Conversation,
  options: AgentConversationsPageOptions,
): boolean {
  if (options.hidden === true) {
    if (!conversation.hidden || conversation.pendingQuestion) return false;
  } else if (options.hidden !== "include") {
    if (conversation.hidden && !conversation.pendingQuestion) return false;
  }
  if (options.filter === "mine" || options.filter === "me") {
    const launcher = conversation.launchedBy ?? "";
    const human =
      launcher === "human" || launcher.startsWith("human:") || launcher.startsWith("human@");
    if (!human) return false;
    if (options.filter === "me") {
      let user: string | null = null;
      if (launcher.startsWith("human:")) {
        const rest = launcher.slice("human:".length);
        const atIdx = rest.indexOf("@");
        user = (atIdx >= 0 ? rest.slice(0, atIdx) : rest) || null;
      }
      if (user !== (conversation.askingUser ?? null)) return false;
    }
  }
  return true;
}

export async function getAgentConversationsPage(
  agentName: string,
  source: string | undefined,
  options: AgentConversationsPageOptions,
  signal?: AbortSignal,
): Promise<AgentConversationsPage> {
  const limit = Math.max(1, Math.floor(options.limit));
  const offset = Math.max(0, Math.floor(options.offset));
  const serverFilter =
    options.filter && options.filter !== "all" && options.filter !== "starred"
      ? options.filter
      : undefined;

  if (IS_PRIMARY_APP) {
    try {
      const gql = await graphqlAgentConversationsPage(
        source,
        {
          agent: agentName,
          ...(options.hidden === "include" ? {} : { hidden: options.hidden === true }),
          ...(serverFilter ? { filter: serverFilter } : {}),
          limit,
          offset,
        },
        signal,
      );
      const parsed = conversationIndexOf(gql.wire, source);
      return {
        conversations: parsed.conversations,
        total: gql.total,
        limit: gql.limit,
        offset: gql.offset,
        hasNext: gql.hasNext,
        hasPrev: gql.hasPrev,
      };
    } catch (cause) {
      if (!isRemoteGraphqlUnavailable(source, cause)) throw cause;
    }
  }

  const raw = await request("/agents/runs", signal, { name: agentName }, source);
  const all = conversationIndexOf({ agents: [raw] }, source).conversations.filter((conv) =>
    matchesAgentPageFilter(conv, options),
  );
  const items = all.slice(offset, offset + limit);
  const total = all.length;
  return {
    conversations: items,
    total,
    limit,
    offset,
    hasNext: offset + items.length < total,
    hasPrev: offset > 0,
  };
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

export function activeThreadsFromGraphql(
  data: ActiveThreadsQuery,
  source?: string,
): Conversation[] {
  return data.activeThreads.map((item): Conversation => {
    const message = text(item.message);
    const runCaps = caps(item.caps);
    const agentTitle = cleanConversationTitle(text(item.agentTitle));
    const title = conversationTitleOf(text(item.title), agentTitle, message);
    return {
      ...(source ? { source } : {}),
      agent: item.agent.name,
      runId: item.id,
      title,
      ...(agentTitle ? { agentTitle } : {}),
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
  const agentTitle = cleanConversationTitle(text(value.agentTitle));
  const title = conversationTitleOf(text(value.title), agentTitle, message, true);
  return {
    ...(source ? { source } : {}),
    agent,
    runId,
    title,
    ...(agentTitle ? { agentTitle } : {}),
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
      ...(options.agents !== undefined ? { agents: options.agents } : {}),
      ...(options.minCount !== undefined ? { minCount: options.minCount } : {}),
      ...(options.limit !== undefined ? { limit: options.limit } : {}),
      ...(options.beforeLastActivity !== undefined
        ? { beforeLastActivity: options.beforeLastActivity }
        : {}),
      ...(options.beforeId !== undefined ? { beforeId: options.beforeId } : {}),
    },
    signal,
  );
  return activeThreadsFromGraphql({ activeThreads }, source);
}

/** An answer of the REST route, whichever way it came. */
export function conversationIndexFromWire(
  data: unknown,
  source?: string,
  includeHidden = false,
): ConversationIndex {
  return {
    ...conversationIndexOf(object(data), source),
    ...(includeHidden ? { includesHidden: true } : {}),
  };
}

export function conversationIndexFromGraphql(
  data: ConversationsQuery,
  source?: string,
  includeHidden = false,
  group: "agent" | "project" | "flat" | "machine" = "agent",
  projects?: ProjectName[],
): ConversationIndex {
  const agentsInfo = agentsFromConversationsGraphql(data, source);
  return {
    ...conversationIndexOf(conversationsIndexToWire(data.agents, group, projects), source),
    ...(agentsInfo.length > 0 ? { agentsInfo } : {}),
    ...(projects ? { projects } : {}),
    ...(includeHidden ? { includesHidden: true } : {}),
  };
}

export function peekFromGraphql(data: ConversationQuery | LegacyConversationQuery): AgentPeek {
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
  { signal, attachments = [], mode = "asap" }: ReplyOptions = {},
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

/** Toggles an emoji reaction by the current user on turn `seq` of a 1:1 conversation. */
export async function reactToConversationMessage(
  ref: ConversationRef,
  seq: number,
  emoji: string,
  signal?: AbortSignal,
): Promise<AgentPeek> {
  return peekOf(
    await request(
      "/agents/run/react",
      signal,
      {
        ...runBody(ref),
        seq,
        emoji,
        limit: snapshotPageSize,
        ...foldViewBody(),
      },
      ref.source,
    ),
  );
}

/** Optimistically toggles a human emoji reaction on turn `seq` of a cached `AgentPeek`. */
export function toggleTurnReactionOptimistically(
  peek: AgentPeek,
  seq: number,
  emoji: string,
  viewerId = "local",
): AgentPeek {
  const trimmedEmoji = emoji.trim();
  const normalizedViewer = viewerId.trim();
  if (!trimmedEmoji || !normalizedViewer) return peek;
  const viewerLower = normalizedViewer.toLowerCase();
  let changed = false;
  const turns = peek.turns.map((turn) => {
    if (turn.seq !== seq) return turn;
    changed = true;
    const prev = turn.reactions ?? [];
    const idx = prev.findIndex((r) => r.emoji === trimmedEmoji);
    let next;
    if (idx >= 0) {
      const target = prev[idx]!;
      const hasViewer = target.users.some((u) => u.trim().toLowerCase() === viewerLower);
      const nextUsers = hasViewer
        ? target.users.filter((u) => u.trim().toLowerCase() !== viewerLower)
        : [...target.users, normalizedViewer];
      next =
        nextUsers.length === 0
          ? [...prev.slice(0, idx), ...prev.slice(idx + 1)]
          : [...prev.slice(0, idx), { ...target, users: nextUsers }, ...prev.slice(idx + 1)];
    } else {
      next = [...prev, { emoji: trimmedEmoji, users: [normalizedViewer] }];
    }
    if (next.length === 0) {
      const { reactions: _removed, ...rest } = turn;
      return rest;
    }
    return { ...turn, reactions: next };
  });
  return changed ? { ...peek, turns } : peek;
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

const CORS_SIMPLE_UPLOAD_TYPES = new Set([
  "text/plain",
  "application/x-www-form-urlencoded",
  "multipart/form-data",
]);

export async function uploadImage(file: File, source?: string): Promise<AgentAttachment> {
  const mediaType = file.type || "application/octet-stream";
  const baseMediaType = mediaType.split(";")[0]?.trim().toLowerCase() ?? "application/octet-stream";
  const isImage = ["image/png", "image/jpeg", "image/webp", "image/gif"].includes(baseMediaType);
  const limit = isImage ? 5 : 25;
  if (file.size > limit * 1024 * 1024)
    throw new Error(`${isImage ? "Images" : "Files"} must be ${limit} MB or smaller.`);
  // `origin.rs` rejects CORS-simple POST Content-Types (e.g. `text/plain` for .txt files) with 415.
  // Send `application/octet-stream` on the wire and pass the real type via `X-Adi-Media-Type`.
  const wireContentType = CORS_SIMPLE_UPLOAD_TYPES.has(baseMediaType)
    ? "application/octet-stream"
    : mediaType;
  const response = await fetch(`${appApiBase(source)}/agents/attachment`, {
    method: "POST",
    headers: {
      "Content-Type": wireContentType,
      "X-Adi-Media-Type": mediaType,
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

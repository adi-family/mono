import {
  ActiveThreadsDocument,
  AnswerQuestionDocument,
  CancelQueuedMessageDocument,
  ChatAgentsDocument,
  ConversationDocument,
  ConversationsDocument,
  HideConversationDocument,
  IgnoreAwaitDocument,
  LegacyActiveThreadsDocument,
  LegacyConversationDocument,
  MessageStepsDocument,
  ProjectsDocument,
  RenameConversationDocument,
  RewindConversationDocument,
  SendMessageDocument,
  StarConversationDocument,
  StartConversationDocument,
  StopConversationDocument,
  type ActiveThreadsQuery,
  type ConversationFieldsFragment,
  type ConversationsQuery,
  type LegacyConversationFieldsFragment,
} from "../graphql/generated/graphql";
import type { ProjectName } from "./app-chat/types";
import { graphqlRequest, isRemoteGraphqlUnavailable } from "./graphql-client";

export { isRemoteGraphqlUnavailable };

type JsonObject = Record<string, unknown>;

/** Map a GraphQL ConversationFieldsFragment into the snake_case wire shape `peekOf()` expects. */
export function conversationToWire(
  conv: ConversationFieldsFragment | LegacyConversationFieldsFragment,
): JsonObject {
  return {
    name: conv.agent.name,
    run_id: conv.id,
    running: conv.running,
    state: conv.state,
    output: conv.output,
    attach: conv.attach,
    interactive: conv.interactive,
    answerable: conv.answerable,
    cwd: conv.cwd,
    caps: conv.caps,
    pending_question: conv.pendingQuestion,
    awaits: conv.awaits,
    turns: conv.messages.map((m) => ({
      role: m.role,
      text: m.text,
      seq: m.seq,
      at: m.at,
      pending: m.pending,
      queued: m.queued,
      mode: m.mode,
      images: m.images,
      steps: m.steps,
      metrics: m.metrics,
      markers: m.markers,
      ...("reactions" in m ? { reactions: m.reactions } : {}),
    })),
    total_turns: conv.totalMessages,
    stats: conv.stats,
  };
}

/**
 * Map GraphQL `agents { ... conversations { total items } }` into the wire shape that
 * `conversationIndexOf()` expects. The answer has only the ids of the projects, so `projects` has to
 * give their names. A project that is not in it goes by its id, as on the REST route.
 */
export function conversationsIndexToWire(
  agentList: ConversationsQuery["agents"],
  group: "agent" | "project" | "flat" | "machine" = "agent",
  projects: readonly ProjectName[] = [],
): JsonObject {
  let total = 0;
  const agents = agentList.map((entry) => {
    total += entry.conversations.total;
    return {
      name: entry.name,
      interactive: entry.interactive,
      answerable: entry.answerable,
      caps: entry.caps,
      runs: entry.conversations.items.map((chat) => ({
        run_id: chat.id,
        caps: chat.caps,
        started_at: chat.startedAt,
        last_activity: chat.lastActivity,
        message: chat.message,
        title: chat.title,
        agent_title: chat.agentTitle,
        running: chat.running,
        state: chat.state,
        hidden: chat.hidden,
        starred: chat.starred,
        launched_by: chat.launchedBy,
        overrides: chat.overrides,
        pending_question: chat.pendingQuestion,
        outcome: chat.outcome,
        awaits: chat.awaits,
      })),
    };
  });

  const groups: JsonObject[] =
    group === "project"
      ? (() => {
          const byProject = new Map<
            string | null,
            { project: string | null; label: string; total: number; agents: string[] }
          >();
          for (const entry of agentList) {
            if (entry.conversations.total <= 0) continue;
            const project = entry.project?.trim() ? entry.project : null;
            const bucket = byProject.get(project) ?? {
              project,
              label:
                project === null
                  ? "No project"
                  : (projects.find(({ id }) => id === project)?.name ?? project),
              total: 0,
              agents: [],
            };
            bucket.total += entry.conversations.total;
            bucket.agents.push(entry.name);
            byProject.set(project, bucket);
          }
          // The order of the REST route (`project_groups` in adi-webapp-api). The sidebar changes
          // between the two with its filter, and the headings must not change places.
          const place = ({ project, label }: { project: string | null; label: string }) =>
            `${project === null ? 1 : 0}${label.toLowerCase()}`;
          return [...byProject.values()].sort((a, b) =>
            place(a) < place(b) ? -1 : place(a) > place(b) ? 1 : 0,
          );
        })()
      : agentList
          .filter((entry) => entry.conversations.total > 0)
          .map((entry) => ({
            agent: entry.name,
            label: entry.name,
            total: entry.conversations.total,
            agents: [entry.name],
          }));

  return {
    total,
    asking_user: null,
    groups,
    agents,
  };
}

export async function graphqlAgentsWire(
  source: string | undefined,
  signal?: AbortSignal,
): Promise<JsonObject> {
  const { agents } = await graphqlRequest(source, ChatAgentsDocument, undefined, signal);
  return {
    agents: agents.map((a) => ({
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
  };
}

export async function graphqlConversationsWire(
  source: string | undefined,
  vars: {
    agents?: string[];
    hidden?: boolean;
    filter?: string;
    chatLimit?: number;
    chatOffset?: number;
  },
  signal?: AbortSignal,
  group: "agent" | "project" | "flat" | "machine" = "agent",
  knownProjects?: ProjectName[],
): Promise<{ wire: JsonObject; agentsInfo: JsonObject[]; projects?: ProjectName[] }> {
  const [{ agents }, projects] = await Promise.all([
    graphqlRequest(source, ConversationsDocument, vars, signal),
    group === "project"
      ? graphqlRequest(source, ProjectsDocument, undefined, signal).then(
          (answer) => answer.projects.map(({ id, name }) => ({ id, name })),
          // It takes a right of its own to list the projects, and the chats are of use without it.
          () => knownProjects,
        )
      : undefined,
  ]);
  const agentsInfo = agents.map((a) => ({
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
  return {
    wire: conversationsIndexToWire(agents, group, projects),
    agentsInfo,
    ...(projects ? { projects } : {}),
  };
}

export async function graphqlAgentConversationsPage(
  source: string | undefined,
  vars: {
    agent: string;
    hidden?: boolean;
    filter?: string;
    limit: number;
    offset: number;
  },
  signal?: AbortSignal,
): Promise<{
  wire: JsonObject;
  total: number;
  limit: number;
  offset: number;
  hasNext: boolean;
  hasPrev: boolean;
  found: boolean;
}> {
  const { agents } = await graphqlRequest(
    source,
    ConversationsDocument,
    {
      agents: [vars.agent],
      ...(vars.hidden === undefined ? {} : { hidden: vars.hidden }),
      ...(vars.filter ? { filter: vars.filter } : {}),
      chatLimit: vars.limit,
      chatOffset: vars.offset,
    },
    signal,
  );
  const entry = agents.find((a) => a.name === vars.agent) ?? agents[0];
  if (!entry) {
    return {
      wire: { total: 0, asking_user: null, groups: [], agents: [] },
      total: 0,
      limit: vars.limit,
      offset: vars.offset,
      hasNext: false,
      hasPrev: vars.offset > 0,
      found: false,
    };
  }
  return {
    wire: conversationsIndexToWire([entry], "agent"),
    total: entry.conversations.total,
    limit: entry.conversations.limit,
    offset: entry.conversations.offset,
    hasNext: entry.conversations.hasNext,
    hasPrev: entry.conversations.hasPrev,
    found: true,
  };
}

export async function graphqlActiveThreads(
  source: string | undefined,
  vars: {
    recentMs?: number;
    hidden?: boolean;
    filter?: string;
    agents?: string[];
    minCount?: number;
    limit?: number;
    beforeLastActivity?: number;
    beforeId?: string;
  },
  signal?: AbortSignal,
): Promise<ActiveThreadsQuery["activeThreads"]> {
  try {
    const { activeThreads } = await graphqlRequest(source, ActiveThreadsDocument, vars, signal);
    return activeThreads;
  } catch (error) {
    // Older remote nodes lack `agents` / `minCount` / `beforeLastActivity` / `beforeId` arguments on `activeThreads`.
    if (source !== undefined && error instanceof Error && /unknown argument/i.test(error.message)) {
      // Legacy nodes cannot serve keyset-paginated older thread deltas; return empty so paging stops cleanly.
      if (vars.beforeLastActivity !== undefined) {
        return [];
      }
      const { activeThreads } = await graphqlRequest(
        source,
        LegacyActiveThreadsDocument,
        {
          ...(vars.recentMs === undefined ? {} : { recentMs: vars.recentMs }),
          ...(vars.hidden === undefined ? {} : { hidden: vars.hidden }),
          ...(vars.filter === undefined ? {} : { filter: vars.filter }),
          ...(vars.limit === undefined ? {} : { limit: vars.limit }),
        },
        signal,
      );
      return activeThreads;
    }
    throw error;
  }
}

export async function graphqlConversationWire(
  source: string | undefined,
  input: {
    agent: string;
    runId: string;
    limit?: number;
    before?: number;
    fold?: boolean;
    visibleEvents?: string[];
    hiddenEvents?: string[];
  },
  signal?: AbortSignal,
): Promise<JsonObject> {
  try {
    const { conversation } = await graphqlRequest(source, ConversationDocument, { input }, signal);
    return conversationToWire(conversation);
  } catch (error) {
    // Older remote nodes lack `Message.reactions`.
    if (
      source !== undefined &&
      error instanceof Error &&
      /unknown field/i.test(error.message) &&
      /reactions/i.test(error.message)
    ) {
      const { conversation } = await graphqlRequest(
        source,
        LegacyConversationDocument,
        { input },
        signal,
      );
      return conversationToWire(conversation);
    }
    throw error;
  }
}

export async function graphqlMessageStepsWire(
  source: string | undefined,
  agent: string,
  runId: string,
  turn: number,
  from: number,
  to: number,
  signal?: AbortSignal,
): Promise<JsonObject> {
  const { messageSteps } = await graphqlRequest(
    source,
    MessageStepsDocument,
    { agent, runId, turn, from, to },
    signal,
  );
  return (messageSteps ?? {}) as JsonObject;
}

export async function graphqlStartConversation(
  source: string | undefined,
  input: { agent: string; message: string; attachments?: string[]; launchedBy?: string },
  signal?: AbortSignal,
): Promise<{ agent: string; runId: string }> {
  const { startConversation } = await graphqlRequest(
    source,
    StartConversationDocument,
    { input },
    signal,
  );
  return startConversation;
}

export async function graphqlSendMessageWire(
  source: string | undefined,
  input: {
    agent: string;
    runId: string;
    message: string;
    attachments?: string[];
    mode?: string;
    limit?: number;
    fold?: boolean;
    visibleEvents?: string[];
    hiddenEvents?: string[];
  },
  signal?: AbortSignal,
): Promise<JsonObject> {
  const { sendMessage } = await graphqlRequest(source, SendMessageDocument, { input }, signal);
  return conversationToWire(sendMessage);
}

export async function graphqlStopConversation(
  source: string | undefined,
  agent: string,
  runId: string,
  signal?: AbortSignal,
): Promise<void> {
  await graphqlRequest(source, StopConversationDocument, { agent, runId }, signal);
}

export async function graphqlCancelQueuedMessageWire(
  source: string | undefined,
  vars: {
    agent: string;
    runId: string;
    index: number;
    limit?: number;
    fold?: boolean;
    visibleEvents?: string[];
    hiddenEvents?: string[];
  },
  signal?: AbortSignal,
): Promise<JsonObject> {
  const { cancelQueuedMessage } = await graphqlRequest(
    source,
    CancelQueuedMessageDocument,
    vars,
    signal,
  );
  return conversationToWire(cancelQueuedMessage);
}

export async function graphqlRewindConversationWire(
  source: string | undefined,
  vars: {
    agent: string;
    runId: string;
    seq: number;
    limit?: number;
    fold?: boolean;
    visibleEvents?: string[];
    hiddenEvents?: string[];
  },
  signal?: AbortSignal,
): Promise<JsonObject> {
  const { rewindConversation } = await graphqlRequest(
    source,
    RewindConversationDocument,
    vars,
    signal,
  );
  return conversationToWire(rewindConversation);
}

export async function graphqlIgnoreAwaitWire(
  source: string | undefined,
  agent: string,
  runId: string,
  id: string,
  signal?: AbortSignal,
): Promise<JsonObject> {
  const { ignoreAwait } = await graphqlRequest(
    source,
    IgnoreAwaitDocument,
    { agent, runId, id },
    signal,
  );
  return (ignoreAwait ?? {}) as JsonObject;
}

export async function graphqlAnswerQuestionWire(
  source: string | undefined,
  vars: {
    agent: string;
    runId: string;
    ask: string;
    replies: string[];
    limit?: number;
    fold?: boolean;
    visibleEvents?: string[];
    hiddenEvents?: string[];
  },
  signal?: AbortSignal,
): Promise<JsonObject> {
  const { answerQuestion } = await graphqlRequest(source, AnswerQuestionDocument, vars, signal);
  return conversationToWire(answerQuestion);
}

export async function graphqlHideConversation(
  source: string | undefined,
  agent: string,
  runId: string,
  hidden: boolean,
): Promise<void> {
  await graphqlRequest(source, HideConversationDocument, { agent, runId, hidden });
}

export async function graphqlStarConversation(
  source: string | undefined,
  agent: string,
  runId: string,
  starred: boolean,
): Promise<void> {
  await graphqlRequest(source, StarConversationDocument, { agent, runId, starred });
}

export async function graphqlRenameConversation(
  source: string | undefined,
  agent: string,
  runId: string,
  title: string,
): Promise<void> {
  await graphqlRequest(source, RenameConversationDocument, { agent, runId, title });
}

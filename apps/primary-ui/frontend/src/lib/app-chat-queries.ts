import type { QueryClient, UseQueryResult } from "@tanstack/react-query";

import type { ConversationRef } from "./app-chat";
import { sourceKey, type ChatFilter, type ChatGroup } from "./app-chat-sources";

export const chatRoute = "/chats";
export const customChatRoutePrefix = "/chats/custom";

export function isChatRoute(pathname: string): boolean {
  return pathname === chatRoute || pathname.startsWith(`${chatRoute}/`);
}

export function isCustomChatRoute(pathname: string): boolean {
  return pathname === customChatRoutePrefix || pathname.startsWith(`${customChatRoutePrefix}/`);
}

export function customChatRouteId(pathname: string): string {
  if (!pathname.startsWith(`${customChatRoutePrefix}/`)) return "";
  const raw = pathname.slice(customChatRoutePrefix.length + 1).replace(/\/+$/, "");
  if (!raw || raw.includes("/")) return "";
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

export function chatRouteRunId(pathname: string): string {
  if (!pathname.startsWith(`${chatRoute}/`)) return "";
  if (pathname === customChatRoutePrefix || pathname.startsWith(`${customChatRoutePrefix}/`)) {
    return "";
  }
  const raw = pathname.slice(chatRoute.length + 1).replace(/\/+$/, "");
  if (!raw) return "";
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}
export const invalidSourceMessage =
  "This chat source is invalid. Choose a source from the sidebar.";

export const fleetPollMs = 15_000;
export const agentPollMs = 5_000;
export const indexPollMs = 5_000;
export const idleThreadPollMs = 5_000;
export const busyThreadPollMs = 1_000;

/**
 * How often the sidebar reads one machine's custom chats. Rooms need the quick poll: this list is
 * where their last message, order and running state come from, and serving it also makes the machine
 * store agent replies to rooms nobody has open. An empty list can only gain the first room someone
 * else creates, and `undefined` is a machine that has not answered, often because it is down.
 * Neither is worth that many mesh round trips.
 */
export function customChatsPollMs(rooms: readonly unknown[] | undefined): number {
  return rooms?.length ? 5_000 : 30_000;
}

export const indexPageSize = 100;
export const projectPageSize = 3;
export const agentPageSize = 3;
export const agentLoadMoreSize = 10;

const chatRoot = ["app-chat"] as const;
const threadKey = (ref: ConversationRef) =>
  [...chatRoot, "conversation", sourceKey(ref.source), ref.agent, ref.runId] as const;
/** One view of a machine's list, however far it is loaded. */
const indexViewKey = (
  source: string | undefined,
  filter: ChatFilter,
  starredOnly: boolean,
  includeHidden: boolean,
  group: ChatGroup,
) =>
  [
    ...chatRoot,
    "conversations",
    sourceKey(source),
    filter,
    starredOnly,
    includeHidden,
    group,
  ] as const;

export const chatQueryKeys = {
  all: chatRoot,
  fleet: [...chatRoot, "fleet"] as const,
  userConfig: [...chatRoot, "user-config"] as const,
  userProfile: (source?: string) => [...chatRoot, "user-profile", sourceKey(source)] as const,
  userProfiles: (source?: string) => [...chatRoot, "user-profiles", sourceKey(source)] as const,
  customChats: (source?: string) => [...chatRoot, "custom-chats", sourceKey(source)] as const,
  customChat: (id: string, source?: string) =>
    [...chatRoot, "custom-chat", sourceKey(source), id] as const,
  voice: [...chatRoot, "voice"] as const,
  agents: (source?: string) => [...chatRoot, "agents", sourceKey(source)] as const,
  allIndexes: [...chatRoot, "conversations"] as const,
  allActiveThreads: [...chatRoot, "active-threads"] as const,
  allAgentThreads: [...chatRoot, "agent-threads"] as const,
  agentThreads: (
    source: string | undefined,
    agent: string,
    filter: ChatFilter,
    includeHidden: boolean,
    limit: number,
    offset: number,
  ) =>
    [
      ...chatRoot,
      "agent-threads",
      sourceKey(source),
      agent,
      filter,
      includeHidden,
      limit,
      offset,
    ] as const,
  activeThreads: (source: string | undefined, filter: ChatFilter, includeHidden: boolean) =>
    [...chatRoot, "active-threads", sourceKey(source), filter, includeHidden] as const,
  indexView: indexViewKey,
  index: (
    source: string | undefined,
    filter: ChatFilter,
    starredOnly: boolean,
    includeHidden: boolean,
    group: ChatGroup,
    limit: number,
    projectMore: Record<string, number>,
  ) =>
    [
      ...indexViewKey(source, filter, starredOnly, includeHidden, group),
      limit,
      projectMore,
    ] as const,
  allThreads: [...chatRoot, "conversation"] as const,
  thread: threadKey,
  snapshot: (ref: ConversationRef, limit: number) => [...threadKey(ref), limit] as const,
};

/**
 * What to read again after a send, a stop, an answer or a cancelled wait: conversations, and the
 * lists that show them. All conversations, not just the open one, because a send may have started
 * one that the render it was made from does not know. The rest of the chat keeps its own schedule:
 * read here, it would give the reply three more requests per machine to compete with. That goes for
 * the agent catalog too: only the list by agent shows which agents are running, and brings it.
 *
 * No action changes the user config. It is here because it has no poll, and a folder edit or a
 * reorder is saved from this tab's copy: the older that copy, the more of what another tab has
 * saved gets dropped.
 */
const actionKeys = [
  chatQueryKeys.allThreads,
  chatQueryKeys.allIndexes,
  chatQueryKeys.allActiveThreads,
  chatQueryKeys.allAgentThreads,
  chatQueryKeys.userConfig,
];

export async function invalidateAfterAction(client: QueryClient): Promise<void> {
  await Promise.all(actionKeys.map((queryKey) => client.invalidateQueries({ queryKey })));
}

/**
 * Keeps only the fields the chat reads. The combined value is structurally shared,
 * so it stays referentially stable across background refetches that change nothing.
 *
 * `isFailing` is whether the last finished read failed. `error` cannot say that of a query that never
 * had an answer: React Query drops it, and the query is pending, each time it is read again.
 */
export function queryOutcomes<T>(results: UseQueryResult<T>[]) {
  return results.map(({ data, error, isPending, isFetched, isPlaceholderData }) => ({
    data,
    error,
    isPending,
    isFailing: error !== null || (isFetched && (isPending || isPlaceholderData)),
  }));
}

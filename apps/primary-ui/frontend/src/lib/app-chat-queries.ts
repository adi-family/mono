import type { UseQueryResult } from "@tanstack/react-query";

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

export const indexPageSize = 100;
export const projectPageSize = 3;
export const agentPageSize = 3;
export const agentLoadMoreSize = 10;

const chatRoot = ["app-chat"] as const;
const threadKey = (ref: ConversationRef) =>
  [...chatRoot, "conversation", sourceKey(ref.source), ref.agent, ref.runId] as const;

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
  index: (
    source: string | undefined,
    filter: ChatFilter,
    includeHidden: boolean,
    group: ChatGroup,
    limit: number,
    projectMore: Record<string, number>,
  ) =>
    [
      ...chatRoot,
      "conversations",
      sourceKey(source),
      filter,
      includeHidden,
      group,
      limit,
      projectMore,
    ] as const,
  thread: threadKey,
  snapshot: (ref: ConversationRef, limit: number) => [...threadKey(ref), limit] as const,
};

/**
 * Keeps only the fields the chat reads. The combined value is structurally shared,
 * so it stays referentially stable across background refetches that change nothing.
 */
export function queryOutcomes<T>(results: UseQueryResult<T>[]) {
  return results.map(({ data, error, isPending }) => ({ data, error, isPending }));
}

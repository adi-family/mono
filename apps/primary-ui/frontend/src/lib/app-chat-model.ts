import {
  notifyManager,
  replaceEqualDeep,
  type QueryClient,
  type QueryKey,
  type QueryState,
} from "@tanstack/react-query";

import type {
  Agent,
  AgentPeek,
  Conversation,
  ConversationIndex,
  ConversationRef,
} from "./app-chat";
import { AppChatError } from "./app-chat/types";
import { errorText } from "./app-chat-errors";
import { matchesConversationFilter } from "./app-chat-sidebar";
import {
  conversationKey,
  hasSource,
  sameConversation,
  selectedSources,
  type ChatFilter,
  type ChatGroup,
  type ChatSources,
  type LastLaunchedAgent,
} from "./app-chat-sources";
import { chatRoute } from "./app-chat-queries";

/** Local edits shown over the server's row until the write and the following read settle. */
export type ChatOverlay = { hidden?: boolean; title?: string; starred?: boolean };
export type ChatOverlays = Record<string, ChatOverlay>;

const fallbackAgentName = "adi-agent";
const previewLength = 120;
const rememberedRowLimit = 1000;

export const isLaunchable = (agent: Agent) =>
  agent.runnable !== false && agent.caps?.answerable !== false;

function byLaunchPreference(a: Agent, b: Agent) {
  return (
    Number(Boolean(b.starred)) - Number(Boolean(a.starred)) ||
    Number(b.name === fallbackAgentName) - Number(a.name === fallbackAgentName) ||
    a.name.localeCompare(b.name)
  );
}

export function preferredAgentName(agents: Agent[]): string | undefined {
  return agents.filter(isLaunchable).sort(byLaunchPreference)[0]?.name;
}

/** The desired agent when it can launch, otherwise the best one available. */
export function chooseAgentName(agents: Agent[], desired?: string): string {
  return (
    agents.find((agent) => agent.name === desired && isLaunchable(agent))?.name ??
    preferredAgentName(agents) ??
    ""
  );
}

/** An explicit route wins, then the last launch, then the first selected source. */
export function resolveActiveSource(
  params: URLSearchParams,
  sources: ChatSources,
  lastLaunched?: LastLaunchedAgent,
  hasRouteRun = false,
): string | undefined {
  if (params.has("node")) return params.get("node") || undefined;
  if (hasRouteRun || params.has("agent") || params.has("run")) return undefined;
  if (lastLaunched && hasSource(sources, lastLaunched.source)) return lastLaunched.source;
  return selectedSources(sources)[0];
}

export function newChatHref(agent: string, source?: string, draft?: string): string {
  return `${chatRoute}?${new URLSearchParams({
    agent,
    ...(source ? { node: source } : {}),
    ...(draft ? { draft } : {}),
  })}`;
}

/** One line of text, short enough to stand in for a chat title. */
export function previewText(text: string | undefined): string | undefined {
  return text?.trim().replace(/\s+/g, " ").slice(0, previewLength);
}

/** Identifies a conversation, or the new chat being composed for an agent on a machine. */
export function selectionKeyOf(
  active: ConversationRef | null,
  agent: string,
  source?: string,
): string {
  return conversationKey(active ?? { agent, source, runId: "new" });
}

export function latestTurnSeq(snapshot: AgentPeek | undefined): number | null {
  return snapshot ? Math.max(-1, ...snapshot.turns.map((turn) => turn.seq)) : null;
}

/** Whether a snapshot shows the reply as stored, after the send itself reported failure. */
export function confirmsReply(
  snapshot: AgentPeek,
  afterSeq: number,
  message: string,
  attachments: readonly string[],
): boolean {
  return snapshot.turns.some(
    (turn) =>
      turn.role === "user" &&
      turn.seq > afterSeq &&
      turn.text.trim() === message.trim() &&
      turn.images.length === attachments.length &&
      attachments.every((id) => turn.images.some((image) => image.id === id)),
  );
}

/** Adds rows that are new or changed, evicting the oldest. Returns `current` when nothing changed. */
export function rememberRows(
  current: ReadonlyMap<string, Conversation>,
  rows: readonly Conversation[],
  limit = rememberedRowLimit,
): ReadonlyMap<string, Conversation> {
  const changed = rows.filter((row) => current.get(conversationKey(row)) !== row);
  if (!changed.length) return current;
  const next = new Map(current);
  for (const row of changed) {
    const key = conversationKey(row);
    next.delete(key);
    next.set(key, row);
  }
  for (const key of next.keys()) {
    if (next.size <= limit) break;
    next.delete(key);
  }
  return next;
}

/** Every row an index carries, whether listed flat or inside a project group. */
export function indexRows(index: ConversationIndex | undefined): Conversation[] {
  return [
    ...(index?.conversations ?? []),
    ...(index?.groups ?? []).flatMap((group) => group.conversations),
  ];
}

/**
 * Merges the agents a conversations answer carries into the machine's cached catalog.
 *
 * `setQueryData` counts as a successful answer to the catalog's own query: it clears that query's
 * error and restarts its poll. So a merge that changes nothing writes nothing, and while the query
 * is failing the catalog stays as last read until the machine answers it. Only an empty catalog is
 * filled meanwhile, because the page has no other agents to show for the machine.
 */
export function mergeAgentsInfo(client: QueryClient, key: QueryKey, agentsInfo: Agent[]): void {
  const state = client.getQueryState<Agent[]>(key);
  const existing = state?.data ?? [];
  if (state?.status === "error") {
    // `setState` fills the data and leaves the error standing.
    if (existing.length === 0)
      client.getQueryCache().find({ queryKey: key })?.setState({ data: agentsInfo });
    return;
  }
  const incomingByName = new Map(agentsInfo.map((a) => [a.name, a]));
  const merged = existing.map((a) => incomingByName.get(a.name) ?? a);
  const existingNames = new Set(existing.map((a) => a.name));
  for (const a of agentsInfo) {
    if (!existingNames.has(a.name)) merged.push(a);
  }
  if (replaceEqualDeep(existing, merged) !== existing) client.setQueryData<Agent[]>(key, merged);
}

/**
 * Applies an edit that a machine accepted to the cached answers under `queryKey`.
 *
 * `setQueryData` counts as an answer from the machine: it clears the error of a query that is
 * failing. An edit says nothing about that, so everything but the data is put back. `setState` alone
 * is not enough, because a read that is cancelled later would put the old data back.
 */
export function patchAnswers<T>(
  client: QueryClient,
  queryKey: QueryKey,
  patch: (data: T) => T,
): void {
  notifyManager.batch(() => {
    for (const query of client.getQueryCache().findAll({ queryKey })) {
      const before = query.state;
      if (!before.data) continue;
      const data = client.setQueryData(query.queryKey, patch(before.data as T));
      query.setState({ ...before, data });
    }
  });
}

/** What the event log holds about one machine. */
export interface MachineReport {
  /** The error that stands there, `null` if the machine answers or nothing is known about it yet. */
  error: string | null;
  /**
   * How many failures of its agent catalog no longer count: those of reads that left before its list
   * last came back, and all of them while the list is failing.
   */
  oldAgentFailures: number;
}

/**
 * An error without the address that was asked. Some texts of `crates/adi-app/src/node.rs` name it,
 * and in one outage each read of a machine and each view of its list has its own.
 */
const reasonOf = (error: string) =>
  error
    .split(" ")
    .filter((word) => !word.includes("/api/"))
    .join(" ");

/**
 * What the event log should hold about a machine after its polls: `before`, unless they tell more.
 *
 * No error is not an answer yet. React Query drops the error of a query that never had data each
 * time it tries again, and a view that is opened again starts with the result it had before.
 *
 * The catalog of agents counts only while the list answers, and then only by reads that left after
 * the list came back. In an outage both reads fail, each in its own time and often with its own
 * text, and the list may be back first. What the catalog failed with before that, or fails with in a
 * read that was still out, is about an outage that is over.
 *
 * A new reason takes the place of an error that stands. A machine can refuse one of the two reads
 * for hours, and an outage in that time would not show otherwise.
 */
export function machineReport(
  index: { error: unknown; isPending: boolean; isFetchedAfterMount: boolean },
  agents: QueryState,
  before: MachineReport = { error: null, oldAgentFailures: agents.errorUpdateCount },
): MachineReport {
  if (index.isPending || !index.isFetchedAfterMount) return before;
  const failedWith = (cause: unknown) => {
    const error = errorText(cause);
    return before.error && reasonOf(before.error) === reasonOf(error) ? before.error : error;
  };
  if (index.error) return { error: failedWith(index.error), oldAgentFailures: Infinity };

  const { status, error, errorUpdateCount, fetchStatus } = agents;
  const oldAgentFailures = Math.min(
    before.oldAgentFailures,
    errorUpdateCount + (fetchStatus === "fetching" ? 1 : 0),
  );
  if (status === "success") return { error: null, oldAgentFailures };
  const failed = status === "error" && errorUpdateCount > oldAgentFailures;
  return { error: failed ? failedWith(error) : before.error, oldAgentFailures };
}

/**
 * What a failed read of a custom chat says about it: `gone` when the machine looked for the chat and
 * has none, `unsupported` when its ADI is too old to have custom chats, `null` when neither is known.
 *
 * Both are a 404, and so is the answer about a machine that is not paired, so only the words tell
 * them apart. The page deletes its saved copy of a chat that is `gone`, so nothing else may pass for
 * it. The words come from `custom_chats.rs` and `main.rs` in `crates/adi-app/src`, and from
 * `refusal` in `node.rs` there, which names the endpoint a paired machine lacks.
 */
export function customChatFailure(error: unknown): "gone" | "unsupported" | null {
  if (!(error instanceof AppChatError)) return null;
  if (/^no such API endpoint$| has no \/api\/\S+ endpoint/.test(error.message))
    return "unsupported";
  return error.status === 404 && /custom chat .+ not found$/.test(error.message) ? "gone" : null;
}

function activeRowFrom(
  active: ConversationRef,
  prior: Conversation | undefined,
  snapshot: AgentPeek | undefined,
  overlay: ChatOverlay | undefined,
): Conversation {
  return {
    ...prior,
    ...active,
    title:
      prior?.title ??
      previewText(snapshot?.turns.find((turn) => turn.role === "user")?.text) ??
      "Conversation",
    message: prior?.message ?? "",
    lastActivity: prior?.lastActivity ?? 0,
    running: snapshot?.running ?? prior?.running ?? false,
    answerable: snapshot?.answerable ?? prior?.answerable ?? false,
    interactive: snapshot?.interactive ?? prior?.interactive ?? false,
    pendingQuestion: snapshot ? Boolean(snapshot.pending_question) : prior?.pendingQuestion,
    awaiting: snapshot ? snapshot.awaits.length > 0 : prior?.awaiting,
    ...overlay,
  };
}

export interface SourceRowsInput {
  source?: string;
  index?: ConversationIndex;
  agents: Agent[];
  overlays: ChatOverlays;
  filter: ChatFilter;
  /** Hidden conversations are listed too, so one being hidden stays as a row marked hidden. */
  includeHidden?: boolean;
  group: ChatGroup;
  active: ConversationRef | null;
  snapshot?: AgentPeek;
  remembered: ReadonlyMap<string, Conversation>;
}

/** Turns one source's index into the rows the sidebar shows. */
export function buildSourceRows({
  source,
  index,
  agents,
  overlays,
  filter,
  includeHidden = false,
  group,
  active,
  snapshot,
  remembered,
}: SourceRowsInput) {
  const enrich = (row: Conversation): Conversation => {
    const owner = agents.find((agent) => agent.name === row.agent);
    return {
      ...row,
      ...overlays[conversationKey(row)],
      ...(owner
        ? {
            agentStarred: owner.starred,
            agentDisplayName: owner.displayName,
            project: row.project ?? owner.project,
          }
        : {}),
    };
  };
  const putAway = (ref: ConversationRef) =>
    !includeHidden && overlays[conversationKey(ref)]?.hidden === true;
  const isShown = (row: Conversation) =>
    !putAway(row) && matchesConversationFilter(row, filter, active);
  const visibleRows = (rows: Conversation[]) => rows.map(enrich).filter(isShown);

  const conversations = visibleRows(index?.conversations ?? []);
  // A narrowing never makes the conversation being read disappear from its own rail.
  if (
    active &&
    active.source === source &&
    !putAway(active) &&
    !conversations.some((row) => sameConversation(row, active))
  ) {
    const prior = remembered.get(conversationKey(active));
    if (prior || snapshot)
      conversations.push(activeRowFrom(active, prior, snapshot, overlays[conversationKey(active)]));
  }

  const groups =
    index?.groups?.map((section) => ({
      ...section,
      loaded: section.conversations.length,
      conversations: visibleRows(section.conversations),
    })) ?? [];
  const activeRow = active ? conversations.find((row) => sameConversation(row, active)) : undefined;
  if (
    group === "project" &&
    activeRow &&
    !groups.some((section) => section.conversations.some((row) => sameConversation(row, activeRow)))
  ) {
    const section = groups.find((candidate) => candidate.project === activeRow.project);
    if (section) section.conversations.push(activeRow);
    else
      groups.push({
        project: activeRow.project,
        label: activeRow.projectName || "No project",
        conversations: [activeRow],
        total: 0,
        loaded: 0,
      });
  }

  return {
    source,
    conversations,
    groups,
    total: index?.total ?? 0,
    loaded: index?.conversations.length ?? 0,
  };
}

/** Applies an accepted edit to a cached index, removing the row when the edit hides it from that list. */
export function patchIndex(
  index: ConversationIndex,
  key: string,
  overlay: ChatOverlay,
): ConversationIndex {
  const patched = (rows: Conversation[]) =>
    rows.flatMap((row) => {
      if (conversationKey(row) !== key) return [row];
      return overlay.hidden && !index.includesHidden ? [] : [{ ...row, ...overlay }];
    });
  return {
    ...index,
    conversations: patched(index.conversations),
    groups: index.groups?.map((section) => ({
      ...section,
      conversations: patched(section.conversations),
    })),
  };
}

/** Drops one field's overlay, leaving any other edit of that conversation in place. */
export function clearOverlayField(
  overlays: ChatOverlays,
  key: string,
  field: keyof ChatOverlay,
): ChatOverlays {
  const { [field]: _cleared, ...remaining } = overlays[key] ?? {};
  if (Object.keys(remaining).length) return { ...overlays, [key]: remaining };
  const { [key]: _emptied, ...others } = overlays;
  return others;
}

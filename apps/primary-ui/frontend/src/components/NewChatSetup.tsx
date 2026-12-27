import { useEffect, useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { useNavigate } from "react-router-dom";
import { ChevronLeft, ChevronRight, MessageSquare, Pin, Sparkles, Star } from "lucide-react";
import { Select, cn } from "@design-system/ui";
import { AgentAvatar } from "./AgentAvatar";
import { AgentContextMenu, type AgentContextTarget } from "./AgentContextMenu";
import { QuickActionsPanel } from "./QuickActionsPanel";
import { entityOverrideKey } from "../lib/personal-overrides";
import { getAgentConversationsPage, type Conversation } from "../lib/app-chat";
import { useChatComposer } from "../lib/app-chat-composer";
import { errorText } from "../lib/app-chat-errors";
import { useChatList } from "../lib/app-chat-list";
import { chatQueryKeys, indexPollMs } from "../lib/app-chat-queries";
import { useChatSelection } from "../lib/app-chat-selection";
import { cleanTitleText, isLaunchable, previewText } from "../lib/app-chat-model";
import { conversationAge, paginationTokens } from "../lib/app-chat-sidebar";
import { conversationKey, selectedSources, sourceKey, sourceName } from "../lib/app-chat-sources";
import { loadMeta, metaKey, readCachedMeta } from "../lib/onboarding";
import { focusChatComposerInput, PRIMARY_AGENT_NAME } from "../lib/quick-actions";

const AGENT_PREVIEW_THREADS = 5;
const AGENT_THREADS_PAGE_SIZE = 10;

export function NewChatSetup() {
  const {
    agents,
    newChatAgents,
    agent,
    activeSource,
    sources,
    filter,
    includeHidden,
    group,
    openConversation,
    newConversationOn,
    newConversation,
    agentsLoading,
    personalAgentOverrides,
  } = useChatSelection();
  const { conversations, activeThreads, sourceStates } = useChatList();
  const { setDraft } = useChatComposer();
  const navigate = useNavigate();
  const [contextTarget, setContextTarget] = useState<AgentContextTarget | null>(null);
  const [expanded, setExpanded] = useState(false);
  const [page, setPage] = useState(1);

  const selected = useMemo(() => agents.find((item) => item.name === agent), [agents, agent]);
  const targetAgent = selected?.name ?? agent;
  const targetSource = selected ? selected.source : activeSource;
  const targetSourceKey = sourceKey(targetSource);
  const isPrimaryAgent = targetAgent === PRIMARY_AGENT_NAME && !targetSource;

  const [cachedMeta] = useState(() => readCachedMeta());
  const metaQuery = useQuery({
    queryKey: metaKey(),
    queryFn: loadMeta(),
    enabled: group === "agent" && isPrimaryAgent,
    staleTime: 30_000,
    retry: false,
    initialData: cachedMeta?.data,
    initialDataUpdatedAt: cachedMeta?.savedAt,
  });

  useEffect(() => {
    setExpanded(false);
    setPage(1);
  }, [targetAgent, targetSourceKey]);

  useEffect(() => {
    setPage(1);
  }, [filter, includeHidden]);

  const queryOffset = expanded ? (page - 1) * AGENT_THREADS_PAGE_SIZE : 0;

  const agentPageQuery = useQuery({
    queryKey: chatQueryKeys.agentThreads(
      targetSource,
      targetAgent,
      filter,
      includeHidden,
      AGENT_THREADS_PAGE_SIZE,
      queryOffset,
    ),
    queryFn: ({ signal }) =>
      getAgentConversationsPage(
        targetAgent,
        targetSource,
        {
          filter,
          hidden: includeHidden ? "include" : false,
          limit: AGENT_THREADS_PAGE_SIZE,
          offset: queryOffset,
        },
        signal,
      ),
    enabled: group === "agent" && Boolean(selected),
    placeholderData: (previousData, previousQuery) => {
      const prevKey = previousQuery?.queryKey;
      if (
        Array.isArray(prevKey) &&
        prevKey[2] === targetSourceKey &&
        prevKey[3] === targetAgent &&
        prevKey[4] === filter &&
        prevKey[5] === includeHidden
      ) {
        return previousData;
      }
      return undefined;
    },
    refetchInterval: indexPollMs,
    retry: false,
  });

  const liveByKey = useMemo(() => {
    const map = new Map<string, Conversation>();
    for (const item of conversations) map.set(conversationKey(item), item);
    for (const item of activeThreads) map.set(conversationKey(item), item);
    return map;
  }, [conversations, activeThreads]);

  const fallbackThreads = useMemo(() => {
    if (group !== "agent" || !targetAgent) return [];
    return conversations
      .filter(
        (item) =>
          item.agent === targetAgent &&
          item.source === targetSource &&
          (includeHidden || !item.hidden || item.pendingQuestion),
      )
      .sort((a, b) => b.lastActivity - a.lastActivity);
  }, [group, targetAgent, targetSource, conversations, includeHidden]);

  const sourceGroupTotal = useMemo(
    () =>
      sourceStates
        .find((state) => state.source === targetSource)
        ?.groups?.find((entry) => entry.agent === targetAgent)?.total,
    [sourceStates, targetSource, targetAgent],
  );

  const pageThreads = useMemo(() => {
    const rows = agentPageQuery.data
      ? agentPageQuery.data.conversations.map((item) => {
          const live = liveByKey.get(conversationKey(item));
          return live
            ? {
                ...item,
                title: live.title,
                running: live.running,
                pendingQuestion: live.pendingQuestion,
                awaiting: live.awaiting,
                starred: live.starred,
                hidden: live.hidden,
              }
            : item;
        })
      : fallbackThreads.slice(queryOffset, queryOffset + AGENT_THREADS_PAGE_SIZE);
    return rows.filter((item) => includeHidden || !item.hidden || item.pendingQuestion);
  }, [agentPageQuery.data, liveByKey, fallbackThreads, queryOffset, includeHidden]);

  const totalThreads = agentPageQuery.data
    ? Math.max(agentPageQuery.data.total, pageThreads.length)
    : Math.max(sourceGroupTotal ?? 0, fallbackThreads.length);
  const totalPages = Math.max(1, Math.ceil(totalThreads / AGENT_THREADS_PAGE_SIZE));

  useEffect(() => {
    if (agentPageQuery.data && page > totalPages) {
      setPage(totalPages);
    }
  }, [agentPageQuery.data, page, totalPages]);

  if (group === "agent") {
    const selectedLabel = selected?.displayName ?? agent;
    const launchable = selected ? isLaunchable(selected) : false;
    const visibleThreads = expanded ? pageThreads : pageThreads.slice(0, AGENT_PREVIEW_THREADS);
    const remainingPreview = Math.max(0, totalThreads - visibleThreads.length);
    const showMoreButton = !expanded && remainingPreview > 0;
    const showPagination = expanded && totalPages > 1;
    const rangeStart = visibleThreads.length > 0 ? queryOffset + 1 : 0;
    const rangeEnd = queryOffset + visibleThreads.length;
    const pageTokens = showPagination ? paginationTokens(page, totalPages) : [];

    return (
      <section
        data-slot="app-chat-agent"
        aria-label="Start a thread"
        className="mx-auto my-auto flex w-full max-w-xl flex-col items-center space-y-5 text-center"
      >
        <div className="flex flex-col items-center space-y-2">
          {selected && <AgentAvatar avatar={selected.avatar} source={selected.source} size="xl" />}
          <div className="flex flex-wrap items-center justify-center gap-2">
            <h2 className="text-lg font-semibold">
              {selectedLabel ? selectedLabel : "Start a thread"}
            </h2>
            {isPrimaryAgent && (
              <span
                data-slot="primary-agent-badge"
                className="bg-primary/10 text-primary inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium"
              >
                <Sparkles aria-hidden="true" className="size-3" />
                Primary agent
              </span>
            )}
          </div>
          <p className="text-muted-foreground max-w-md text-sm leading-relaxed">
            {selectedLabel
              ? launchable
                ? isPrimaryAgent
                  ? totalThreads > 0
                    ? "Your primary ADI agent — write a message below to start a new thread, or continue a recent one."
                    : "Your primary ADI agent — ask it to import or create projects, build apps, set up specialized agents, or help with anything in your workspace."
                  : totalThreads > 0
                    ? "Write a message below to start a new thread, or continue a recent thread."
                    : `Write a message below to start a new thread with ${selectedLabel}.`
                : totalThreads > 0
                  ? "Select a thread below to view its history."
                  : `No threads yet for ${selectedLabel}.`
              : "Choose an agent from the sidebar, then write a message below to start a thread."}
          </p>
        </div>

        {isPrimaryAgent && launchable && totalThreads === 0 && (
          <QuickActionsPanel
            variant="chat"
            migrationSources={metaQuery.data?.detected_migration_sources}
            onSelectChatAction={(action) => {
              if (!action.prompt) return;
              setDraft(action.prompt);
              window.requestAnimationFrame(() => focusChatComposerInput());
            }}
            onNavigateRoute={(to) => navigate(to)}
          />
        )}

        {(visibleThreads.length > 0 || agentPageQuery.isError) && (
          <div data-slot="agent-recent-threads" className="w-full space-y-2 text-left">
            <div className="flex items-center justify-between gap-2 px-1">
              <h3 className="text-muted-foreground text-xs font-medium">
                {expanded ? "Threads" : "Recent threads"}
              </h3>
              <div className="flex items-center gap-2">
                {totalThreads > 0 && (
                  <span
                    data-slot="agent-threads-count"
                    className="text-muted-foreground text-[11px] tabular-nums"
                  >
                    {expanded && visibleThreads.length > 0
                      ? `${rangeStart}–${rangeEnd} of ${totalThreads}`
                      : `${totalThreads} ${totalThreads === 1 ? "thread" : "threads"}`}
                  </span>
                )}
                {expanded && (
                  <button
                    type="button"
                    data-slot="agent-threads-show-less"
                    className="text-muted-foreground hover:text-foreground focus-visible:ring-ring rounded px-1.5 py-0.5 text-[11px] font-medium transition-colors outline-none focus-visible:ring-2"
                    onClick={() => {
                      setExpanded(false);
                      setPage(1);
                    }}
                  >
                    Show less
                  </button>
                )}
              </div>
            </div>

            {agentPageQuery.isError && (
              <div
                role="alert"
                className="border-destructive/30 bg-destructive/8 text-destructive flex items-center justify-between gap-2 rounded-lg border px-3 py-2 text-xs"
              >
                <span className="min-w-0 flex-1">
                  Could not load threads: {errorText(agentPageQuery.error)}
                </span>
                <button
                  type="button"
                  className="shrink-0 font-medium underline underline-offset-2"
                  onClick={() => void agentPageQuery.refetch()}
                >
                  Retry
                </button>
              </div>
            )}

            {visibleThreads.length > 0 && (
              <ul
                aria-busy={agentPageQuery.isFetching && agentPageQuery.isPlaceholderData}
                className={cn(
                  "border-border/80 bg-card/40 divide-border/60 divide-y overflow-hidden rounded-xl border transition-opacity",
                  agentPageQuery.isFetching && agentPageQuery.isPlaceholderData && "opacity-60",
                )}
              >
                {visibleThreads.map((thread) => {
                  const age = conversationAge(thread.lastActivity);
                  const title = cleanTitleText(thread.title) || "Untitled thread";
                  const snippet = previewText(thread.message) ?? "";
                  const showSnippet = snippet.length > 0 && snippet !== title;
                  return (
                    <li key={conversationKey(thread)}>
                      <button
                        type="button"
                        data-slot="agent-recent-thread"
                        data-run-id={thread.runId}
                        className="hover:bg-accent/70 focus-visible:ring-ring flex w-full items-center gap-3 px-3.5 py-2.5 text-left transition-colors outline-none focus-visible:ring-2 focus-visible:ring-inset"
                        onClick={() => openConversation(thread)}
                      >
                        <span className="flex size-5 shrink-0 items-center justify-center">
                          {thread.pendingQuestion ? (
                            <span
                              className="size-2 rounded-full bg-orange-500"
                              title="Waiting for answer"
                              aria-label="Waiting for answer"
                            />
                          ) : thread.running ? (
                            <span
                              className="size-2 animate-pulse rounded-full bg-blue-500"
                              title="Active"
                              aria-label="Active"
                            />
                          ) : thread.awaiting ? (
                            <span
                              className="size-2 rounded-full bg-muted-foreground"
                              title="Waiting"
                              aria-label="Waiting"
                            />
                          ) : (
                            <MessageSquare
                              aria-hidden="true"
                              className="text-muted-foreground size-3.5"
                            />
                          )}
                        </span>
                        <span className="min-w-0 flex-1">
                          <span className="flex items-center gap-1.5">
                            <span className="text-foreground min-w-0 flex-1 truncate text-sm font-medium">
                              {title}
                            </span>
                            {thread.pendingQuestion ? (
                              <span className="shrink-0 rounded-full bg-orange-500/15 px-1.5 py-0.5 text-[10px] font-medium text-orange-600 dark:text-orange-400">
                                Waiting for answer
                              </span>
                            ) : thread.running ? (
                              <span className="shrink-0 rounded-full bg-blue-500/15 px-1.5 py-0.5 text-[10px] font-medium text-blue-600 dark:text-blue-400">
                                Active
                              </span>
                            ) : thread.awaiting ? (
                              <span className="shrink-0 rounded-full bg-muted px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground">
                                Waiting
                              </span>
                            ) : null}
                            {thread.starred && (
                              <Pin
                                aria-label="Pinned thread"
                                className="text-muted-foreground/75 size-3 shrink-0 rotate-45 fill-current"
                              />
                            )}
                          </span>
                          {showSnippet && (
                            <span className="text-muted-foreground mt-0.5 block truncate text-xs">
                              {snippet}
                            </span>
                          )}
                        </span>
                        {age && (
                          <time
                            className="text-muted-foreground shrink-0 text-[11px]"
                            dateTime={new Date(thread.lastActivity).toISOString()}
                            title={new Date(thread.lastActivity).toLocaleString()}
                          >
                            {age}
                          </time>
                        )}
                        <ChevronRight
                          aria-hidden="true"
                          className="text-muted-foreground/70 size-3.5 shrink-0"
                        />
                      </button>
                    </li>
                  );
                })}
              </ul>
            )}

            {showMoreButton && (
              <button
                type="button"
                data-slot="agent-threads-show-more"
                className="border-border/80 bg-card/40 text-muted-foreground hover:bg-accent/70 hover:text-foreground focus-visible:ring-ring flex w-full items-center justify-center gap-1.5 rounded-xl border px-3.5 py-2 text-xs font-medium transition-colors outline-none focus-visible:ring-2"
                onClick={() => {
                  setExpanded(true);
                  setPage(1);
                }}
              >
                Show more ({remainingPreview} more)
              </button>
            )}

            {showPagination && (
              <nav
                aria-label="Threads pagination"
                data-slot="agent-threads-pagination"
                className="flex flex-wrap items-center justify-between gap-2 pt-1"
              >
                <button
                  type="button"
                  data-slot="agent-threads-prev"
                  aria-label="Previous page"
                  disabled={page <= 1}
                  className="border-border/80 bg-card/40 text-muted-foreground hover:bg-accent/70 hover:text-foreground focus-visible:ring-ring inline-flex items-center gap-1 rounded-lg border px-2.5 py-1.5 text-xs font-medium transition-colors outline-none focus-visible:ring-2 disabled:pointer-events-none disabled:opacity-40"
                  onClick={() => setPage((current) => Math.max(1, current - 1))}
                >
                  <ChevronLeft aria-hidden="true" className="size-3.5" />
                  <span>Previous</span>
                </button>

                <div className="flex items-center gap-1">
                  {pageTokens.map((token) =>
                    typeof token === "number" ? (
                      <button
                        key={token}
                        type="button"
                        data-slot="agent-threads-page"
                        data-page={token}
                        aria-label={`Page ${token}`}
                        aria-current={token === page ? "page" : undefined}
                        className={cn(
                          "focus-visible:ring-ring flex h-7 min-w-7 items-center justify-center rounded-lg px-2 text-xs font-medium tabular-nums transition-colors outline-none focus-visible:ring-2",
                          token === page
                            ? "bg-foreground text-background"
                            : "text-muted-foreground hover:bg-accent/70 hover:text-foreground",
                        )}
                        onClick={() => setPage(token)}
                      >
                        {token}
                      </button>
                    ) : (
                      <span
                        key={token}
                        aria-hidden="true"
                        className="text-muted-foreground flex h-7 min-w-5 items-center justify-center text-xs select-none"
                      >
                        …
                      </span>
                    ),
                  )}
                </div>

                <button
                  type="button"
                  data-slot="agent-threads-next"
                  aria-label="Next page"
                  disabled={page >= totalPages}
                  className="border-border/80 bg-card/40 text-muted-foreground hover:bg-accent/70 hover:text-foreground focus-visible:ring-ring inline-flex items-center gap-1 rounded-lg border px-2.5 py-1.5 text-xs font-medium transition-colors outline-none focus-visible:ring-2 disabled:pointer-events-none disabled:opacity-40"
                  onClick={() => setPage((current) => Math.min(totalPages, current + 1))}
                >
                  <span>Next</span>
                  <ChevronRight aria-hidden="true" className="size-3.5" />
                </button>
              </nav>
            )}
          </div>
        )}
      </section>
    );
  }
  const personalUnstarred = newChatAgents.filter(
    (item) =>
      personalAgentOverrides[entityOverrideKey("agent", item.name, item.source)]?.starred === false,
  );
  const options = [...agents].sort(
    (a, b) =>
      Number(Boolean(b.starred)) - Number(Boolean(a.starred)) || a.name.localeCompare(b.name),
  );
  return (
    <section
      data-slot="app-chat-agent"
      aria-label="Start a chat"
      className="mx-auto my-auto w-full max-w-xl space-y-5 text-left"
    >
      <div>
        <h2 className="text-lg font-semibold">Start a chat</h2>
        <p className="text-muted-foreground mt-1 text-sm">
          Choose an agent, then write your first message below.
        </p>
      </div>
      <div className="flex flex-col gap-3 sm:flex-row">
        {selectedSources(sources).length > 1 && (
          <label className="flex-1 space-y-1.5 text-xs font-medium">
            Machine
            <Select
              aria-label="New conversation source"
              data-slot="app-chat-new-source"
              value={activeSource ?? ""}
              onValueChange={(value) => newConversationOn(value || undefined)}
              options={selectedSources(sources).map((source) => ({
                value: source ?? "",
                label: sourceName(source),
              }))}
            />
          </label>
        )}
        <label className="flex-1 space-y-1.5 text-xs font-medium">
          Agent
          <Select
            data-app-chat-agent=""
            aria-label="Agent"
            value={agent}
            onValueChange={newConversation}
            placeholder="Choose an agent"
            disabled={!options.length}
            options={options.map((item) => ({
              value: item.name,
              label: `${item.starred ? "★ " : ""}${item.displayName ?? item.name}${item.caps?.answerable === false ? " (read only)" : ""}`,
              disabled: !isLaunchable(item),
            }))}
          />
        </label>
      </div>
      <div className="space-y-2">
        <p className="text-muted-foreground text-xs font-medium">Starred agents</p>
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
          {newChatAgents
            .filter((item) => item.starred)
            .map((item) => (
              <button
                key={JSON.stringify([item.source, item.name])}
                type="button"
                data-slot="new-chat-starred-agent"
                data-agent={item.displayName ?? item.name}
                data-source={item.source ?? ""}
                aria-pressed={agent === item.name && activeSource === item.source}
                aria-disabled={item.runnable === false || item.caps?.answerable === false}
                className={cn(
                  "hover:bg-accent focus-visible:ring-ring flex min-w-0 items-start gap-2 rounded-lg border p-3 text-left outline-none focus-visible:ring-2 aria-disabled:cursor-not-allowed aria-disabled:opacity-50",
                  agent === item.name && activeSource === item.source && "border-ring bg-accent",
                )}
                onContextMenu={(event) => {
                  event.preventDefault();
                  setContextTarget({
                    agent: item,
                    x: event.clientX,
                    y: event.clientY,
                    trigger: event.currentTarget,
                  });
                }}
                onKeyDown={(event) => {
                  if (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")) {
                    event.preventDefault();
                    const rect = event.currentTarget.getBoundingClientRect();
                    setContextTarget({
                      agent: item,
                      x: rect.left,
                      y: rect.bottom,
                      trigger: event.currentTarget,
                    });
                  }
                }}
                onClick={() => {
                  if (isLaunchable(item)) newConversationOn(item.source, item.name);
                }}
              >
                <AgentAvatar
                  avatar={item.avatar}
                  source={item.source}
                  size="md"
                  className="mt-0.5"
                />
                <span className="min-w-0 flex-1">
                  <span className="flex items-center gap-1.5 text-sm font-medium">
                    <span className="min-w-0 wrap-break-word">{item.displayName ?? item.name}</span>
                    <Star
                      aria-hidden="true"
                      className="text-muted-foreground size-3 shrink-0 fill-current"
                    />
                  </span>
                  <span className="text-muted-foreground block text-xs">
                    {sourceName(item.source)}
                    {item.caps?.answerable === false
                      ? " · Read only"
                      : item.runnable === false
                        ? " · Unavailable"
                        : item.running
                          ? " · Running"
                          : ""}
                  </span>
                </span>
              </button>
            ))}
        </div>
        {agentsLoading && (
          <p role="status" className="text-muted-foreground text-xs">
            Loading agents…
          </p>
        )}
        {!agentsLoading && !newChatAgents.some((item) => item.starred) && (
          <p className="text-muted-foreground text-sm">
            No starred agents in the selected sources. Choose an agent above to start a chat.
          </p>
        )}
        {personalUnstarred.length > 0 && (
          <details className="text-muted-foreground text-xs">
            <summary className="cursor-pointer">
              Unstarred for me ({personalUnstarred.length})
            </summary>
            <div className="mt-2 space-y-1">
              {personalUnstarred.map((item) => (
                <div
                  key={entityOverrideKey("agent", item.name, item.source)}
                  className="flex items-center justify-between gap-2"
                >
                  <span>
                    {item.displayName ?? item.name} · {sourceName(item.source)}
                  </span>
                  <button
                    type="button"
                    className="hover:text-foreground rounded px-2 py-1 underline"
                    onClick={(event) => {
                      const rect = event.currentTarget.getBoundingClientRect();
                      setContextTarget({
                        agent: item,
                        x: rect.left,
                        y: rect.bottom,
                        trigger: event.currentTarget,
                      });
                    }}
                  >
                    Personal preferences
                  </button>
                </div>
              ))}
            </div>
          </details>
        )}
      </div>
      {contextTarget && (
        <AgentContextMenu target={contextTarget} onClose={() => setContextTarget(null)} />
      )}
    </section>
  );
}

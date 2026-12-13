import { useState } from "react";
import { ChevronRight, MessageSquare, Star } from "lucide-react";
import { Select, cn } from "@design-system/ui";
import { AgentAvatar } from "./AgentAvatar";
import { AgentContextMenu, type AgentContextTarget } from "./AgentContextMenu";
import { entityOverrideKey } from "../lib/personal-overrides";
import { useChatList } from "../lib/app-chat-list";
import { useChatSelection } from "../lib/app-chat-selection";
import { isLaunchable } from "../lib/app-chat-model";
import { conversationAge } from "../lib/app-chat-sidebar";
import { conversationKey, selectedSources, sourceName } from "../lib/app-chat-sources";

export function NewChatSetup() {
  const {
    agents,
    newChatAgents,
    agent,
    activeSource,
    sources,
    group,
    openConversation,
    newConversationOn,
    newConversation,
    agentsLoading,
    personalAgentOverrides,
  } = useChatSelection();
  const { conversations } = useChatList();
  const [contextTarget, setContextTarget] = useState<AgentContextTarget | null>(null);
  if (group === "agent") {
    const selected = agents.find((item) => item.name === agent);
    const selectedLabel = selected?.displayName ?? agent;
    const agentThreads = selected
      ? conversations.filter(
          (item) => item.agent === selected.name && item.source === selected.source && !item.hidden,
        )
      : [];
    const priorityOf = (item: (typeof agentThreads)[number]) =>
      item.pendingQuestion ? 0 : item.running ? 1 : item.awaiting ? 2 : 3;
    const recentThreads = [...agentThreads]
      .sort((a, b) => priorityOf(a) - priorityOf(b) || b.lastActivity - a.lastActivity)
      .filter((item, index) => index < 5 || priorityOf(item) < 3);
    return (
      <section
        data-slot="app-chat-agent"
        aria-label="Start a thread"
        className="mx-auto flex w-full max-w-xl flex-col items-center space-y-5 text-center"
      >
        <div className="flex flex-col items-center space-y-2">
          {selected && <AgentAvatar avatar={selected.avatar} source={selected.source} size="xl" />}
          <h2 className="text-lg font-semibold">
            {selectedLabel ? selectedLabel : "Start a thread"}
          </h2>
          <p className="text-muted-foreground text-sm">
            {selectedLabel
              ? recentThreads.length > 0
                ? "Write a message below to start a new thread, or continue a recent thread."
                : `Write a message below to start a new thread with ${selectedLabel}.`
              : "Choose an agent from the sidebar, then write a message below to start a thread."}
          </p>
        </div>

        {recentThreads.length > 0 && (
          <div data-slot="agent-recent-threads" className="w-full space-y-2 text-left">
            <div className="flex items-center justify-between px-1">
              <h3 className="text-muted-foreground text-xs font-medium">Recent threads</h3>
              <span className="text-muted-foreground text-[11px]">
                {recentThreads.length} {recentThreads.length === 1 ? "thread" : "threads"}
              </span>
            </div>
            <ul className="border-border/80 bg-card/40 divide-border/60 divide-y overflow-hidden rounded-xl border">
              {recentThreads.map((thread) => {
                const age = conversationAge(thread.lastActivity);
                const title = thread.title.trim() || "Untitled thread";
                const snippet = thread.message.trim();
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
                            className="size-2 rounded-full bg-amber-500"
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
                            <span className="shrink-0 rounded-full bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-medium text-amber-600 dark:text-amber-400">
                              Waiting
                            </span>
                          ) : null}
                          {thread.starred && (
                            <Star
                              aria-label="Starred thread"
                              className="size-3 shrink-0 fill-amber-400 text-amber-500"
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
      className="mx-auto w-full max-w-xl space-y-5 text-left"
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

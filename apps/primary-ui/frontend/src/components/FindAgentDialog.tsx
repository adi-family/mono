import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { createPortal } from "react-dom";
import { Search, Star, X } from "lucide-react";

import { Button, cn } from "@design-system/ui";

import { AgentAvatar } from "./AgentAvatar";
import type { Agent } from "../lib/app-chat";
import { isLaunchable } from "../lib/app-chat-model";
import { useChatSelection } from "../lib/app-chat-selection";
import { sourceName } from "../lib/app-chat-sources";

function agentSubtitle(agent: Agent, multipleSources: boolean): string {
  const parts: string[] = [];
  if (agent.displayName && agent.displayName !== agent.name) parts.push(agent.name);
  if (multipleSources) parts.push(sourceName(agent.source));
  if (agent.caps?.answerable === false) parts.push("Read only");
  else if (agent.runnable === false) parts.push("Unavailable");
  else if (agent.running) parts.push("Running");
  else parts.push("Idle");
  return parts.join(" · ");
}

export function FindAgentDialog({
  anchor,
  onClose,
}: {
  anchor: RefObject<HTMLButtonElement | null>;
  onClose: () => void;
}) {
  const { newChatAgents, sources, agentsLoading, newConversationOn, toggleFeaturedAgent } =
    useChatSelection();
  const [query, setQuery] = useState("");
  const inputRef = useRef<HTMLInputElement>(null);
  const multipleSources = Number(sources.local) + sources.nodes.length > 1;

  function close(restoreFocus = true) {
    onClose();
    if (restoreFocus) anchor.current?.focus();
  }

  useLayoutEffect(() => {
    inputRef.current?.focus();
  }, []);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        close();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  });

  const search = query.trim().toLocaleLowerCase();
  const matches = [...newChatAgents]
    .filter((agent) => {
      if (!search) return true;
      return [agent.displayName ?? "", agent.name, agent.project ?? "", sourceName(agent.source)]
        .join(" ")
        .toLocaleLowerCase()
        .includes(search);
    })
    .sort((left, right) => {
      const starredDiff = Number(Boolean(right.starred)) - Number(Boolean(left.starred));
      if (starredDiff !== 0) return starredDiff;
      const launchableDiff = Number(isLaunchable(right)) - Number(isLaunchable(left));
      if (launchableDiff !== 0) return launchableDiff;
      return (left.displayName ?? left.name).localeCompare(right.displayName ?? right.name);
    });

  return createPortal(
    <div
      className="bg-background/60 fixed inset-0 z-50 flex items-start justify-center p-4 pt-[12vh] backdrop-blur-[1px]"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) close();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Find agent"
        data-slot="find-agent-dialog"
        className="bg-popover text-popover-foreground border-border flex max-h-[70vh] w-full max-w-md flex-col overflow-hidden rounded-xl border shadow-lg"
      >
        <div className="border-border flex items-center gap-2 border-b px-3 py-2.5">
          <Search aria-hidden="true" className="text-muted-foreground size-4 shrink-0" />
          <input
            ref={inputRef}
            type="search"
            aria-label="Search agents"
            placeholder="Find agent…"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            className="placeholder:text-muted-foreground min-w-0 flex-1 bg-transparent text-sm outline-none"
          />
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className="text-muted-foreground size-7 shrink-0 hover:text-foreground"
            aria-label="Close"
            onClick={() => close()}
          >
            <X aria-hidden="true" className="size-4" />
          </Button>
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto p-1.5">
          {matches.length > 0 ? (
            <ul className="space-y-0.5">
              {matches.map((item) => {
                const launchable = isLaunchable(item);
                const label = item.displayName ?? item.name;
                const subtitle = agentSubtitle(item, multipleSources);
                return (
                  <li
                    key={JSON.stringify([item.source ?? "", item.name])}
                    className="flex items-center gap-1"
                  >
                    <button
                      type="button"
                      data-slot="find-agent-item"
                      data-agent={item.name}
                      data-source={item.source ?? ""}
                      disabled={!launchable}
                      className="hover:bg-accent focus-visible:ring-ring flex min-w-0 flex-1 items-center gap-2.5 rounded-lg px-2 py-2 text-left outline-none transition-colors focus-visible:ring-2 focus-visible:ring-inset disabled:cursor-not-allowed disabled:opacity-50"
                      onClick={() => {
                        newConversationOn(item.source, item.name);
                        close(false);
                      }}
                    >
                      <AgentAvatar avatar={item.avatar} source={item.source} size="md" />
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-xs font-semibold leading-5">
                          {label}
                        </span>
                        {subtitle && (
                          <span className="text-muted-foreground block truncate text-[11px] leading-4">
                            {subtitle}
                          </span>
                        )}
                      </span>
                    </button>
                    <button
                      type="button"
                      data-slot="find-agent-star"
                      aria-pressed={Boolean(item.starred)}
                      aria-label={item.starred ? `Unstar ${label}` : `Star ${label}`}
                      title={item.starred ? "Remove from starred" : "Add to starred"}
                      className={cn(
                        "hover:bg-accent focus-visible:ring-ring flex size-8 shrink-0 items-center justify-center rounded-lg outline-none transition-colors focus-visible:ring-2",
                        item.starred
                          ? "text-amber-500"
                          : "text-muted-foreground hover:text-foreground",
                      )}
                      onClick={() => {
                        toggleFeaturedAgent(item);
                      }}
                    >
                      <Star
                        aria-hidden="true"
                        className={cn("size-3.5", item.starred && "fill-current")}
                      />
                    </button>
                  </li>
                );
              })}
            </ul>
          ) : (
            <p className="text-muted-foreground px-3 py-6 text-center text-xs">
              {agentsLoading
                ? "Loading agents…"
                : search
                  ? "No agents match your search."
                  : "No agents available."}
            </p>
          )}
        </div>
        <p className="border-border text-muted-foreground flex items-center gap-1.5 border-t px-3 py-2 text-[11px]">
          <Star aria-hidden="true" className="size-3 shrink-0" />
          <span>Star agents to show them in the sidebar.</span>
        </p>
      </div>
    </div>,
    document.body,
  );
}

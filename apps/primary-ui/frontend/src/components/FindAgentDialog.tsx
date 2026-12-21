import { useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";
import { createPortal } from "react-dom";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "react-router-dom";
import { Bot, Check, MessageSquarePlus, Search, Star, User, Users, X } from "lucide-react";

import { Button, cn } from "@design-system/ui";

import { AgentAvatar } from "./AgentAvatar";
import { UserAvatar } from "./UserAvatar";
import { userFeatureId, type Agent } from "../lib/app-chat";
import { errorText } from "../lib/app-chat-errors";
import { isLaunchable } from "../lib/app-chat-model";
import { chatQueryKeys } from "../lib/app-chat-queries";
import { useChatSelection } from "../lib/app-chat-selection";
import { sourceName } from "../lib/app-chat-sources";
import {
  createCustomChat,
  customChatHref,
  findDirectUserRoom,
  listCustomChats,
  participantKey,
  savedCustomChats,
  updateCustomChat,
  type CustomChatParticipant,
} from "../lib/custom-chats";
import {
  indexUserProfiles,
  listUserProfiles,
  resolveUserDisplay,
  savedUserProfiles,
} from "../lib/user-profiles";
import { loadUsers, normalizeRole, usersKey, type FleetNode } from "../lib/users";

type FilterTab = "all" | "agents" | "users";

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

function userDisplayLabel(node: FleetNode): string {
  const nick = node.nickname.trim();
  return nick || node.petname;
}

function userSubtitle(node: FleetNode, username?: string): string {
  const parts: string[] = [];
  const handle = username || node.petname;
  const nick = node.nickname.trim();
  if (username || (nick && nick !== node.petname)) parts.push(`@${handle}`);
  parts.push(normalizeRole(node.role) === "admin" ? "Admin" : "Member");
  if (node.active) parts.push("Online");
  return parts.join(" · ");
}

export function FindAgentDialog({
  anchor,
  onClose,
  initialMode = "browse",
  initialSelected,
}: {
  anchor: RefObject<HTMLButtonElement | null>;
  onClose: () => void;
  initialMode?: "browse" | "custom";
  initialSelected?: CustomChatParticipant[];
}) {
  const {
    newChatAgents,
    sources,
    agentsLoading,
    featuredUserSet,
    newConversationOn,
    toggleFeaturedAgent,
    toggleFeaturedUser,
  } = useChatSelection();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [query, setQuery] = useState("");
  const [tab, setTab] = useState<FilterTab>("all");
  const [customMode, setCustomMode] = useState(initialMode === "custom");
  const [roomTitle, setRoomTitle] = useState("");
  const [selected, setSelected] = useState<CustomChatParticipant[]>(() => initialSelected ?? []);
  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const multipleSources = Number(sources.local) + sources.nodes.length > 1;

  // Custom chats and paired fleet users are always hosted on this machine (the multimachine hub),
  // even when the user is currently viewing a thread on a remote node.
  const usersQuery = useQuery({
    queryKey: usersKey(undefined),
    queryFn: loadUsers(undefined),
    retry: false,
    staleTime: 15_000,
  });
  const userProfilesQuery = useQuery({
    queryKey: chatQueryKeys.userProfiles(undefined),
    queryFn: ({ signal }) => listUserProfiles(signal, undefined),
    retry: false,
    staleTime: 30_000,
    initialData: () => savedUserProfiles(undefined)?.data,
    initialDataUpdatedAt: () => savedUserProfiles(undefined)?.savedAt,
  });
  const profilesById = useMemo(
    () => indexUserProfiles(userProfilesQuery.data),
    [userProfilesQuery.data],
  );
  const roomsQuery = useQuery({
    queryKey: chatQueryKeys.customChats(undefined),
    queryFn: ({ signal }) => listCustomChats(signal),
    retry: false,
    staleTime: 30_000,
    refetchOnMount: false,
    initialData: () => savedCustomChats()?.data,
    initialDataUpdatedAt: () => savedCustomChats()?.savedAt,
  });

  const fleetUsers = usersQuery.data?.nodes ?? [];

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

  const matchingAgents = useMemo(
    () =>
      [...newChatAgents]
        .filter((agent) => {
          if (!search) return true;
          return [
            agent.displayName ?? "",
            agent.name,
            agent.project ?? "",
            sourceName(agent.source),
          ]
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
        }),
    [newChatAgents, search],
  );

  const matchingUsers = useMemo(
    () =>
      [...fleetUsers]
        .filter((node) => {
          if (!search) return true;
          return [node.nickname, node.petname, node.role, node.key]
            .join(" ")
            .toLocaleLowerCase()
            .includes(search);
        })
        .sort((left, right) => {
          const leftStarred = featuredUserSet.has(userFeatureId(left.petname));
          const rightStarred = featuredUserSet.has(userFeatureId(right.petname));
          const starredDiff = Number(rightStarred) - Number(leftStarred);
          if (starredDiff !== 0) return starredDiff;
          const activeDiff = Number(Boolean(right.active)) - Number(Boolean(left.active));
          if (activeDiff !== 0) return activeDiff;
          return userDisplayLabel(left).localeCompare(userDisplayLabel(right));
        }),
    [fleetUsers, search, featuredUserSet],
  );

  const selectedKeys = useMemo(() => new Set(selected.map((p) => participantKey(p))), [selected]);

  function toggleParticipant(participant: CustomChatParticipant) {
    const key = participantKey(participant);
    setCreateError(null);
    setSelected((current) =>
      current.some((item) => participantKey(item) === key)
        ? current.filter((item) => participantKey(item) !== key)
        : [...current, participant],
    );
  }

  async function openDirectUserChat(node: FleetNode) {
    if (creating) return;
    const label = userDisplayLabel(node);
    const existing = findDirectUserRoom(roomsQuery.data ?? [], node.petname);
    if (existing) {
      if (existing.hidden) {
        setCreating(true);
        setCreateError(null);
        try {
          await updateCustomChat({ id: existing.id, hidden: false });
          await queryClient.invalidateQueries({ queryKey: chatQueryKeys.customChats(undefined) });
        } catch (error) {
          setCreateError(errorText(error));
          setCreating(false);
          return;
        } finally {
          setCreating(false);
        }
      }
      navigate(customChatHref(existing.id));
      close(false);
      return;
    }
    setCreating(true);
    setCreateError(null);
    try {
      const view = await createCustomChat({
        title: label,
        participants: [{ kind: "user", id: node.petname, label }],
      });
      await queryClient.invalidateQueries({ queryKey: chatQueryKeys.customChats(undefined) });
      navigate(customChatHref(view.room.id));
      close(false);
    } catch (error) {
      setCreateError(errorText(error));
    } finally {
      setCreating(false);
    }
  }

  async function handleCreateCustomChat() {
    if (selected.length === 0 || creating) return;
    setCreating(true);
    setCreateError(null);
    try {
      const view = await createCustomChat({
        title: roomTitle.trim(),
        participants: selected,
      });
      await queryClient.invalidateQueries({ queryKey: chatQueryKeys.customChats(undefined) });
      navigate(customChatHref(view.room.id));
      close(false);
    } catch (error) {
      setCreateError(errorText(error));
    } finally {
      setCreating(false);
    }
  }

  const showAgents = tab === "all" || tab === "agents";
  const showUsers = tab === "all" || tab === "users";
  const visibleAgents = showAgents ? matchingAgents : [];
  const visibleUsers = showUsers ? matchingUsers : [];
  const hasAnyMatches = visibleAgents.length > 0 || visibleUsers.length > 0;

  return createPortal(
    <div
      className="bg-background/60 fixed inset-0 z-50 flex items-start justify-center p-4 pt-[10vh] backdrop-blur-[1px]"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) close();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={customMode ? "Create custom chat" : "Find agent or user"}
        data-slot="find-agent-dialog"
        className="bg-popover text-popover-foreground border-border flex max-h-[76vh] w-full max-w-md flex-col overflow-hidden rounded-xl border shadow-lg"
      >
        <div className="border-border flex items-center gap-2 border-b px-3 py-2.5">
          <Search aria-hidden="true" className="text-muted-foreground size-4 shrink-0" />
          <input
            ref={inputRef}
            type="search"
            aria-label="Search agents and users"
            placeholder={customMode ? "Search agents and users to add…" : "Find agent or user…"}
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

        {/* Filter tabs + Custom Chat mode toggle */}
        <div className="border-border/70 flex items-center justify-between gap-2 border-b px-3 py-1.5">
          <div className="flex items-center gap-1" role="tablist" aria-label="Filter people">
            {(
              [
                ["all", "All", matchingAgents.length + matchingUsers.length],
                ["agents", "Agents", matchingAgents.length],
                ["users", "Users", matchingUsers.length],
              ] as const
            ).map(([value, label, count]) => (
              <button
                key={value}
                type="button"
                role="tab"
                aria-selected={tab === value}
                className={cn(
                  "rounded-md px-2 py-1 text-[11px] font-medium transition-colors",
                  tab === value
                    ? "bg-foreground/10 text-foreground"
                    : "text-muted-foreground hover:bg-foreground/5 hover:text-foreground",
                )}
                onClick={() => setTab(value)}
              >
                {label}
                <span className="text-muted-foreground ml-1 tabular-nums">{count}</span>
              </button>
            ))}
          </div>

          <button
            type="button"
            data-slot="toggle-custom-chat-mode"
            className={cn(
              "inline-flex items-center gap-1.5 rounded-md px-2 py-1 text-[11px] font-medium transition-colors",
              customMode
                ? "bg-primary text-primary-foreground"
                : "bg-foreground/8 text-foreground hover:bg-foreground/14",
            )}
            onClick={() => {
              setCustomMode((current) => !current);
              setCreateError(null);
            }}
          >
            <MessageSquarePlus aria-hidden="true" className="size-3.5" />
            <span>{customMode ? "Custom chat" : "New custom chat"}</span>
          </button>
        </div>

        {/* Custom chat builder header: title + selected participant pills */}
        {customMode && (
          <div className="border-border/70 bg-muted/30 space-y-2 border-b px-3 py-2.5">
            <input
              type="text"
              aria-label="Custom chat name"
              placeholder="Chat name (optional)"
              value={roomTitle}
              onChange={(event) => setRoomTitle(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter" && !event.shiftKey) {
                  event.preventDefault();
                  void handleCreateCustomChat();
                }
              }}
              className="border-input bg-background/80 placeholder:text-muted-foreground focus-visible:ring-ring h-8 w-full rounded-md border px-2.5 text-xs outline-none focus-visible:ring-2"
            />
            {selected.length > 0 ? (
              <div className="flex flex-wrap gap-1">
                {selected.map((p) => (
                  <span
                    key={participantKey(p)}
                    className={cn(
                      "inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-medium",
                      p.kind === "agent"
                        ? "border-primary/30 bg-primary/10 text-foreground"
                        : "border-emerald-500/30 bg-emerald-500/10 text-foreground",
                    )}
                  >
                    {p.kind === "agent" ? (
                      <Bot aria-hidden="true" className="size-3 shrink-0 opacity-75" />
                    ) : (
                      <User aria-hidden="true" className="size-3 shrink-0 opacity-75" />
                    )}
                    <span className="max-w-36 truncate">
                      {p.label}
                      {p.source ? ` · ${p.source}` : ""}
                    </span>
                    <button
                      type="button"
                      aria-label={`Remove ${p.label}`}
                      className="text-muted-foreground hover:text-foreground ml-0.5"
                      onClick={() => toggleParticipant(p)}
                    >
                      <X aria-hidden="true" className="size-3" />
                    </button>
                  </span>
                ))}
              </div>
            ) : (
              <p className="text-muted-foreground text-[11px]">
                Pick any combination of agents and users below.
              </p>
            )}
          </div>
        )}

        <div className="min-h-0 flex-1 overflow-y-auto p-1.5">
          {showUsers && usersQuery.isError && visibleUsers.length === 0 && (
            <div
              role="alert"
              className="border-destructive/30 bg-destructive/5 text-destructive mx-1 mb-2 flex items-center justify-between gap-2 rounded-md border px-2.5 py-1.5 text-xs"
            >
              <span className="min-w-0 flex-1">
                Could not load paired users: {errorText(usersQuery.error)}
              </span>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="h-6 px-2 text-[11px]"
                onClick={() => void usersQuery.refetch()}
              >
                Retry
              </Button>
            </div>
          )}
          {hasAnyMatches ? (
            <div className="space-y-2">
              {visibleAgents.length > 0 && (
                <div>
                  {tab === "all" && (
                    <p className="text-muted-foreground px-2 py-1 text-[10px] font-semibold tracking-wider uppercase">
                      Agents
                    </p>
                  )}
                  <ul className="space-y-0.5">
                    {visibleAgents.map((item) => {
                      const launchable = isLaunchable(item);
                      const label = item.displayName ?? item.name;
                      const subtitle = agentSubtitle(item, multipleSources);
                      const participant: CustomChatParticipant = {
                        kind: "agent",
                        id: item.name,
                        label,
                        ...(item.source ? { source: item.source } : {}),
                      };
                      const isPicked = selectedKeys.has(participantKey(participant));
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
                            disabled={!launchable || creating}
                            className={cn(
                              "hover:bg-accent focus-visible:ring-ring flex min-w-0 flex-1 items-center gap-2.5 rounded-lg px-2 py-2 text-left outline-none transition-colors focus-visible:ring-2 focus-visible:ring-inset disabled:cursor-not-allowed disabled:opacity-50",
                              customMode && isPicked && "bg-accent/70",
                            )}
                            onClick={() => {
                              if (customMode) {
                                toggleParticipant(participant);
                              } else {
                                newConversationOn(item.source, item.name);
                                close(false);
                              }
                            }}
                          >
                            {customMode && (
                              <span
                                aria-hidden="true"
                                className={cn(
                                  "flex size-4 shrink-0 items-center justify-center rounded border transition-colors",
                                  isPicked
                                    ? "border-primary bg-primary text-primary-foreground"
                                    : "border-muted-foreground/40",
                                )}
                              >
                                {isPicked && <Check className="size-3" />}
                              </span>
                            )}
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
                          {!customMode && (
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
                          )}
                        </li>
                      );
                    })}
                  </ul>
                </div>
              )}

              {visibleUsers.length > 0 && (
                <div>
                  {tab === "all" && (
                    <p className="text-muted-foreground px-2 py-1 text-[10px] font-semibold tracking-wider uppercase">
                      Users
                    </p>
                  )}
                  <ul className="space-y-0.5">
                    {visibleUsers.map((node) => {
                      const profile = profilesById.get(node.petname.toLowerCase());
                      const resolved = resolveUserDisplay(
                        node.petname,
                        userDisplayLabel(node),
                        profile,
                      );
                      const label = resolved.displayName;
                      const subtitle = userSubtitle(node, resolved.username);
                      const starred = featuredUserSet.has(userFeatureId(node.petname));
                      const participant: CustomChatParticipant = {
                        kind: "user",
                        id: node.petname,
                        label,
                      };
                      const isPicked = selectedKeys.has(participantKey(participant));
                      return (
                        <li key={node.petname} className="flex items-center gap-1">
                          <button
                            type="button"
                            data-slot="find-user-item"
                            data-user={node.petname}
                            disabled={creating}
                            className={cn(
                              "hover:bg-accent focus-visible:ring-ring flex min-w-0 flex-1 items-center gap-2.5 rounded-lg px-2 py-2 text-left outline-none transition-colors focus-visible:ring-2 focus-visible:ring-inset disabled:cursor-not-allowed disabled:opacity-50",
                              customMode && isPicked && "bg-accent/70",
                            )}
                            onClick={() => {
                              if (customMode) {
                                toggleParticipant(participant);
                              } else {
                                void openDirectUserChat(node);
                              }
                            }}
                          >
                            {customMode && (
                              <span
                                aria-hidden="true"
                                className={cn(
                                  "flex size-4 shrink-0 items-center justify-center rounded border transition-colors",
                                  isPicked
                                    ? "border-primary bg-primary text-primary-foreground"
                                    : "border-muted-foreground/40",
                                )}
                              >
                                {isPicked && <Check className="size-3" />}
                              </span>
                            )}
                            <UserAvatar
                              id={node.petname}
                              label={label}
                              avatar={resolved.avatar}
                              size="xs"
                              online={node.active}
                            />
                            <span className="min-w-0 flex-1">
                              <span className="block truncate text-xs font-semibold leading-5">
                                {label}
                              </span>
                              <span className="text-muted-foreground block truncate text-[11px] leading-4">
                                {subtitle}
                              </span>
                            </span>
                          </button>
                          {!customMode && (
                            <button
                              type="button"
                              data-slot="find-user-star"
                              aria-pressed={starred}
                              aria-label={starred ? `Unstar ${label}` : `Star ${label}`}
                              title={starred ? "Remove from sidebar" : "Star user to sidebar"}
                              className={cn(
                                "hover:bg-accent focus-visible:ring-ring flex size-8 shrink-0 items-center justify-center rounded-lg outline-none transition-colors focus-visible:ring-2",
                                starred
                                  ? "text-amber-500"
                                  : "text-muted-foreground hover:text-foreground",
                              )}
                              onClick={() => {
                                toggleFeaturedUser(node.petname);
                              }}
                            >
                              <Star
                                aria-hidden="true"
                                className={cn("size-3.5", starred && "fill-current")}
                              />
                            </button>
                          )}
                        </li>
                      );
                    })}
                  </ul>
                </div>
              )}
            </div>
          ) : (
            <p className="text-muted-foreground px-3 py-6 text-center text-xs">
              {agentsLoading || usersQuery.isPending
                ? "Loading agents and users…"
                : tab === "users" && usersQuery.isError
                  ? `Could not load paired users: ${errorText(usersQuery.error)}`
                  : search
                    ? "No agents or users match your search."
                    : tab === "users"
                      ? "No paired users yet. Pair a peer in Settings → Fleet."
                      : "No agents or users available."}
            </p>
          )}
        </div>

        {createError && (
          <p role="alert" className="text-destructive border-border border-t px-3 py-1.5 text-xs">
            {createError}
          </p>
        )}

        {customMode ? (
          <div className="border-border flex items-center justify-between gap-2 border-t px-3 py-2">
            <span className="text-muted-foreground text-[11px]">
              {selected.length === 0
                ? "Select at least 1 participant"
                : `${selected.length} selected`}
            </span>
            <div className="flex items-center gap-1.5">
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="h-7 text-xs"
                onClick={() => {
                  if (initialMode === "custom") {
                    close();
                  } else {
                    setCustomMode(false);
                    setCreateError(null);
                  }
                }}
              >
                Cancel
              </Button>
              <Button
                type="button"
                size="sm"
                className="h-7 text-xs"
                disabled={selected.length === 0 || creating}
                disabledReason={
                  creating ? "Creating custom chat." : "Select at least one agent or user."
                }
                onClick={() => void handleCreateCustomChat()}
              >
                <Users aria-hidden="true" className="mr-1.5 size-3.5" />
                {creating ? "Creating…" : "Create chat"}
              </Button>
            </div>
          </div>
        ) : (
          <p className="border-border text-muted-foreground flex items-center gap-1.5 border-t px-3 py-2 text-[11px]">
            <Star aria-hidden="true" className="size-3 shrink-0" />
            <span>Star agents or users to pin them, or create a custom group chat.</span>
          </p>
        )}
      </div>
    </div>,
    document.body,
  );
}

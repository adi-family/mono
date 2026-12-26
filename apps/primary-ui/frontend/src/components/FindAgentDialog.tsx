import { useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";
import { createPortal } from "react-dom";
import { useQueries, useQueryClient } from "@tanstack/react-query";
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
import { sourceKey, sourceName } from "../lib/app-chat-sources";
import { handleRovingFocusKeyDown, useFocusTrap } from "../lib/focus";
import {
  createCustomChat,
  customChatHref,
  findDirectUserRoom,
  listCustomChats,
  normalizeParticipantsForHub,
  participantKey,
  resolveCustomChatTargetHub,
  savedCustomChats,
  updateCustomChat,
  type CustomChatParticipant,
  type CustomChatSummary,
} from "../lib/custom-chats";
import {
  indexUserProfiles,
  listUserProfiles,
  resolveUserDisplay,
  savedUserProfiles,
  type UserProfile,
} from "../lib/user-profiles";
import { loadUsers, normalizeRole, usersKey, type FleetNode } from "../lib/users";

type FilterTab = "all" | "agents" | "users";

interface SourcedFleetUser {
  node: FleetNode;
  source?: string;
  displayName: string;
  username?: string;
  avatar?: string;
  hasProfile: boolean;
}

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

function userSubtitle(user: SourcedFleetUser, showSource: boolean): string {
  const { node, username, source } = user;
  const parts: string[] = [];
  const handle = username || node.petname;
  const nick = node.nickname.trim();
  if (username || (nick && nick !== node.petname) || user.displayName !== node.petname) {
    parts.push(`@${handle}`);
  }
  if (showSource) parts.push(sourceName(source));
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
    fleetNodes,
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
  const dialogRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const shouldRestoreFocusRef = useRef(true);

  useFocusTrap(dialogRef, true, {
    initialFocusRef: inputRef,
    restoreFocusTo: anchor,
    shouldRestoreFocus: () => shouldRestoreFocusRef.current,
  });

  // Query paired users, profiles, and custom chats across this machine plus every unlocked
  // paired hub so teammates paired with team servers (e.g. hetzner-nosh) are always discoverable.
  const userSources = useMemo<Array<string | undefined>>(() => {
    const list: Array<string | undefined> = [undefined];
    const seen = new Set<string>();
    for (const entry of fleetNodes) {
      if (!entry.locked && entry.node && !seen.has(entry.node)) {
        seen.add(entry.node);
        list.push(entry.node);
      }
    }
    const locked = new Set(fleetNodes.filter((n) => n.locked).map((n) => n.node));
    for (const node of sources.nodes) {
      if (node && !locked.has(node) && !seen.has(node)) {
        seen.add(node);
        list.push(node);
      }
    }
    return list;
  }, [fleetNodes, sources.nodes]);

  const pairedMachinePetnames = useMemo(
    () => new Set(fleetNodes.map((entry) => entry.node.toLowerCase())),
    [fleetNodes],
  );
  const multipleSources =
    userSources.length > 1 || Number(sources.local) + sources.nodes.length > 1;

  const usersResults = useQueries({
    queries: userSources.map((source) => ({
      queryKey: usersKey(source),
      queryFn: loadUsers(source),
      retry: false,
      staleTime: 15_000,
    })),
  });
  const userProfilesResults = useQueries({
    queries: userSources.map((source) => ({
      queryKey: chatQueryKeys.userProfiles(source),
      queryFn: ({ signal }: { signal: AbortSignal }) => listUserProfiles(signal, source),
      retry: false,
      staleTime: 30_000,
      initialData: () => savedUserProfiles(source)?.data,
      initialDataUpdatedAt: () => savedUserProfiles(source)?.savedAt,
    })),
  });
  const roomsResults = useQueries({
    queries: userSources.map((source) => ({
      queryKey: chatQueryKeys.customChats(source),
      queryFn: ({ signal }: { signal: AbortSignal }) => listCustomChats(signal, source),
      retry: false,
      staleTime: 30_000,
      refetchOnMount: false,
      initialData: () => savedCustomChats(source)?.data,
      initialDataUpdatedAt: () => savedCustomChats(source)?.savedAt,
    })),
  });

  const profilesBySource = useMemo(() => {
    const map = new Map<string, ReadonlyMap<string, UserProfile>>();
    userSources.forEach((source, idx) => {
      map.set(sourceKey(source), indexUserProfiles(userProfilesResults[idx]?.data));
    });
    return map;
  }, [userSources, userProfilesResults]);

  const roomsBySource = useMemo(() => {
    const map = new Map<string, CustomChatSummary[]>();
    userSources.forEach((source, idx) => {
      map.set(sourceKey(source), roomsResults[idx]?.data ?? []);
    });
    return map;
  }, [userSources, roomsResults]);

  const allFleetUsers = useMemo<SourcedFleetUser[]>(() => {
    const list: SourcedFleetUser[] = [];
    userSources.forEach((source, idx) => {
      const profiles = profilesBySource.get(sourceKey(source));
      for (const node of usersResults[idx]?.data?.nodes ?? []) {
        const profile = profiles?.get(node.petname.toLowerCase());
        const resolved = resolveUserDisplay(node.petname, userDisplayLabel(node), profile);
        list.push({
          node,
          ...(source ? { source } : {}),
          displayName: resolved.displayName,
          ...(resolved.username ? { username: resolved.username } : {}),
          ...(resolved.avatar ? { avatar: resolved.avatar } : {}),
          hasProfile: Boolean(profile?.display_name || profile?.username || profile?.avatar),
        });
      }
    });
    return list;
  }, [userSources, usersResults, profilesBySource]);

  const usersPending = usersResults.some((result) => result.isPending);
  const allUsersErrored = usersResults.length > 0 && usersResults.every((result) => result.isError);
  const firstUsersError = usersResults.find((result) => result.isError)?.error;

  function close(restoreFocus = true) {
    shouldRestoreFocusRef.current = restoreFocus;
    onClose();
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
      [...allFleetUsers]
        .filter((user) => {
          if (!search) return true;
          return [
            user.displayName,
            user.username ?? "",
            user.node.nickname,
            user.node.petname,
            user.node.role,
            user.node.key,
            sourceName(user.source),
          ]
            .join(" ")
            .toLocaleLowerCase()
            .includes(search);
        })
        .sort((left, right) => {
          const leftStarred = featuredUserSet.has(userFeatureId(left.node.petname, left.source));
          const rightStarred = featuredUserSet.has(userFeatureId(right.node.petname, right.source));
          const starredDiff = Number(rightStarred) - Number(leftStarred);
          if (starredDiff !== 0) return starredDiff;
          const activeDiff = Number(Boolean(right.node.active)) - Number(Boolean(left.node.active));
          if (activeDiff !== 0) return activeDiff;
          const profileDiff = Number(right.hasProfile) - Number(left.hasProfile);
          if (profileDiff !== 0) return profileDiff;
          // Prefer people on shared hubs over bare paired server entries on this local machine.
          const leftIsLocalServer =
            !left.source && pairedMachinePetnames.has(left.node.petname.toLowerCase());
          const rightIsLocalServer =
            !right.source && pairedMachinePetnames.has(right.node.petname.toLowerCase());
          const serverDiff = Number(leftIsLocalServer) - Number(rightIsLocalServer);
          if (serverDiff !== 0) return serverDiff;
          return left.displayName.localeCompare(right.displayName);
        }),
    [allFleetUsers, search, featuredUserSet, pairedMachinePetnames],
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

  async function openDirectUserChat(user: SourcedFleetUser) {
    if (creating) return;
    const hub = user.source;
    const label = user.displayName;
    const existing = findDirectUserRoom(roomsBySource.get(sourceKey(hub)) ?? [], user.node.petname);
    if (existing) {
      if (existing.hidden) {
        setCreating(true);
        setCreateError(null);
        try {
          await updateCustomChat({ id: existing.id, hidden: false }, hub);
          await queryClient.invalidateQueries({ queryKey: chatQueryKeys.customChats(hub) });
        } catch (error) {
          setCreateError(errorText(error));
          setCreating(false);
          return;
        } finally {
          setCreating(false);
        }
      }
      navigate(customChatHref(existing.id, hub));
      close(false);
      return;
    }
    setCreating(true);
    setCreateError(null);
    try {
      const view = await createCustomChat(
        {
          title: label,
          participants: [{ kind: "user", id: user.node.petname, label }],
        },
        hub,
      );
      await queryClient.invalidateQueries({ queryKey: chatQueryKeys.customChats(hub) });
      navigate(customChatHref(view.room.id, hub));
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
      const targetHub = resolveCustomChatTargetHub(selected);
      const participants = normalizeParticipantsForHub(selected, targetHub);
      const view = await createCustomChat(
        {
          title: roomTitle.trim(),
          participants,
        },
        targetHub,
      );
      await queryClient.invalidateQueries({ queryKey: chatQueryKeys.customChats(targetHub) });
      navigate(customChatHref(view.room.id, targetHub));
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
        ref={dialogRef}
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
          <div
            className="flex items-center gap-1"
            role="tablist"
            aria-label="Filter people"
            onKeyDown={(event) => {
              const tabs = Array.from(
                event.currentTarget.querySelectorAll<HTMLElement>('[role="tab"]'),
              );
              const values: readonly FilterTab[] = ["all", "agents", "users"];
              handleRovingFocusKeyDown(event, tabs, {
                orientation: "horizontal",
                onSelectIndex: (idx) => {
                  const next = values[idx];
                  if (next) setTab(next);
                },
              });
            }}
          >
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
                tabIndex={tab === value ? 0 : -1}
                aria-selected={tab === value}
                className={cn(
                  "focus-visible:ring-ring rounded-md px-2 py-1 text-[11px] font-medium transition-colors outline-none focus-visible:ring-2",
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
          {showUsers && allUsersErrored && visibleUsers.length === 0 && (
            <div
              role="alert"
              className="border-destructive/30 bg-destructive/5 text-destructive mx-1 mb-2 flex items-center justify-between gap-2 rounded-md border px-2.5 py-1.5 text-xs"
            >
              <span className="min-w-0 flex-1">
                Could not load paired users: {errorText(firstUsersError)}
              </span>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="h-6 px-2 text-[11px]"
                onClick={() => {
                  for (const result of usersResults) void result.refetch();
                }}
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
                    {visibleUsers.map((user) => {
                      const { node } = user;
                      const label = user.displayName;
                      const subtitle = userSubtitle(user, multipleSources);
                      const starred = featuredUserSet.has(userFeatureId(node.petname, user.source));
                      const participant: CustomChatParticipant = {
                        kind: "user",
                        id: node.petname,
                        label,
                        ...(user.source ? { source: user.source } : {}),
                      };
                      const isPicked = selectedKeys.has(participantKey(participant));
                      return (
                        <li
                          key={`${user.source ?? ""}:${node.petname}`}
                          className="flex items-center gap-1"
                        >
                          <button
                            type="button"
                            data-slot="find-user-item"
                            data-user={node.petname}
                            data-source={user.source ?? ""}
                            disabled={creating}
                            className={cn(
                              "hover:bg-accent focus-visible:ring-ring flex min-w-0 flex-1 items-center gap-2.5 rounded-lg px-2 py-2 text-left outline-none transition-colors focus-visible:ring-2 focus-visible:ring-inset disabled:cursor-not-allowed disabled:opacity-50",
                              customMode && isPicked && "bg-accent/70",
                            )}
                            onClick={() => {
                              if (customMode) {
                                toggleParticipant(participant);
                              } else {
                                void openDirectUserChat(user);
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
                              avatar={user.avatar}
                              source={user.source}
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
                                toggleFeaturedUser(node.petname, user.source);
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
              {agentsLoading || usersPending
                ? "Loading agents and users…"
                : tab === "users" && allUsersErrored
                  ? `Could not load paired users: ${errorText(firstUsersError)}`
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

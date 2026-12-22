import { useEffect, useMemo, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Bot, Check, Plus, User, X } from "lucide-react";

import { cn } from "@design-system/ui";

import { chatQueryKeys } from "../../lib/app-chat-queries";
import { parseAssignees, type TaskRow } from "../../lib/tasks";
import {
  indexUserProfiles,
  listUserProfiles,
  resolveUserDisplay,
  savedUserProfiles,
} from "../../lib/user-profiles";
import { loadUsers, usersKey } from "../../lib/users";
import { AgentAvatar } from "../AgentAvatar";
import { useSourceAgents } from "../EntityActivityFeed";
import { UserAvatar } from "../UserAvatar";

type OptionKind = "agent" | "user" | "custom";

interface AssigneeOption {
  value: string;
  label: string;
  subtitle?: string;
  kind: OptionKind;
  avatar?: string;
  online?: boolean;
}

export interface AssigneeMultiSelectProps {
  source?: string;
  allTasks: readonly TaskRow[];
  selected: readonly string[];
  draftText: string;
  disabled?: boolean;
  onSelectedChange: (next: string[]) => void;
  onDraftTextChange: (next: string) => void;
}

export function AssigneeMultiSelect({
  source,
  allTasks,
  selected,
  draftText,
  disabled = false,
  onSelectedChange,
  onDraftTextChange,
}: AssigneeMultiSelectProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const [open, setOpen] = useState(false);

  const { agents } = useSourceAgents(source);
  const usersQuery = useQuery({
    queryKey: usersKey(source),
    queryFn: loadUsers(source),
    staleTime: 30_000,
    retry: false,
  });
  const profilesQuery = useQuery({
    queryKey: chatQueryKeys.userProfiles(source),
    queryFn: ({ signal }) => listUserProfiles(signal, source),
    staleTime: 30_000,
    retry: false,
    initialData: () => savedUserProfiles(source)?.data,
    initialDataUpdatedAt: () => savedUserProfiles(source)?.savedAt,
  });

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      if (event.target instanceof Node && !containerRef.current?.contains(event.target)) {
        setOpen(false);
      }
    };
    document.addEventListener("pointerdown", onPointerDown);
    return () => document.removeEventListener("pointerdown", onPointerDown);
  }, [open]);

  const { agentOptions, userOptions, recentOptions, kindByLower } = useMemo(() => {
    const kindMap = new Map<string, OptionKind>();

    const agentList: AssigneeOption[] = [...agents]
      .sort((a, b) => a.name.localeCompare(b.name))
      .map((agent) => {
        kindMap.set(agent.name.toLowerCase(), "agent");
        return {
          value: agent.name,
          label: agent.displayName || agent.name,
          subtitle: agent.displayName && agent.displayName !== agent.name ? agent.name : "Agent",
          kind: "agent" as const,
          avatar: agent.avatar,
        };
      });

    const profilesById = indexUserProfiles(profilesQuery.data);
    const seenUsers = new Set<string>();
    const userList: AssigneeOption[] = [];

    for (const node of usersQuery.data?.nodes ?? []) {
      const key = node.petname.toLowerCase();
      if (seenUsers.has(key)) continue;
      seenUsers.add(key);
      const profile = profilesById.get(key);
      const resolved = resolveUserDisplay(
        node.petname,
        node.nickname.trim() || node.petname,
        profile,
      );
      const value = resolved.username || node.petname;
      kindMap.set(value.toLowerCase(), "user");
      kindMap.set(node.petname.toLowerCase(), "user");
      userList.push({
        value,
        label: resolved.displayName,
        subtitle: resolved.username ? `@${resolved.username}` : node.petname,
        kind: "user",
        avatar: resolved.avatar,
        online: node.active,
      });
    }

    for (const profile of profilesQuery.data ?? []) {
      const value = (profile.username || profile.display_name || profile.id).trim();
      if (!value) continue;
      const key = value.toLowerCase();
      if (seenUsers.has(key) || seenUsers.has(profile.id.toLowerCase())) continue;
      seenUsers.add(key);
      seenUsers.add(profile.id.toLowerCase());
      kindMap.set(key, "user");
      userList.push({
        value,
        label: profile.display_name?.trim() || value,
        subtitle: profile.username ? `@${profile.username}` : "User",
        kind: "user",
        avatar: profile.avatar,
      });
    }
    userList.sort((a, b) => a.label.localeCompare(b.label));

    const recentList: AssigneeOption[] = [];
    const seenRecent = new Set<string>();
    for (const row of allTasks) {
      for (const name of parseAssignees(row.assignee)) {
        const key = name.toLowerCase();
        if (kindMap.has(key) || seenRecent.has(key)) continue;
        seenRecent.add(key);
        recentList.push({ value: name, label: name, kind: "custom" });
      }
    }
    recentList.sort((a, b) => a.label.localeCompare(b.label));

    return {
      agentOptions: agentList,
      userOptions: userList,
      recentOptions: recentList,
      kindByLower: kindMap,
    };
  }, [agents, usersQuery.data, profilesQuery.data, allTasks]);

  const selectedLower = useMemo(() => new Set(selected.map((s) => s.toLowerCase())), [selected]);

  const query = draftText.trim();
  const queryLower = query.toLowerCase();

  function matches(opt: AssigneeOption): boolean {
    if (!queryLower) return true;
    return `${opt.value} ${opt.label} ${opt.subtitle ?? ""}`.toLowerCase().includes(queryLower);
  }

  const filteredAgents = agentOptions.filter(matches);
  const filteredUsers = userOptions.filter(matches);
  const filteredRecent = recentOptions.filter(matches);

  const exactOptionExists = [...agentOptions, ...userOptions, ...recentOptions].some(
    (opt) => opt.value.toLowerCase() === queryLower || opt.label.toLowerCase() === queryLower,
  );
  const canAddCustom = query.length > 0 && !exactOptionExists && !selectedLower.has(queryLower);

  function addValue(raw: string) {
    const cleaned = raw.replace(/,/g, "").trim();
    if (!cleaned) return;
    if (selectedLower.has(cleaned.toLowerCase())) {
      onDraftTextChange("");
      return;
    }
    onSelectedChange([...selected, cleaned]);
    onDraftTextChange("");
  }

  function toggleValue(value: string) {
    const key = value.toLowerCase();
    if (selectedLower.has(key)) {
      onSelectedChange(selected.filter((item) => item.toLowerCase() !== key));
    } else {
      onSelectedChange([...selected, value]);
    }
    onDraftTextChange("");
    inputRef.current?.focus();
  }

  function removeValue(value: string) {
    const key = value.toLowerCase();
    onSelectedChange(selected.filter((item) => item.toLowerCase() !== key));
    inputRef.current?.focus();
  }

  function renderOptionRow(opt: AssigneeOption) {
    const isPicked = selectedLower.has(opt.value.toLowerCase());
    return (
      <button
        key={`${opt.kind}:${opt.value}`}
        type="button"
        role="option"
        aria-selected={isPicked}
        data-slot="task-assignee-option"
        data-kind={opt.kind}
        data-value={opt.value}
        onClick={() => toggleValue(opt.value)}
        className={cn(
          "hover:bg-accent focus-visible:bg-accent flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs transition-colors outline-none",
          isPicked && "bg-accent/60",
        )}
      >
        <span
          aria-hidden="true"
          className={cn(
            "flex size-4 shrink-0 items-center justify-center rounded border transition-colors",
            isPicked
              ? "border-brand bg-brand text-brand-foreground"
              : "border-muted-foreground/40 bg-background",
          )}
        >
          {isPicked && <Check className="size-3" strokeWidth={2.5} />}
        </span>
        {opt.kind === "agent" ? (
          <AgentAvatar avatar={opt.avatar} source={source} size="xs" />
        ) : opt.kind === "user" ? (
          <UserAvatar
            id={opt.value}
            label={opt.label}
            avatar={opt.avatar}
            source={source}
            size="xs"
            online={opt.online}
          />
        ) : (
          <span className="bg-muted text-muted-foreground flex size-5 shrink-0 items-center justify-center rounded-full">
            <User aria-hidden="true" className="size-3" />
          </span>
        )}
        <span className="min-w-0 flex-1">
          <span className="block truncate font-medium">{opt.label}</span>
          {opt.subtitle && (
            <span className="text-muted-foreground block truncate text-[10px]">{opt.subtitle}</span>
          )}
        </span>
        <span className="text-muted-foreground shrink-0 rounded bg-foreground/6 px-1.5 py-0.5 text-[10px]">
          {opt.kind === "agent" ? "Agent" : opt.kind === "user" ? "User" : "Custom"}
        </span>
      </button>
    );
  }

  const hasAnyOptions =
    filteredAgents.length > 0 ||
    filteredUsers.length > 0 ||
    filteredRecent.length > 0 ||
    canAddCustom;

  return (
    <div ref={containerRef} data-slot="task-assignee-multiselect" className="relative">
      <div
        onClick={() => {
          if (!disabled) {
            setOpen(true);
            inputRef.current?.focus();
          }
        }}
        className={cn(
          "border-input/90 bg-muted/30 hover:bg-muted/50 focus-within:bg-background focus-within:border-ring focus-within:ring-ring/40 flex min-h-9 w-full cursor-text flex-wrap items-center gap-1.5 rounded-md border px-2.5 py-1.5 text-sm transition-colors focus-within:ring-2",
          disabled && "pointer-events-none opacity-60",
        )}
      >
        {selected.map((name) => {
          const kind = kindByLower.get(name.toLowerCase()) ?? "custom";
          return (
            <span
              key={name}
              data-slot="task-assignee-chip"
              data-kind={kind}
              data-value={name}
              className={cn(
                "inline-flex max-w-full items-center gap-1 rounded-full border px-2 py-0.5 text-xs font-medium",
                kind === "agent"
                  ? "border-brand/30 bg-brand/10 text-foreground"
                  : kind === "user"
                    ? "border-emerald-500/30 bg-emerald-500/10 text-foreground"
                    : "border-border bg-background text-foreground",
              )}
            >
              {kind === "agent" ? (
                <Bot aria-hidden="true" className="text-brand size-3 shrink-0" />
              ) : (
                <User
                  aria-hidden="true"
                  className={cn(
                    "size-3 shrink-0",
                    kind === "user" ? "text-emerald-600 dark:text-emerald-400" : "opacity-70",
                  )}
                />
              )}
              <span className="truncate">{name}</span>
              <button
                type="button"
                aria-label={`Remove ${name}`}
                onClick={(event) => {
                  event.stopPropagation();
                  removeValue(name);
                }}
                className="text-muted-foreground hover:text-foreground -mr-0.5 rounded-full p-0.5 transition-colors"
              >
                <X aria-hidden="true" className="size-3" />
              </button>
            </span>
          );
        })}

        <input
          ref={inputRef}
          type="text"
          role="combobox"
          aria-label="Assignee"
          aria-expanded={open}
          aria-autocomplete="list"
          data-slot="task-assignee-input"
          disabled={disabled}
          value={draftText}
          placeholder={
            selected.length === 0 ? "Select agents, users, or type custom…" : "Add another…"
          }
          onFocus={() => setOpen(true)}
          onChange={(event) => {
            const raw = event.currentTarget.value;
            if (raw.includes(",")) {
              const parts = raw.split(",");
              const trailing = parts.pop() ?? "";
              const toAdd = parts.map((p) => p.trim()).filter(Boolean);
              if (toAdd.length > 0) {
                const next = [...selected];
                const seen = new Set(next.map((n) => n.toLowerCase()));
                for (const item of toAdd) {
                  if (!seen.has(item.toLowerCase())) {
                    seen.add(item.toLowerCase());
                    next.push(item);
                  }
                }
                onSelectedChange(next);
              }
              onDraftTextChange(trailing);
            } else {
              onDraftTextChange(raw);
            }
            setOpen(true);
          }}
          onKeyDown={(event) => {
            if (event.key === "Escape" && open) {
              event.preventDefault();
              event.stopPropagation();
              setOpen(false);
              return;
            }
            if (event.key === "Enter" && !event.metaKey && !event.ctrlKey) {
              if (query.length > 0) {
                event.preventDefault();
                event.stopPropagation();
                // Prefer exact match if present, otherwise add custom text.
                const exact = [...agentOptions, ...userOptions, ...recentOptions].find(
                  (opt) => opt.value.toLowerCase() === queryLower,
                );
                addValue(exact ? exact.value : query);
              }
              return;
            }
            if (event.key === "Backspace" && draftText === "" && selected.length > 0) {
              onSelectedChange(selected.slice(0, -1));
            }
          }}
          className="placeholder:text-muted-foreground min-w-[140px] flex-1 bg-transparent text-sm outline-none"
        />
      </div>

      {open && (
        <div
          role="listbox"
          aria-multiselectable="true"
          aria-label="Assignee options"
          data-slot="task-assignee-menu"
          className="bg-popover text-popover-foreground border-border absolute right-0 bottom-full left-0 z-40 mb-1.5 max-h-60 overflow-y-auto rounded-lg border p-1.5 shadow-lg"
        >
          {canAddCustom && (
            <button
              type="button"
              data-slot="task-assignee-add-custom"
              onClick={() => addValue(query)}
              className="hover:bg-accent focus-visible:bg-accent mb-1 flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs font-medium transition-colors outline-none"
            >
              <span className="bg-brand/12 text-brand flex size-5 shrink-0 items-center justify-center rounded-full">
                <Plus aria-hidden="true" className="size-3.5" />
              </span>
              <span className="min-w-0 flex-1 truncate">
                Add <span className="font-mono">“{query}”</span>
              </span>
              <span className="text-muted-foreground text-[10px]">Custom</span>
            </button>
          )}

          {filteredAgents.length > 0 && (
            <div className="mb-1">
              <p className="text-muted-foreground px-2 py-1 text-[10px] font-semibold tracking-wider uppercase">
                Agents
              </p>
              <div className="space-y-0.5">{filteredAgents.map(renderOptionRow)}</div>
            </div>
          )}

          {filteredUsers.length > 0 && (
            <div className="mb-1">
              <p className="text-muted-foreground px-2 py-1 text-[10px] font-semibold tracking-wider uppercase">
                Users
              </p>
              <div className="space-y-0.5">{filteredUsers.map(renderOptionRow)}</div>
            </div>
          )}

          {filteredRecent.length > 0 && (
            <div className="mb-1">
              <p className="text-muted-foreground px-2 py-1 text-[10px] font-semibold tracking-wider uppercase">
                Recent
              </p>
              <div className="space-y-0.5">{filteredRecent.map(renderOptionRow)}</div>
            </div>
          )}

          {!hasAnyOptions && (
            <p className="text-muted-foreground px-2 py-3 text-center text-xs">
              Type any name or handle and press Enter to add.
            </p>
          )}
        </div>
      )}
    </div>
  );
}

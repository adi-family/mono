import { useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { QueryClientContext, useQuery } from "@tanstack/react-query";
import { ArrowUpRight, Check, Copy } from "lucide-react";
import { Link, useInRouterContext } from "react-router-dom";

import { cn } from "@design-system/ui";

import { copyAdiRef, describeAdiRef, type AdiRef, type AdiRefDisplay } from "../lib/adi-refs";
import {
  getAgents,
  getConversationIndex,
  savedAgents,
  savedConversationIndex,
  type ConversationIndex,
} from "../lib/app-chat";
import { chatQueryKeys } from "../lib/app-chat-queries";
import { listCustomChats } from "../lib/custom-chats";
import { setFilesSource } from "../lib/files-source";
import {
  getFleetMachines,
  getLocalApps,
  savedFleetMachines,
  savedLocalApps,
} from "../lib/home-apps";
import {
  knowledgeKey,
  knowledgeNotesKey,
  loadKnowledge,
  loadKnowledgeNotes,
} from "../lib/knowledge";
import { setKnowledgeSource } from "../lib/knowledge-source";
import { loadTasksWorkspace, statusLabel, tasksWorkspaceKey, uiStatusOf } from "../lib/tasks";
import { setTasksSource } from "../lib/tasks-source";
import { ResourceIcon, ResourceLabel, type ResourceKind } from "./ResourceLabel";

function toVisualKind(kind: AdiRef["kind"]): ResourceKind {
  return kind === "custom-chat" ? "chat" : kind;
}

/** Makes the page that a link to `ref` opens show the machine of `ref`. */
function refLinkHandlers(ref: AdiRef, fallbackSource?: string) {
  const source = ref.source ?? fallbackSource;
  if (ref.kind === "file") return setFilesSource.linkHandlers(source);
  if (ref.kind === "task") return setTasksSource.linkHandlers(source);
  if (ref.kind === "knowledge") return setKnowledgeSource.linkHandlers(source);
  return undefined;
}

/** Render any `AdiRef` as a compact inline glass pill (`ResourceLabel`). */
export function AdiRefChip({
  adiRef,
  source,
  children,
}: {
  adiRef: AdiRef;
  source?: string;
  children?: ReactNode;
}) {
  const display = describeAdiRef(adiRef, source);
  return (
    <ResourceLabel
      kind={toVisualKind(display.kind)}
      to={display.href}
      prefix={children === undefined ? display.prefix : undefined}
      label={children === undefined ? display.name : undefined}
      badgeId={display.badgeId}
      node={adiRef.source}
      filePath={display.filePath}
      title={display.title}
      newTab={display.newTab}
      data-file-path={display.filePath}
      data-adi-token={display.token}
      {...refLinkHandlers(adiRef, source)}
    >
      {children}
    </ResourceLabel>
  );
}

interface LiveResourceMeta {
  title?: string;
  subtitle?: string;
  badge?: string;
  badgeTone?: "success" | "active" | "warning" | "muted";
}

function noteExcerpt(body: string): string | undefined {
  for (const rawLine of body.split(/\r?\n/)) {
    const cleaned = rawLine
      .replace(/^#+\s*/, "")
      .replace(/[*_`~]/g, "")
      .replace(/\s+/g, " ")
      .trim();
    if (cleaned) {
      return cleaned.length > 90 ? `${cleaned.slice(0, 89).trimEnd()}…` : cleaned;
    }
  }
  return undefined;
}

function badgeClass(tone: LiveResourceMeta["badgeTone"]): string {
  switch (tone) {
    case "success":
      return "bg-emerald-500/12 text-emerald-700 dark:text-emerald-400";
    case "active":
      return "bg-[#E8532A]/12 text-[#E8532A]";
    case "warning":
      return "bg-amber-500/15 text-amber-700 dark:text-amber-400";
    default:
      return "bg-muted text-muted-foreground";
  }
}

function ResourceBlockView({
  adiRef,
  source,
  display,
  live,
  className,
  containerRef,
}: {
  adiRef: AdiRef;
  source?: string;
  display: AdiRefDisplay;
  live?: LiveResourceMeta | null;
  className?: string;
  containerRef?: React.RefObject<HTMLDivElement | null>;
}) {
  const inRouter = useInRouterContext();
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), 1800);
    return () => window.clearTimeout(timer);
  }, [copied]);

  const visualKind = toVisualKind(display.kind);
  const tabProps = display.newTab ? { target: "_blank", rel: "noopener noreferrer" } : {};
  const handlers = refLinkHandlers(adiRef, source);

  const titleText = (!adiRef.label && live?.title) || display.name;
  const subtitleText = live?.subtitle || display.subtitle;

  const linkBody = (
    <>
      <span className="resource-block__icon" aria-hidden="true">
        <ResourceIcon kind={visualKind} filePath={display.filePath} className="size-4" />
      </span>
      <span className="resource-block__body">
        <span className="resource-block__meta">
          <span className="resource-block__kind">{display.kindLabel}</span>
          {live?.badge ? (
            <span
              data-slot="resource-block-status"
              className={cn(
                "inline-flex items-center gap-1 rounded-full px-1.5 py-0.5 text-[10px] leading-none font-medium",
                badgeClass(live.badgeTone),
              )}
            >
              {live.badgeTone === "active" && (
                <span className="size-1.5 rounded-full bg-current motion-safe:animate-pulse" />
              )}
              {live.badge}
            </span>
          ) : null}
          {adiRef.source ? <span className="resource-block__node">@{adiRef.source}</span> : null}
        </span>
        <span className="resource-block__title">{titleText}</span>
        {subtitleText && subtitleText !== titleText ? (
          <span className="resource-block__subtitle">{subtitleText}</span>
        ) : null}
      </span>
      <ArrowUpRight aria-hidden="true" className="resource-block__arrow size-3.5 shrink-0" />
    </>
  );

  return (
    <div
      ref={containerRef}
      data-slot="resource-block"
      data-resource-kind={visualKind}
      data-adi-token={display.token}
      data-file-path={display.filePath}
      className={cn("resource-block", `resource-block--${visualKind}`, className)}
    >
      {inRouter ? (
        <Link
          to={display.href}
          title={display.title}
          {...tabProps}
          className="resource-block__link"
          {...handlers}
        >
          {linkBody}
        </Link>
      ) : (
        <a
          href={display.href}
          title={display.title}
          {...tabProps}
          className="resource-block__link"
          {...handlers}
        >
          {linkBody}
        </a>
      )}
      <button
        type="button"
        aria-label={`Copy ${display.kindLabel.toLowerCase()} reference`}
        title={copied ? "Copied reference" : `Copy ${display.token}`}
        data-slot="resource-block-copy"
        className="resource-block__copy"
        onClick={(event) => {
          event.preventDefault();
          event.stopPropagation();
          void copyAdiRef(adiRef).then((ok) => {
            if (ok) setCopied(true);
          });
        }}
      >
        {copied ? (
          <Check aria-hidden="true" className="size-3.5 text-emerald-500" />
        ) : (
          <Copy aria-hidden="true" className="size-3.5" />
        )}
      </button>
    </div>
  );
}

function LiveResourceBlock({
  adiRef,
  source,
  display,
  className,
}: {
  adiRef: AdiRef;
  source?: string;
  display: AdiRefDisplay;
  className?: string;
}) {
  const containerRef = useRef<HTMLDivElement>(null);
  const [visible, setVisible] = useState(() => typeof IntersectionObserver === "undefined");

  useEffect(() => {
    if (visible) return;
    const node = containerRef.current;
    if (!node || typeof IntersectionObserver === "undefined") {
      setVisible(true);
      return;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          setVisible(true);
          observer.disconnect();
        }
      },
      { rootMargin: "160px" },
    );
    observer.observe(node);
    return () => observer.disconnect();
  }, [visible]);

  const effectiveSource = adiRef.source ?? source;

  const tasksQuery = useQuery({
    queryKey: tasksWorkspaceKey(effectiveSource),
    queryFn: loadTasksWorkspace(effectiveSource),
    enabled: visible && adiRef.kind === "task",
    staleTime: 30_000,
    retry: false,
  });

  // A link may lead to a chat of any age. One that names no agent takes the list of all of them.
  const chatsOf = (agent?: string) => {
    const limit = agent ? 150 : 5_000;
    return {
      queryKey: ["resource-block-conversations", effectiveSource ?? "", agent ?? "", limit],
      queryFn: ({ signal }: { signal: AbortSignal }) =>
        getConversationIndex(signal, effectiveSource, {
          ...(agent ? { agents: [agent] } : {}),
          limit,
        }),
      staleTime: 30_000,
      retry: false,
      initialData: () => savedConversationIndex(effectiveSource, {})?.data,
      // The saved list has only the newest chats, so however recent it is, it is not the answer.
      initialDataUpdatedAt: 0,
    };
  };
  const chatIn = (index?: ConversationIndex) =>
    index?.conversations.find((chat) => adiRef.kind === "chat" && chat.runId === adiRef.runId);
  const chatAgent = adiRef.kind === "chat" ? adiRef.agent : undefined;
  const chatsQuery = useQuery({
    ...chatsOf(chatAgent),
    enabled: visible && adiRef.kind === "chat",
  });
  const listedChat = chatIn(chatsQuery.data);
  // The link keeps the name that the agent had when it was written. If the agent was renamed since,
  // the machine lists nothing under that name, but the chat is still among those of all agents.
  const allChatsQuery = useQuery({
    ...chatsOf(),
    enabled: visible && Boolean(chatAgent) && chatsQuery.isFetched && !listedChat,
  });
  const chat = listedChat ?? chatIn(allChatsQuery.data);

  const customChatsQuery = useQuery({
    queryKey: chatQueryKeys.customChats(effectiveSource),
    queryFn: ({ signal }) => listCustomChats(signal, effectiveSource),
    enabled: visible && adiRef.kind === "custom-chat",
    staleTime: 30_000,
    retry: false,
  });

  const knowledgeBase = adiRef.kind === "knowledge" ? adiRef.base : "";
  const knowledgeHasNote = adiRef.kind === "knowledge" && Boolean(adiRef.noteId);

  const knowledgeNotesQuery = useQuery({
    queryKey: knowledgeNotesKey(effectiveSource, knowledgeBase, 200),
    queryFn: loadKnowledgeNotes(effectiveSource, knowledgeBase, 200),
    enabled: visible && knowledgeHasNote && Boolean(knowledgeBase),
    staleTime: 60_000,
    retry: false,
  });

  const knowledgeBasesQuery = useQuery({
    queryKey: knowledgeKey(effectiveSource),
    queryFn: loadKnowledge(effectiveSource),
    enabled: visible && adiRef.kind === "knowledge" && !knowledgeHasNote,
    staleTime: 60_000,
    retry: false,
  });

  const agentsQuery = useQuery({
    queryKey: chatQueryKeys.agents(effectiveSource),
    queryFn: ({ signal }) => getAgents(signal, effectiveSource),
    enabled: visible && adiRef.kind === "agent",
    staleTime: 30_000,
    retry: false,
    initialData: () => savedAgents(effectiveSource)?.data,
    initialDataUpdatedAt: () => savedAgents(effectiveSource)?.savedAt,
  });

  const localAppsQuery = useQuery({
    queryKey: ["home-apps", "local"],
    queryFn: ({ signal }) => getLocalApps(signal),
    enabled: visible && adiRef.kind === "app" && !effectiveSource,
    staleTime: 30_000,
    retry: false,
    initialData: () => savedLocalApps()?.data,
    initialDataUpdatedAt: () => savedLocalApps()?.savedAt,
  });

  const fleetAppsQuery = useQuery({
    queryKey: ["home-apps", "fleet"],
    queryFn: ({ signal }) => getFleetMachines(signal),
    enabled: visible && adiRef.kind === "app" && Boolean(effectiveSource),
    staleTime: 30_000,
    retry: false,
    initialData: () => savedFleetMachines()?.data,
    initialDataUpdatedAt: () => savedFleetMachines()?.savedAt,
  });

  const live = useMemo<LiveResourceMeta | null>(() => {
    switch (adiRef.kind) {
      case "task": {
        const task = tasksQuery.data?.tasks.find((t) => t.id === adiRef.id);
        if (!task) return null;
        const status = uiStatusOf(task);
        const badgeTone: LiveResourceMeta["badgeTone"] =
          status === "done"
            ? "success"
            : status === "blocked"
              ? "warning"
              : status === "open"
                ? "active"
                : "muted";
        const meta = [task.id, task.assignee ? `@${task.assignee}` : null, task.project]
          .filter(Boolean)
          .join(" · ");
        return {
          title: task.title,
          subtitle: meta || task.id,
          badge: statusLabel(status),
          badgeTone,
        };
      }
      case "chat": {
        if (!chat) return null;
        const agentName = chat.agentDisplayName || chat.agent;
        return {
          title: chat.title || adiRef.runId,
          subtitle: [agentName ? `@${agentName}` : null, chat.runId].filter(Boolean).join(" · "),
          badge: chat.running ? "Running" : undefined,
          badgeTone: chat.running ? "active" : undefined,
        };
      }
      case "custom-chat": {
        const room = customChatsQuery.data?.find((r) => r.id === adiRef.roomId);
        if (!room) return null;
        const active = room.running_agents.length > 0;
        const names = room.participants
          .map((p) => p.label)
          .slice(0, 3)
          .join(", ");
        return {
          title: room.title || room.id,
          subtitle: names || room.id,
          badge: active
            ? "Running"
            : `${room.message_count} ${room.message_count === 1 ? "msg" : "msgs"}`,
          badgeTone: active ? "active" : "muted",
        };
      }
      case "knowledge": {
        if (adiRef.noteId) {
          const note = knowledgeNotesQuery.data?.notes.find((n) => n.id === adiRef.noteId);
          if (!note) return null;
          return {
            title: note.title || note.id,
            subtitle: noteExcerpt(note.body) ?? `${adiRef.base}/${adiRef.noteId}`,
            badge: note.tags?.[0] ? `#${note.tags[0]}` : undefined,
            badgeTone: "muted",
          };
        }
        const base = knowledgeBasesQuery.data?.bases.find((b) => b.id === adiRef.base);
        if (!base) return null;
        return {
          title: base.name,
          subtitle: base.description || base.id,
          badge: `${base.notes} ${base.notes === 1 ? "note" : "notes"}`,
          badgeTone: "muted",
        };
      }
      case "agent": {
        const agent = agentsQuery.data?.find(
          (a) => a.name.toLowerCase() === adiRef.name.toLowerCase(),
        );
        if (!agent) return null;
        return {
          title: agent.displayName || agent.name,
          subtitle: [`@${agent.name}`, agent.project ? `project:${agent.project}` : null]
            .filter(Boolean)
            .join(" · "),
          badge: agent.running ? "Running" : agent.backend || undefined,
          badgeTone: agent.running ? "active" : "muted",
        };
      }
      case "app": {
        const app = effectiveSource
          ? fleetAppsQuery.data
              ?.find((m) => m.id === effectiveSource)
              ?.apps.find((a) => a.id === adiRef.id)
          : localAppsQuery.data?.find((a) => a.id === adiRef.id);
        if (!app) return null;
        const badge = app.neverStarted
          ? "Not started"
          : app.running !== undefined
            ? app.running
              ? "Running"
              : "Stopped"
            : undefined;
        return {
          title: app.name,
          subtitle: [app.host, app.description].filter(Boolean).join(" · ") || app.id,
          badge,
          badgeTone: app.running ? "success" : "muted",
        };
      }
      case "file":
        return null;
    }
  }, [
    adiRef,
    effectiveSource,
    tasksQuery.data,
    chat,
    customChatsQuery.data,
    knowledgeNotesQuery.data,
    knowledgeBasesQuery.data,
    agentsQuery.data,
    localAppsQuery.data,
    fleetAppsQuery.data,
  ]);

  return (
    <ResourceBlockView
      adiRef={adiRef}
      source={source}
      display={display}
      live={live}
      className={className}
      containerRef={containerRef}
    />
  );
}

/**
 * Standalone custom block card for `![[kind:target|Label]]` embeds and standalone
 * `[[kind:target|Label]]` lines in Markdown. Resolves live metadata lazily via React Query
 * when mounted inside a `QueryClientProvider`, and gracefully falls back to static metadata.
 */
export function ResourceBlock({
  adiRef,
  source,
  className,
}: {
  adiRef: AdiRef;
  source?: string;
  className?: string;
}) {
  const queryClient = useContext(QueryClientContext);
  const display = describeAdiRef(adiRef, source);

  if (!queryClient || adiRef.kind === "file") {
    return (
      <ResourceBlockView adiRef={adiRef} source={source} display={display} className={className} />
    );
  }

  return (
    <LiveResourceBlock adiRef={adiRef} source={source} display={display} className={className} />
  );
}

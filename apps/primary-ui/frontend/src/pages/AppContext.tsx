import { useEffect, useMemo, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Activity,
  ArrowLeft,
  ArrowUpRight,
  BookOpen,
  Check,
  Clock,
  Copy,
  ExternalLink,
  FolderCode,
  LayoutGrid,
  ListTree,
  LoaderCircle,
  MessageSquare,
  RefreshCw,
} from "lucide-react";
import { Link, useParams, useSearchParams } from "react-router-dom";

import { Button, cn } from "@design-system/ui";

import {
  ConversationCommentCard,
  InlineAgentComposer,
  useSourceAgents,
  type EntityConversationSummary,
} from "../components/EntityActivityFeed";
import { AppTileIcon } from "../components/home/AppTile";
import { TaskStatusIcon } from "../components/tasks/TaskStatusIcon";
import { copyAdiRef, formatAdiRef, type AppAdiRef } from "../lib/adi-refs";
import { getConversationIndex, savedConversationIndex, type Conversation } from "../lib/app-chat";
import { newChatHref } from "../lib/app-chat-model";
import {
  APP_LAST_OPENED_KEY,
  APP_OPENED_EVENT,
  appContextHref,
  computeAppProgressContext,
  readAppsLastOpened,
  recordAppOpened,
} from "../lib/app-context";
import { filesHref } from "../lib/files";
import { setFilesSource } from "../lib/files-source";
import {
  getFleetMachines,
  getLocalApps,
  savedFleetMachines,
  savedLocalApps,
  type HomeApp,
} from "../lib/home-apps";
import { knowledgeKey, loadKnowledge } from "../lib/knowledge";
import { setKnowledgeSource } from "../lib/knowledge-source";
import {
  formatFullTimestamp,
  formatRelativeAge,
  formatTimelineStamp,
  loadTasksWorkspace,
  tasksWorkspaceKey,
  uiStatusOf,
} from "../lib/tasks";
import { setTasksSource } from "../lib/tasks-source";

const appConversationsKey = (source: string | undefined) =>
  ["app-context-conversations", source ?? ""] as const;

function toSummary(conv: Conversation): EntityConversationSummary {
  return {
    agent: conv.agent,
    run_id: conv.runId,
    title: conv.title,
    preview: conv.message,
    last_activity: conv.lastActivity,
    running: conv.running,
  };
}

function useAllCatalogApps() {
  const [saved] = useState(() => ({ local: savedLocalApps(), fleet: savedFleetMachines() }));
  const local = useQuery({
    queryKey: ["home-apps", "local"],
    queryFn: ({ signal }) => getLocalApps(signal),
    staleTime: 30_000,
    retry: false,
    initialData: saved.local?.data,
    initialDataUpdatedAt: saved.local?.savedAt,
  });
  const fleet = useQuery({
    queryKey: ["home-apps", "fleet"],
    queryFn: ({ signal }) => getFleetMachines(signal),
    staleTime: 30_000,
    retry: false,
    initialData: saved.fleet?.data,
    initialDataUpdatedAt: saved.fleet?.savedAt,
  });

  const apps = useMemo<HomeApp[]>(() => {
    const localList = local.data ?? [];
    const remoteList = (fleet.data ?? []).flatMap((m) => m.apps);
    return [...localList, ...remoteList];
  }, [local.data, fleet.data]);

  return {
    apps,
    isLoading: (local.isPending && !local.data) || (fleet.isPending && !fleet.data),
  };
}

function AppCenterCard({
  app,
  source,
  lastOpenedAt,
  onOpened,
}: {
  app: HomeApp;
  source?: string;
  lastOpenedAt?: number;
  onOpened: (appKey: string) => void;
}) {
  const href = appContextHref(app.id, source);

  return (
    <div
      data-slot="app-progress-card"
      data-app-id={app.id}
      className="border-border bg-card/50 hover:border-foreground/20 flex flex-col gap-3 rounded-xl border p-4 transition-colors"
    >
      <div className="flex items-start gap-3">
        <Link
          to={href}
          onClick={() => onOpened(app.key)}
          className="bg-muted flex size-11 shrink-0 items-center justify-center rounded-xl"
        >
          <AppTileIcon
            name={app.name}
            icon={app.icon}
            iconUrl={app.iconUrl}
            fallbackIconUrl={app.fallbackIconUrl}
            compact
          />
        </Link>
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <Link
              to={href}
              onClick={() => onOpened(app.key)}
              className="text-foreground truncate text-sm font-semibold hover:underline"
            >
              {app.name}
            </Link>
            {app.running !== undefined && (
              <span
                className={cn(
                  "inline-flex size-2 shrink-0 rounded-full",
                  app.running ? "bg-emerald-500" : "bg-muted-foreground/40",
                )}
                title={app.running ? "Service running" : "Service stopped"}
              />
            )}
            {source && (
              <span className="text-muted-foreground bg-muted rounded px-1.5 py-0.5 font-mono text-[10px]">
                @{source}
              </span>
            )}
          </div>
          {app.description ? (
            <p className="text-muted-foreground mt-0.5 line-clamp-1 text-xs">{app.description}</p>
          ) : (
            <p className="text-muted-foreground mt-0.5 truncate font-mono text-[11px]">{app.id}</p>
          )}
        </div>
        {app.href && (
          <a
            href={app.href}
            target={app.href.startsWith("/") ? undefined : "_blank"}
            rel={app.href.startsWith("/") ? undefined : "noopener noreferrer"}
            aria-label={`Open ${app.name}`}
            title={`Open ${app.name}`}
            onClick={() => onOpened(app.key)}
            onAuxClick={(event) => {
              if (event.button === 1) onOpened(app.key);
            }}
            className="text-muted-foreground hover:bg-muted hover:text-foreground inline-flex size-7 shrink-0 items-center justify-center rounded-md transition-colors"
          >
            <ExternalLink aria-hidden="true" className="size-3.5" />
          </a>
        )}
      </div>

      {/* Last opened footer */}
      <div className="text-muted-foreground flex items-center justify-between gap-2 pt-0.5 text-xs">
        {lastOpenedAt ? (
          <span
            className="inline-flex items-center gap-1.5 text-[11px]"
            title={formatFullTimestamp(lastOpenedAt)}
          >
            <Clock aria-hidden="true" className="size-3 shrink-0 opacity-75" />
            {(() => {
              const age = formatRelativeAge(lastOpenedAt);
              return age === "now" ? "Opened just now" : `Last opened ${age} ago`;
            })()}
          </span>
        ) : (
          <span />
        )}
        <Link
          to={href}
          onClick={() => onOpened(app.key)}
          className="text-foreground inline-flex items-center gap-1 text-xs font-medium hover:underline"
        >
          Details
          <ArrowUpRight aria-hidden="true" className="size-3" />
        </Link>
      </div>
    </div>
  );
}

function AppsOverview() {
  const { apps, isLoading } = useAllCatalogApps();
  const [search, setSearch] = useState("");
  const [lastOpened, setLastOpened] = useState<Record<string, number>>(() => readAppsLastOpened());

  useEffect(() => {
    document.title = "App Center — ADI";
  }, []);

  useEffect(() => {
    const refresh = () => setLastOpened(readAppsLastOpened());
    const onStorage = (event: StorageEvent) => {
      if (!event.key || event.key === APP_LAST_OPENED_KEY) refresh();
    };
    const onVisible = () => {
      if (document.visibilityState === "visible") refresh();
    };
    window.addEventListener("storage", onStorage);
    window.addEventListener("focus", refresh);
    window.addEventListener(APP_OPENED_EVENT, refresh);
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      window.removeEventListener("storage", onStorage);
      window.removeEventListener("focus", refresh);
      window.removeEventListener(APP_OPENED_EVENT, refresh);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, []);

  const visibleApps = useMemo(() => {
    const q = search.trim().toLowerCase();
    const filtered = q
      ? apps.filter(
          (app) =>
            app.name.toLowerCase().includes(q) ||
            app.id.toLowerCase().includes(q) ||
            app.description.toLowerCase().includes(q) ||
            app.source.toLowerCase().includes(q),
        )
      : apps;
    return [...filtered].sort((a, b) => {
      const aTime = lastOpened[a.key] ?? 0;
      const bTime = lastOpened[b.key] ?? 0;
      if (aTime !== bTime) return bTime - aTime;
      return a.name.localeCompare(b.name);
    });
  }, [apps, search, lastOpened]);

  const handleOpened = (appKey: string) => {
    const now = Date.now();
    recordAppOpened(appKey, now);
    setLastOpened((prev) => ({ ...prev, [appKey]: now }));
  };

  return (
    <main
      data-slot="apps-overview"
      aria-label="App Center"
      className="flex h-full min-h-0 flex-1 flex-col overflow-y-auto"
    >
      <div className="mx-auto flex w-full max-w-6xl flex-col gap-5 px-4 py-5 sm:px-6">
        <header className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2.5">
            <Button asChild variant="ghost" size="icon" className="size-8">
              <Link to="/" aria-label="Back to Home">
                <ArrowLeft aria-hidden="true" className="size-4" />
              </Link>
            </Button>
            <div>
              <h1 className="flex items-center gap-2 text-lg font-semibold tracking-tight">
                <LayoutGrid aria-hidden="true" className="size-4.5" />
                App Center
              </h1>
              <p className="text-muted-foreground text-xs">
                Recently opened apps and workspace context.
              </p>
            </div>
          </div>
          <input
            type="search"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
            placeholder="Filter apps…"
            aria-label="Filter apps"
            className="border-input bg-background focus-visible:ring-ring h-8 w-56 rounded-md border px-2.5 text-xs outline-none focus-visible:ring-2"
          />
        </header>

        {isLoading && visibleApps.length === 0 ? (
          <div className="text-muted-foreground flex items-center gap-2 py-8 text-sm">
            <LoaderCircle aria-hidden="true" className="size-4 motion-safe:animate-spin" />
            Loading apps…
          </div>
        ) : visibleApps.length === 0 ? (
          <div className="border-border text-muted-foreground rounded-xl border border-dashed p-8 text-center text-sm">
            No matching apps found.
          </div>
        ) : (
          <div className="grid grid-cols-1 gap-3.5 sm:grid-cols-2 lg:grid-cols-3">
            {visibleApps.map((app) => (
              <AppCenterCard
                key={app.key}
                app={app}
                source={app.source || undefined}
                lastOpenedAt={lastOpened[app.key]}
                onOpened={handleOpened}
              />
            ))}
          </div>
        )}
      </div>
    </main>
  );
}

export function AppContext() {
  const { appId } = useParams();
  const [searchParams] = useSearchParams();
  const queryClient = useQueryClient();

  if (!appId) {
    return <AppsOverview />;
  }

  const source = searchParams.get("node")?.trim() || undefined;
  return <AppContextWorkspace appId={appId} source={source} queryClient={queryClient} />;
}

function AppContextWorkspace({
  appId,
  source,
  queryClient,
}: {
  appId: string;
  source?: string;
  queryClient: ReturnType<typeof useQueryClient>;
}) {
  const { apps } = useAllCatalogApps();
  const [copiedRef, setCopiedRef] = useState(false);
  const [taskFilter, setTaskFilter] = useState<"open" | "all" | "done">("open");
  const [optimisticConvs, setOptimisticConvs] = useState<EntityConversationSummary[]>([]);

  useEffect(() => {
    setOptimisticConvs([]);
    setCopiedRef(false);
  }, [appId, source]);

  const matchedApp = useMemo<HomeApp>(
    () =>
      apps.find((a) => a.id === appId && (a.source || undefined) === source) ??
      apps.find((a) => a.id === appId) ?? {
        id: appId,
        key: JSON.stringify([source ?? "", appId]),
        name: appId,
        description: "",
        source: source ?? "",
        href: null,
        icon: null,
        iconUrl: null,
      },
    [apps, appId, source],
  );

  useEffect(() => {
    recordAppOpened(matchedApp.key);
  }, [matchedApp.key]);

  useEffect(() => {
    document.title = `${matchedApp.name} — App Center — ADI`;
  }, [matchedApp.name]);

  const { agents, launchableAgents, agentsByName } = useSourceAgents(source);

  const tasksQuery = useQuery({
    queryKey: tasksWorkspaceKey(source),
    queryFn: loadTasksWorkspace(source),
    staleTime: 15_000,
    refetchInterval: 20_000,
    retry: false,
  });

  const conversationsQuery = useQuery({
    queryKey: appConversationsKey(source),
    queryFn: ({ signal }) => getConversationIndex(signal, source, { limit: 200 }),
    staleTime: 10_000,
    refetchInterval: 10_000,
    retry: false,
    initialData: () => savedConversationIndex(source, {})?.data,
    initialDataUpdatedAt: () => savedConversationIndex(source, {})?.savedAt,
  });

  const knowledgeQuery = useQuery({
    queryKey: knowledgeKey(source),
    queryFn: loadKnowledge(source),
    staleTime: 30_000,
    retry: false,
  });

  const ctx = useMemo(
    () =>
      computeAppProgressContext({
        app: matchedApp,
        projects: tasksQuery.data?.projects ?? [],
        tasks: tasksQuery.data?.tasks ?? [],
        conversations: conversationsQuery.data?.conversations ?? [],
        agents,
        knowledgeBases: knowledgeQuery.data?.bases ?? [],
      }),
    [
      matchedApp,
      tasksQuery.data?.projects,
      tasksQuery.data?.tasks,
      conversationsQuery.data?.conversations,
      agents,
      knowledgeQuery.data?.bases,
    ],
  );

  const appRef: AppAdiRef = useMemo(
    () => ({
      kind: "app",
      id: matchedApp.id,
      ...(source ? { source } : {}),
      label: matchedApp.name,
    }),
    [matchedApp.id, matchedApp.name, source],
  );

  const newChatUrl = newChatHref(ctx.preferredAgent ?? "", source, `${formatAdiRef(appRef)} `);

  // Merge optimistic just-started conversations into running list (deduplicated).
  const runningSummaries = useMemo(() => {
    const map = new Map<string, EntityConversationSummary>();
    for (const c of optimisticConvs) {
      map.set(`${c.agent}:${c.run_id}`, c);
    }
    for (const c of ctx.runningConversations) {
      map.set(`${c.agent}:${c.runId}`, toSummary(c));
    }
    return [...map.values()].sort((a, b) => b.last_activity - a.last_activity);
  }, [ctx.runningConversations, optimisticConvs]);

  const recentSummaries = useMemo(() => {
    const runningKeys = new Set(runningSummaries.map((c) => `${c.agent}:${c.run_id}`));
    return ctx.recentConversations
      .filter((c) => !runningKeys.has(`${c.agent}:${c.runId}`))
      .map(toSummary);
  }, [ctx.recentConversations, runningSummaries]);

  const filteredTasks = useMemo(() => {
    if (taskFilter === "all") return ctx.tasks.tasks;
    if (taskFilter === "done") {
      return ctx.tasks.tasks.filter((t) => uiStatusOf(t) === "done");
    }
    return ctx.tasks.tasks.filter((t) => {
      const s = uiStatusOf(t);
      return s === "open" || s === "blocked";
    });
  }, [ctx.tasks.tasks, taskFilter]);

  const refreshing = tasksQuery.isFetching || conversationsQuery.isFetching;

  function handleRefresh() {
    void queryClient.invalidateQueries({ queryKey: tasksWorkspaceKey(source) });
    void queryClient.invalidateQueries({ queryKey: appConversationsKey(source) });
    void queryClient.invalidateQueries({ queryKey: knowledgeKey(source) });
  }

  return (
    <main
      data-slot="app-context-page"
      data-app-id={matchedApp.id}
      aria-label={`${matchedApp.name} context and progress`}
      className="flex h-full min-h-0 flex-1 flex-col overflow-y-auto"
    >
      <div className="mx-auto flex w-full max-w-6xl flex-col gap-5 px-4 py-5 sm:px-6">
        {/* Header */}
        <header className="flex flex-wrap items-center justify-between gap-3 border-b pb-4">
          <div className="flex min-w-0 items-center gap-3">
            <Button asChild variant="ghost" size="icon" className="size-8 shrink-0">
              <Link to="/apps" aria-label="Back to App Center">
                <ArrowLeft aria-hidden="true" className="size-4" />
              </Link>
            </Button>
            <div className="bg-muted flex size-11 shrink-0 items-center justify-center rounded-xl">
              <AppTileIcon
                name={matchedApp.name}
                icon={matchedApp.icon}
                iconUrl={matchedApp.iconUrl}
                fallbackIconUrl={matchedApp.fallbackIconUrl}
                compact
              />
            </div>
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <h1 className="truncate text-lg font-semibold tracking-tight">{matchedApp.name}</h1>
                {matchedApp.running !== undefined && (
                  <span
                    className={cn(
                      "inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium",
                      matchedApp.running
                        ? "bg-emerald-500/12 text-emerald-600 dark:text-emerald-400"
                        : "bg-muted text-muted-foreground",
                    )}
                  >
                    <span
                      className={cn(
                        "size-1.5 rounded-full",
                        matchedApp.running ? "bg-emerald-500" : "bg-muted-foreground/50",
                      )}
                    />
                    {matchedApp.running ? "Running" : "Stopped"}
                  </span>
                )}
                {source && (
                  <span className="bg-muted text-muted-foreground rounded-md px-1.5 py-0.5 font-mono text-[11px]">
                    @{source}
                  </span>
                )}
                {ctx.primaryProject && (
                  <span className="bg-muted text-muted-foreground rounded-md px-1.5 py-0.5 text-[11px]">
                    Project: {ctx.primaryProject.name}
                  </span>
                )}
              </div>
              {matchedApp.description ? (
                <p className="text-muted-foreground mt-0.5 truncate text-xs">
                  {matchedApp.description}
                </p>
              ) : (
                <p className="text-muted-foreground mt-0.5 font-mono text-xs">{matchedApp.id}</p>
              )}
            </div>
          </div>

          <div className="flex shrink-0 flex-wrap items-center gap-1.5">
            <Button
              type="button"
              variant="ghost"
              size="icon"
              className="size-8"
              aria-label="Copy app reference"
              title={
                copiedRef ? "Copied app reference" : `Copy app reference: ${formatAdiRef(appRef)}`
              }
              onClick={() => {
                void copyAdiRef(appRef).then((ok) => {
                  if (ok) {
                    setCopiedRef(true);
                    window.setTimeout(() => setCopiedRef(false), 1800);
                  }
                });
              }}
            >
              {copiedRef ? (
                <Check aria-hidden="true" className="size-4 text-emerald-500" />
              ) : (
                <Copy aria-hidden="true" className="size-4" />
              )}
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="icon"
              className="size-8"
              aria-label="Refresh app progress"
              onClick={handleRefresh}
            >
              <RefreshCw
                aria-hidden="true"
                className={cn("size-4", refreshing && "motion-safe:animate-spin")}
              />
            </Button>
            <Button asChild variant="outline" size="sm" className="h-8 gap-1.5 text-xs">
              <Link
                to={filesHref(`dashboards/${matchedApp.id}`)}
                onClick={() => setFilesSource(source)}
              >
                <FolderCode aria-hidden="true" className="size-3.5" />
                Files
              </Link>
            </Button>
            {matchedApp.href && (
              <Button asChild size="sm" className="h-8 gap-1.5 text-xs">
                <a
                  href={matchedApp.href}
                  target={matchedApp.href.startsWith("/") ? undefined : "_blank"}
                  rel={matchedApp.href.startsWith("/") ? undefined : "noopener noreferrer"}
                  onClick={() => recordAppOpened(matchedApp.key)}
                >
                  Open App
                  <ExternalLink aria-hidden="true" className="size-3.5" />
                </a>
              </Button>
            )}
          </div>
        </header>

        {/* Progress Summary Strip */}
        <section
          aria-label="App progress summary"
          className="grid grid-cols-2 gap-3 lg:grid-cols-4"
        >
          <div className="border-border bg-card/50 flex flex-col gap-1 rounded-xl border p-3.5">
            <span className="text-muted-foreground flex items-center gap-1.5 text-xs">
              <Activity aria-hidden="true" className="size-3.5" />
              Running now
            </span>
            <div className="flex items-baseline gap-2">
              <span className="font-mono text-xl font-semibold tabular-nums">
                {runningSummaries.length}
              </span>
              {runningSummaries.length > 0 ? (
                <span className="inline-flex items-center gap-1 text-xs font-medium text-[#E8532A]">
                  <span className="size-1.5 rounded-full bg-[#E8532A] motion-safe:animate-pulse" />
                  active
                </span>
              ) : (
                <span className="text-muted-foreground text-xs">idle</span>
              )}
            </div>
          </div>

          <div className="border-border bg-card/50 flex flex-col gap-1.5 rounded-xl border p-3.5">
            <div className="flex items-center justify-between text-xs">
              <span className="text-muted-foreground flex items-center gap-1.5">
                <ListTree aria-hidden="true" className="size-3.5" />
                Tasks progress
              </span>
              <span className="font-mono text-[11px] font-medium tabular-nums">
                {ctx.tasks.percent}%
              </span>
            </div>
            <div className="bg-muted h-1.5 w-full overflow-hidden rounded-full">
              <div
                className="bg-primary h-full rounded-full transition-all"
                style={{ width: `${ctx.tasks.percent}%` }}
              />
            </div>
            <span className="text-muted-foreground font-mono text-[11px] tabular-nums">
              {ctx.tasks.done} done · {ctx.tasks.open} open
              {ctx.tasks.blocked > 0 ? ` · ${ctx.tasks.blocked} blocked` : ""}
            </span>
          </div>

          <div className="border-border bg-card/50 flex flex-col gap-1 rounded-xl border p-3.5">
            <span className="text-muted-foreground flex items-center gap-1.5 text-xs">
              <MessageSquare aria-hidden="true" className="size-3.5" />
              Conversations
            </span>
            <div className="flex items-baseline gap-2">
              <span className="font-mono text-xl font-semibold tabular-nums">
                {runningSummaries.length + recentSummaries.length}
              </span>
              {ctx.lastActivity > 0 && (
                <span className="text-muted-foreground text-xs">
                  last {formatTimelineStamp(ctx.lastActivity)}
                </span>
              )}
            </div>
          </div>

          <div className="border-border bg-card/50 flex flex-col gap-1 rounded-xl border p-3.5">
            <span className="text-muted-foreground flex items-center gap-1.5 text-xs">
              <BookOpen aria-hidden="true" className="size-3.5" />
              Knowledge
            </span>
            <div className="flex items-baseline gap-2">
              <span className="font-mono text-xl font-semibold tabular-nums">{ctx.totalNotes}</span>
              <span className="text-muted-foreground text-xs">
                {ctx.knowledgeBases.length} {ctx.knowledgeBases.length === 1 ? "base" : "bases"}
              </span>
            </div>
          </div>
        </section>

        {/* Main Workspace: Left = Running & Recent Conversations + @agent Composer, Right = Tasks & Knowledge */}
        <div className="grid grid-cols-1 items-start gap-6 lg:grid-cols-[minmax(0,1.45fr)_minmax(0,1fr)]">
          {/* Left: Comment-like Agent Activity & Progress Stream */}
          <section
            data-region="app-conversations"
            aria-label="App agent conversations"
            className="flex flex-col gap-3.5"
          >
            <div className="text-muted-foreground flex items-center gap-2">
              <MessageSquare aria-hidden="true" className="size-3.5" />
              <h2 className="text-sm font-medium text-foreground">
                Agent Progress & Conversations
              </h2>
              <Link
                to={newChatUrl}
                className="text-muted-foreground hover:text-foreground hover:bg-muted/60 ml-auto inline-flex h-7 items-center gap-1 rounded-md px-2 text-xs transition-colors"
                title="Open a full-page chat prefilled with this app"
              >
                Open in Chats
                <ArrowUpRight aria-hidden="true" className="size-3" />
              </Link>
            </div>

            <InlineAgentComposer
              resetKey={`${source ?? ""}:${matchedApp.id}`}
              entityRef={appRef}
              source={source}
              agents={agents}
              launchableAgents={launchableAgents}
              preferredAgent={ctx.preferredAgent}
              preferredBadgeLabel="Project"
              inputLabel={`Ask an agent about ${matchedApp.name}`}
              placeholderForAgent={(agent) =>
                agent
                  ? `@${agent} check progress or start work on ${matchedApp.name}…`
                  : `Type @agent and ask about ${matchedApp.name}…`
              }
              dataSlot="app-comment-composer"
              menuPlacement="below"
              onStarted={(conv) => {
                setOptimisticConvs((prev) => [
                  conv,
                  ...prev.filter((c) => !(c.agent === conv.agent && c.run_id === conv.run_id)),
                ]);
                void queryClient.invalidateQueries({ queryKey: appConversationsKey(source) });
              }}
            />

            {runningSummaries.length > 0 && (
              <div className="flex flex-col gap-2">
                <h3 className="flex items-center gap-1.5 text-xs font-medium text-[#E8532A]">
                  <span className="size-1.5 rounded-full bg-[#E8532A] motion-safe:animate-pulse" />
                  Running now ({runningSummaries.length})
                </h3>
                {runningSummaries.map((conv) => (
                  <ConversationCommentCard
                    key={`running:${conv.agent}:${conv.run_id}`}
                    conv={conv}
                    agent={agentsByName.get(conv.agent)}
                    source={source}
                    dataSlot="app-conversation-link"
                  />
                ))}
              </div>
            )}

            {recentSummaries.length > 0 ? (
              <div className="flex flex-col gap-2">
                {runningSummaries.length > 0 && (
                  <h3 className="text-muted-foreground text-xs font-medium">
                    Recent conversations ({recentSummaries.length})
                  </h3>
                )}
                {recentSummaries.slice(0, 15).map((conv) => (
                  <ConversationCommentCard
                    key={`recent:${conv.agent}:${conv.run_id}`}
                    conv={conv}
                    agent={agentsByName.get(conv.agent)}
                    source={source}
                    dataSlot="app-conversation-link"
                  />
                ))}
              </div>
            ) : (
              runningSummaries.length === 0 && (
                <div className="border-border text-muted-foreground rounded-xl border border-dashed px-4 py-6 text-center text-xs">
                  No agent conversations linked to {matchedApp.name} yet. Ask an agent above to
                  start tracking work here.
                </div>
              )
            )}
          </section>

          {/* Right: Tasks Progress + Knowledge Context */}
          <aside className="flex flex-col gap-5">
            {/* Tasks Progress */}
            <section
              data-region="app-tasks"
              aria-label="App tasks"
              className="border-border bg-card/40 flex flex-col gap-3 rounded-xl border p-4"
            >
              <div className="flex items-center justify-between gap-2">
                <h2 className="flex items-center gap-1.5 text-sm font-medium">
                  <ListTree aria-hidden="true" className="text-muted-foreground size-3.5" />
                  Tasks
                  <span className="text-muted-foreground font-mono text-xs tabular-nums">
                    ({ctx.tasks.done}/{ctx.tasks.activeTotal})
                  </span>
                </h2>
                <Link
                  to="/tasks"
                  onClick={() => setTasksSource(source)}
                  className="text-muted-foreground hover:text-foreground inline-flex items-center gap-0.5 text-xs hover:underline"
                >
                  All tasks
                  <ArrowUpRight aria-hidden="true" className="size-3" />
                </Link>
              </div>

              <div className="flex items-center gap-1">
                {(["open", "all", "done"] as const).map((tab) => (
                  <button
                    key={tab}
                    type="button"
                    onClick={() => setTaskFilter(tab)}
                    className={cn(
                      "rounded-md px-2 py-1 text-xs font-medium capitalize transition-colors",
                      taskFilter === tab
                        ? "bg-foreground/10 text-foreground"
                        : "text-muted-foreground hover:bg-muted/60 hover:text-foreground",
                    )}
                  >
                    {tab}
                  </button>
                ))}
              </div>

              {filteredTasks.length > 0 ? (
                <div className="divide-border flex flex-col divide-y">
                  {filteredTasks.slice(0, 12).map((task) => {
                    const status = uiStatusOf(task);
                    return (
                      <Link
                        key={task.id}
                        to={`/tasks/${encodeURIComponent(task.id)}`}
                        onClick={() => setTasksSource(source)}
                        className="hover:bg-muted/40 -mx-2 flex items-center gap-2 rounded-md px-2 py-2 text-xs transition-colors"
                      >
                        <TaskStatusIcon status={status} size="sm" />
                        <span
                          className={cn(
                            "min-w-0 flex-1 truncate",
                            status === "done" || status === "archived"
                              ? "text-muted-foreground line-through"
                              : "text-foreground font-medium",
                          )}
                        >
                          {task.title}
                        </span>
                        <span className="text-muted-foreground shrink-0 font-mono text-[11px]">
                          {task.id}
                        </span>
                      </Link>
                    );
                  })}
                </div>
              ) : (
                <p className="text-muted-foreground py-2 text-xs">
                  {taskFilter === "open"
                    ? "No open tasks for this app."
                    : "No tasks linked to this app yet."}
                </p>
              )}
            </section>

            {/* Knowledge Bases */}
            <section
              data-region="app-knowledge"
              aria-label="App knowledge"
              className="border-border bg-card/40 flex flex-col gap-3 rounded-xl border p-4"
            >
              <div className="flex items-center justify-between gap-2">
                <h2 className="flex items-center gap-1.5 text-sm font-medium">
                  <BookOpen aria-hidden="true" className="text-muted-foreground size-3.5" />
                  Knowledge
                </h2>
                <Link
                  to="/knowledge"
                  onClick={() => setKnowledgeSource(source)}
                  className="text-muted-foreground hover:text-foreground inline-flex items-center gap-0.5 text-xs hover:underline"
                >
                  Open Knowledge
                  <ArrowUpRight aria-hidden="true" className="size-3" />
                </Link>
              </div>

              {ctx.knowledgeBases.length > 0 ? (
                <div className="divide-border flex flex-col divide-y">
                  {ctx.knowledgeBases.map((base) => (
                    <Link
                      key={base.id}
                      to={`/knowledge?base=${encodeURIComponent(base.id)}`}
                      onClick={() => setKnowledgeSource(source)}
                      className="hover:bg-muted/40 -mx-2 flex items-center justify-between gap-2 rounded-md px-2 py-2 text-xs transition-colors"
                    >
                      <div className="min-w-0">
                        <div className="text-foreground truncate font-medium">{base.name}</div>
                        <div className="text-muted-foreground truncate font-mono text-[11px]">
                          {base.id}
                        </div>
                      </div>
                      <span className="text-muted-foreground shrink-0 font-mono text-[11px] tabular-nums">
                        {base.notes} {base.notes === 1 ? "note" : "notes"}
                      </span>
                    </Link>
                  ))}
                </div>
              ) : (
                <p className="text-muted-foreground py-1 text-xs">
                  No project knowledge bases linked yet.
                </p>
              )}
            </section>
          </aside>
        </div>
      </div>
    </main>
  );
}

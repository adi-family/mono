import { useEffect, useMemo, useRef, useState } from "react";
import { useQuery, useQueryClient, type QueryFunctionContext } from "@tanstack/react-query";
import {
  Activity,
  Archive,
  ArrowLeft,
  ArrowRightLeft,
  ArrowUpRight,
  BookOpen,
  Check,
  Clock,
  Copy,
  ExternalLink,
  FolderCode,
  History,
  LayoutGrid,
  ListTree,
  LoaderCircle,
  MessageSquare,
  MoreHorizontal,
  Play,
  Plus,
  RefreshCw,
  RotateCcw,
  Square,
  Store,
  Trash2,
} from "lucide-react";
import { Link, useNavigate, useParams, useSearchParams } from "react-router-dom";

import { Button, cn } from "@design-system/ui";

import { PageLoader } from "../components/PageLoader";

import {
  ConversationCommentCard,
  InlineAgentComposer,
  useSourceAgents,
  type EntityConversationSummary,
} from "../components/EntityActivityFeed";
import { AppTileIcon } from "../components/home/AppTile";
import { TaskBodyState } from "../components/tasks/TasksStateViews";
import { TaskStatusIcon } from "../components/tasks/TaskStatusIcon";
import { useTaskBodies } from "../components/tasks/useTaskBody";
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
  archiveDashboardApp,
  createDashboardApp,
  deleteDashboardApp,
  getAllDashboards,
  getDashboardTemplates,
  getFleetMachines,
  getLocalApps,
  savedFleetMachines,
  savedLocalApps,
  setDashboardAppProject,
  startMarketplaceDashboard,
  transferDashboardApp,
  transferResultMessage,
  unarchiveDashboardApp,
  type DashboardTransferred,
  type HomeApp,
  type TransferMode,
} from "../lib/home-apps";
import { knowledgeKey, loadKnowledge } from "../lib/knowledge";
import { setKnowledgeSource } from "../lib/knowledge-source";
import { loadUsers, usersKey } from "../lib/users";
import {
  DEFAULT_ARCHIVED_MAX_AGE_DAYS,
  DEFAULT_DONE_MAX_AGE_DAYS,
  filterTasksByDefaultAge,
  formatFullTimestamp,
  formatRelativeAge,
  formatTimelineStamp,
  loadTasksWorkspace,
  taskBodiesKey,
  tasksWorkspaceKey,
  uiStatusOf,
  type TaskRow,
} from "../lib/tasks";
import { setTasksSource } from "../lib/tasks-source";

const RECENT_CONVS_PAGE_SIZE = 15;
const TASKS_PAGE_SIZE = 12;

const appConversationsKey = (source: string | undefined) =>
  ["app-context-conversations", source ?? ""] as const;

const fullDashboardsKey = (source: string | undefined) =>
  ["apps-catalog-full", source ?? ""] as const;

/**
 * Lists a machine's apps, archived ones included. The /apps pages list this machine's only here,
 * so that answer is also put where Home, the command palette and the app pickers look for it.
 */
const loadFullDashboards =
  (source?: string) =>
  async ({ client, signal }: QueryFunctionContext) => {
    const full = await getAllDashboards(source, signal);
    if (!source) client.setQueryData(["home-apps", "local"], full.active);
    return full;
  };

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

function isAppArchived(app: HomeApp): boolean {
  return app.archivedAt != null && !app.neverStarted;
}

export function useAllCatalogApps(remoteSource?: string) {
  const [saved] = useState(() => ({ local: savedLocalApps(), fleet: savedFleetMachines() }));
  // Only for the saved first paint: localFull reads the same endpoint.
  const local = useQuery({
    queryKey: ["home-apps", "local"],
    queryFn: ({ signal }) => getLocalApps(signal),
    enabled: false,
    retry: false,
    initialData: saved.local?.data,
    initialDataUpdatedAt: saved.local?.savedAt,
  });
  const localFull = useQuery({
    queryKey: fullDashboardsKey(undefined),
    queryFn: loadFullDashboards(undefined),
    staleTime: 15_000,
    refetchInterval: 15_000,
    retry: false,
  });
  const remoteFull = useQuery({
    queryKey: fullDashboardsKey(remoteSource),
    // Without a remoteSource this has localFull's key, and a refetch runs the queryFn set last, so
    // the two must be the same.
    queryFn: loadFullDashboards(remoteSource),
    enabled: Boolean(remoteSource),
    staleTime: 15_000,
    refetchInterval: 15_000,
    retry: false,
  });
  const fleet = useQuery({
    queryKey: ["home-apps", "fleet"],
    queryFn: ({ signal }) => getFleetMachines(signal),
    staleTime: 15_000,
    refetchInterval: 15_000,
    retry: false,
    initialData: saved.fleet?.data,
    initialDataUpdatedAt: saved.fleet?.savedAt,
  });

  const activeApps = useMemo<HomeApp[]>(() => {
    const localList = localFull.data?.active ?? local.data ?? [];
    const remoteList = (fleet.data ?? []).flatMap((m) => m.apps);
    return [...localList, ...remoteList];
  }, [localFull.data?.active, local.data, fleet.data]);

  const archivedApps = useMemo<HomeApp[]>(() => {
    const list: HomeApp[] = [...(localFull.data?.archived ?? [])];
    if (remoteSource && remoteFull.data?.archived) {
      list.push(...remoteFull.data.archived);
    }
    return list;
  }, [localFull.data?.archived, remoteSource, remoteFull.data?.archived]);

  const remoteDetailedApps = useMemo<HomeApp[]>(() => {
    if (!remoteSource || !remoteFull.data) return [];
    return [...remoteFull.data.active, ...remoteFull.data.archived];
  }, [remoteSource, remoteFull.data]);

  const machines = useMemo(() => {
    const set = new Set<string>();
    for (const m of fleet.data ?? []) {
      if (m.apps.length > 0) set.add(m.id);
    }
    return [...set].sort();
  }, [fleet.data]);

  const isLoading =
    (!local.data && localFull.isPending) ||
    (fleet.isPending && !fleet.data) ||
    (Boolean(remoteSource) && remoteFull.isPending && !fleet.data);

  const isFetching =
    local.isFetching || localFull.isFetching || fleet.isFetching || remoteFull.isFetching;

  return {
    apps: activeApps,
    archivedApps,
    remoteDetailedApps,
    machines,
    isLoading,
    isFetching,
  };
}

function CreateAppDialog({
  onClose,
  onCreated,
}: {
  onClose: () => void;
  onCreated: (app: { id: string; name: string }) => void;
}) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [project, setProject] = useState("");
  const [template, setTemplate] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const templatesQuery = useQuery({
    queryKey: ["dashboard-templates"],
    queryFn: ({ signal }) => getDashboardTemplates(undefined, signal),
    staleTime: 60_000,
    retry: false,
  });

  const projectsQuery = useQuery({
    queryKey: tasksWorkspaceKey(undefined),
    queryFn: loadTasksWorkspace(undefined),
    staleTime: 30_000,
    retry: false,
  });

  useEffect(() => {
    const dialog = dialogRef.current;
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    dialog?.showModal();
    return () => {
      dialog?.close();
      if (previous?.isConnected) previous.focus({ preventScroll: true });
    };
  }, []);

  const templates = templatesQuery.data ?? [];
  const projects = (projectsQuery.data?.projects ?? []).filter((p) => !p.archived_at);

  async function handleSubmit(event: React.FormEvent) {
    event.preventDefault();
    if (busy) return;
    if (!name.trim()) {
      setError("App name is required.");
      return;
    }
    setBusy(true);
    setError("");
    try {
      const created = await createDashboardApp({
        name: name.trim(),
        description: description.trim() || undefined,
        project: project || undefined,
        template: template || undefined,
      });
      onCreated(created);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not create app.");
      setBusy(false);
    }
  }

  const inputClass =
    "border-input bg-background focus-visible:ring-ring/50 w-full rounded-md border px-3 py-2 text-sm outline-none focus-visible:ring-2";

  return (
    <dialog
      ref={dialogRef}
      data-slot="create-app-dialog"
      aria-label="Create app"
      onCancel={(event) => {
        event.preventDefault();
        if (!busy) onClose();
      }}
      className="bg-popover text-popover-foreground fixed top-1/2 left-1/2 m-0 max-h-[90dvh] w-[calc(100vw-2rem)] max-w-md -translate-x-1/2 -translate-y-1/2 overflow-y-auto rounded-xl border p-6 shadow-xl backdrop:bg-black/50"
    >
      <h2 className="mb-1 text-lg font-semibold">Create app</h2>
      <p className="text-muted-foreground mb-4 text-xs">
        Scaffold a new supervised ADI dashboard app on this machine.
      </p>
      <form onSubmit={(event) => void handleSubmit(event)} className="space-y-3.5">
        <label className="block space-y-1 text-xs">
          <span className="text-muted-foreground font-medium">Name</span>
          <input
            autoFocus
            type="text"
            value={name}
            onChange={(event) => setName(event.target.value)}
            placeholder="e.g. Ops Monitor"
            className={inputClass}
          />
        </label>

        <label className="block space-y-1 text-xs">
          <span className="text-muted-foreground font-medium">Description</span>
          <input
            type="text"
            value={description}
            onChange={(event) => setDescription(event.target.value)}
            placeholder="Short summary (optional)"
            className={inputClass}
          />
        </label>

        <div className="grid gap-3 sm:grid-cols-2">
          <label className="block space-y-1 text-xs">
            <span className="text-muted-foreground font-medium">Template</span>
            <select
              value={template}
              onChange={(event) => setTemplate(event.target.value)}
              className={inputClass}
            >
              <option value="">Default template</option>
              {templates.map((t) => (
                <option key={t.id} value={t.id} disabled={t.missing_requires.length > 0}>
                  {t.label}
                  {t.missing_requires.length > 0
                    ? ` (missing: ${t.missing_requires.join(", ")})`
                    : ""}
                </option>
              ))}
            </select>
          </label>

          <label className="block space-y-1 text-xs">
            <span className="text-muted-foreground font-medium">Project</span>
            <select
              value={project}
              onChange={(event) => setProject(event.target.value)}
              className={inputClass}
            >
              <option value="">Unfiled</option>
              {projects.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </select>
          </label>
        </div>

        {error && (
          <p role="alert" className="text-destructive text-xs">
            {error}
          </p>
        )}

        <div className="flex justify-end gap-2 pt-2">
          <Button
            type="button"
            variant="outline"
            disabled={busy}
            disabledReason="Wait for app creation to finish."
            onClick={onClose}
          >
            Cancel
          </Button>
          <Button type="submit" disabled={busy} disabledReason="Creating app…">
            {busy ? "Creating…" : "Create app"}
          </Button>
        </div>
      </form>
    </dialog>
  );
}

function DeleteAppDialog({
  app,
  busy,
  error,
  onConfirm,
  onClose,
}: {
  app: HomeApp;
  busy: boolean;
  error: string;
  onConfirm: () => void;
  onClose: () => void;
}) {
  const dialogRef = useRef<HTMLDialogElement>(null);

  useEffect(() => {
    const dialog = dialogRef.current;
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    dialog?.showModal();
    return () => {
      dialog?.close();
      if (previous?.isConnected) previous.focus({ preventScroll: true });
    };
  }, []);

  return (
    <dialog
      ref={dialogRef}
      data-slot="delete-app-dialog"
      aria-label={`Delete ${app.name}`}
      onCancel={(event) => {
        event.preventDefault();
        if (!busy) onClose();
      }}
      className="bg-popover text-popover-foreground fixed top-1/2 left-1/2 m-0 max-h-[90dvh] w-[calc(100vw-2rem)] max-w-md -translate-x-1/2 -translate-y-1/2 overflow-y-auto rounded-xl border p-6 shadow-xl backdrop:bg-black/50"
    >
      <h2 className="mb-2 text-lg font-semibold">Delete {app.name}?</h2>
      <p className="text-muted-foreground mb-4 text-sm leading-relaxed">
        This stops its services and permanently removes{" "}
        <code className="bg-muted rounded px-1 py-0.5 font-mono text-xs">dashboards/{app.id}</code>{" "}
        and all its files. This cannot be undone.
      </p>
      {error && (
        <p role="alert" className="text-destructive mb-3 text-xs">
          {error}
        </p>
      )}
      <div className="flex justify-end gap-2">
        <Button
          type="button"
          variant="outline"
          disabled={busy}
          disabledReason="Wait for deletion to finish."
          onClick={onClose}
        >
          Cancel
        </Button>
        <Button
          type="button"
          variant="destructive"
          disabled={busy}
          disabledReason="Deleting app…"
          onClick={onConfirm}
        >
          {busy ? "Deleting…" : "Delete permanently"}
        </Button>
      </div>
    </dialog>
  );
}

function TransferAppDialog({
  app,
  source,
  onTransferred,
  onClose,
}: {
  app: HomeApp;
  source?: string;
  onTransferred: (result: DashboardTransferred) => void;
  onClose: () => void;
}) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const [node, setNode] = useState("");
  const [mode, setMode] = useState<TransferMode>("copy");
  const [deleteLocal, setDeleteLocal] = useState(false);
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [result, setResult] = useState<DashboardTransferred | null>(null);

  const fleetQuery = useQuery({
    queryKey: usersKey(source),
    queryFn: loadUsers(source),
    retry: false,
  });

  useEffect(() => {
    const dialog = dialogRef.current;
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    dialog?.showModal();
    return () => {
      dialog?.close();
      if (previous?.isConnected) previous.focus({ preventScroll: true });
    };
  }, []);

  const nodes = fleetQuery.data?.nodes ?? [];
  const inputClass =
    "border-input bg-background focus-visible:ring-ring/50 w-full rounded-md border px-3 py-2 text-sm outline-none focus-visible:ring-2";

  async function handleSubmit(event: React.FormEvent) {
    event.preventDefault();
    if (busy) return;
    if (!node) {
      setError("Pick a paired machine to transfer to.");
      return;
    }
    if (!password) {
      setError(`${node} needs its password before it will accept a dashboard.`);
      return;
    }
    if (
      mode === "move" &&
      deleteLocal &&
      !window.confirm(
        `Move “${app.name}” to “${node}” and permanently delete the local copy? Once ${node} has it, the local directory and all its files will be removed.`,
      )
    ) {
      return;
    }
    setBusy(true);
    setError("");
    try {
      const done = await transferDashboardApp(
        {
          id: app.id,
          node,
          mode,
          delete_local: mode === "move" && deleteLocal,
          username: username.trim() || undefined,
          password,
        },
        source,
      );
      setPassword("");
      setResult(done);
      onTransferred(done);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not transfer app.");
    } finally {
      setBusy(false);
    }
  }

  const outcome = result ? transferResultMessage(result) : null;

  return (
    <dialog
      ref={dialogRef}
      data-slot="transfer-app-dialog"
      aria-label={`Transfer ${app.name} to machine`}
      onCancel={(event) => {
        event.preventDefault();
        if (!busy) onClose();
      }}
      className="bg-popover text-popover-foreground fixed top-1/2 left-1/2 m-0 max-h-[90dvh] w-[calc(100vw-2rem)] max-w-md -translate-x-1/2 -translate-y-1/2 overflow-y-auto rounded-xl border p-6 shadow-xl backdrop:bg-black/50"
    >
      <h2 className="mb-1 text-lg font-semibold">Transfer “{app.name}”</h2>
      <p className="text-muted-foreground mb-4 text-xs">
        Copy or move this dashboard bundle to a paired fleet machine over the mesh.
      </p>

      {result && outcome ? (
        <div data-slot="transfer-app-result" className="space-y-4">
          <div className="bg-muted/40 rounded-lg border px-3.5 py-3 text-sm">{outcome.summary}</div>
          {outcome.warning && (
            <p
              role="status"
              className="border-amber-500/40 bg-amber-500/10 text-amber-700 dark:text-amber-300 rounded-lg border px-3.5 py-2.5 text-xs leading-relaxed"
            >
              {outcome.warning}
            </p>
          )}
          {result.url && result.granted && (
            <div className="flex items-center justify-between gap-2 rounded-lg border px-3 py-2 text-xs">
              <span className="text-muted-foreground">Remote URL</span>
              <a
                href={result.url}
                target="_blank"
                rel="noopener noreferrer"
                className="text-primary inline-flex items-center gap-1 font-mono hover:underline"
              >
                {result.url}
                <ExternalLink aria-hidden="true" className="size-3" />
              </a>
            </div>
          )}
          <div className="flex justify-end pt-1">
            <Button type="button" onClick={onClose}>
              Done
            </Button>
          </div>
        </div>
      ) : (
        <form onSubmit={(event) => void handleSubmit(event)} className="space-y-3.5">
          <label className="block space-y-1 text-xs">
            <span className="text-muted-foreground font-medium">Destination machine</span>
            <select
              data-slot="transfer-app-node"
              value={node}
              disabled={busy || fleetQuery.isPending}
              onChange={(event) => setNode(event.target.value)}
              className={inputClass}
            >
              <option value="">
                {fleetQuery.isPending ? "Loading paired machines…" : "— pick a paired machine —"}
              </option>
              {nodes.map((n) => (
                <option key={n.petname} value={n.petname}>
                  {n.petname}
                  {n.nickname && n.nickname !== n.petname ? ` (${n.nickname})` : ""}
                </option>
              ))}
            </select>
            {!fleetQuery.isPending && nodes.length === 0 && (
              <span className="text-muted-foreground block pt-1 text-[11px]">
                No paired machines yet — pair one in Settings → Users first.
              </span>
            )}
          </label>

          <div className="space-y-1.5 text-xs">
            <span className="text-muted-foreground font-medium">Transfer mode</span>
            <div className="grid grid-cols-2 gap-2">
              <button
                type="button"
                disabled={busy}
                aria-pressed={mode === "copy"}
                onClick={() => {
                  setMode("copy");
                  setDeleteLocal(false);
                }}
                className={cn(
                  "rounded-lg border px-3 py-2 text-left transition-colors",
                  mode === "copy"
                    ? "border-primary bg-primary/5 text-foreground"
                    : "border-border text-muted-foreground hover:bg-muted/40",
                )}
              >
                <div className="font-medium">Copy</div>
                <div className="text-[11px] opacity-80">Keep local copy running</div>
              </button>
              <button
                type="button"
                disabled={busy}
                aria-pressed={mode === "move"}
                onClick={() => setMode("move")}
                className={cn(
                  "rounded-lg border px-3 py-2 text-left transition-colors",
                  mode === "move"
                    ? "border-primary bg-primary/5 text-foreground"
                    : "border-border text-muted-foreground hover:bg-muted/40",
                )}
              >
                <div className="font-medium">Move</div>
                <div className="text-[11px] opacity-80">Archive local copy after upload</div>
              </button>
            </div>
          </div>

          {mode === "move" && (
            <label className="flex items-start gap-2 rounded-lg border px-3 py-2 text-xs">
              <input
                type="checkbox"
                checked={deleteLocal}
                disabled={busy}
                onChange={(event) => setDeleteLocal(event.target.checked)}
                className="mt-0.5"
              />
              <span>
                <span className="font-medium">Delete local files after transfer</span>
                <span className="text-muted-foreground block text-[11px]">
                  Removes the local directory once the destination confirms receipt. The remote
                  machine’s copy becomes the only one.
                </span>
              </span>
            </label>
          )}

          <div className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_minmax(0,1.4fr)]">
            <label className="block space-y-1 text-xs">
              <span className="text-muted-foreground font-medium">Username (optional)</span>
              <input
                type="text"
                value={username}
                disabled={busy}
                onChange={(event) => setUsername(event.target.value)}
                placeholder="adi"
                className={cn(inputClass, "font-mono")}
              />
            </label>
            <label className="block space-y-1 text-xs">
              <span className="text-muted-foreground font-medium">Node password</span>
              <input
                data-slot="transfer-app-password"
                type="password"
                autoComplete="new-password"
                value={password}
                disabled={busy}
                onChange={(event) => setPassword(event.target.value)}
                placeholder="Printed once when paired"
                className={inputClass}
              />
            </label>
          </div>
          <p className="text-muted-foreground text-[11px]">
            Used for this transfer only — never stored on either machine.
          </p>

          {(error || fleetQuery.isError) && (
            <p role="alert" className="text-destructive text-xs">
              {error ||
                (fleetQuery.error instanceof Error
                  ? fleetQuery.error.message
                  : "Could not load paired machines.")}
            </p>
          )}

          <div className="flex justify-end gap-2 pt-2">
            <Button
              type="button"
              variant="outline"
              disabled={busy}
              disabledReason="Wait for transfer to finish."
              onClick={onClose}
            >
              Cancel
            </Button>
            <Button
              type="submit"
              data-slot="transfer-app-submit"
              disabled={busy || !node || !password}
              disabledReason={
                busy
                  ? "Transferring app bundle…"
                  : !node
                    ? "Pick a destination machine first."
                    : "Enter the destination node's password."
              }
            >
              {busy && <LoaderCircle aria-hidden="true" className="size-3.5 animate-spin" />}
              {busy ? "Transferring…" : mode === "move" ? "Move to machine" : "Copy to machine"}
            </Button>
          </div>
        </form>
      )}
    </dialog>
  );
}

function AppStatusBadge({ app }: { app: HomeApp }) {
  if (isAppArchived(app)) {
    return (
      <span className="bg-muted text-muted-foreground inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium">
        <Archive aria-hidden="true" className="size-3" />
        Archived
      </span>
    );
  }
  if (app.neverStarted) {
    return (
      <span className="bg-amber-500/12 text-amber-700 dark:text-amber-400 inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium">
        <span className="size-1.5 rounded-full bg-amber-500" />
        Not started
      </span>
    );
  }
  if (app.running === undefined) return null;
  return (
    <span
      className={cn(
        "inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium",
        app.running
          ? "bg-emerald-500/12 text-emerald-600 dark:text-emerald-400"
          : "bg-muted text-muted-foreground",
      )}
    >
      <span
        className={cn(
          "size-1.5 rounded-full",
          app.running ? "bg-emerald-500" : "bg-muted-foreground/50",
        )}
      />
      {app.running ? "Running" : "Stopped"}
    </span>
  );
}

function AppCenterCard({
  app,
  source,
  lastOpenedAt,
  busyAction,
  onOpened,
  onQuickStart,
  onQuickRestore,
}: {
  app: HomeApp;
  source?: string;
  lastOpenedAt?: number;
  busyAction?: boolean;
  onOpened: (appKey: string) => void;
  onQuickStart?: (app: HomeApp) => void;
  onQuickRestore?: (app: HomeApp) => void;
}) {
  const href = appContextHref(app.id, source);
  const archived = isAppArchived(app);

  return (
    <div
      data-slot="app-progress-card"
      data-app-id={app.id}
      className={cn(
        "border-border bg-card/50 hover:border-foreground/20 flex flex-col gap-3 rounded-xl border p-4 transition-colors",
        archived && "opacity-75",
      )}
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
          <div className="flex flex-wrap items-center gap-1.5">
            <Link
              to={href}
              onClick={() => onOpened(app.key)}
              className="text-foreground truncate text-sm font-semibold hover:underline"
            >
              {app.name}
            </Link>
            {archived ? (
              <span className="bg-muted text-muted-foreground rounded px-1.5 py-0.5 text-[10px] font-medium">
                Archived
              </span>
            ) : app.neverStarted ? (
              <span className="bg-amber-500/12 text-amber-700 dark:text-amber-400 rounded px-1.5 py-0.5 text-[10px] font-medium">
                New
              </span>
            ) : (
              app.running !== undefined && (
                <span
                  className={cn(
                    "inline-flex size-2 shrink-0 rounded-full",
                    app.running ? "bg-emerald-500" : "bg-muted-foreground/40",
                  )}
                  title={app.running ? "Service running" : "Service stopped"}
                />
              )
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
            <p className="text-muted-foreground mt-0.5 truncate font-mono text-[11px]">
              {app.host || app.id}
            </p>
          )}
        </div>
        {!archived && !app.neverStarted && app.href && (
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

      {/* Footer: last opened / project badge + quick lifecycle / details */}
      <div className="text-muted-foreground flex items-center justify-between gap-2 pt-0.5 text-xs">
        <div className="flex min-w-0 items-center gap-2">
          {lastOpenedAt ? (
            <span
              className="inline-flex items-center gap-1 text-[11px]"
              title={formatFullTimestamp(lastOpenedAt)}
            >
              <Clock aria-hidden="true" className="size-3 shrink-0 opacity-75" />
              {(() => {
                const age = formatRelativeAge(lastOpenedAt);
                return age === "now" ? "Just now" : `${age} ago`;
              })()}
            </span>
          ) : app.project ? (
            <span className="bg-muted truncate rounded px-1.5 py-0.5 text-[10px]">
              {app.project}
            </span>
          ) : null}
        </div>
        <div className="flex shrink-0 items-center gap-2">
          {app.neverStarted && onQuickStart && (
            <button
              type="button"
              disabled={busyAction}
              onClick={() => onQuickStart(app)}
              className="bg-primary text-primary-foreground hover:bg-primary/90 inline-flex h-6 items-center gap-1 rounded-md px-2 text-[11px] font-medium transition-colors disabled:opacity-50"
            >
              <Play aria-hidden="true" className="size-2.5 fill-current" />
              Start
            </button>
          )}
          {archived && onQuickRestore && (
            <button
              type="button"
              disabled={busyAction}
              onClick={() => onQuickRestore(app)}
              className="border-border hover:bg-muted text-foreground inline-flex h-6 items-center gap-1 rounded-md border px-2 text-[11px] font-medium transition-colors disabled:opacity-50"
            >
              <RotateCcw aria-hidden="true" className="size-2.5" />
              Restore
            </button>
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
    </div>
  );
}

type StatusFilter = "all" | "running" | "stopped" | "archived";

function AppsOverview() {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const { apps, archivedApps, machines, isLoading, isFetching } = useAllCatalogApps();
  const [search, setSearch] = useState("");
  const [statusFilter, setStatusFilter] = useState<StatusFilter>("all");
  const [machineFilter, setMachineFilter] = useState<string>("all");
  const [showCreateDialog, setShowCreateDialog] = useState(false);
  const [busyAppKey, setBusyAppKey] = useState<string | null>(null);
  const [actionError, setActionError] = useState("");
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

  function invalidateCatalog() {
    void queryClient.invalidateQueries({ queryKey: ["home-apps", "local"] });
    void queryClient.invalidateQueries({ queryKey: ["home-apps", "fleet"] });
    void queryClient.invalidateQueries({ queryKey: fullDashboardsKey(undefined) });
  }

  async function handleQuickStart(app: HomeApp) {
    setBusyAppKey(app.key);
    setActionError("");
    try {
      await startMarketplaceDashboard(app.id, app.source || undefined);
      invalidateCatalog();
    } catch (cause) {
      setActionError(cause instanceof Error ? cause.message : "Could not start app.");
    } finally {
      setBusyAppKey(null);
    }
  }

  async function handleQuickRestore(app: HomeApp) {
    setBusyAppKey(app.key);
    setActionError("");
    try {
      await unarchiveDashboardApp(app.id, app.source || undefined);
      invalidateCatalog();
    } catch (cause) {
      setActionError(cause instanceof Error ? cause.message : "Could not restore app.");
    } finally {
      setBusyAppKey(null);
    }
  }

  const counts = useMemo(() => {
    const running = apps.filter((a) => a.running === true).length;
    const stopped = apps.filter((a) => a.running !== true).length;
    return {
      all: apps.length,
      running,
      stopped,
      archived: archivedApps.length,
    };
  }, [apps, archivedApps]);

  const visibleApps = useMemo(() => {
    const base = statusFilter === "archived" ? archivedApps : apps;
    const q = search.trim().toLowerCase();
    const filtered = base.filter((app) => {
      if (statusFilter === "running" && app.running !== true) return false;
      if (statusFilter === "stopped" && app.running === true) return false;
      if (machineFilter === "local" && app.source) return false;
      if (machineFilter !== "all" && machineFilter !== "local" && app.source !== machineFilter)
        return false;
      if (!q) return true;
      return (
        app.name.toLowerCase().includes(q) ||
        app.id.toLowerCase().includes(q) ||
        app.description.toLowerCase().includes(q) ||
        (app.project ?? "").toLowerCase().includes(q) ||
        app.source.toLowerCase().includes(q)
      );
    });
    return [...filtered].sort((a, b) => {
      const aTime = lastOpened[a.key] ?? 0;
      const bTime = lastOpened[b.key] ?? 0;
      if (aTime !== bTime) return bTime - aTime;
      return a.name.localeCompare(b.name);
    });
  }, [apps, archivedApps, statusFilter, machineFilter, search, lastOpened]);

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
                Manage apps, services, projects, and workspace context across machines.
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <input
              type="search"
              value={search}
              onChange={(event) => setSearch(event.target.value)}
              placeholder="Filter apps…"
              aria-label="Filter apps"
              className="border-input bg-background focus-visible:ring-ring h-8 w-48 rounded-md border px-2.5 text-xs outline-none focus-visible:ring-2"
            />
            <Button
              type="button"
              variant="ghost"
              size="icon"
              className="size-8"
              aria-label="Refresh apps"
              title="Refresh apps"
              onClick={invalidateCatalog}
            >
              <RefreshCw
                aria-hidden="true"
                className={cn("size-4", isFetching && "motion-safe:animate-spin")}
              />
            </Button>
            <Button asChild variant="outline" size="sm" className="h-8 gap-1.5 text-xs">
              <Link to="/marketplace">
                <Store aria-hidden="true" className="size-3.5" />
                Marketplace
              </Link>
            </Button>
            <Button
              type="button"
              size="sm"
              className="h-8 gap-1.5 text-xs"
              onClick={() => setShowCreateDialog(true)}
            >
              <Plus aria-hidden="true" className="size-3.5" />
              Create app
            </Button>
          </div>
        </header>

        {/* Status & machine filter pills */}
        <div className="flex flex-wrap items-center justify-between gap-2.5">
          <div
            role="group"
            aria-label="Filter by status"
            className="flex flex-wrap items-center gap-1"
          >
            {(
              [
                { id: "all", label: "All", count: counts.all },
                { id: "running", label: "Running", count: counts.running },
                { id: "stopped", label: "Stopped", count: counts.stopped },
                { id: "archived", label: "Archived", count: counts.archived },
              ] as const
            ).map((pill) => (
              <button
                key={pill.id}
                type="button"
                aria-pressed={statusFilter === pill.id}
                onClick={() => setStatusFilter(pill.id)}
                className={cn(
                  "inline-flex h-7 items-center gap-1.5 rounded-full px-2.5 text-xs font-medium transition-colors",
                  statusFilter === pill.id
                    ? "bg-foreground text-background"
                    : "bg-muted/60 text-muted-foreground hover:bg-muted hover:text-foreground",
                )}
              >
                {pill.label}
                <span className="font-mono text-[10px] opacity-75 tabular-nums">{pill.count}</span>
              </button>
            ))}
          </div>

          {machines.length > 0 && (
            <div
              role="group"
              aria-label="Filter by machine"
              className="flex flex-wrap items-center gap-1"
            >
              {[
                { id: "all", label: "All machines" },
                { id: "local", label: "This machine" },
                ...machines.map((m) => ({ id: m, label: `@${m}` })),
              ].map((pill) => (
                <button
                  key={pill.id}
                  type="button"
                  aria-pressed={machineFilter === pill.id}
                  onClick={() => setMachineFilter(pill.id)}
                  className={cn(
                    "inline-flex h-7 items-center rounded-full px-2.5 text-xs font-medium transition-colors",
                    machineFilter === pill.id
                      ? "bg-foreground/12 text-foreground"
                      : "text-muted-foreground hover:bg-muted/60 hover:text-foreground",
                  )}
                >
                  {pill.label}
                </button>
              ))}
            </div>
          )}
        </div>

        {actionError && (
          <p role="alert" className="text-destructive text-xs">
            {actionError}
          </p>
        )}

        {isLoading && visibleApps.length === 0 ? (
          <PageLoader variant="compact" label="Loading apps…" />
        ) : visibleApps.length === 0 ? (
          <div className="border-border text-muted-foreground flex flex-col items-center gap-3 rounded-xl border border-dashed p-8 text-center text-sm">
            <p>{statusFilter === "archived" ? "No archived apps." : "No matching apps found."}</p>
            <div className="flex flex-wrap items-center justify-center gap-2">
              {statusFilter !== "all" || machineFilter !== "all" || search ? (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => {
                    setStatusFilter("all");
                    setMachineFilter("all");
                    setSearch("");
                  }}
                >
                  Clear filters
                </Button>
              ) : (
                <>
                  <Button type="button" size="sm" onClick={() => setShowCreateDialog(true)}>
                    Create app
                  </Button>
                  <Button asChild variant="outline" size="sm">
                    <Link to="/marketplace">Browse Marketplace</Link>
                  </Button>
                </>
              )}
            </div>
          </div>
        ) : (
          <div className="grid grid-cols-1 gap-3.5 sm:grid-cols-2 lg:grid-cols-3">
            {visibleApps.map((app) => (
              <AppCenterCard
                key={app.key}
                app={app}
                source={app.source || undefined}
                lastOpenedAt={lastOpened[app.key]}
                busyAction={busyAppKey === app.key}
                onOpened={handleOpened}
                onQuickStart={(target) => void handleQuickStart(target)}
                onQuickRestore={(target) => void handleQuickRestore(target)}
              />
            ))}
          </div>
        )}
      </div>

      {showCreateDialog && (
        <CreateAppDialog
          onClose={() => setShowCreateDialog(false)}
          onCreated={(created) => {
            setShowCreateDialog(false);
            invalidateCatalog();
            navigate(appContextHref(created.id));
          }}
        />
      )}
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
  const navigate = useNavigate();
  const { apps, archivedApps, remoteDetailedApps, isLoading, isFetching } =
    useAllCatalogApps(source);
  const [copiedRef, setCopiedRef] = useState(false);
  const [taskFilter, setTaskFilter] = useState<"open" | "all" | "done">("open");
  const [showOlderTasks, setShowOlderTasks] = useState(false);
  const [recentLimit, setRecentLimit] = useState(RECENT_CONVS_PAGE_SIZE);
  const [tasksLimit, setTasksLimit] = useState(TASKS_PAGE_SIZE);
  const [optimisticConvs, setOptimisticConvs] = useState<EntityConversationSummary[]>([]);
  const [lifecycleBusy, setLifecycleBusy] = useState<string | null>(null);
  const [lifecycleNotice, setLifecycleNotice] = useState<string>("");
  const [lifecycleError, setLifecycleError] = useState<string>("");
  const [menuOpen, setMenuOpen] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [showTransfer, setShowTransfer] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    setOptimisticConvs([]);
    setCopiedRef(false);
    setShowOlderTasks(false);
    setRecentLimit(RECENT_CONVS_PAGE_SIZE);
    setTasksLimit(TASKS_PAGE_SIZE);
    setLifecycleNotice("");
    setLifecycleError("");
    setMenuOpen(false);
    setConfirmDelete(false);
    setShowTransfer(false);
  }, [appId, source]);

  useEffect(() => {
    setTasksLimit(TASKS_PAGE_SIZE);
  }, [taskFilter, showOlderTasks]);

  useEffect(() => {
    if (!menuOpen) return;
    const onPointerDown = (event: PointerEvent) => {
      if (event.target instanceof Node && !menuRef.current?.contains(event.target)) {
        setMenuOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setMenuOpen(false);
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [menuOpen]);

  const matchedApp = useMemo<HomeApp | null>(() => {
    const detailed = remoteDetailedApps.find((a) => a.id === appId);
    const active = apps.find((a) => a.id === appId && (a.source || undefined) === source);
    const archived = archivedApps.find((a) => a.id === appId && (a.source || undefined) === source);
    if (detailed && active) {
      // Combine remote full metadata (project, archivedAt, neverStarted) with fleet URL/href.
      return {
        ...detailed,
        href: active.href ?? detailed.href,
        host: active.host ?? detailed.host,
      };
    }
    return active ?? detailed ?? archived ?? null;
  }, [apps, archivedApps, remoteDetailedApps, appId, source]);

  useEffect(() => {
    if (matchedApp) {
      recordAppOpened(matchedApp.key);
      document.title = `${matchedApp.name} — App Center — ADI`;
    } else if (!isLoading) {
      document.title = "App not found — App Center — ADI";
    }
  }, [matchedApp, isLoading]);

  const { agents, launchableAgents, agentsByName } = useSourceAgents(source);

  const tasksQuery = useQuery({
    queryKey: tasksWorkspaceKey(source),
    queryFn: loadTasksWorkspace(source),
    enabled: Boolean(matchedApp),
    staleTime: 15_000,
    refetchInterval: 20_000,
    retry: false,
  });
  const taskBodiesQuery = useTaskBodies(
    source,
    tasksQuery.data?.tasks ?? [],
    matchedApp?.key ?? "",
  );

  /** Whether one of the chats that the page shows goes on, as of the last render. */
  const linkedChatRunning = useRef(false);
  const conversationsQuery = useQuery({
    queryKey: appConversationsKey(source),
    // The page looks for the app in all chats, as one that mentions it may be of any age.
    queryFn: ({ signal }) => getConversationIndex(signal, source, { limit: 5_000 }),
    enabled: Boolean(matchedApp),
    staleTime: 10_000,
    refetchInterval: () => (linkedChatRunning.current ? 10_000 : 30_000),
    retry: false,
    initialData: () => savedConversationIndex(source, {})?.data,
    // The saved list has only the newest chats, so however recent it is, it is not the answer.
    initialDataUpdatedAt: 0,
  });

  const knowledgeQuery = useQuery({
    queryKey: knowledgeKey(source),
    queryFn: loadKnowledge(source),
    enabled: Boolean(matchedApp),
    staleTime: 30_000,
    retry: false,
  });

  const ctx = useMemo(
    () =>
      matchedApp
        ? computeAppProgressContext({
            app: matchedApp,
            projects: tasksQuery.data?.projects ?? [],
            tasks: tasksQuery.data?.tasks ?? [],
            taskBodies: taskBodiesQuery.data,
            conversations: conversationsQuery.data?.conversations ?? [],
            agents,
            knowledgeBases: knowledgeQuery.data?.bases ?? [],
          })
        : null,
    [
      matchedApp,
      tasksQuery.data?.projects,
      tasksQuery.data?.tasks,
      taskBodiesQuery.data,
      conversationsQuery.data?.conversations,
      agents,
      knowledgeQuery.data?.bases,
    ],
  );

  const appRef: AppAdiRef | null = useMemo(
    () =>
      matchedApp
        ? {
            kind: "app",
            id: matchedApp.id,
            ...(source ? { source } : {}),
            label: matchedApp.name,
          }
        : null,
    [matchedApp, source],
  );

  const runningSummaries = useMemo(() => {
    if (!ctx) return [];
    const map = new Map<string, EntityConversationSummary>();
    for (const c of optimisticConvs) {
      if (c.running) map.set(`${c.agent}:${c.run_id}`, c);
    }
    for (const c of ctx.runningConversations) {
      map.set(`${c.agent}:${c.runId}`, toSummary(c));
    }
    return [...map.values()].sort((a, b) => b.last_activity - a.last_activity);
  }, [ctx, optimisticConvs]);
  linkedChatRunning.current = runningSummaries.length > 0;

  const recentSummaries = useMemo(() => {
    if (!ctx) return [];
    const runningKeys = new Set(runningSummaries.map((c) => `${c.agent}:${c.run_id}`));
    return ctx.recentConversations
      .filter((c) => !runningKeys.has(`${c.agent}:${c.runId}`))
      .map(toSummary);
  }, [ctx, runningSummaries]);

  const { filteredTasks, hiddenOlderTasksCount } = useMemo(() => {
    if (!ctx) return { filteredTasks: [] as TaskRow[], hiddenOlderTasksCount: 0 };
    const byTab =
      taskFilter === "all"
        ? ctx.tasks.tasks
        : taskFilter === "done"
          ? ctx.tasks.tasks.filter((t) => uiStatusOf(t) === "done")
          : ctx.tasks.tasks.filter((t) => {
              const s = uiStatusOf(t);
              return s === "open" || s === "blocked";
            });
    const { visible, hiddenCount } = filterTasksByDefaultAge(byTab, {
      showOlderClosed: showOlderTasks,
    });
    return { filteredTasks: visible, hiddenOlderTasksCount: hiddenCount };
  }, [ctx, taskFilter, showOlderTasks]);

  if (!matchedApp) {
    if (isLoading) {
      return (
        <main
          data-slot="app-context-loading"
          className="flex h-full min-h-0 flex-1 items-center justify-center p-8"
        >
          <PageLoader label="Loading app…" />
        </main>
      );
    }

    return (
      <main
        data-slot="app-not-found"
        aria-label="App not found"
        className="flex h-full min-h-0 flex-1 items-center justify-center p-6"
      >
        <div className="border-border bg-card/40 flex max-w-md flex-col items-center gap-3 rounded-2xl border p-8 text-center">
          <div className="bg-muted text-muted-foreground flex size-12 items-center justify-center rounded-xl">
            <LayoutGrid aria-hidden="true" className="size-5" />
          </div>
          <h1 className="text-base font-semibold">App not found</h1>
          <p className="text-muted-foreground text-xs leading-relaxed">
            No app named{" "}
            <code className="bg-muted rounded px-1.5 py-0.5 font-mono text-[11px]">{appId}</code>
            {source ? ` on @${source}` : " on this machine"} was found in the catalog. It may have
            been deleted or moved to another machine.
          </p>
          <div className="mt-1 flex flex-wrap items-center justify-center gap-2">
            <Button asChild size="sm">
              <Link to="/apps">
                <ArrowLeft aria-hidden="true" className="mr-1.5 size-3.5" />
                Back to App Center
              </Link>
            </Button>
            <Button asChild variant="outline" size="sm">
              <Link to="/marketplace">
                <Store aria-hidden="true" className="mr-1.5 size-3.5" />
                Browse Marketplace
              </Link>
            </Button>
          </div>
        </div>
      </main>
    );
  }

  const resolvedCtx = ctx!;
  const resolvedRef = appRef!;
  const archived = isAppArchived(matchedApp);
  const newChatUrl = newChatHref(
    resolvedCtx.preferredAgent ?? "",
    source,
    `${formatAdiRef(resolvedRef)} `,
  );

  const refreshing =
    isFetching ||
    tasksQuery.isFetching ||
    taskBodiesQuery.isFetching ||
    conversationsQuery.isFetching;

  function invalidateAll() {
    void queryClient.invalidateQueries({ queryKey: ["home-apps", "local"] });
    void queryClient.invalidateQueries({ queryKey: ["home-apps", "fleet"] });
    void queryClient.invalidateQueries({ queryKey: fullDashboardsKey(undefined) });
    if (source) {
      void queryClient.invalidateQueries({ queryKey: fullDashboardsKey(source) });
    }
    void queryClient.invalidateQueries({ queryKey: tasksWorkspaceKey(source) });
    void queryClient.invalidateQueries({ queryKey: appConversationsKey(source) });
    void queryClient.invalidateQueries({ queryKey: knowledgeKey(source) });
  }

  function handleRefresh() {
    invalidateAll();
    void queryClient.invalidateQueries({ queryKey: taskBodiesKey(source) });
  }

  async function runLifecycle(label: string, fn: () => Promise<void>, notice: string) {
    if (lifecycleBusy) return;
    setLifecycleBusy(label);
    setLifecycleError("");
    setLifecycleNotice("");
    try {
      await fn();
      setLifecycleNotice(notice);
      invalidateAll();
    } catch (cause) {
      setLifecycleError(cause instanceof Error ? cause.message : `Could not ${label} app.`);
    } finally {
      setLifecycleBusy(null);
    }
  }

  async function handleStartOrRestore() {
    if (matchedApp!.neverStarted) {
      await runLifecycle(
        "start",
        () => startMarketplaceDashboard(matchedApp!.id, source),
        "Starting app services…",
      );
    } else {
      await runLifecycle(
        "start",
        () => unarchiveDashboardApp(matchedApp!.id, source),
        "Restored app — supervisor is starting its services.",
      );
    }
  }

  async function handleStopOrArchive() {
    await runLifecycle(
      "stop",
      () => archiveDashboardApp(matchedApp!.id, source),
      "Stopped and archived app services.",
    );
  }

  async function handleRestart() {
    await runLifecycle(
      "restart",
      async () => {
        await archiveDashboardApp(matchedApp!.id, source);
        await new Promise((resolve) => window.setTimeout(resolve, 1_200));
        await unarchiveDashboardApp(matchedApp!.id, source);
      },
      "Restarted app — supervisor is bringing services back up.",
    );
  }

  async function handleProjectChange(nextProject: string) {
    await runLifecycle(
      "project",
      () => setDashboardAppProject(matchedApp!.id, nextProject || null, source),
      nextProject ? `Assigned to project ${nextProject}.` : "Unfiled from project.",
    );
  }

  async function handleConfirmDelete() {
    if (lifecycleBusy) return;
    setLifecycleBusy("delete");
    setLifecycleError("");
    try {
      if (!isAppArchived(matchedApp!)) {
        await archiveDashboardApp(matchedApp!.id, source);
      }
      await deleteDashboardApp(matchedApp!.id, source);
      setConfirmDelete(false);
      invalidateAll();
      navigate("/apps", { replace: true });
    } catch (cause) {
      setLifecycleError(cause instanceof Error ? cause.message : "Could not delete app.");
    } finally {
      setLifecycleBusy(null);
    }
  }

  const availableProjects = (tasksQuery.data?.projects ?? []).filter((p) => !p.archived_at);
  const visibleRecent = recentSummaries.slice(0, recentLimit);
  const remainingRecent = Math.max(0, recentSummaries.length - visibleRecent.length);
  const visibleTasks = filteredTasks.slice(0, tasksLimit);
  const remainingTasks = Math.max(0, filteredTasks.length - visibleTasks.length);
  const nodeQuery = source ? `?node=${encodeURIComponent(source)}` : "";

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
                <AppStatusBadge app={matchedApp} />
                {source && (
                  <span className="bg-muted text-muted-foreground rounded-md px-1.5 py-0.5 font-mono text-[11px]">
                    @{source}
                  </span>
                )}
                {availableProjects.length > 0 ? (
                  <select
                    aria-label="Assigned project"
                    value={matchedApp.project ?? ""}
                    disabled={Boolean(lifecycleBusy)}
                    onChange={(event) => void handleProjectChange(event.target.value)}
                    className="bg-muted/70 text-foreground hover:bg-muted h-6 max-w-44 rounded-md border-0 px-2 text-[11px] font-medium outline-none disabled:opacity-50"
                  >
                    <option value="">No project</option>
                    {availableProjects.map((p) => (
                      <option key={p.id} value={p.id}>
                        Project: {p.name}
                      </option>
                    ))}
                  </select>
                ) : (
                  resolvedCtx.primaryProject && (
                    <span className="bg-muted text-muted-foreground rounded-md px-1.5 py-0.5 text-[11px]">
                      Project: {resolvedCtx.primaryProject.name}
                    </span>
                  )
                )}
              </div>
              {matchedApp.description ? (
                <p className="text-muted-foreground mt-0.5 truncate text-xs">
                  {matchedApp.description}
                </p>
              ) : (
                <p className="text-muted-foreground mt-0.5 font-mono text-xs">
                  {matchedApp.host || matchedApp.id}
                </p>
              )}
            </div>
          </div>

          <div className="flex shrink-0 flex-wrap items-center gap-1.5">
            {/* Lifecycle primary controls */}
            {archived || matchedApp.neverStarted ? (
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="h-8 gap-1.5 text-xs"
                disabled={Boolean(lifecycleBusy)}
                disabledReason="Updating app service…"
                onClick={() => void handleStartOrRestore()}
              >
                {lifecycleBusy === "start" ? (
                  <LoaderCircle aria-hidden="true" className="size-3.5 motion-safe:animate-spin" />
                ) : (
                  <Play aria-hidden="true" className="size-3.5" />
                )}
                {matchedApp.neverStarted ? "Start app" : "Restore & start"}
              </Button>
            ) : (
              <>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="h-8 gap-1.5 text-xs"
                  disabled={Boolean(lifecycleBusy)}
                  disabledReason="Updating app service…"
                  title="Restart dashboard services"
                  onClick={() => void handleRestart()}
                >
                  {lifecycleBusy === "restart" ? (
                    <LoaderCircle
                      aria-hidden="true"
                      className="size-3.5 motion-safe:animate-spin"
                    />
                  ) : (
                    <RotateCcw aria-hidden="true" className="size-3.5" />
                  )}
                  Restart
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="h-8 gap-1.5 text-xs"
                  disabled={Boolean(lifecycleBusy)}
                  disabledReason="Updating app service…"
                  title="Stop dashboard services and archive"
                  onClick={() => void handleStopOrArchive()}
                >
                  {lifecycleBusy === "stop" ? (
                    <LoaderCircle
                      aria-hidden="true"
                      className="size-3.5 motion-safe:animate-spin"
                    />
                  ) : (
                    <Square aria-hidden="true" className="size-3" />
                  )}
                  Stop
                </Button>
              </>
            )}

            <Button
              type="button"
              variant="ghost"
              size="icon"
              className="size-8"
              aria-label="Copy app reference"
              title={
                copiedRef
                  ? "Copied app reference"
                  : `Copy app reference: ${formatAdiRef(resolvedRef)}`
              }
              onClick={() => {
                void copyAdiRef(resolvedRef).then((ok) => {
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
                to={filesHref(
                  `dashboards/${matchedApp.id}`,
                  undefined,
                  source ? { source } : undefined,
                )}
                {...setFilesSource.linkHandlers(source)}
              >
                <FolderCode aria-hidden="true" className="size-3.5" />
                Files
              </Link>
            </Button>
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="h-8 gap-1.5 text-xs"
              data-slot="app-transfer-button"
              disabled={Boolean(lifecycleBusy)}
              disabledReason="Wait for the current action to finish."
              title="Transfer this app to a paired fleet machine"
              onClick={() => setShowTransfer(true)}
            >
              <ArrowRightLeft aria-hidden="true" className="size-3.5" />
              Transfer to machine
            </Button>
            {!archived && !matchedApp.neverStarted && matchedApp.href && (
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

            {/* Overflow management menu (Archive / Restore / Delete) */}
            <div ref={menuRef} className="relative">
              <Button
                type="button"
                variant="ghost"
                size="icon"
                className="size-8"
                aria-label="App management actions"
                aria-haspopup="menu"
                aria-expanded={menuOpen}
                onClick={() => setMenuOpen((prev) => !prev)}
              >
                <MoreHorizontal aria-hidden="true" className="size-4" />
              </Button>
              {menuOpen && (
                <div
                  role="menu"
                  aria-label="App management"
                  className="bg-popover text-popover-foreground border-border absolute top-full right-0 z-40 mt-1 w-48 rounded-lg border p-1 shadow-md"
                >
                  {archived ? (
                    <button
                      type="button"
                      role="menuitem"
                      disabled={Boolean(lifecycleBusy)}
                      onClick={() => {
                        setMenuOpen(false);
                        void handleStartOrRestore();
                      }}
                      className="hover:bg-accent focus:bg-accent flex w-full items-center gap-2 rounded-sm px-2 py-1.5 text-left text-xs outline-none disabled:opacity-50"
                    >
                      <RotateCcw aria-hidden="true" className="size-3.5" />
                      Unarchive & start
                    </button>
                  ) : (
                    <button
                      type="button"
                      role="menuitem"
                      disabled={Boolean(lifecycleBusy)}
                      onClick={() => {
                        setMenuOpen(false);
                        void handleStopOrArchive();
                      }}
                      className="hover:bg-accent focus:bg-accent flex w-full items-center gap-2 rounded-sm px-2 py-1.5 text-left text-xs outline-none disabled:opacity-50"
                    >
                      <Archive aria-hidden="true" className="size-3.5" />
                      Archive app
                    </button>
                  )}
                  <button
                    type="button"
                    role="menuitem"
                    disabled={Boolean(lifecycleBusy)}
                    onClick={() => {
                      setMenuOpen(false);
                      setShowTransfer(true);
                    }}
                    className="hover:bg-accent focus:bg-accent flex w-full items-center gap-2 rounded-sm px-2 py-1.5 text-left text-xs outline-none disabled:opacity-50"
                  >
                    <ArrowRightLeft aria-hidden="true" className="size-3.5" />
                    Transfer to machine…
                  </button>
                  <div role="separator" className="bg-border my-1 h-px" />
                  <button
                    type="button"
                    role="menuitem"
                    disabled={Boolean(lifecycleBusy)}
                    onClick={() => {
                      setMenuOpen(false);
                      setConfirmDelete(true);
                    }}
                    className="text-destructive hover:bg-destructive/10 focus:bg-destructive/10 flex w-full items-center gap-2 rounded-sm px-2 py-1.5 text-left text-xs outline-none disabled:opacity-50"
                  >
                    <Trash2 aria-hidden="true" className="size-3.5" />
                    Delete app…
                  </button>
                </div>
              )}
            </div>
          </div>
        </header>

        {(lifecycleNotice || lifecycleError) && (
          <div
            role={lifecycleError ? "alert" : "status"}
            className={cn(
              "rounded-lg border px-3 py-2 text-xs",
              lifecycleError
                ? "border-destructive/30 bg-destructive/10 text-destructive"
                : "border-border bg-muted/40 text-muted-foreground",
            )}
          >
            {lifecycleError || lifecycleNotice}
          </div>
        )}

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
                {resolvedCtx.tasks.percent}%
              </span>
            </div>
            <div className="bg-muted h-1.5 w-full overflow-hidden rounded-full">
              <div
                className="bg-primary h-full rounded-full transition-all"
                style={{ width: `${resolvedCtx.tasks.percent}%` }}
              />
            </div>
            <span className="text-muted-foreground font-mono text-[11px] tabular-nums">
              {resolvedCtx.tasks.done} done · {resolvedCtx.tasks.open} open
              {resolvedCtx.tasks.blocked > 0 ? ` · ${resolvedCtx.tasks.blocked} blocked` : ""}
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
              {resolvedCtx.lastActivity > 0 && (
                <span className="text-muted-foreground text-xs">
                  last {formatTimelineStamp(resolvedCtx.lastActivity)}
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
              <span className="font-mono text-xl font-semibold tabular-nums">
                {resolvedCtx.totalNotes}
              </span>
              <span className="text-muted-foreground text-xs">
                {resolvedCtx.knowledgeBases.length}{" "}
                {resolvedCtx.knowledgeBases.length === 1 ? "base" : "bases"}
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
              entityRef={resolvedRef}
              source={source}
              agents={agents}
              launchableAgents={launchableAgents}
              preferredAgent={resolvedCtx.preferredAgent}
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
                    onStopped={() => {
                      setOptimisticConvs((prev) =>
                        prev.map((c) =>
                          c.agent === conv.agent && c.run_id === conv.run_id
                            ? { ...c, running: false }
                            : c,
                        ),
                      );
                      void queryClient.invalidateQueries({ queryKey: appConversationsKey(source) });
                    }}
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
                {visibleRecent.map((conv) => (
                  <ConversationCommentCard
                    key={`recent:${conv.agent}:${conv.run_id}`}
                    conv={conv}
                    agent={agentsByName.get(conv.agent)}
                    source={source}
                    dataSlot="app-conversation-link"
                  />
                ))}
                {remainingRecent > 0 && (
                  <button
                    type="button"
                    onClick={() => setRecentLimit((prev) => prev + RECENT_CONVS_PAGE_SIZE)}
                    className="border-border text-muted-foreground hover:bg-muted/50 hover:text-foreground mt-1 self-center rounded-md border px-3 py-1.5 text-xs font-medium transition-colors"
                  >
                    Show more ({remainingRecent} remaining)
                  </button>
                )}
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
                    ({resolvedCtx.tasks.done}/{resolvedCtx.tasks.activeTotal})
                  </span>
                </h2>
                <Link
                  to={`/tasks${nodeQuery}`}
                  {...setTasksSource.linkHandlers(source)}
                  className="text-muted-foreground hover:text-foreground inline-flex items-center gap-0.5 text-xs hover:underline"
                >
                  All tasks
                  <ArrowUpRight aria-hidden="true" className="size-3" />
                </Link>
              </div>

              <div className="flex flex-wrap items-center gap-1">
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
                {(hiddenOlderTasksCount > 0 || showOlderTasks) && (
                  <button
                    type="button"
                    data-slot="app-tasks-older-toggle"
                    aria-pressed={showOlderTasks}
                    title={
                      showOlderTasks
                        ? "Showing older done and archived tasks. Click to hide them again."
                        : `Done > ${DEFAULT_DONE_MAX_AGE_DAYS}d and archived > ${DEFAULT_ARCHIVED_MAX_AGE_DAYS}d hidden by default. Click to show them.`
                    }
                    onClick={() => setShowOlderTasks((prev) => !prev)}
                    className={cn(
                      "ml-auto inline-flex items-center gap-1 rounded-md px-2 py-1 text-xs tabular-nums transition-colors",
                      showOlderTasks
                        ? "bg-foreground/10 text-foreground font-medium"
                        : "text-muted-foreground hover:bg-muted/60 hover:text-foreground",
                    )}
                  >
                    <History aria-hidden="true" strokeWidth={1.5} className="size-3 shrink-0" />
                    <span>
                      {showOlderTasks
                        ? "Hide older"
                        : `${hiddenOlderTasksCount.toLocaleString()} older hidden`}
                    </span>
                  </button>
                )}
              </div>

              {filteredTasks.length > 0 ? (
                <div className="flex flex-col gap-2">
                  <div className="divide-border flex flex-col divide-y">
                    {visibleTasks.map((task) => {
                      const status = uiStatusOf(task);
                      return (
                        <Link
                          key={task.id}
                          to={`/tasks/${encodeURIComponent(task.id)}${nodeQuery}`}
                          {...setTasksSource.linkHandlers(source)}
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
                  {remainingTasks > 0 && (
                    <button
                      type="button"
                      onClick={() => setTasksLimit((prev) => prev + TASKS_PAGE_SIZE)}
                      className="border-border text-muted-foreground hover:bg-muted/50 hover:text-foreground self-center rounded-md border px-2.5 py-1 text-xs font-medium transition-colors"
                    >
                      Show more ({remainingTasks} remaining)
                    </button>
                  )}
                </div>
              ) : (
                <div className="flex flex-col items-start gap-2 py-2">
                  <p className="text-muted-foreground text-xs">
                    {tasksQuery.isLoading || taskBodiesQuery.isFetching
                      ? "Loading tasks…"
                      : !showOlderTasks && hiddenOlderTasksCount > 0
                        ? `All matching tasks are older than ${DEFAULT_DONE_MAX_AGE_DAYS}d (done) or ${DEFAULT_ARCHIVED_MAX_AGE_DAYS}d (archived).`
                        : taskFilter === "open"
                          ? "No open tasks for this app."
                          : "No tasks linked to this app yet."}
                  </p>
                  {!showOlderTasks && hiddenOlderTasksCount > 0 && (
                    <button
                      type="button"
                      onClick={() => setShowOlderTasks(true)}
                      className="border-border text-muted-foreground hover:bg-muted/50 hover:text-foreground rounded-md border px-2.5 py-1 text-xs font-medium transition-colors"
                    >
                      Show older ({hiddenOlderTasksCount.toLocaleString()})
                    </button>
                  )}
                </div>
              )}
              {/* The list then lacks the tasks that refer to the app only in their details. */}
              {taskBodiesQuery.isError && (
                <TaskBodyState
                  error={taskBodiesQuery.error}
                  onRetry={() => void taskBodiesQuery.refetch()}
                />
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
                  to={`/knowledge${nodeQuery}`}
                  {...setKnowledgeSource.linkHandlers(source)}
                  className="text-muted-foreground hover:text-foreground inline-flex items-center gap-0.5 text-xs hover:underline"
                >
                  Open Knowledge
                  <ArrowUpRight aria-hidden="true" className="size-3" />
                </Link>
              </div>

              {resolvedCtx.knowledgeBases.length > 0 ? (
                <div className="divide-border flex flex-col divide-y">
                  {resolvedCtx.knowledgeBases.map((base) => {
                    const kbParams = new URLSearchParams({ base: base.id });
                    if (source) kbParams.set("node", source);
                    return (
                      <Link
                        key={base.id}
                        to={`/knowledge?${kbParams.toString()}`}
                        {...setKnowledgeSource.linkHandlers(source)}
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
                    );
                  })}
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

      {confirmDelete && (
        <DeleteAppDialog
          app={matchedApp}
          busy={lifecycleBusy === "delete"}
          error={lifecycleError}
          onConfirm={() => void handleConfirmDelete()}
          onClose={() => setConfirmDelete(false)}
        />
      )}

      {showTransfer && (
        <TransferAppDialog
          app={matchedApp}
          source={source}
          onTransferred={(done) => {
            const { summary, warning } = transferResultMessage(done);
            setLifecycleError("");
            setLifecycleNotice(warning ? `${summary} ${warning}` : summary);
            invalidateAll();
          }}
          onClose={() => setShowTransfer(false)}
        />
      )}
    </main>
  );
}

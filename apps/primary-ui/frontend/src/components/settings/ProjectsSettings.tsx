import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Archive,
  ArrowLeft,
  ArrowUp,
  ArrowUpRight,
  ChevronRight,
  Code2,
  CornerDownRight,
  File,
  FileText,
  Folder,
  FolderGit2,
  FolderOpen,
  FolderPlus,
  LoaderCircle,
  Pencil,
  Play,
  Plus,
  RefreshCw,
  RotateCcw,
  Save,
  Search,
  Send,
  Server,
  Square,
  Terminal,
  Trash2,
  Webhook,
  X,
} from "lucide-react";
import { Link, useNavigate, useSearchParams } from "react-router-dom";

import {
  Badge,
  Button,
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  CodeEditor,
  Field,
  Input,
  Select,
  SettingsSection,
  Switch,
  Textarea,
  cn,
} from "@design-system/ui";

import { errorText } from "../../lib/app-chat-errors";
import { sourceName } from "../../lib/app-chat-sources";
import { fileNameOf } from "../../lib/files";
import { inRequestOrder, startPolling } from "../../lib/polling";
import {
  archiveProject,
  buildFileBreadcrumbs,
  buildProjectQuickLinks,
  codeLanguageForPath,
  createProject,
  createProjectHook,
  createProjectService,
  createWorkspace,
  filterProjects,
  formatBytes,
  formatRenameSummary,
  formatServicePorts,
  formatUnixDate,
  hookRelPath,
  isProjectArchived,
  joinRelPath,
  killWorkspaceTerminal,
  loadProjectDetail,
  loadProjectFiles,
  loadProjects,
  loadProjectWorkspaces,
  openWorkspaceTerminal,
  parseEnvMap,
  parseLines,
  parseOptionalPort,
  parseProjectTab,
  peekWorkspaceTerminal,
  PROJECT_TABS,
  projectDetailKey,
  projectFilesKey,
  projectHref,
  projectsKey,
  projectTreeRows,
  projectWorkspacesKey,
  readProjectHookLog,
  removeProject,
  removeWorkspace,
  renameProject,
  runProjectHook,
  sendWorkspaceTerminal,
  startProjectService,
  stopProjectService,
  TERMINAL_QUICK_KEYS,
  unarchiveProject,
  validateProjectSlug,
  type NewService,
  type Project,
  type ProjectDetail,
  type ProjectHookLog,
  type ProjectService,
  type ProjectsState,
  type ProjectTab,
  type WorkspaceDto,
  type WorkspacesState,
  type WorkspaceTerm,
} from "../../lib/projects";
import { settingsProjectsKey } from "../../lib/settings-api";
import { useSettingsSource } from "../../lib/settings-source";
import { PageLoader } from "../PageLoader";
import { ConfirmDialog } from "./ConfirmDialog";
import { Disclosure, Fact, LoadProblem, Messages } from "./shared";
import { useProjectFileEditor } from "./useProjectFileEditor";

const HOOK_TEMPLATE_OPTIONS = [
  { value: "blank", label: "blank" },
  { value: "init", label: "init (git clone)" },
  { value: "workspace", label: "workspace (git worktree)" },
] as const;

const DOCKER_PULL_OPTIONS = [
  { value: "", label: "— default —" },
  { value: "missing", label: "missing" },
  { value: "always", label: "always" },
  { value: "never", label: "never" },
] as const;

// ---- Rename Slug Modal ---------------------------------------------------------------------

function RenameProjectDialog({
  project,
  busy,
  error,
  onConfirm,
  onClose,
}: {
  project: { id: string; name: string };
  busy: boolean;
  error: string | null;
  onConfirm: (newId: string) => void;
  onClose: () => void;
}) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const [slug, setSlug] = useState(project.id);
  const [localError, setLocalError] = useState<string | null>(null);

  useEffect(() => {
    const dialog = dialogRef.current;
    dialog?.showModal();
    return () => {
      dialog?.close();
    };
  }, []);

  function handleSubmit(event: FormEvent) {
    event.preventDefault();
    const trimmed = slug.trim();
    const problem = validateProjectSlug(trimmed);
    if (problem) {
      setLocalError(problem);
      return;
    }
    if (trimmed === project.id) {
      onClose();
      return;
    }
    setLocalError(null);
    onConfirm(trimmed);
  }

  return (
    <dialog
      ref={dialogRef}
      data-slot="project-rename-dialog"
      aria-label={`Rename slug for ${project.name}`}
      onCancel={(event) => {
        event.preventDefault();
        if (!busy) onClose();
      }}
      className="bg-popover text-popover-foreground fixed top-1/2 left-1/2 m-0 max-h-[90dvh] w-[calc(100vw-2rem)] max-w-md -translate-x-1/2 -translate-y-1/2 overflow-y-auto rounded-xl border p-6 shadow-xl backdrop:bg-black/50"
    >
      <h2 className="mb-2 text-lg font-semibold">Rename project slug</h2>
      <p className="text-muted-foreground mb-4 text-sm leading-relaxed">
        New slug for <span className="text-foreground font-medium">“{project.name}”</span>.
        Everything filed under it — sub-projects, tools, agents, triggers, secrets, database, and
        knowledge bases — moves with it.
      </p>
      <form className="space-y-4" onSubmit={handleSubmit}>
        <Field
          label="New slug"
          hint="Letters, digits, '.', '-' or '_' only."
          error={localError ?? error}
        >
          {(control) => (
            <Input
              {...control}
              mono
              autoFocus
              value={slug}
              onChange={(event) => {
                setSlug(event.target.value);
                setLocalError(null);
              }}
            />
          )}
        </Field>
        <div className="flex justify-end gap-2">
          <Button
            type="button"
            variant="outline"
            disabled={busy}
            disabledReason="Wait for rename to finish."
            onClick={onClose}
          >
            Cancel
          </Button>
          <Button
            type="submit"
            disabled={busy || !slug.trim()}
            disabledReason={busy ? "Renaming project…" : "Enter a new slug."}
          >
            {busy ? "Renaming…" : "Rename"}
          </Button>
        </div>
      </form>
    </dialog>
  );
}

// ---- Overview Tab --------------------------------------------------------------------------

function ProjectOverviewTab({
  source,
  detail,
  onCreatedSubproject,
  onError,
}: {
  source?: string;
  detail: ProjectDetail;
  onCreatedSubproject: (state: ProjectsState, name: string) => void;
  onError: (msg: string) => void;
}) {
  const [subName, setSubName] = useState("");
  const [busy, setBusy] = useState(false);

  const quickLinks = useMemo(() => buildProjectQuickLinks(detail.id), [detail.id]);
  const servicesLine = detail.has_hive
    ? `${detail.services.length} in .adi/hive.yaml`
    : "no .adi/hive.yaml yet";

  async function handleAddSubproject(event: FormEvent) {
    event.preventDefault();
    const trimmed = subName.trim();
    if (!trimmed) {
      onError("A sub-project name is required.");
      return;
    }
    setBusy(true);
    try {
      const next = await createProject(source, {
        name: trimmed,
        description: null,
        parent: detail.id,
      });
      setSubName("");
      onCreatedSubproject(next, trimmed);
    } catch (cause) {
      onError(cause instanceof Error ? cause.message : "Failed to create sub-project.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="space-y-5">
      {/* Metadata card */}
      <Card data-slot="project-overview-card" className="gap-4 py-4 shadow-none">
        <CardHeader className="px-4">
          <CardTitle className="text-base">Overview</CardTitle>
        </CardHeader>
        <CardContent className="space-y-4 px-4">
          {detail.description && (
            <p className="text-muted-foreground text-sm leading-relaxed">{detail.description}</p>
          )}
          <dl className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
            <Fact label="Slug">
              <code className="font-mono text-xs">{detail.id}</code>
            </Fact>
            <Fact label="Directory">
              <code className="font-mono text-xs">~/.adi/mono/projects/{detail.id}</code>
            </Fact>
            {detail.parent && (
              <Fact label="Parent">
                <Link
                  to={projectHref(detail.parent)}
                  className="text-primary inline-flex items-center gap-1 font-mono text-xs underline-offset-4 hover:underline"
                >
                  <ArrowUp className="size-3" aria-hidden="true" />
                  {detail.parent}
                </Link>
              </Fact>
            )}
            <Fact label="Created">{formatUnixDate(detail.created_at)}</Fact>
            {detail.archived_at ? (
              <Fact label="Archived">{formatUnixDate(detail.archived_at)}</Fact>
            ) : null}
            <Fact label="Services">{servicesLine}</Fact>
          </dl>
        </CardContent>
      </Card>

      {/* Quick navigation links */}
      <Card data-slot="project-quick-links" className="gap-3 py-4 shadow-none">
        <CardHeader className="px-4">
          <CardTitle className="text-base">Scoped views</CardTitle>
        </CardHeader>
        <CardContent className="px-4">
          <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-4">
            {quickLinks.map((item) => (
              <Link
                key={item.id}
                to={item.to}
                className="hover:bg-accent/50 focus-visible:ring-ring flex items-center justify-between gap-2 rounded-lg border px-3 py-2.5 transition-colors outline-none focus-visible:ring-2"
              >
                <div className="min-w-0">
                  <p className="text-sm font-medium">{item.label}</p>
                  <p className="text-muted-foreground truncate text-xs">{item.description}</p>
                </div>
                <ArrowUpRight
                  className="text-muted-foreground size-3.5 shrink-0"
                  aria-hidden="true"
                />
              </Link>
            ))}
          </div>
        </CardContent>
      </Card>

      {/* Sub-projects */}
      <Card data-slot="project-subprojects" className="gap-4 py-4 shadow-none">
        <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-2 px-4">
          <CardTitle className="text-base">Sub-projects</CardTitle>
          <span className="text-muted-foreground text-xs">Nested directly under this project</span>
        </CardHeader>
        <CardContent className="space-y-4 px-4">
          {detail.subprojects.length === 0 ? (
            <p className="text-muted-foreground rounded-lg border border-dashed px-4 py-5 text-center text-sm">
              No sub-projects yet — create one below.
            </p>
          ) : (
            <ul className="divide-y rounded-lg border">
              {detail.subprojects.map((sub) => (
                <li
                  key={sub.id}
                  className="flex flex-wrap items-center justify-between gap-2 px-3.5 py-2.5"
                >
                  <div className="flex min-w-0 flex-wrap items-center gap-2">
                    <Link
                      to={projectHref(sub.id)}
                      className="text-sm font-medium underline-offset-4 hover:underline"
                    >
                      {sub.name}
                    </Link>
                    <code className="text-muted-foreground font-mono text-xs">{sub.id}</code>
                    {isProjectArchived(sub) ? (
                      <Badge variant="muted">Archived</Badge>
                    ) : (
                      <Badge variant="success">Active</Badge>
                    )}
                  </div>
                  <span className="text-muted-foreground text-xs">
                    {formatUnixDate(sub.created_at)}
                  </span>
                </li>
              ))}
            </ul>
          )}

          <form
            className="flex flex-wrap items-end gap-2"
            onSubmit={(e) => void handleAddSubproject(e)}
          >
            <Field label="Quick add sub-project" className="min-w-48 flex-1">
              {(control) => (
                <Input
                  {...control}
                  placeholder="My sub-project"
                  value={subName}
                  onChange={(event) => setSubName(event.target.value)}
                />
              )}
            </Field>
            <Button
              type="submit"
              disabled={busy || !subName.trim()}
              disabledReason={busy ? "Creating sub-project…" : "Enter a sub-project name."}
            >
              <FolderPlus className="size-4" aria-hidden="true" />
              {busy ? "Adding…" : "Add sub-project"}
            </Button>
          </form>
        </CardContent>
      </Card>
    </div>
  );
}

// ---- Services Tab --------------------------------------------------------------------------

function serviceStatusMeta(service: ProjectService): {
  label: string;
  variant: "success" | "warning" | "muted";
} {
  const st = service.state ?? (service.running ? "running" : "stopped");
  if (st === "running") return { label: "running", variant: "success" };
  if (st === "starting") return { label: "starting", variant: "warning" };
  if (st === "idle-stopped") return { label: "idle-stopped", variant: "muted" };
  return { label: "stopped", variant: "muted" };
}

function ProjectServicesTab({
  source,
  detail,
  onDetailUpdated,
  onReload,
  onNotice,
  onError,
}: {
  source?: string;
  detail: ProjectDetail;
  onDetailUpdated: (next: ProjectDetail) => void;
  onReload: () => Promise<void>;
  onNotice: (msg: string) => void;
  onError: (msg: string) => void;
}) {
  const [busyService, setBusyService] = useState<string | null>(null);
  const [reloading, setReloading] = useState(false);

  // Create service form
  const [showForm, setShowForm] = useState(false);
  const [name, setName] = useState("");
  const [kind, setKind] = useState<"script" | "docker">("script");
  const [runCmd, setRunCmd] = useState("");
  const [host, setHost] = useState("");
  const [port, setPort] = useState("");
  const [startPolicy, setStartPolicy] = useState<"on-demand" | "always">("on-demand");
  const [idleStop, setIdleStop] = useState("");
  const [image, setImage] = useState("");
  const [containerPort, setContainerPort] = useState("");
  const [pull, setPull] = useState("");
  const [volumes, setVolumes] = useState("");
  const [envText, setEnvText] = useState("");
  const [formError, setFormError] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);

  async function handleStartStop(service: ProjectService, action: "start" | "stop") {
    setBusyService(service.name);
    try {
      if (action === "start") {
        await startProjectService(source, detail.id, service.name);
        onNotice(`Started service “${service.name}”.`);
      } else {
        await stopProjectService(source, detail.id, service.name);
        onNotice(`Stopped service “${service.name}”.`);
      }
      await onReload();
    } catch (cause) {
      onError(cause instanceof Error ? cause.message : `Failed to ${action} ${service.name}.`);
    } finally {
      setBusyService(null);
    }
  }

  async function handleCreateService(event: FormEvent) {
    event.preventDefault();
    setFormError(null);

    const trimmedName = name.trim();
    if (!trimmedName) {
      setFormError("A service name is required.");
      return;
    }

    const hostOpt = host.trim() || null;
    const parsedHostPort = parseOptionalPort(port);
    if (!parsedHostPort.ok) {
      setFormError(parsedHostPort.error);
      return;
    }

    let runField = "";
    let dockerField: NewService["docker"] = null;

    if (kind === "docker") {
      const trimmedImage = image.trim();
      if (!trimmedImage) {
        setFormError("A Docker image is required.");
        return;
      }
      const parsedCport = parseOptionalPort(containerPort);
      if (!parsedCport.ok) {
        setFormError("Container port must be a number between 1 and 65535.");
        return;
      }
      dockerField = {
        image: trimmedImage,
        container_port: parsedCport.value,
        volumes: parseLines(volumes),
        environment: parseEnvMap(envText),
        pull: pull.trim() || null,
        args: [],
        command: [],
      };
    } else {
      const trimmedRun = runCmd.trim();
      if (!trimmedRun) {
        setFormError("A run command is required.");
        return;
      }
      runField = trimmedRun;
    }

    const onDemand = startPolicy === "on-demand";
    const startField = onDemand !== Boolean(hostOpt) ? (onDemand ? "on-demand" : "always") : null;
    const idleTrimmed = idleStop.trim();

    const body: NewService = {
      project: detail.id,
      name: trimmedName,
      run: runField,
      host: hostOpt,
      port: parsedHostPort.value,
      working_dir: null,
      restart: null,
      start: startField,
      idle_stop: onDemand && idleTrimmed ? idleTrimmed : null,
      stop_grace: null,
      docker: dockerField,
    };

    setCreating(true);
    try {
      const next = await createProjectService(source, body);
      onDetailUpdated(next);
      setName("");
      setRunCmd("");
      setHost("");
      setPort("");
      setImage("");
      setContainerPort("");
      setVolumes("");
      setEnvText("");
      setIdleStop("");
      setPull("");
      setStartPolicy("on-demand");
      setShowForm(false);
      onNotice(`Added service “${trimmedName}” to .adi/hive.yaml.`);
    } catch (cause) {
      setFormError(cause instanceof Error ? cause.message : "Failed to add service.");
    } finally {
      setCreating(false);
    }
  }

  return (
    <div className="space-y-5">
      <Card data-slot="project-services-card" className="gap-4 py-4 shadow-none">
        <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-2 px-4">
          <div className="flex flex-wrap items-center gap-2">
            <Server className="text-muted-foreground size-4" aria-hidden="true" />
            <CardTitle className="text-base">Services</CardTitle>
            <span className="text-muted-foreground text-xs">
              from <code className="font-mono">.adi/hive.yaml</code>
            </span>
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={reloading}
              disabledReason="Reloading config…"
              onClick={async () => {
                setReloading(true);
                try {
                  await onReload();
                } finally {
                  setReloading(false);
                }
              }}
            >
              <RefreshCw className="size-3.5" aria-hidden="true" />
              Reload config
            </Button>
            <Button
              type="button"
              size="sm"
              variant={showForm ? "outline" : "default"}
              onClick={() => {
                setShowForm((open) => !open);
                setFormError(null);
              }}
            >
              {showForm ? (
                <>
                  <X className="size-3.5" aria-hidden="true" />
                  Close form
                </>
              ) : (
                <>
                  <Plus className="size-3.5" aria-hidden="true" />
                  Add service
                </>
              )}
            </Button>
          </div>
        </CardHeader>
        <CardContent className="space-y-4 px-4">
          {detail.services.length === 0 ? (
            <p className="text-muted-foreground rounded-lg border border-dashed px-4 py-6 text-center text-sm">
              {detail.has_hive
                ? "This project's .adi/hive.yaml declares no services."
                : "No .adi/hive.yaml — this project has no runtime services yet."}
            </p>
          ) : (
            <div className="overflow-x-auto rounded-lg border">
              <table className="w-full text-left text-sm">
                <thead className="bg-muted/40 text-muted-foreground border-b text-xs">
                  <tr>
                    <th className="px-3 py-2 font-medium">Service</th>
                    <th className="px-3 py-2 font-medium">Host</th>
                    <th className="px-3 py-2 font-medium">Ports</th>
                    <th className="px-3 py-2 font-medium">Command</th>
                    <th className="px-3 py-2 font-medium">Start</th>
                    <th className="px-3 py-2 font-medium">Status</th>
                    <th className="px-3 py-2 font-medium">Usage</th>
                    <th className="px-3 py-2 text-right font-medium">Action</th>
                  </tr>
                </thead>
                <tbody className="divide-y">
                  {detail.services.map((svc) => {
                    const status = serviceStatusMeta(svc);
                    const hasRunner = Boolean(svc.run);
                    const isBusy = busyService === svc.name;
                    return (
                      <tr key={svc.name} className="hover:bg-accent/25">
                        <td className="px-3 py-2 font-medium">{svc.name}</td>
                        <td className="text-muted-foreground px-3 py-2 font-mono text-xs">
                          {svc.host ? (
                            <a
                              href={`http://${svc.host}`}
                              target="_blank"
                              rel="noreferrer"
                              className="text-primary underline-offset-4 hover:underline"
                            >
                              {svc.host}
                            </a>
                          ) : (
                            "—"
                          )}
                        </td>
                        <td className="px-3 py-2 font-mono text-xs tabular-nums">
                          {formatServicePorts(svc.ports)}
                        </td>
                        <td className="text-muted-foreground max-w-xs truncate px-3 py-2 font-mono text-xs">
                          {svc.run ?? "—"}
                        </td>
                        <td className="text-muted-foreground px-3 py-2 font-mono text-xs">
                          {svc.start ?? "always"}
                          {svc.start === "on-demand" && svc.idle_stop ? ` (${svc.idle_stop})` : ""}
                        </td>
                        <td className="px-3 py-2">
                          {hasRunner ? (
                            <Badge variant={status.variant}>{status.label}</Badge>
                          ) : (
                            <span className="text-muted-foreground text-xs">—</span>
                          )}
                        </td>
                        <td className="text-muted-foreground px-3 py-2 font-mono text-xs tabular-nums">
                          {svc.usage
                            ? `${svc.usage.cpu_percent.toFixed(1)}% · ${formatBytes(svc.usage.memory_bytes)}`
                            : "—"}
                        </td>
                        <td className="px-3 py-2 text-right">
                          {hasRunner ? (
                            svc.running ? (
                              <Button
                                type="button"
                                size="sm"
                                variant="outline"
                                disabled={isBusy}
                                disabledReason="Stopping service…"
                                onClick={() => void handleStartStop(svc, "stop")}
                              >
                                <Square className="size-3" aria-hidden="true" />
                                Stop
                              </Button>
                            ) : (
                              <Button
                                type="button"
                                size="sm"
                                variant="outline"
                                disabled={isBusy}
                                disabledReason="Starting service…"
                                onClick={() => void handleStartStop(svc, "start")}
                              >
                                <Play className="size-3" aria-hidden="true" />
                                Start
                              </Button>
                            )
                          ) : null}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}

          {showForm && (
            <form
              data-slot="project-service-form"
              className="bg-muted/20 space-y-4 rounded-lg border p-4"
              onSubmit={(event) => void handleCreateService(event)}
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h4 className="text-sm font-medium">Add service to .adi/hive.yaml</h4>
                <div
                  role="group"
                  aria-label="Runner kind"
                  className="bg-muted inline-flex rounded-md p-0.5"
                >
                  {(["script", "docker"] as const).map((option) => (
                    <button
                      key={option}
                      type="button"
                      onClick={() => setKind(option)}
                      className={cn(
                        "cursor-pointer rounded px-2.5 py-1 text-xs font-medium capitalize transition-colors",
                        kind === option
                          ? "bg-background text-foreground shadow-xs"
                          : "text-muted-foreground hover:text-foreground",
                      )}
                    >
                      {option}
                    </button>
                  ))}
                </div>
              </div>

              <div className="grid gap-4 sm:grid-cols-2">
                <Field label="Service name" hint="Key under services:">
                  {(control) => (
                    <Input
                      {...control}
                      mono
                      placeholder="api"
                      value={name}
                      onChange={(e) => setName(e.target.value)}
                    />
                  )}
                </Field>

                {kind === "script" ? (
                  <Field label="Command" hint="Runs via sh -c with $PORT injected">
                    {(control) => (
                      <Input
                        {...control}
                        mono
                        placeholder="bun run start"
                        value={runCmd}
                        onChange={(e) => setRunCmd(e.target.value)}
                      />
                    )}
                  </Field>
                ) : (
                  <Field label="Docker image" hint="Container image to run">
                    {(control) => (
                      <Input
                        {...control}
                        mono
                        placeholder="nginx:1.27"
                        value={image}
                        onChange={(e) => setImage(e.target.value)}
                      />
                    )}
                  </Field>
                )}

                {kind === "docker" && (
                  <>
                    <Field label="Container port" hint="Port inside the container">
                      {(control) => (
                        <Input
                          {...control}
                          mono
                          placeholder="8080"
                          value={containerPort}
                          onChange={(e) => setContainerPort(e.target.value)}
                        />
                      )}
                    </Field>
                    <Field label="Pull policy">
                      {(control) => (
                        <Select
                          {...control}
                          options={DOCKER_PULL_OPTIONS}
                          value={pull}
                          onValueChange={setPull}
                        />
                      )}
                    </Field>
                    <Field label="Volumes" hint="One host:container[:mode] per line">
                      {(control) => (
                        <Textarea
                          {...control}
                          mono
                          rows={2}
                          placeholder="./data:/data"
                          value={volumes}
                          onChange={(e) => setVolumes(e.target.value)}
                        />
                      )}
                    </Field>
                    <Field label="Environment" hint="One KEY=VALUE per line">
                      {(control) => (
                        <Textarea
                          {...control}
                          mono
                          rows={2}
                          placeholder="LOG_LEVEL=debug"
                          value={envText}
                          onChange={(e) => setEnvText(e.target.value)}
                        />
                      )}
                    </Field>
                  </>
                )}

                <Field label="Host (optional)" hint="Routed by the front door, e.g. myapp.adi">
                  {(control) => (
                    <Input
                      {...control}
                      mono
                      placeholder="myapp.adi"
                      value={host}
                      onChange={(e) => setHost(e.target.value)}
                    />
                  )}
                </Field>

                <Field label="Host port (optional)" hint="Empty = auto-leased via ports-manager">
                  {(control) => (
                    <Input
                      {...control}
                      mono
                      placeholder="auto"
                      value={port}
                      onChange={(e) => setPort(e.target.value)}
                    />
                  )}
                </Field>

                <Field label="Start policy">
                  {(control) => (
                    <Select
                      {...control}
                      options={[
                        { value: "on-demand", label: "on-demand (start on request)" },
                        { value: "always", label: "always (start with hive)" },
                      ]}
                      value={startPolicy}
                      onValueChange={(next) =>
                        setStartPolicy(next === "always" ? "always" : "on-demand")
                      }
                    />
                  )}
                </Field>

                {startPolicy === "on-demand" && (
                  <Field label="Idle stop (optional)" hint="Default: 1h">
                    {(control) => (
                      <Input
                        {...control}
                        mono
                        placeholder="1h"
                        value={idleStop}
                        onChange={(e) => setIdleStop(e.target.value)}
                      />
                    )}
                  </Field>
                )}
              </div>

              {formError && (
                <p role="alert" className="text-destructive text-sm">
                  {formError}
                </p>
              )}

              <div className="flex justify-end gap-2">
                <Button type="button" variant="outline" onClick={() => setShowForm(false)}>
                  Cancel
                </Button>
                <Button
                  type="submit"
                  disabled={creating}
                  disabledReason="Adding service to .adi/hive.yaml…"
                >
                  <Plus className="size-4" aria-hidden="true" />
                  {creating ? "Adding…" : "Add service"}
                </Button>
              </div>
            </form>
          )}
        </CardContent>
      </Card>
    </div>
  );
}

// ---- File editors --------------------------------------------------------------------------

/** Asks before an editor drops text that is not saved, or not yet. */
function LeaveFileDialog({ editor }: { editor: ReturnType<typeof useProjectFileEditor> }) {
  const { file, leaving } = editor;
  if (!file || !leaving) return null;
  const verb = leaving.to === file.path ? "Reload" : "Leave";
  const name = fileNameOf(file.path);
  // Not what was typed during the save: that is lost even if the save succeeds.
  const beingSaved = file.sent === file.buffer;
  return (
    <ConfirmDialog
      title={`${verb} “${name}” ${beingSaved ? "before it is saved" : "without saving"}?`}
      confirmLabel={beingSaved ? `${verb} anyway` : "Discard changes"}
      busy={false}
      onConfirm={editor.discard}
      onClose={editor.stay}
    >
      {beingSaved ? "If the save fails, your" : "Your"} changes to this file will be lost.
    </ConfirmDialog>
  );
}

/** Why Save is off while `RefusedSave` asks. */
const refusedReason = "Choose below what to do about the change on disk.";

/** Says that the open file is no longer what was opened, and asks which version is to stay. */
function RefusedSave({ editor }: { editor: ReturnType<typeof useProjectFileEditor> }) {
  const { file, refused } = editor;
  if (!file || !refused) return null;
  const gone = file.original === null;
  return (
    <div data-slot="project-file-refused" className="flex flex-wrap items-center gap-x-3 gap-y-2">
      <p role="alert" className="text-muted-foreground text-sm">
        This file {gone ? "was moved or deleted" : "changed on disk"} since it was opened, so your
        changes were not saved.
      </p>
      <Button type="button" size="sm" variant="outline" onClick={() => void editor.save()}>
        Save anyway
      </Button>
      {!gone && (
        <Button type="button" size="sm" variant="outline" onClick={() => editor.open(file.path)}>
          Load the version on disk
        </Button>
      )}
    </div>
  );
}

// ---- Workspaces & Hooks Tab ----------------------------------------------------------------

function workspaceStatusBadge(status: string): {
  label: string;
  variant: "success" | "warning" | "destructive" | "secondary" | "muted";
} {
  if (status === "ready") return { label: "Ready", variant: "success" };
  if (status === "local") return { label: "Local", variant: "secondary" };
  if (status === "creating") return { label: "Creating…", variant: "warning" };
  if (status === "failed") return { label: "Failed", variant: "destructive" };
  return { label: status, variant: "muted" };
}

function hookStatusBadge(
  status: string,
  exitCode?: number | null,
): {
  label: string;
  variant: "success" | "warning" | "destructive" | "muted";
} {
  if (status === "ok") return { label: "Ok", variant: "success" };
  if (status === "running") return { label: "Running…", variant: "warning" };
  if (status === "never") return { label: "Never ran", variant: "muted" };
  return {
    label: exitCode !== null && exitCode !== undefined ? `Failed (${exitCode})` : "Failed",
    variant: "destructive",
  };
}

function ProjectWorkspacesTab({
  source,
  projectId,
  machine,
  onNotice,
  onError,
}: {
  source?: string;
  projectId: string;
  machine: string;
  onNotice: (msg: string) => void;
  onError: (msg: string) => void;
}) {
  const cache = useQueryClient();

  const wsQuery = useQuery({
    queryKey: projectWorkspacesKey(source, projectId),
    queryFn: loadProjectWorkspaces(source, projectId),
    refetchInterval: 5_000,
    retry: false,
  });

  // Workspace creation form
  const [wsName, setWsName] = useState("");
  const [wsPath, setWsPath] = useState("");
  const [wsLocal, setWsLocal] = useState(false);
  const [wsBusy, setWsBusy] = useState(false);

  // Hook creation form
  const [hookName, setHookName] = useState("");
  const [hookTemplate, setHookTemplate] = useState("blank");
  const [hookBusy, setHookBusy] = useState(false);

  // Remove workspace confirmation
  const [confirmRemoveWs, setConfirmRemoveWs] = useState<WorkspaceDto | null>(null);
  const [removeWsBusy, setRemoveWsBusy] = useState(false);
  const [removeWsError, setRemoveWsError] = useState<string | null>(null);

  // Interactive PTY terminal state
  const [openTermName, setOpenTermName] = useState<string | null>(null);
  const [termSnapshot, setTermSnapshot] = useState<WorkspaceTerm | null>(null);
  const [termView] = useState(() => inRequestOrder(setTermSnapshot));
  const [termInput, setTermInput] = useState("");
  // By workspace: a key that hangs holds up the next one to its own terminal, not to the others.
  const [termsSending, setTermsSending] = useState<readonly string[]>([]);
  const termSending = openTermName !== null && termsSending.includes(openTermName);
  const termPreRef = useRef<HTMLPreElement>(null);

  // Live hook log state
  const [watchedHook, setWatchedHook] = useState<string | null>(null);
  const [hookRuns, setHookRuns] = useState(0);
  const [hookLog, setHookLog] = useState<ProjectHookLog | null>(null);

  const hookEditor = useProjectFileEditor({
    source,
    projectId,
    onSaved(path) {
      void cache.invalidateQueries({ queryKey: projectWorkspacesKey(source, projectId) });
      onNotice(`Saved hook “${path}”.`);
    },
    onError,
  });
  const { file: hookFile, dirty: hookDirty, saving: hookSaving, refused: hookRefused } = hookEditor;

  function applyWorkspaces(next: WorkspacesState) {
    cache.setQueryData(projectWorkspacesKey(source, projectId), next);
  }

  // Poll PTY terminal peek every 1s once it has opened. A peek that reaches the node before the
  // session exists is answered as if the session had ended.
  const termOpened = termSnapshot !== null;
  useEffect(() => {
    if (!openTermName || !termOpened) return;
    return startPolling(
      (signal) => termView.setFrom(peekWorkspaceTerminal(source, projectId, openTermName, signal)),
      1000,
    );
  }, [source, projectId, openTermName, termOpened, termView]);

  // Keep terminal scrolled to bottom when new output arrives
  useEffect(() => {
    const pre = termPreRef.current;
    if (!pre) return;
    pre.scrollTop = pre.scrollHeight;
  }, [termSnapshot?.output]);

  // Poll hook log every 1s while watched. A run starts it over, because a read that is still out
  // may hold the log of the run before.
  useEffect(() => {
    if (!watchedHook) return;
    return startPolling(
      async (signal) => {
        const snap = await readProjectHookLog(source, projectId, watchedHook, signal);
        if (signal.aborted) return;
        if (snap.id === projectId && snap.name === watchedHook) setHookLog(snap);
      },
      1000,
      { immediate: true },
    );
  }, [source, projectId, watchedHook, hookRuns]);

  async function handleOpenTerminal(workspaceName: string) {
    setOpenTermName(workspaceName);
    const isCurrent = termView.set(null);
    try {
      await termView.overrideFrom(openWorkspaceTerminal(source, projectId, workspaceName));
    } catch (cause) {
      if (isCurrent()) setOpenTermName(null);
      onError(`Failed to open terminal for “${workspaceName}”: ${errorText(cause)}`);
    }
  }

  async function handleSendTerminal(text: string, key: string) {
    if (!openTermName) return;
    if (!text && !key) return;
    setTermsSending((names) => [...names, openTermName]);
    try {
      await termView.setFrom(sendWorkspaceTerminal(source, projectId, openTermName, text, key));
    } catch (cause) {
      onError(`Failed to send input to terminal for “${openTermName}”: ${errorText(cause)}`);
    } finally {
      setTermsSending((names) => names.filter((name) => name !== openTermName));
    }
  }

  async function handleKillTerminal() {
    if (!openTermName) return;
    try {
      await termView.overrideFrom(killWorkspaceTerminal(source, projectId, openTermName));
      onNotice(`Killed terminal session for “${openTermName}”.`);
    } catch (cause) {
      onError(`Failed to kill terminal session for “${openTermName}”: ${errorText(cause)}`);
    }
  }

  async function handleCreateWorkspace(name: string, path: string | null, local: boolean) {
    setWsBusy(true);
    try {
      const res = await createWorkspace(source, { id: projectId, name, path, local });
      applyWorkspaces(res.state);
      setWsName("");
      setWsPath("");
      setWsLocal(false);
      onNotice(res.message || `Created workspace “${name}”.`);
    } catch (cause) {
      onError(cause instanceof Error ? cause.message : "Failed to create workspace.");
    } finally {
      setWsBusy(false);
    }
  }

  async function handleConfirmRemoveWorkspace() {
    if (!confirmRemoveWs) return;
    setRemoveWsBusy(true);
    setRemoveWsError(null);
    try {
      const next = await removeWorkspace(source, projectId, confirmRemoveWs.name);
      applyWorkspaces(next);
      if (openTermName === confirmRemoveWs.name) {
        setOpenTermName(null);
        termView.set(null);
      }
      onNotice(`Unregistered workspace “${confirmRemoveWs.name}” (files kept on disk).`);
      setConfirmRemoveWs(null);
    } catch (cause) {
      setRemoveWsError(cause instanceof Error ? cause.message : "Failed to remove workspace.");
    } finally {
      setRemoveWsBusy(false);
    }
  }

  async function handleCreateHook(event: FormEvent) {
    event.preventDefault();
    const trimmed = hookName.trim();
    if (!trimmed) {
      onError("A hook name is required.");
      return;
    }
    setHookBusy(true);
    try {
      const next = await createProjectHook(source, {
        id: projectId,
        name: trimmed,
        template: hookTemplate || "blank",
      });
      applyWorkspaces(next);
      setHookName("");
      onNotice(`Created hook “.adi/hooks/${trimmed}”.`);
    } catch (cause) {
      onError(cause instanceof Error ? cause.message : "Failed to create hook.");
    } finally {
      setHookBusy(false);
    }
  }

  async function handleRunHook(name: string) {
    try {
      const res = await runProjectHook(source, projectId, name);
      applyWorkspaces(res.state);
      setHookLog(null);
      setWatchedHook(name);
      setHookRuns((runs) => runs + 1);
      onNotice(res.message || `Running hook “${name}”.`);
    } catch (cause) {
      onError(cause instanceof Error ? cause.message : "Failed to run hook.");
    }
  }

  if (wsQuery.isPending) {
    return (
      <p className="text-muted-foreground flex items-center gap-2 py-8 text-sm">
        <LoaderCircle className="size-4 motion-safe:animate-spin" aria-hidden="true" />
        Loading workspaces and hooks…
      </p>
    );
  }
  if (wsQuery.isError && !wsQuery.data) {
    return <LoadProblem subject="workspaces" machine={machine} query={wsQuery} />;
  }

  const snapshot = wsQuery.data;

  return (
    <div className="space-y-5">
      {/* Interactive PTY Terminal Panel */}
      {openTermName && (
        <Card data-slot="workspace-terminal" className="gap-3 py-4 shadow-none">
          <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-2 px-4">
            <div className="flex flex-wrap items-center gap-2">
              <Terminal className="text-muted-foreground size-4" aria-hidden="true" />
              <CardTitle className="text-base">Terminal — {openTermName}</CardTitle>
              <Badge
                variant={
                  termSnapshot === null ? "warning" : termSnapshot.running ? "success" : "muted"
                }
              >
                {termSnapshot === null ? "Connecting…" : termSnapshot.running ? "Running" : "Ended"}
              </Badge>
            </div>
            <div className="flex flex-wrap items-center gap-1.5">
              {termSnapshot?.running ? (
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  className="text-destructive hover:text-destructive"
                  onClick={() => void handleKillTerminal()}
                >
                  <Square className="size-3" aria-hidden="true" />
                  Kill session
                </Button>
              ) : termSnapshot && !termSnapshot.running ? (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  onClick={() => void handleOpenTerminal(openTermName)}
                >
                  <RotateCcw className="size-3.5" aria-hidden="true" />
                  Restart
                </Button>
              ) : null}
              <Button
                type="button"
                size="sm"
                variant="ghost"
                onClick={() => {
                  setOpenTermName(null);
                  termView.set(null);
                }}
              >
                <X className="size-3.5" aria-hidden="true" />
                Close
              </Button>
            </div>
          </CardHeader>
          <CardContent className="space-y-3 px-4">
            {termSnapshot === null ? (
              <p className="text-muted-foreground py-6 text-center text-sm">
                Connecting to PTY session…
              </p>
            ) : !termSnapshot.running ? (
              <p className="text-muted-foreground rounded-lg border border-dashed py-6 text-center text-sm">
                The PTY session has ended — click Restart to start a new shell.
              </p>
            ) : (
              <>
                <pre
                  ref={termPreRef}
                  data-slot="workspace-terminal-output"
                  className="bg-zinc-950 text-zinc-100 max-h-96 min-h-48 overflow-auto rounded-lg border p-3 font-mono text-xs leading-5 whitespace-pre-wrap break-all"
                >
                  {termSnapshot.output || " "}
                </pre>
                <form
                  className="flex flex-wrap items-center gap-1.5"
                  onSubmit={(event) => {
                    event.preventDefault();
                    const text = termInput;
                    setTermInput("");
                    void handleSendTerminal(text, "Enter");
                  }}
                >
                  <Input
                    mono
                    aria-label="Terminal input"
                    placeholder="Type a command and press Enter…"
                    className="min-w-48 flex-1"
                    value={termInput}
                    onChange={(e) => setTermInput(e.target.value)}
                  />
                  <Button
                    type="submit"
                    size="sm"
                    disabled={termSending}
                    disabledReason="Sending input to terminal…"
                  >
                    <Send className="size-3.5" aria-hidden="true" />
                    Send
                  </Button>
                  {TERMINAL_QUICK_KEYS.map((item) => (
                    <Button
                      key={item.key}
                      type="button"
                      size="sm"
                      variant="outline"
                      className="font-mono"
                      title={item.title}
                      disabled={termSending}
                      disabledReason="Sending key to terminal…"
                      onClick={() => void handleSendTerminal("", item.key)}
                    >
                      {item.label}
                    </Button>
                  ))}
                </form>
              </>
            )}
          </CardContent>
        </Card>
      )}

      {/* Live Hook Log Panel */}
      {watchedHook && (
        <Card data-slot="hook-log-panel" className="gap-3 py-4 shadow-none">
          <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-2 px-4">
            <div className="flex flex-wrap items-center gap-2">
              <FileText className="text-muted-foreground size-4" aria-hidden="true" />
              <CardTitle className="text-base">Hook log — {watchedHook}</CardTitle>
              {hookLog && (
                <Badge variant={hookStatusBadge(hookLog.status, hookLog.exit_code).variant}>
                  {hookStatusBadge(hookLog.status, hookLog.exit_code).label}
                </Badge>
              )}
              {hookLog?.ran_at && (
                <span className="text-muted-foreground text-xs">
                  last run {formatUnixDate(hookLog.ran_at)}
                </span>
              )}
            </div>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              onClick={() => {
                setWatchedHook(null);
                setHookLog(null);
              }}
            >
              <X className="size-3.5" aria-hidden="true" />
              Close
            </Button>
          </CardHeader>
          <CardContent className="px-4">
            {!hookLog ? (
              <p className="text-muted-foreground py-4 text-sm">Loading hook log…</p>
            ) : !hookLog.ran ? (
              <p className="text-muted-foreground rounded-lg border border-dashed py-6 text-center text-sm">
                This hook has never run — its log is empty.
              </p>
            ) : (
              <pre className="bg-muted/50 max-h-80 overflow-auto rounded-lg border p-3 font-mono text-xs leading-relaxed whitespace-pre-wrap break-words">
                {hookLog.output || "(no output)"}
              </pre>
            )}
          </CardContent>
        </Card>
      )}

      {/* Hook Script Editor */}
      {hookFile && (
        <Card data-slot="hook-editor-panel" className="gap-3 py-4 shadow-none">
          <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-2 px-4">
            <div className="flex flex-wrap items-center gap-2">
              <Code2 className="text-muted-foreground size-4" aria-hidden="true" />
              <CardTitle className="text-base">
                Hook — <code className="font-mono text-sm">{hookFile.path}</code>
              </CardTitle>
              <Badge variant={hookDirty ? "warning" : "muted"}>
                {hookDirty ? "Unsaved changes" : "Saved"}
              </Badge>
            </div>
            <div className="flex flex-wrap items-center gap-1.5">
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={hookFile.loading || hookSaving}
                disabledReason="Wait for hook editor action to finish."
                onClick={() => hookEditor.open(hookFile.path)}
              >
                <RefreshCw className="size-3.5" aria-hidden="true" />
                Reload
              </Button>
              <Button
                type="button"
                size="sm"
                disabled={hookFile.loading || hookSaving || !hookDirty || hookRefused}
                disabledReason={
                  hookRefused
                    ? refusedReason
                    : hookDirty
                      ? "Saving hook script…"
                      : "No unsaved changes."
                }
                onClick={() => void hookEditor.save()}
              >
                <Save className="size-3.5" aria-hidden="true" />
                {hookSaving ? "Saving…" : "Save"}
              </Button>
              <Button type="button" size="sm" variant="ghost" onClick={hookEditor.close}>
                <X className="size-3.5" aria-hidden="true" />
                Close
              </Button>
            </div>
          </CardHeader>
          <CardContent className="space-y-3 px-4">
            <RefusedSave editor={hookEditor} />
            {hookFile.loading ? (
              <p className="text-muted-foreground py-6 text-sm">Loading hook script…</p>
            ) : (
              <CodeEditor
                aria-label={`Hook script ${fileNameOf(hookFile.path)}`}
                label={`${hookFile.path} · runs as sh -c`}
                language="sh"
                rows={14}
                value={hookFile.buffer}
                onValueChange={hookEditor.edit}
              />
            )}
          </CardContent>
        </Card>
      )}

      {/* Workspaces Card */}
      <Card data-slot="project-workspaces-card" className="gap-4 py-4 shadow-none">
        <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-2 px-4">
          <div className="flex flex-wrap items-center gap-2">
            <FolderGit2 className="text-muted-foreground size-4" aria-hidden="true" />
            <CardTitle className="text-base">Workspaces</CardTitle>
            <span className="text-muted-foreground text-xs">
              Working copies created by the project&apos;s hooks
            </span>
          </div>
          {snapshot && snapshot.next_hook === "init" && snapshot.has_init_hook && (
            <Button
              type="button"
              size="sm"
              disabled={wsBusy}
              disabledReason="Creating initial workspace…"
              onClick={() => void handleCreateWorkspace("main", null, false)}
            >
              <Play className="size-3.5" aria-hidden="true" />
              Initialize (main)
            </Button>
          )}
        </CardHeader>
        <CardContent className="space-y-4 px-4">
          {!snapshot || snapshot.workspaces.length === 0 ? (
            <p className="text-muted-foreground rounded-lg border border-dashed px-4 py-6 text-center text-sm">
              {snapshot?.has_init_hook
                ? "Not initialized yet — click Initialize to run the init hook, or add a workspace below."
                : "No workspaces yet — create an init hook below first, or link a local directory."}
            </p>
          ) : (
            <div className="overflow-x-auto rounded-lg border">
              <table className="w-full text-left text-sm">
                <thead className="bg-muted/40 text-muted-foreground border-b text-xs">
                  <tr>
                    <th className="px-3 py-2 font-medium">Name</th>
                    <th className="px-3 py-2 font-medium">Path</th>
                    <th className="px-3 py-2 font-medium">Kind</th>
                    <th className="px-3 py-2 font-medium">Status</th>
                    <th className="px-3 py-2 font-medium">Created</th>
                    <th className="px-3 py-2 text-right font-medium">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y">
                  {snapshot.workspaces.map((ws) => {
                    const st = workspaceStatusBadge(ws.status);
                    const canTerm = ws.status === "ready" || ws.status === "local";
                    return (
                      <tr key={ws.name} className="hover:bg-accent/25">
                        <td className="px-3 py-2">
                          <div className="flex items-center gap-2">
                            <span className="font-mono font-medium">{ws.name}</span>
                            {ws.primary && <Badge variant="secondary">primary</Badge>}
                          </div>
                        </td>
                        <td className="text-muted-foreground max-w-xs truncate px-3 py-2 font-mono text-xs">
                          {ws.path}
                        </td>
                        <td className="text-muted-foreground px-3 py-2 text-xs">{ws.kind}</td>
                        <td className="px-3 py-2">
                          <Badge
                            variant={st.variant}
                            title={ws.hook ? `Created by the ${ws.hook} hook` : undefined}
                          >
                            {st.label}
                          </Badge>
                        </td>
                        <td className="text-muted-foreground px-3 py-2 text-xs tabular-nums">
                          {ws.created_at > 0 ? formatUnixDate(ws.created_at) : "—"}
                        </td>
                        <td className="px-3 py-2 text-right whitespace-nowrap">
                          <div className="inline-flex items-center gap-1.5">
                            {canTerm && (
                              <Button
                                type="button"
                                size="sm"
                                variant="outline"
                                onClick={() => void handleOpenTerminal(ws.name)}
                              >
                                <Terminal className="size-3.5" aria-hidden="true" />
                                Terminal
                              </Button>
                            )}
                            <Button
                              type="button"
                              size="sm"
                              variant="ghost"
                              className="text-destructive hover:text-destructive"
                              onClick={() => {
                                setRemoveWsError(null);
                                setConfirmRemoveWs(ws);
                              }}
                            >
                              <Trash2 className="size-3.5" aria-hidden="true" />
                              Unregister
                            </Button>
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}

          {/* Create workspace form */}
          <form
            className="bg-muted/20 space-y-3 rounded-lg border p-3.5"
            onSubmit={(event) => {
              event.preventDefault();
              const trimmedName = wsName.trim();
              if (!trimmedName) {
                onError("A workspace name is required.");
                return;
              }
              void handleCreateWorkspace(trimmedName, wsPath.trim() || null, wsLocal);
            }}
          >
            <div className="grid gap-3 sm:grid-cols-2">
              <Field label="Workspace name">
                {(control) => (
                  <Input
                    {...control}
                    mono
                    placeholder="main"
                    value={wsName}
                    onChange={(e) => setWsName(e.target.value)}
                  />
                )}
              </Field>
              <Field label="Path (optional)" hint="Absolute path; blank = workspaces/<name>">
                {(control) => (
                  <Input
                    {...control}
                    mono
                    placeholder="(default: workspaces/<name>)"
                    value={wsPath}
                    onChange={(e) => setWsPath(e.target.value)}
                  />
                )}
              </Field>
            </div>
            <div className="flex flex-wrap items-center justify-between gap-3">
              <label className="flex cursor-pointer items-center gap-2 text-sm">
                <Switch
                  checked={wsLocal}
                  onCheckedChange={setWsLocal}
                  aria-label="Link existing directory without running a hook"
                />
                <span>Link existing dir (no hook)</span>
              </label>
              <Button
                type="submit"
                size="sm"
                disabled={wsBusy || !wsName.trim()}
                disabledReason={wsBusy ? "Creating workspace…" : "Enter a workspace name."}
              >
                <Plus className="size-3.5" aria-hidden="true" />
                {wsBusy ? "Adding…" : "Add workspace"}
              </Button>
            </div>
            {snapshot && !wsLocal && (
              <p className="text-muted-foreground text-xs">
                {(
                  snapshot.next_hook === "init"
                    ? snapshot.has_init_hook
                    : snapshot.has_workspace_hook
                ) ? (
                  <>
                    Next workspace create runs the{" "}
                    <code className="font-mono">{snapshot.next_hook}</code> hook detached.
                  </>
                ) : (
                  <>
                    Next workspace create needs the{" "}
                    <code className="font-mono">{snapshot.next_hook}</code> hook — add it below
                    first.
                  </>
                )}
              </p>
            )}
          </form>
        </CardContent>
      </Card>

      {/* Hooks Card */}
      <Card data-slot="project-hooks-card" className="gap-4 py-4 shadow-none">
        <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-2 px-4">
          <div className="flex flex-wrap items-center gap-2">
            <Webhook className="text-muted-foreground size-4" aria-hidden="true" />
            <CardTitle className="text-base">Hooks</CardTitle>
            <span className="text-muted-foreground text-xs">
              Plain scripts under <code className="font-mono">.adi/hooks/</code>
            </span>
          </div>
        </CardHeader>
        <CardContent className="space-y-4 px-4">
          {!snapshot || snapshot.hooks.length === 0 ? (
            <p className="text-muted-foreground rounded-lg border border-dashed px-4 py-6 text-center text-sm">
              No hooks yet — create one below.
            </p>
          ) : (
            <div className="overflow-x-auto rounded-lg border">
              <table className="w-full text-left text-sm">
                <thead className="bg-muted/40 text-muted-foreground border-b text-xs">
                  <tr>
                    <th className="px-3 py-2 font-medium">Hook</th>
                    <th className="px-3 py-2 font-medium">Status</th>
                    <th className="px-3 py-2 font-medium">Last run</th>
                    <th className="px-3 py-2 text-right font-medium">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y">
                  {snapshot.hooks.map((hook) => {
                    const st = hookStatusBadge(hook.status, hook.exit_code);
                    const isLifecycle = hook.name === "init" || hook.name === "workspace";
                    return (
                      <tr key={hook.name} className="hover:bg-accent/25">
                        <td className="px-3 py-2">
                          <div className="font-medium">{hook.name}</div>
                          <div className="text-muted-foreground font-mono text-xs">
                            {hookRelPath(hook.name)}
                          </div>
                        </td>
                        <td className="px-3 py-2">
                          <Badge variant={st.variant}>{st.label}</Badge>
                        </td>
                        <td className="text-muted-foreground px-3 py-2 text-xs tabular-nums">
                          {formatUnixDate(hook.last_run_at)}
                        </td>
                        <td className="px-3 py-2 text-right whitespace-nowrap">
                          <div className="inline-flex flex-wrap items-center justify-end gap-1.5">
                            {isLifecycle ? (
                              <span className="text-muted-foreground mr-1 text-xs">
                                runs on workspace create
                              </span>
                            ) : (
                              <Button
                                type="button"
                                size="sm"
                                variant="outline"
                                onClick={() => void handleRunHook(hook.name)}
                              >
                                <Play className="size-3.5" aria-hidden="true" />
                                Run
                              </Button>
                            )}
                            <Button
                              type="button"
                              size="sm"
                              variant="outline"
                              onClick={() => {
                                setHookLog(null);
                                setWatchedHook(hook.name);
                              }}
                            >
                              <FileText className="size-3.5" aria-hidden="true" />
                              Log
                            </Button>
                            <Button
                              type="button"
                              size="sm"
                              variant="outline"
                              onClick={() => hookEditor.open(hookRelPath(hook.name))}
                            >
                              <Code2 className="size-3.5" aria-hidden="true" />
                              Edit
                            </Button>
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}

          {/* Create hook form */}
          <form
            className="bg-muted/20 flex flex-wrap items-end gap-3 rounded-lg border p-3.5"
            onSubmit={(event) => void handleCreateHook(event)}
          >
            <Field
              label="Hook name"
              hint="init / workspace are lifecycle hooks"
              className="min-w-44 flex-1"
            >
              {(control) => (
                <Input
                  {...control}
                  mono
                  placeholder="init"
                  value={hookName}
                  onChange={(e) => setHookName(e.target.value)}
                />
              )}
            </Field>
            <Field label="Template" className="w-52">
              {(control) => (
                <Select
                  {...control}
                  options={HOOK_TEMPLATE_OPTIONS}
                  value={hookTemplate}
                  onValueChange={setHookTemplate}
                />
              )}
            </Field>
            <Button
              type="submit"
              size="sm"
              disabled={hookBusy || !hookName.trim()}
              disabledReason={hookBusy ? "Creating hook…" : "Enter a hook name."}
            >
              <Plus className="size-3.5" aria-hidden="true" />
              {hookBusy ? "Adding…" : "Add hook"}
            </Button>
          </form>
        </CardContent>
      </Card>

      <LeaveFileDialog editor={hookEditor} />

      {confirmRemoveWs && (
        <ConfirmDialog
          title={`Unregister workspace “${confirmRemoveWs.name}”?`}
          confirmLabel="Unregister"
          busy={removeWsBusy}
          error={removeWsError}
          onConfirm={() => void handleConfirmRemoveWorkspace()}
          onClose={() => {
            setConfirmRemoveWs(null);
            setRemoveWsError(null);
          }}
        >
          <p>
            Removes <code className="font-mono">{confirmRemoveWs.name}</code> from this
            project&apos;s workspace registry. Files on disk at{" "}
            <code className="font-mono break-all">{confirmRemoveWs.path}</code> are left untouched.
          </p>
        </ConfirmDialog>
      )}
    </div>
  );
}

// ---- Files Tab -----------------------------------------------------------------------------

function ProjectFilesTab({
  source,
  projectId,
  machine,
  onNotice,
  onError,
}: {
  source?: string;
  projectId: string;
  machine: string;
  onNotice: (msg: string) => void;
  onError: (msg: string) => void;
}) {
  const cache = useQueryClient();
  const [dir, setDir] = useState("");
  const editor = useProjectFileEditor({
    source,
    projectId,
    onSaved(path) {
      void cache.invalidateQueries({ queryKey: projectFilesKey(source, projectId, dir) });
      onNotice(`Saved “${path}”.`);
    },
    onError,
  });
  const { file: openFile, dirty, saving, refused } = editor;

  const filesQuery = useQuery({
    queryKey: projectFilesKey(source, projectId, dir),
    queryFn: loadProjectFiles(source, projectId, dir),
    retry: false,
  });

  const breadcrumbs = useMemo(() => buildFileBreadcrumbs(projectId, dir), [projectId, dir]);

  return (
    <div className="space-y-5">
      <Card data-slot="project-files-card" className="gap-4 py-4 shadow-none">
        <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-2 px-4">
          <div className="flex min-w-0 flex-wrap items-center gap-1.5">
            <FolderOpen className="text-muted-foreground size-4 shrink-0" aria-hidden="true" />
            <nav
              aria-label="Project directory breadcrumb"
              className="flex flex-wrap items-center gap-1 text-sm"
            >
              {breadcrumbs.map((crumb, idx) => {
                const isLast = idx === breadcrumbs.length - 1;
                return (
                  <span key={crumb.path || "__root__"} className="inline-flex items-center gap-1">
                    {idx > 0 && (
                      <ChevronRight className="text-muted-foreground size-3.5" aria-hidden="true" />
                    )}
                    {isLast ? (
                      <span className="font-mono font-medium">{crumb.label}</span>
                    ) : (
                      <button
                        type="button"
                        onClick={() => setDir(crumb.path)}
                        className="text-muted-foreground hover:text-foreground cursor-pointer font-mono underline-offset-4 hover:underline"
                      >
                        {crumb.label}
                      </button>
                    )}
                  </span>
                );
              })}
            </nav>
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => void filesQuery.refetch()}
            >
              <RefreshCw className="size-3.5" aria-hidden="true" />
              Reload
            </Button>
            <Button asChild size="sm" variant="outline">
              <Link to={`/files/projects/${encodeURIComponent(projectId)}`}>
                Open in Files
                <ArrowUpRight className="size-3.5" aria-hidden="true" />
              </Link>
            </Button>
          </div>
        </CardHeader>
        <CardContent className="space-y-4 px-4">
          {filesQuery.isPending ? (
            <p className="text-muted-foreground flex items-center gap-2 py-6 text-sm">
              <LoaderCircle className="size-4 motion-safe:animate-spin" aria-hidden="true" />
              Loading files…
            </p>
          ) : filesQuery.isError && !filesQuery.data ? (
            <LoadProblem subject="project files" machine={machine} query={filesQuery} />
          ) : !filesQuery.data ||
            (filesQuery.data.entries.length === 0 && filesQuery.data.parent == null) ? (
            <p className="text-muted-foreground rounded-lg border border-dashed py-8 text-center text-sm">
              This project directory is empty.
            </p>
          ) : (
            <div className="overflow-x-auto rounded-lg border">
              <table className="w-full text-left text-sm">
                <thead className="bg-muted/40 text-muted-foreground border-b text-xs">
                  <tr>
                    <th className="px-3 py-2 font-medium">Name</th>
                    <th className="px-3 py-2 font-medium">Size</th>
                    <th className="px-3 py-2 font-medium">Modified</th>
                  </tr>
                </thead>
                <tbody className="divide-y">
                  {filesQuery.data.parent !== null && filesQuery.data.parent !== undefined && (
                    <tr className="hover:bg-accent/30">
                      <td className="px-3 py-2">
                        <button
                          type="button"
                          onClick={() => setDir(filesQuery.data.parent ?? "")}
                          className="inline-flex cursor-pointer items-center gap-2 font-mono text-sm underline-offset-4 hover:underline"
                        >
                          <ArrowUp className="text-muted-foreground size-4" aria-hidden="true" />
                          ..
                        </button>
                      </td>
                      <td className="text-muted-foreground px-3 py-2 text-xs">—</td>
                      <td className="text-muted-foreground px-3 py-2 text-xs">—</td>
                    </tr>
                  )}
                  {[...filesQuery.data.entries]
                    .sort((a, b) => {
                      if (a.is_dir !== b.is_dir) return a.is_dir ? -1 : 1;
                      return a.name.localeCompare(b.name);
                    })
                    .map((entry) => {
                      const entryPath = joinRelPath(filesQuery.data.path, entry.name);
                      const isCurrent = openFile?.path === entryPath;
                      return (
                        <tr
                          key={entryPath}
                          className={cn(
                            "transition-colors",
                            isCurrent ? "bg-accent/50" : "hover:bg-accent/30",
                          )}
                        >
                          <td className="px-3 py-2">
                            <button
                              type="button"
                              onClick={() => {
                                if (entry.is_dir) setDir(entryPath);
                                else editor.open(entryPath);
                              }}
                              className="inline-flex cursor-pointer items-center gap-2 font-mono text-sm underline-offset-4 hover:underline"
                            >
                              {entry.is_dir ? (
                                <Folder
                                  className="text-muted-foreground size-4 shrink-0"
                                  aria-hidden="true"
                                />
                              ) : (
                                <File
                                  className="text-muted-foreground size-4 shrink-0"
                                  aria-hidden="true"
                                />
                              )}
                              <span>
                                {entry.name}
                                {entry.is_dir ? "/" : ""}
                              </span>
                            </button>
                          </td>
                          <td className="text-muted-foreground px-3 py-2 font-mono text-xs tabular-nums">
                            {entry.is_dir ? "—" : formatBytes(entry.size)}
                          </td>
                          <td className="text-muted-foreground px-3 py-2 text-xs tabular-nums">
                            {formatUnixDate(entry.modified)}
                          </td>
                        </tr>
                      );
                    })}
                </tbody>
              </table>
            </div>
          )}

          {/* Inline File Editor */}
          {openFile && (
            <div data-slot="project-file-editor" className="space-y-3 rounded-lg border p-3.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex min-w-0 flex-wrap items-center gap-2">
                  <code className="font-mono text-sm font-medium break-all">{openFile.path}</code>
                  <Badge variant={dirty ? "warning" : "muted"}>
                    {dirty ? "Unsaved changes" : "Saved"}
                  </Badge>
                </div>
                <div className="flex flex-wrap items-center gap-1.5">
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={openFile.loading || saving}
                    disabledReason="Wait for file operation to finish."
                    onClick={() => editor.open(openFile.path)}
                  >
                    <RefreshCw className="size-3.5" aria-hidden="true" />
                    Reload
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    disabled={openFile.loading || saving || !dirty || refused}
                    disabledReason={
                      refused ? refusedReason : dirty ? "Saving file…" : "No unsaved changes."
                    }
                    onClick={() => void editor.save()}
                  >
                    <Save className="size-3.5" aria-hidden="true" />
                    {saving ? "Saving…" : "Save"}
                  </Button>
                  <Button type="button" size="sm" variant="ghost" onClick={editor.close}>
                    <X className="size-3.5" aria-hidden="true" />
                    Close
                  </Button>
                </div>
              </div>
              <RefusedSave editor={editor} />
              {openFile.loading ? (
                <p className="text-muted-foreground py-6 text-sm">Loading file…</p>
              ) : (
                <CodeEditor
                  aria-label={`Edit ${openFile.path}`}
                  label={openFile.path}
                  language={codeLanguageForPath(openFile.path)}
                  rows={16}
                  value={openFile.buffer}
                  onValueChange={editor.edit}
                />
              )}
            </div>
          )}
        </CardContent>
      </Card>

      <LeaveFileDialog editor={editor} />
    </div>
  );
}

// ---- Project Detail View -------------------------------------------------------------------

function ProjectDetailView({
  source,
  machine,
  projectId,
  tab,
  onSyncProjects,
}: {
  source?: string;
  machine: string;
  projectId: string;
  tab: ProjectTab;
  onSyncProjects: (state: ProjectsState) => void;
}) {
  const navigate = useNavigate();
  const cache = useQueryClient();

  const detailQuery = useQuery({
    queryKey: projectDetailKey(source, projectId),
    queryFn: loadProjectDetail(source, projectId),
    retry: false,
  });

  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [showRename, setShowRename] = useState(false);
  const [renameError, setRenameError] = useState<string | null>(null);
  const [showDelete, setShowDelete] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);

  useEffect(() => {
    setNotice(null);
    setError(null);
  }, [projectId]);

  async function reloadDetail() {
    await cache.invalidateQueries({ queryKey: projectDetailKey(source, projectId) });
  }

  async function handleArchiveToggle(archived: boolean) {
    setBusyAction("archive");
    setError(null);
    setNotice(null);
    try {
      const next = archived
        ? await unarchiveProject(source, projectId)
        : await archiveProject(source, projectId);
      onSyncProjects(next);
      await reloadDetail();
      setNotice(archived ? `Restored project “${projectId}”.` : `Archived project “${projectId}”.`);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Failed to update project status.");
    } finally {
      setBusyAction(null);
    }
  }

  async function handleRename(newId: string) {
    setBusyAction("rename");
    setRenameError(null);
    setError(null);
    try {
      const report = await renameProject(source, { id: projectId, new_id: newId });
      onSyncProjects(report.projects);
      const summary = formatRenameSummary(report);
      setShowRename(false);
      navigate(projectHref(report.id, tab), { replace: true });
      setNotice(summary.notice);
      if (summary.warning) setError(summary.warning);
    } catch (cause) {
      setRenameError(cause instanceof Error ? cause.message : "Failed to rename project.");
    } finally {
      setBusyAction(null);
    }
  }

  async function handleDelete() {
    setBusyAction("delete");
    setDeleteError(null);
    try {
      const next = await removeProject(source, projectId);
      onSyncProjects(next);
      setShowDelete(false);
      navigate(projectHref(), { replace: true });
    } catch (cause) {
      setDeleteError(cause instanceof Error ? cause.message : "Failed to delete project.");
    } finally {
      setBusyAction(null);
    }
  }

  const detail = detailQuery.data;
  const archived = detail ? isProjectArchived(detail) : false;

  return (
    <SettingsSection
      data-slot="settings-project-detail"
      title={
        <span className="inline-flex flex-wrap items-center gap-2">
          <Button asChild variant="ghost" size="sm" className="-ml-2">
            <Link to={projectHref()}>
              <ArrowLeft className="size-4" aria-hidden="true" />
              Projects
            </Link>
          </Button>
          <span>{detail?.name ?? projectId}</span>
          <Badge variant="outline" className="font-mono">
            {projectId}
          </Badge>
          {archived && <Badge variant="muted">Archived</Badge>}
        </span>
      }
      actions={
        detail && (
          <div className="flex flex-wrap items-center gap-1.5">
            {detail.parent && (
              <Button asChild size="sm" variant="outline">
                <Link to={projectHref(detail.parent)}>
                  <ArrowUp className="size-3.5" aria-hidden="true" />
                  {detail.parent}
                </Link>
              </Button>
            )}
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => {
                setRenameError(null);
                setShowRename(true);
              }}
            >
              <Pencil className="size-3.5" aria-hidden="true" />
              Rename slug
            </Button>
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={busyAction !== null}
              disabledReason="Wait for current action to finish."
              onClick={() => void handleArchiveToggle(archived)}
            >
              {archived ? (
                <>
                  <RotateCcw className="size-3.5" aria-hidden="true" />
                  Restore
                </>
              ) : (
                <>
                  <Archive className="size-3.5" aria-hidden="true" />
                  Archive
                </>
              )}
            </Button>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              className="text-destructive hover:text-destructive"
              onClick={() => {
                setDeleteError(null);
                setShowDelete(true);
              }}
            >
              <Trash2 className="size-3.5" aria-hidden="true" />
              Delete
            </Button>
          </div>
        )
      }
    >
      <Messages
        actions={{
          notice,
          error,
          clear: (message) => (message === "notice" ? setNotice(null) : setError(null)),
        }}
        slotPrefix="project-detail"
      />

      {/* Tab strip */}
      <nav
        aria-label="Project detail sections"
        data-slot="project-tabs"
        className="mb-5 flex flex-wrap gap-1 border-b pb-2"
      >
        {PROJECT_TABS.map((item) => {
          const active = tab === item.id;
          return (
            <Link
              key={item.id}
              to={projectHref(projectId, item.id)}
              aria-current={active ? "page" : undefined}
              className={cn(
                "rounded-md px-3 py-1.5 text-sm font-medium transition-colors",
                active
                  ? "bg-accent text-foreground"
                  : "text-muted-foreground hover:bg-accent/50 hover:text-foreground",
              )}
            >
              {item.label}
            </Link>
          );
        })}
      </nav>

      {detailQuery.isPending ? (
        <p className="text-muted-foreground flex items-center gap-2 py-10 text-sm">
          <LoaderCircle className="size-4 motion-safe:animate-spin" aria-hidden="true" />
          Loading project…
        </p>
      ) : detailQuery.isError && !detail ? (
        <LoadProblem subject={`project ${projectId}`} machine={machine} query={detailQuery} />
      ) : detail ? (
        <>
          {tab === "overview" && (
            <ProjectOverviewTab
              source={source}
              detail={detail}
              onCreatedSubproject={(next, subName) => {
                onSyncProjects(next);
                void reloadDetail();
                setNotice(`Created sub-project “${subName}”.`);
              }}
              onError={setError}
            />
          )}
          {tab === "services" && (
            <ProjectServicesTab
              source={source}
              detail={detail}
              onDetailUpdated={(next) =>
                cache.setQueryData(projectDetailKey(source, projectId), next)
              }
              onReload={reloadDetail}
              onNotice={setNotice}
              onError={setError}
            />
          )}
          {tab === "workspaces" && (
            <ProjectWorkspacesTab
              source={source}
              projectId={detail.id}
              machine={machine}
              onNotice={setNotice}
              onError={setError}
            />
          )}
          {tab === "files" && (
            <ProjectFilesTab
              source={source}
              projectId={detail.id}
              machine={machine}
              onNotice={setNotice}
              onError={setError}
            />
          )}
        </>
      ) : null}

      {showRename && detail && (
        <RenameProjectDialog
          project={{ id: detail.id, name: detail.name }}
          busy={busyAction === "rename"}
          error={renameError}
          onConfirm={(newId) => void handleRename(newId)}
          onClose={() => {
            setShowRename(false);
            setRenameError(null);
          }}
        />
      )}

      {showDelete && detail && (
        <ConfirmDialog
          title={`Delete project “${detail.name}”?`}
          confirmLabel="Delete permanently"
          busy={busyAction === "delete"}
          error={deleteError}
          onConfirm={() => void handleDelete()}
          onClose={() => {
            setShowDelete(false);
            setDeleteError(null);
          }}
        >
          <p>
            Permanently deletes project <code className="font-mono">{detail.id}</code>. This action
            cannot be undone.
          </p>
        </ConfirmDialog>
      )}
    </SettingsSection>
  );
}

// ---- Projects List View --------------------------------------------------------------------

function ProjectsSection({ source }: { source?: string }) {
  const cache = useQueryClient();
  const [params] = useSearchParams();
  const selectedProjectId = params.get("project")?.trim() || null;
  const activeTab = parseProjectTab(params.get("tab"));
  const machine = source ? sourceName(source) : "this machine";

  const query = useQuery({
    queryKey: projectsKey(source),
    queryFn: loadProjects(source),
    refetchInterval: 30_000,
    retry: false,
  });

  const [search, setSearch] = useState("");
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busyKey, setBusyKey] = useState<string | null>(null);

  // Create form
  const [showCreate, setShowCreate] = useState(false);
  const [newName, setNewName] = useState("");
  const [newParent, setNewParent] = useState("");
  const [newDesc, setNewDesc] = useState("");
  const [createError, setCreateError] = useState<string | null>(null);

  // Rename & delete dialogs
  const [renameTarget, setRenameTarget] = useState<Project | null>(null);
  const [renameError, setRenameError] = useState<string | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<Project | null>(null);
  const [deleteError, setDeleteError] = useState<string | null>(null);

  function syncProjectsState(state: ProjectsState) {
    cache.setQueryData(projectsKey(source), state);
    cache.setQueryData(
      settingsProjectsKey(source),
      state.projects.filter((p) => !isProjectArchived(p)),
    );
  }

  if (selectedProjectId) {
    return (
      <ProjectDetailView
        key={selectedProjectId}
        source={source}
        machine={machine}
        projectId={selectedProjectId}
        tab={activeTab}
        onSyncProjects={syncProjectsState}
      />
    );
  }

  const allProjects = query.data?.projects ?? [];
  const activeProjects = allProjects.filter((p) => !isProjectArchived(p));
  const archivedProjects = allProjects.filter((p) => isProjectArchived(p));

  const filteredActive = filterProjects(activeProjects, search);
  const filteredArchived = filterProjects(archivedProjects, search);
  const activeRows = projectTreeRows(filteredActive);
  const archivedRows = projectTreeRows(filteredArchived);
  const parentTreeOptions = [
    { value: "", label: "None (top level)" },
    ...projectTreeRows(activeProjects).map(({ depth, project }) => ({
      value: project.id,
      label: `${"\u00a0\u00a0".repeat(depth)}${project.name} (${project.id})`,
    })),
  ];

  async function handleCreateSubmit(event: FormEvent) {
    event.preventDefault();
    setCreateError(null);
    const trimmed = newName.trim();
    if (!trimmed) {
      setCreateError("A project name is required.");
      return;
    }
    setBusyKey("create");
    try {
      const next = await createProject(source, {
        name: trimmed,
        description: newDesc.trim() || null,
        parent: newParent.trim() || null,
      });
      syncProjectsState(next);
      setNewName("");
      setNewDesc("");
      setNewParent("");
      setShowCreate(false);
      setNotice(`Created project “${trimmed}”.`);
    } catch (cause) {
      setCreateError(cause instanceof Error ? cause.message : "Failed to create project.");
    } finally {
      setBusyKey(null);
    }
  }

  async function handleArchive(project: Project) {
    setBusyKey(`archive:${project.id}`);
    setError(null);
    setNotice(null);
    try {
      const next = await archiveProject(source, project.id);
      syncProjectsState(next);
      setNotice(`Archived “${project.name}”.`);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Failed to archive project.");
    } finally {
      setBusyKey(null);
    }
  }

  async function handleUnarchive(project: Project) {
    setBusyKey(`unarchive:${project.id}`);
    setError(null);
    setNotice(null);
    try {
      const next = await unarchiveProject(source, project.id);
      syncProjectsState(next);
      setNotice(`Restored “${project.name}”.`);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Failed to restore project.");
    } finally {
      setBusyKey(null);
    }
  }

  async function handleConfirmRename(newId: string) {
    if (!renameTarget) return;
    setBusyKey(`rename:${renameTarget.id}`);
    setRenameError(null);
    setError(null);
    try {
      const report = await renameProject(source, { id: renameTarget.id, new_id: newId });
      syncProjectsState(report.projects);
      const summary = formatRenameSummary(report);
      setNotice(summary.notice);
      if (summary.warning) setError(summary.warning);
      setRenameTarget(null);
    } catch (cause) {
      setRenameError(cause instanceof Error ? cause.message : "Failed to rename project.");
    } finally {
      setBusyKey(null);
    }
  }

  async function handleConfirmDelete() {
    if (!deleteTarget) return;
    setBusyKey(`remove:${deleteTarget.id}`);
    setDeleteError(null);
    try {
      const next = await removeProject(source, deleteTarget.id);
      syncProjectsState(next);
      setNotice(`Deleted project “${deleteTarget.name}”.`);
      setDeleteTarget(null);
    } catch (cause) {
      setDeleteError(cause instanceof Error ? cause.message : "Failed to delete project.");
    } finally {
      setBusyKey(null);
    }
  }

  return (
    <SettingsSection
      data-slot="settings-projects"
      title="Projects"
      description="Registered project workspaces, nested sub-projects, Hive services, lifecycle hooks, and project-scoped files."
      actions={
        <Button
          type="button"
          data-slot="project-new"
          variant={showCreate ? "outline" : "default"}
          onClick={() => {
            setShowCreate((open) => !open);
            setCreateError(null);
          }}
        >
          {showCreate ? (
            <>
              <X className="size-4" aria-hidden="true" />
              Close form
            </>
          ) : (
            <>
              <Plus className="size-4" aria-hidden="true" />
              New project
            </>
          )}
        </Button>
      }
    >
      <Messages
        actions={{
          notice,
          error,
          clear: (message) => (message === "notice" ? setNotice(null) : setError(null)),
        }}
        slotPrefix="projects"
      />

      {/* Create project form */}
      {showCreate && (
        <Card data-slot="project-create-form" className="mb-5 gap-4 py-4 shadow-none">
          <CardHeader className="px-4">
            <CardTitle className="text-base">New project</CardTitle>
          </CardHeader>
          <CardContent className="px-4">
            <form className="space-y-4" onSubmit={(event) => void handleCreateSubmit(event)}>
              <div className="grid gap-4 sm:grid-cols-2">
                <Field label="Name">
                  {(control) => (
                    <Input
                      {...control}
                      placeholder="My app"
                      value={newName}
                      onChange={(e) => setNewName(e.target.value)}
                    />
                  )}
                </Field>
                <Field label="Parent project (optional)">
                  {(control) => (
                    <Select
                      {...control}
                      options={parentTreeOptions}
                      value={newParent}
                      onValueChange={setNewParent}
                    />
                  )}
                </Field>
                <Field label="Description (optional)" className="sm:col-span-2">
                  {(control) => (
                    <Input
                      {...control}
                      placeholder="Optional one-liner"
                      value={newDesc}
                      onChange={(e) => setNewDesc(e.target.value)}
                    />
                  )}
                </Field>
              </div>
              {createError && (
                <p role="alert" className="text-destructive text-sm">
                  {createError}
                </p>
              )}
              <div className="flex justify-end gap-2">
                <Button type="button" variant="outline" onClick={() => setShowCreate(false)}>
                  Cancel
                </Button>
                <Button
                  type="submit"
                  disabled={busyKey === "create"}
                  disabledReason="Creating project…"
                >
                  <Plus className="size-4" aria-hidden="true" />
                  {busyKey === "create" ? "Creating…" : "Add project"}
                </Button>
              </div>
            </form>
          </CardContent>
        </Card>
      )}

      {query.isPending ? (
        <PageLoader variant="compact" label="Loading projects…" />
      ) : query.isError && !query.data ? (
        <LoadProblem subject="projects" machine={machine} query={query} />
      ) : activeProjects.length === 0 && archivedProjects.length === 0 ? (
        <div
          data-slot="projects-empty"
          className="rounded-xl border border-dashed px-6 py-14 text-center"
        >
          <Folder className="text-muted-foreground mx-auto mb-4 size-6" aria-hidden="true" />
          <h4 className="font-medium">No projects on {machine} yet</h4>
          <p className="text-muted-foreground mx-auto mt-2 max-w-sm text-sm leading-relaxed">
            Register a project to organize workspaces, Hive services, hooks, agents, and secrets.
          </p>
          <Button type="button" className="mt-5" onClick={() => setShowCreate(true)}>
            <Plus className="size-4" aria-hidden="true" />
            New project
          </Button>
        </div>
      ) : (
        <div className="space-y-5">
          {/* Search bar */}
          <div className="flex flex-wrap items-center gap-3">
            <div className="focus-within:ring-ring flex min-w-48 flex-1 items-center gap-2 rounded-lg border px-3 focus-within:ring-2 sm:max-w-72">
              <Search className="text-muted-foreground size-4 shrink-0" aria-hidden="true" />
              <input
                aria-label="Search projects"
                placeholder="Search projects…"
                value={search}
                onChange={(event) => setSearch(event.target.value)}
                className="placeholder:text-muted-foreground h-8 w-full min-w-0 bg-transparent text-sm outline-none"
              />
              {search && (
                <button
                  type="button"
                  aria-label="Clear search"
                  className="focus-visible:ring-ring rounded-sm outline-none focus-visible:ring-2"
                  onClick={() => setSearch("")}
                >
                  <X className="text-muted-foreground size-4" aria-hidden="true" />
                </button>
              )}
            </div>
            <p role="status" className="text-muted-foreground text-xs sm:ml-auto">
              {search.trim()
                ? `${activeRows.length} of ${activeProjects.length}`
                : activeProjects.length}{" "}
              active {activeProjects.length === 1 ? "project" : "projects"}
            </p>
          </div>

          {/* Active projects tree */}
          {activeRows.length > 0 ? (
            <Card className="gap-0 p-0 shadow-none">
              <ul aria-label="Active projects" className="divide-y">
                {activeRows.map(({ depth, project }) => {
                  const rowBusy = busyKey !== null;
                  return (
                    <li
                      key={project.id}
                      data-slot="project-row"
                      data-project={project.id}
                      className="px-4 py-3"
                    >
                      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
                        <div
                          className="min-w-0 flex-1 basis-64"
                          style={{ paddingLeft: `${depth * 20}px` }}
                        >
                          <div className="flex flex-wrap items-center gap-2">
                            {depth > 0 && (
                              <CornerDownRight
                                className="text-muted-foreground size-3.5 shrink-0"
                                aria-hidden="true"
                              />
                            )}
                            <Link
                              to={projectHref(project.id)}
                              className="focus-visible:ring-ring rounded-sm text-sm font-medium underline-offset-4 outline-none hover:underline focus-visible:ring-2"
                            >
                              {project.name}
                            </Link>
                            <code className="bg-muted text-muted-foreground rounded px-1.5 py-0.5 font-mono text-xs">
                              {project.id}
                            </code>
                          </div>
                          {project.description && (
                            <p className="text-muted-foreground mt-1 text-sm">
                              {project.description}
                            </p>
                          )}
                        </div>
                        <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                          <span className="text-muted-foreground mr-1 text-xs tabular-nums">
                            {formatUnixDate(project.created_at)}
                          </span>
                          <Button asChild size="sm" variant="outline">
                            <Link to={projectHref(project.id)}>Open</Link>
                          </Button>
                          <Button
                            type="button"
                            size="sm"
                            variant="ghost"
                            disabled={rowBusy}
                            disabledReason="Wait for current action to finish."
                            onClick={() => {
                              setRenameError(null);
                              setRenameTarget(project);
                            }}
                          >
                            <Pencil className="size-3.5" aria-hidden="true" />
                            Rename
                          </Button>
                          <Button
                            type="button"
                            size="sm"
                            variant="ghost"
                            disabled={rowBusy}
                            disabledReason="Wait for current action to finish."
                            onClick={() => void handleArchive(project)}
                          >
                            <Archive className="size-3.5" aria-hidden="true" />
                            Archive
                          </Button>
                        </div>
                      </div>
                    </li>
                  );
                })}
              </ul>
            </Card>
          ) : (
            <div className="rounded-xl border border-dashed py-10 text-center">
              <h4 className="font-medium">
                {activeProjects.length === 0 ? "No active projects" : "No projects match"}
              </h4>
              {search.trim() && (
                <Button
                  type="button"
                  variant="outline"
                  className="mt-4"
                  onClick={() => setSearch("")}
                >
                  Clear search
                </Button>
              )}
            </div>
          )}

          {/* Archived projects */}
          {archivedProjects.length > 0 && (
            <Disclosure
              title="Archived projects"
              summary={`${archivedProjects.length} archived`}
              slot="projects-archived"
              contentClassName="p-0"
            >
              {archivedRows.length === 0 ? (
                <p className="text-muted-foreground px-4 py-6 text-center text-sm">
                  No archived projects match “{search}”.
                </p>
              ) : (
                <ul aria-label="Archived projects" className="divide-y">
                  {archivedRows.map(({ depth, project }) => {
                    const rowBusy = busyKey !== null;
                    return (
                      <li
                        key={project.id}
                        data-slot="project-archived-row"
                        className="flex flex-wrap items-center justify-between gap-3 px-4 py-3"
                      >
                        <div className="min-w-0 flex-1" style={{ paddingLeft: `${depth * 20}px` }}>
                          <div className="flex flex-wrap items-center gap-2">
                            {depth > 0 && (
                              <CornerDownRight
                                className="text-muted-foreground size-3.5 shrink-0"
                                aria-hidden="true"
                              />
                            )}
                            <Link
                              to={projectHref(project.id)}
                              className="text-muted-foreground text-sm font-medium underline-offset-4 hover:underline"
                            >
                              {project.name}
                            </Link>
                            <code className="text-muted-foreground font-mono text-xs">
                              {project.id}
                            </code>
                          </div>
                          <p className="text-muted-foreground mt-0.5 text-xs">
                            Archived {formatUnixDate(project.archived_at ?? project.created_at)}
                          </p>
                        </div>
                        <div className="flex shrink-0 items-center gap-1.5">
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            disabled={rowBusy}
                            disabledReason="Wait for current action to finish."
                            onClick={() => void handleUnarchive(project)}
                          >
                            <RotateCcw className="size-3.5" aria-hidden="true" />
                            Restore
                          </Button>
                          <Button
                            type="button"
                            size="sm"
                            variant="ghost"
                            className="text-destructive hover:text-destructive"
                            disabled={rowBusy}
                            disabledReason="Wait for current action to finish."
                            onClick={() => {
                              setDeleteError(null);
                              setDeleteTarget(project);
                            }}
                          >
                            <Trash2 className="size-3.5" aria-hidden="true" />
                            Delete
                          </Button>
                        </div>
                      </li>
                    );
                  })}
                </ul>
              )}
            </Disclosure>
          )}
        </div>
      )}

      {renameTarget && (
        <RenameProjectDialog
          project={{ id: renameTarget.id, name: renameTarget.name }}
          busy={busyKey === `rename:${renameTarget.id}`}
          error={renameError}
          onConfirm={(newId) => void handleConfirmRename(newId)}
          onClose={() => {
            setRenameTarget(null);
            setRenameError(null);
          }}
        />
      )}

      {deleteTarget && (
        <ConfirmDialog
          title={`Delete project “${deleteTarget.name}”?`}
          confirmLabel="Delete permanently"
          busy={busyKey === `remove:${deleteTarget.id}`}
          error={deleteError}
          onConfirm={() => void handleConfirmDelete()}
          onClose={() => {
            setDeleteTarget(null);
            setDeleteError(null);
          }}
        >
          <p>
            Permanently deletes project <code className="font-mono">{deleteTarget.id}</code>. This
            cannot be undone.
          </p>
        </ConfirmDialog>
      )}
    </SettingsSection>
  );
}

export function ProjectsSettings() {
  const [source] = useSettingsSource();
  return <ProjectsSection key={source ?? ""} source={source} />;
}

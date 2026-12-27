import { useEffect, useState, type FormEvent } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Code2,
  FileText,
  FolderGit2,
  LoaderCircle,
  Play,
  Plus,
  Terminal,
  Trash2,
  Webhook,
} from "lucide-react";

import {
  Badge,
  Button,
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  Field,
  Input,
  Select,
  Switch,
} from "@design-system/ui";

import { errorText } from "../../../lib/app-chat-errors";
import { fileNameOf } from "../../../lib/files";
import { inRequestOrder, startPolling } from "../../../lib/polling";
import {
  createProjectHook,
  createWorkspace,
  formatUnixDate,
  hookRelPath,
  killWorkspaceTerminal,
  loadProjectWorkspaces,
  openWorkspaceTerminal,
  peekWorkspaceTerminal,
  projectWorkspacesKey,
  readProjectHookLog,
  removeWorkspace,
  runProjectHook,
  sendWorkspaceTerminal,
  type ProjectHookLog,
  type WorkspaceDto,
  type WorkspacesState,
  type WorkspaceTerm,
} from "../../../lib/projects";
import { ConfirmDialog } from "../ConfirmDialog";
import { LoadProblem } from "../shared";
import { LeaveFileDialog } from "../shared/SettingsPrimitives";
import { useProjectFileEditor } from "../useProjectFileEditor";
import { HookEditorCard, HookLogCard, hookStatusBadge } from "./HookPanels";
import { WorkspaceTerminalCard } from "./WorkspaceTerminalCard";

const HOOK_TEMPLATE_OPTIONS = [
  { value: "blank", label: "blank" },
  { value: "init", label: "init (git clone)" },
  { value: "workspace", label: "workspace (git worktree)" },
] as const;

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

export function ProjectWorkspacesTab({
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
  // By workspace: a key that hangs holds up the next one to its own terminal, not to the others.
  const [termsSending, setTermsSending] = useState<readonly string[]>([]);
  const termSending = openTermName !== null && termsSending.includes(openTermName);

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
  const { file: hookFile } = hookEditor;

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
      {openTermName && (
        <WorkspaceTerminalCard
          workspaceName={openTermName}
          snapshot={termSnapshot}
          sending={termSending}
          onSend={(text, key) => void handleSendTerminal(text, key)}
          onKill={() => void handleKillTerminal()}
          onRestart={() => void handleOpenTerminal(openTermName)}
          onClose={() => {
            setOpenTermName(null);
            termView.set(null);
          }}
        />
      )}

      {watchedHook && (
        <HookLogCard
          hookName={watchedHook}
          hookLog={hookLog}
          onClose={() => {
            setWatchedHook(null);
            setHookLog(null);
          }}
        />
      )}

      {hookFile && <HookEditorCard editor={hookEditor} />}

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

      {hookFile && <LeaveFileDialog editor={hookEditor} name={fileNameOf(hookFile.path)} />}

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

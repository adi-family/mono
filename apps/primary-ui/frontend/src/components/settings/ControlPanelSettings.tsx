import { useEffect, useState } from "react";
import { useInfiniteQuery, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  AlertCircle,
  ArrowDownToLine,
  ArrowUpCircle,
  Bug,
  CheckCircle2,
  Loader2,
  RefreshCw,
  RotateCw,
} from "lucide-react";

import { Button, SettingsSection, Switch } from "@design-system/ui";

import { ChatMarkdown } from "../ChatMarkdown";
import { PageLoader } from "../PageLoader";
import { useAcl } from "../../lib/acl";
import { appApiBase, appHref } from "../../lib/app-api";
import { sourceName } from "../../lib/app-chat-sources";
import { usePwaInstall } from "../../lib/pwa";
import { settingsRequest } from "../../lib/settings-api";
import { useSettingsSource } from "../../lib/settings-source";

type SystemAction = {
  id: string;
  title: string;
  args: string[];
};

type SystemService = {
  id: string;
  name: string;
  enabled: boolean;
  running: boolean;
  detail: string;
  actions: SystemAction[];
};

type SystemSetup = {
  location_durable: boolean;
  dns_route: boolean;
  front_door: boolean;
  front_door_answering: boolean;
  ready: boolean;
};

type SystemStatus = {
  any_running: boolean;
  services: SystemService[];
  setup: SystemSetup;
  live_runs: number;
};

export type UpdateState = {
  installed: string;
  running: string;
  latest: string | null;
  update_available: boolean;
  platform: string;
  has_artifact: boolean | null;
  notes: string | null;
  outcome: string | null;
  error: string | null;
  error_kind: string | null;
  checked_secs_ago: number | null;
  installed_secs_ago: number | null;
  stale: boolean;
  installing: boolean;
};

type DiagnosticReport = {
  download_url: string;
  file_name: string;
  bytes: number;
  files: string[];
  findings: string[];
};

type ChangelogEntry = {
  version: string;
  date: string | null;
  notes: string;
};

type ChangelogPage = {
  entries: ChangelogEntry[];
  offset: number;
  limit: number;
  total: number;
  has_more: boolean;
};

const systemQueryKey = (source?: string) =>
  ["settings-control-panel", "system", source ?? ""] as const;
const updateQueryKey = (source?: string) =>
  ["settings-control-panel", "update", source ?? ""] as const;
const changelogQueryKey = (source?: string) =>
  ["settings-control-panel", "changelog", source ?? ""] as const;
const CHANGELOG_PAGE_SIZE = 10;

function diagnoseDownloadHref(source: string | undefined, downloadUrl: string): string {
  if (!source) return appHref(downloadUrl);
  return `${appApiBase(source)}${downloadUrl.replace(/^\/api(?=\/|$)/, "")}`;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** What the Updates card says about the machine's last check or install. */
export function updateStatusLine(update?: UpdateState): string {
  if (update?.update_available && update.latest) {
    const { outcome, error } = update;
    const offer = `Version ${update.latest} is available.`;
    if (outcome === "rolled-back")
      return `${offer} The last update was rolled back${error ? `: ${error}` : "."}`;
    // The outcome `error` is a failed check. It says nothing about the version found before it.
    return error && outcome !== "error" ? `${offer} The last attempt failed: ${error}` : offer;
  }
  if (update?.outcome === "up-to-date") return "Up to date.";
  return update?.error ?? "Check the release channel for a newer build.";
}

function ControlPanelSection({ source }: { source?: string }) {
  const machine = source ? sourceName(source) : "this machine";
  const acl = useAcl(source);
  const canSystemRead = acl.can("system:read");
  const canSystemManage = acl.can("system:manage");
  const canSystemDiagnose = acl.can("system:diagnose");
  const canUpdateRead = acl.can("update:read");
  const canUpdateCheck = acl.can("update:check");
  const canUpdateRun = acl.can("update:run");
  const pwa = usePwaInstall();
  const queryClient = useQueryClient();

  const systemKey = systemQueryKey(source);
  const updateKey = updateQueryKey(source);
  const changelogKey = changelogQueryKey(source);

  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [restarting, setRestarting] = useState(false);
  const [checkingUpdate, setCheckingUpdate] = useState(false);
  const [installingUpdate, setInstallingUpdate] = useState(false);
  const [collectingReport, setCollectingReport] = useState(false);
  const [report, setReport] = useState<DiagnosticReport | null>(null);
  const [error, setError] = useState<string | null>(null);

  const systemQuery = useQuery({
    queryKey: systemKey,
    queryFn: ({ signal }) => settingsRequest<SystemStatus>(source, "/system", undefined, signal),
    enabled: canSystemRead,
    refetchInterval: restarting ? false : source ? 10_000 : 4_000,
    retry: false,
  });

  const updateQuery = useQuery({
    queryKey: updateKey,
    queryFn: ({ signal }) => settingsRequest<UpdateState>(source, "/update", undefined, signal),
    enabled: canUpdateRead,
    refetchInterval: (query) => (query.state.data?.installing || installingUpdate ? 2_000 : 30_000),
    retry: false,
  });

  const changelogQuery = useInfiniteQuery({
    queryKey: changelogKey,
    initialPageParam: 0,
    enabled: canUpdateRead,
    queryFn: ({ pageParam, signal }) =>
      settingsRequest<ChangelogPage>(
        source,
        `/update/changelog?offset=${pageParam}&limit=${CHANGELOG_PAGE_SIZE}`,
        undefined,
        signal,
      ),
    getNextPageParam: (lastPage) =>
      lastPage.has_more ? lastPage.offset + lastPage.entries.length : undefined,
    retry: false,
  });

  useEffect(() => {
    if (!restarting) return;
    let cancelled = false;
    const deadline = Date.now() + 90_000;
    const healthUrl = source ? `${appApiBase(source)}/health` : appHref("/api/health");

    async function pollHealth() {
      // Wait briefly so the detached restart actually stops the old process first.
      await new Promise((r) => setTimeout(r, 1_500));
      while (!cancelled && Date.now() < deadline) {
        try {
          const res = await fetch(healthUrl, { cache: "no-store" });
          if (res.ok) {
            if (!cancelled) {
              setRestarting(false);
              void queryClient.invalidateQueries({ queryKey: systemQueryKey(source) });
              void queryClient.invalidateQueries({ queryKey: updateQueryKey(source) });
              void queryClient.invalidateQueries({ queryKey: changelogQueryKey(source) });
            }
            return;
          }
        } catch {
          // Still restarting
        }
        await new Promise((r) => setTimeout(r, 1_000));
      }
      if (!cancelled) {
        setRestarting(false);
        setError(
          `ADI on ${machine} did not come back within 90 seconds. Check the system logs or try reloading.`,
        );
      }
    }

    void pollHealth();
    return () => {
      cancelled = true;
    };
  }, [restarting, queryClient, source, machine]);

  const status = systemQuery.data;
  const update = updateQuery.data;
  const anyEnabled = status?.services.some((service) => service.enabled) ?? false;
  const isUpdating = Boolean(update?.installing || installingUpdate);

  const changelogPages = changelogQuery.data?.pages ?? [];
  const fetchedChangelog = changelogPages.flatMap((page) => page.entries);
  const changelogTotal = changelogPages[0]?.total ?? fetchedChangelog.length;
  const changelogEntries: ChangelogEntry[] =
    fetchedChangelog.length > 0
      ? fetchedChangelog
      : update?.notes && update.notes.trim().length > 0
        ? [
            {
              version: update.latest ?? update.installed,
              date: null,
              notes: update.notes,
            },
          ]
        : [];
  const remainingChangelog = Math.max(0, changelogTotal - changelogEntries.length);

  async function handlePowerToggle(nextOn: boolean) {
    setError(null);
    if (!nextOn) {
      const runs = status?.live_runs ?? 0;
      const runNote =
        runs > 0 ? ` ${runs} active agent run${runs === 1 ? "" : "s"} will stop.` : "";
      if (!window.confirm(`Stop all ADI services on ${machine}?${runNote}`)) return;
    }
    setBusyAction("power");
    try {
      await settingsRequest<{ ok: boolean }>(source, "/system/power", { on: nextOn });
      if (nextOn) {
        setRestarting(true);
      } else {
        void queryClient.invalidateQueries({ queryKey: systemKey });
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not change ADI power state.");
    } finally {
      setBusyAction(null);
    }
  }

  async function handleRestart() {
    setError(null);
    const runs = status?.live_runs ?? 0;
    const runNote = runs > 0 ? ` ${runs} active agent run${runs === 1 ? "" : "s"} will stop.` : "";
    if (!window.confirm(`Restart ADI services on ${machine} (except DNS)?${runNote}`)) return;
    setBusyAction("restart");
    try {
      await settingsRequest<{ ok: boolean }>(source, "/system/restart", {});
      setRestarting(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not restart ADI services.");
    } finally {
      setBusyAction(null);
    }
  }

  async function handleServiceAction(serviceId: string, action: SystemAction) {
    setError(null);
    const key = `${serviceId}:${action.id}`;
    setBusyAction(key);
    try {
      const fresh = await settingsRequest<SystemStatus>(source, "/system/action", {
        args: action.args,
      });
      queryClient.setQueryData(systemKey, fresh);
    } catch (err) {
      setError(err instanceof Error ? err.message : `Could not run ${action.title}.`);
    } finally {
      setBusyAction(null);
      // One of the actions checks for an update, and a check that fails is on record as well.
      void queryClient.invalidateQueries({ queryKey: updateKey });
      void queryClient.invalidateQueries({ queryKey: changelogKey });
    }
  }

  async function handleCheckUpdate() {
    setError(null);
    setCheckingUpdate(true);
    try {
      const fresh = await settingsRequest<UpdateState>(source, "/update/check", {});
      queryClient.setQueryData(updateKey, fresh);
      void queryClient.invalidateQueries({ queryKey: changelogKey });
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not check for updates.");
    } finally {
      setCheckingUpdate(false);
    }
  }

  async function handleRunUpdate() {
    setError(null);
    if (
      !window.confirm(
        `Install ADI ${update?.latest ?? "update"} on ${machine} and restart services?`,
      )
    ) {
      return;
    }
    setInstallingUpdate(true);
    try {
      await settingsRequest<{ ok: boolean }>(source, "/update/run", {});
      setRestarting(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not start the update.");
    } finally {
      setInstallingUpdate(false);
    }
  }

  async function handleDiagnose() {
    setError(null);
    setCollectingReport(true);
    try {
      const collected = await settingsRequest<DiagnosticReport>(source, "/system/diagnose", {});
      setReport(collected);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not collect diagnostic report.");
    } finally {
      setCollectingReport(false);
    }
  }

  const powerLabel = restarting
    ? "Restarting…"
    : status?.any_running
      ? "Running"
      : anyEnabled
        ? "Starting…"
        : "Off";

  const powerDotClass = restarting
    ? "bg-amber-500"
    : status?.any_running
      ? "bg-emerald-500"
      : anyEnabled
        ? "bg-amber-500"
        : "bg-muted-foreground/50";

  return (
    <SettingsSection
      title="Control panel"
      description={`Manage ADI services, restart the stack, install updates, and collect diagnostic reports on ${machine}.`}
      actions={
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={!canSystemManage || restarting || busyAction !== null}
          disabledReason={
            !canSystemManage
              ? "Missing system:manage permission."
              : restarting
                ? "Services are already restarting."
                : "Wait for the current action to finish."
          }
          onClick={() => void handleRestart()}
          data-slot="control-panel-restart"
        >
          <RotateCw
            className={`size-3.5 ${busyAction === "restart" || restarting ? "animate-spin" : ""}`}
            aria-hidden="true"
          />
          {restarting ? "Restarting…" : "Restart services"}
        </Button>
      }
    >
      <div className="space-y-6">
        {(error || systemQuery.error) && (
          <div
            role="alert"
            className="border-destructive/40 bg-destructive/10 text-destructive flex items-start gap-2.5 rounded-xl border px-4 py-3 text-xs"
          >
            <AlertCircle className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
            <span>
              {error ??
                (systemQuery.error instanceof Error
                  ? systemQuery.error.message
                  : `Could not load system status from ${machine}.`)}
            </span>
          </div>
        )}

        {/* Power & overall status */}
        <div
          data-slot="control-panel-status"
          className="flex flex-wrap items-center justify-between gap-4 rounded-xl border px-4 py-3.5"
        >
          <div className="min-w-0 space-y-1">
            <div className="flex items-center gap-2 text-sm font-medium">
              <span className={`inline-block size-2 rounded-full ${powerDotClass}`} />
              <span>{powerLabel}</span>
              {status && status.live_runs > 0 && (
                <span className="text-muted-foreground text-xs font-normal">
                  · {status.live_runs} active agent run{status.live_runs === 1 ? "" : "s"}
                </span>
              )}
            </div>
            {status && (
              <div className="text-muted-foreground flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
                <span>DNS route: {status.setup.dns_route ? "ready" : "not set up"}</span>
                <span>
                  Front door:{" "}
                  {status.setup.front_door_answering
                    ? "answering"
                    : status.setup.front_door
                      ? "installed"
                      : "not set up"}
                </span>
              </div>
            )}
          </div>
          <div className="flex items-center gap-2.5">
            <span className="text-muted-foreground text-xs">ADI services</span>
            <Switch
              aria-label="ADI services"
              data-slot="control-panel-power-switch"
              checked={anyEnabled}
              disabled={!status || restarting || busyAction !== null}
              onCheckedChange={(checked) => void handlePowerToggle(checked)}
            />
          </div>
        </div>

        {/* Managed services */}
        <div data-slot="control-panel-services" className="space-y-2.5">
          <h4 className="text-sm font-medium">Services</h4>
          {systemQuery.isLoading ? (
            <div className="rounded-xl border">
              <PageLoader variant="compact" label="Loading services…" />
            </div>
          ) : (
            <ul className="divide-y overflow-hidden rounded-xl border">
              {(status?.services ?? []).map((service) => {
                const dot = service.running
                  ? "bg-emerald-500"
                  : service.enabled
                    ? "bg-amber-500"
                    : "bg-muted-foreground/40";
                return (
                  <li
                    key={service.id}
                    data-slot="control-panel-service-row"
                    data-service-id={service.id}
                    className="flex flex-wrap items-center justify-between gap-3 px-4 py-3"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-2 text-sm font-medium">
                        <span className={`inline-block size-2 shrink-0 rounded-full ${dot}`} />
                        <span>{service.name}</span>
                      </div>
                      {service.detail && (
                        <p className="text-muted-foreground mt-0.5 truncate text-xs">
                          {service.detail}
                        </p>
                      )}
                    </div>
                    {service.actions.length > 0 && (
                      <div className="flex flex-wrap items-center gap-1.5">
                        {service.actions.map((action) => {
                          const key = `${service.id}:${action.id}`;
                          return (
                            <Button
                              key={action.id}
                              type="button"
                              variant="outline"
                              size="sm"
                              disabled={restarting || busyAction !== null}
                              disabledReason={
                                restarting
                                  ? "Services are restarting."
                                  : "Wait for the current action to finish."
                              }
                              onClick={() => void handleServiceAction(service.id, action)}
                            >
                              {busyAction === key && (
                                <Loader2 className="size-3 animate-spin" aria-hidden="true" />
                              )}
                              {action.title}
                            </Button>
                          );
                        })}
                      </div>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
        </div>

        {/* Updates & Changelog */}
        <div data-slot="control-panel-updates" className="space-y-3 rounded-xl border px-4 py-3.5">
          <div className="flex flex-wrap items-center justify-between gap-4">
            <div className="min-w-0 space-y-0.5">
              <div className="flex items-center gap-2 text-sm font-medium">
                <ArrowUpCircle className="text-muted-foreground size-4" aria-hidden="true" />
                <span>Updates</span>
                {update && (
                  <span className="text-muted-foreground font-mono text-xs font-normal">
                    v{update.installed}
                  </span>
                )}
              </div>
              <p className="text-muted-foreground text-xs break-words">
                {isUpdating
                  ? "Installing update — ADI will restart automatically."
                  : updateStatusLine(update)}
              </p>
            </div>
            <div className="flex items-center gap-2">
              {update?.update_available && update.latest && !isUpdating && (
                <Button
                  type="button"
                  size="sm"
                  disabled={!canUpdateRun || restarting || checkingUpdate}
                  disabledReason={
                    !canUpdateRun
                      ? "Missing update:run permission."
                      : restarting
                        ? "Services are restarting."
                        : "Wait for the update check to finish."
                  }
                  onClick={() => void handleRunUpdate()}
                >
                  Update to {update.latest}
                </Button>
              )}
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={!canUpdateCheck || checkingUpdate || isUpdating || restarting}
                disabledReason={
                  !canUpdateCheck
                    ? "Missing update:check permission."
                    : isUpdating
                      ? "An update is currently installing."
                      : restarting
                        ? "Services are restarting."
                        : "Already checking for updates."
                }
                onClick={() => void handleCheckUpdate()}
              >
                <RefreshCw
                  className={`size-3.5 ${checkingUpdate ? "animate-spin" : ""}`}
                  aria-hidden="true"
                />
                {checkingUpdate ? "Checking…" : "Check for updates"}
              </Button>
            </div>
          </div>

          {changelogEntries.length > 0 && (
            <div
              data-slot="control-panel-changelog"
              className="bg-muted/30 space-y-3 rounded-lg border px-3.5 py-3 text-xs"
            >
              <div className="text-muted-foreground flex items-center justify-between gap-2 text-[11px] font-medium tracking-wide uppercase">
                <span>Changelog</span>
                <span className="font-mono normal-case">
                  {changelogTotal > changelogEntries.length
                    ? `${changelogEntries.length} of ${changelogTotal} releases`
                    : `${changelogEntries.length} ${changelogEntries.length === 1 ? "release" : "releases"}`}
                </span>
              </div>
              <div className="divide-border/60 divide-y">
                {changelogEntries.map((entry) => {
                  const isInstalled = update?.installed === entry.version;
                  const isAvailable =
                    Boolean(update?.update_available) && update?.latest === entry.version;
                  return (
                    <div
                      key={entry.version}
                      data-slot="control-panel-changelog-entry"
                      className="space-y-1.5 py-3 first:pt-0 last:pb-0"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex items-center gap-2">
                          <span className="font-mono text-xs font-semibold">v{entry.version}</span>
                          {isAvailable && (
                            <span className="rounded bg-blue-500/15 px-1.5 py-0.5 text-[10px] font-medium text-blue-600 dark:text-blue-400">
                              Available
                            </span>
                          )}
                          {isInstalled && (
                            <span className="rounded bg-emerald-500/15 px-1.5 py-0.5 text-[10px] font-medium text-emerald-600 dark:text-emerald-400">
                              Installed
                            </span>
                          )}
                        </div>
                        {entry.date && (
                          <span className="text-muted-foreground font-mono text-[11px]">
                            {entry.date}
                          </span>
                        )}
                      </div>
                      <ChatMarkdown>{entry.notes}</ChatMarkdown>
                    </div>
                  );
                })}
              </div>
              {changelogQuery.hasNextPage && (
                <div className="pt-1">
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={changelogQuery.isFetchingNextPage}
                    disabledReason="Loading more changelog entries."
                    onClick={() => void changelogQuery.fetchNextPage()}
                  >
                    {changelogQuery.isFetchingNextPage && (
                      <Loader2 className="size-3.5 animate-spin" aria-hidden="true" />
                    )}
                    {changelogQuery.isFetchingNextPage
                      ? "Loading…"
                      : remainingChangelog > 0
                        ? `Load more (${remainingChangelog} remaining)`
                        : "Load more"}
                  </Button>
                </div>
              )}
            </div>
          )}
        </div>

        {!source && pwa.canInstall && (
          <div
            data-slot="control-panel-pwa"
            className="flex flex-wrap items-center justify-between gap-4 rounded-xl border px-4 py-3.5"
          >
            <div className="min-w-0 space-y-0.5">
              <div className="text-sm font-medium">Install ADI as an app</div>
              <p className="text-muted-foreground text-xs">
                Run the ADI control panel in its own desktop window with offline shell caching.
              </p>
            </div>
            <Button type="button" variant="outline" size="sm" onClick={() => void pwa.install()}>
              <ArrowDownToLine className="size-3.5" aria-hidden="true" />
              Install app
            </Button>
          </div>
        )}

        {/* Diagnostics */}
        <div
          data-slot="control-panel-diagnostics"
          className="space-y-3 rounded-xl border px-4 py-3.5"
        >
          <div className="flex flex-wrap items-center justify-between gap-4">
            <div className="min-w-0 space-y-0.5">
              <div className="flex items-center gap-2 text-sm font-medium">
                <Bug className="text-muted-foreground size-4" aria-hidden="true" />
                <span>Diagnostics</span>
              </div>
              <p className="text-muted-foreground text-xs">
                Collect logs, service status, and DNS/network checks into one shareable archive
                (secrets are redacted).
              </p>
            </div>
            <div className="flex items-center gap-2">
              {report && (
                <Button asChild variant="outline" size="sm">
                  <a
                    href={diagnoseDownloadHref(source, report.download_url)}
                    download={report.file_name}
                  >
                    <ArrowDownToLine className="size-3.5" aria-hidden="true" />
                    Download ({formatBytes(report.bytes)})
                  </a>
                </Button>
              )}
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={!canSystemDiagnose || collectingReport || restarting}
                disabledReason={
                  !canSystemDiagnose
                    ? "Missing system:diagnose permission."
                    : collectingReport
                      ? "Collecting diagnostic report."
                      : "Wait for services to finish restarting."
                }
                onClick={() => void handleDiagnose()}
              >
                {collectingReport && (
                  <Loader2 className="size-3.5 animate-spin" aria-hidden="true" />
                )}
                {collectingReport ? "Collecting…" : "Create report"}
              </Button>
            </div>
          </div>

          {report && (
            <div className="bg-muted/30 space-y-1.5 rounded-lg border px-3 py-2.5 text-xs">
              <div className="flex items-center gap-1.5 font-medium">
                <CheckCircle2 className="size-3.5 text-emerald-500" aria-hidden="true" />
                <span>{report.file_name}</span>
                <span className="text-muted-foreground font-normal">
                  ({report.files.length} files, {formatBytes(report.bytes)})
                </span>
              </div>
              {report.findings.length > 0 && (
                <ul className="text-muted-foreground list-disc space-y-0.5 pl-4">
                  {report.findings.slice(0, 6).map((finding, idx) => (
                    <li key={idx}>{finding}</li>
                  ))}
                </ul>
              )}
            </div>
          )}
        </div>
      </div>
    </SettingsSection>
  );
}

export function ControlPanelSettings() {
  const [source] = useSettingsSource();
  return <ControlPanelSection key={source ?? ""} source={source} />;
}

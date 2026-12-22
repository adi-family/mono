import { useMemo, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  ArrowDown,
  ArrowUp,
  ExternalLink,
  LoaderCircle,
  Play,
  Plus,
  RefreshCw,
  Search,
  Server,
  Square,
  X,
} from "lucide-react";

import {
  Badge,
  Button,
  Card,
  Field,
  Input,
  Select,
  SettingsSection,
  Textarea,
  cn,
} from "@design-system/ui";

import { useAcl } from "../../lib/acl";
import { sourceName } from "../../lib/app-chat-sources";
import {
  FRONT_DOOR_READ_ONLY_REASON,
  buildNewServiceBody,
  canControlService,
  createHiveService,
  emptyServiceDraft,
  filterHiveRows,
  formatBytes,
  formatCpu,
  formatPorts,
  frontDoorBanner,
  hiveDashboardsKey,
  hiveKey,
  hivePageSummary,
  hiveSummaryText,
  loadHive,
  loadHiveDashboards,
  loadSettingsProjects,
  resolveHiveSource,
  serviceUrl,
  settingsProjectsKey,
  sortHiveRows,
  startHiveService,
  stopHiveService,
  totalHiveUsage,
  type HiveRow,
  type HiveService,
  type HiveSort,
  type HiveSortColumn,
  type HiveSourceKind,
  type NewServiceDraft,
  type ServiceState,
  type SettingsProject,
} from "../../lib/hive";
import { useSettingsSource } from "../../lib/settings-source";
import { LoadProblem, StatusBadge } from "./shared";

const stateVariant: Record<ServiceState, "success" | "warning" | "muted" | "destructive"> = {
  running: "success",
  starting: "warning",
  "idle-stopped": "muted",
  stopped: "destructive",
};

const stateTitle: Record<ServiceState, string> = {
  running: "Its port is answering.",
  starting: "A visit started it; it has not answered yet.",
  "idle-stopped":
    "An on-demand service, stopped because nobody has asked for it — a visit starts it.",
  stopped: "Not running.",
};

const SORTABLE_COLUMNS: readonly { readonly col: HiveSortColumn; readonly label: string }[] = [
  { col: "Source", label: "Source" },
  { col: "Service", label: "Service" },
  { col: "Host", label: "Host" },
  { col: "Ports", label: "Ports" },
  { col: "Command", label: "Command" },
  { col: "Restart", label: "Restart" },
  { col: "Start", label: "Start" },
  { col: "CPU", label: "CPU" },
  { col: "Memory", label: "Memory" },
  { col: "Status", label: "Status" },
] as const;

function CreateServiceCard({
  source,
  projects,
  onCreated,
  onCancel,
}: {
  source?: string;
  projects: readonly SettingsProject[];
  onCreated: (name: string) => Promise<void>;
  onCancel: () => void;
}) {
  const [draft, setDraft] = useState<NewServiceDraft>(() => ({
    ...emptyServiceDraft,
    project: projects[0]?.id ?? "",
  }));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  function update<K extends keyof NewServiceDraft>(key: K, value: NewServiceDraft[K]) {
    setDraft((current) => ({ ...current, [key]: value }));
  }

  async function handleSubmit(event: React.FormEvent) {
    event.preventDefault();
    const built = buildNewServiceBody(draft);
    if (!built.ok) {
      setError(built.error);
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await createHiveService(source, built.body);
      await onCreated(built.body.name);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not create service.");
    } finally {
      setBusy(false);
    }
  }

  const projectOptions = [
    { value: "", label: projects.length ? "Pick a project" : "No projects available" },
    ...projects.map((project) => ({ value: project.id, label: `${project.name} (${project.id})` })),
  ];

  return (
    <Card data-slot="hive-create-card" className="gap-4 p-4 shadow-none">
      <div className="flex items-center justify-between gap-2">
        <div>
          <h4 className="text-sm font-semibold">Add service to a project</h4>
          <p className="text-muted-foreground mt-0.5 text-xs">
            Writes the service into the chosen project&apos;s{" "}
            <code className="font-mono">.adi/hive.yaml</code>.
          </p>
        </div>
        <Button
          type="button"
          variant="ghost"
          size="icon"
          aria-label="Close form"
          onClick={onCancel}
        >
          <X className="size-4" aria-hidden="true" />
        </Button>
      </div>

      <form onSubmit={(event) => void handleSubmit(event)} className="space-y-4">
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Project">
            {(control) => (
              <Select
                {...control}
                value={draft.project}
                onValueChange={(value) => update("project", value)}
                options={projectOptions}
              />
            )}
          </Field>

          <Field label="Name" hint="The key under services:">
            {(control) => (
              <Input
                {...control}
                mono
                placeholder="api"
                value={draft.name}
                onChange={(event) => update("name", event.target.value)}
              />
            )}
          </Field>
        </div>

        <div className="flex flex-wrap items-center gap-4">
          <div className="space-y-1.5">
            <span className="text-sm leading-none font-medium">Runner kind</span>
            <div role="group" aria-label="Runner kind" className="flex gap-1">
              {(["script", "docker"] as const).map((kind) => (
                <Button
                  key={kind}
                  type="button"
                  size="sm"
                  variant={draft.kind === kind ? "secondary" : "outline"}
                  aria-pressed={draft.kind === kind}
                  onClick={() => update("kind", kind)}
                >
                  {kind === "script" ? "Script" : "Docker"}
                </Button>
              ))}
            </div>
          </div>

          <div className="space-y-1.5">
            <span className="text-sm leading-none font-medium">Start policy</span>
            <div role="group" aria-label="Start policy" className="flex gap-1">
              {(
                [
                  ["on-demand", "On demand"],
                  ["always", "Always"],
                ] as const
              ).map(([policy, label]) => (
                <Button
                  key={policy}
                  type="button"
                  size="sm"
                  variant={draft.start === policy ? "secondary" : "outline"}
                  aria-pressed={draft.start === policy}
                  onClick={() => update("start", policy)}
                >
                  {label}
                </Button>
              ))}
            </div>
          </div>
        </div>

        {draft.kind === "script" ? (
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="Command" hint="Runs via sh -c with $PORT injected">
              {(control) => (
                <Input
                  {...control}
                  mono
                  placeholder="bun run start"
                  value={draft.run}
                  onChange={(event) => update("run", event.target.value)}
                />
              )}
            </Field>
            <Field label="Working directory" hint="Optional — relative to the project dir">
              {(control) => (
                <Input
                  {...control}
                  mono
                  placeholder="apps/api"
                  value={draft.workingDir}
                  onChange={(event) => update("workingDir", event.target.value)}
                />
              )}
            </Field>
          </div>
        ) : (
          <div className="space-y-4">
            <div className="grid gap-4 sm:grid-cols-3">
              <Field label="Image" hint="The container image to run">
                {(control) => (
                  <Input
                    {...control}
                    mono
                    placeholder="nginx:1.27"
                    value={draft.image}
                    onChange={(event) => update("image", event.target.value)}
                  />
                )}
              </Field>
              <Field label="Container port" hint="Port inside the container">
                {(control) => (
                  <Input
                    {...control}
                    mono
                    inputMode="numeric"
                    placeholder="8080"
                    value={draft.containerPort}
                    onChange={(event) => update("containerPort", event.target.value)}
                  />
                )}
              </Field>
              <Field label="Pull policy">
                {(control) => (
                  <Select
                    {...control}
                    value={draft.pull}
                    onValueChange={(value) => update("pull", value)}
                    options={[
                      { value: "", label: "— default —" },
                      { value: "missing", label: "missing" },
                      { value: "always", label: "always" },
                      { value: "never", label: "never" },
                    ]}
                  />
                )}
              </Field>
            </div>
            <div className="grid gap-4 sm:grid-cols-2">
              <Field label="Volumes" hint="One host:container[:mode] per line">
                {(control) => (
                  <Textarea
                    {...control}
                    mono
                    rows={2}
                    placeholder={"./data:/data\ncache:/var/cache"}
                    value={draft.volumes}
                    onChange={(event) => update("volumes", event.target.value)}
                  />
                )}
              </Field>
              <Field label="Environment" hint="One KEY=VALUE per line">
                {(control) => (
                  <Textarea
                    {...control}
                    mono
                    rows={2}
                    placeholder={"LOG_LEVEL=debug\nCACHE=1"}
                    value={draft.env}
                    onChange={(event) => update("env", event.target.value)}
                  />
                )}
              </Field>
            </div>
          </div>
        )}

        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
          <Field label="Host" hint="Optional — routed by front door">
            {(control) => (
              <Input
                {...control}
                mono
                placeholder="myapp.adi"
                value={draft.host}
                onChange={(event) => update("host", event.target.value)}
              />
            )}
          </Field>
          <Field label="Host port" hint="Optional — auto-leased if empty">
            {(control) => (
              <Input
                {...control}
                mono
                inputMode="numeric"
                placeholder="auto"
                value={draft.port}
                onChange={(event) => update("port", event.target.value)}
              />
            )}
          </Field>
          <Field label="Restart policy">
            {(control) => (
              <Select
                {...control}
                value={draft.restart}
                onValueChange={(value) => update("restart", value)}
                options={[
                  { value: "", label: "— default —" },
                  { value: "always", label: "always" },
                  { value: "on-failure", label: "on-failure" },
                  { value: "no", label: "no" },
                ]}
              />
            )}
          </Field>
          {draft.start === "on-demand" && (
            <Field label="Idle stop" hint="Stopped after this long unvisited">
              {(control) => (
                <Input
                  {...control}
                  mono
                  placeholder="1h"
                  value={draft.idleStop}
                  onChange={(event) => update("idleStop", event.target.value)}
                />
              )}
            </Field>
          )}
        </div>

        {error && (
          <p role="alert" className="text-destructive text-sm">
            {error}
          </p>
        )}

        <div className="flex justify-end gap-2">
          <Button type="button" variant="outline" onClick={onCancel}>
            Cancel
          </Button>
          <Button
            type="submit"
            disabled={busy || projects.length === 0}
            disabledReason={
              busy ? "Adding service…" : "Create a project first before adding a Hive service."
            }
          >
            {busy ? "Adding…" : "Add service"}
          </Button>
        </div>
      </form>
    </Card>
  );
}

function HiveSection({ source }: { source?: string }) {
  const remoteMachine = source ? sourceName(source) : undefined;
  const machine = remoteMachine ?? "this machine";
  const acl = useAcl(source);
  const canHiveControl = acl.canAnyOf(["hive:control", "apps:launch"]);
  const canHiveManage = acl.can("hive:manage");
  const cache = useQueryClient();

  const [search, setSearch] = useState("");
  const [groupFilter, setGroupFilter] = useState<"all" | HiveSourceKind>("all");
  const [sort, setSort] = useState<HiveSort>({ col: "Source", desc: false });
  const [showCreate, setShowCreate] = useState(false);
  const [busyRow, setBusyRow] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const hiveQuery = useQuery({
    queryKey: hiveKey(source),
    queryFn: loadHive(source),
    refetchInterval: source ? 15_000 : 5_000,
    retry: false,
  });

  const projectsQuery = useQuery({
    queryKey: settingsProjectsKey(source),
    queryFn: loadSettingsProjects(source),
    retry: false,
  });

  const dashboardsQuery = useQuery({
    queryKey: hiveDashboardsKey(source),
    queryFn: loadHiveDashboards(source),
    retry: false,
  });

  const services = hiveQuery.data?.services ?? [];
  const projects = projectsQuery.data ?? [];
  const dashboards = dashboardsQuery.data ?? [];

  const resolvedRows = useMemo<HiveRow[]>(() => {
    const mapped = services.map((service) => ({
      service,
      source: resolveHiveSource(service, projects, dashboards),
    }));
    const filtered = filterHiveRows(mapped, search, groupFilter);
    return sortHiveRows(filtered, sort);
  }, [services, projects, dashboards, search, groupFilter, sort]);

  const usage = useMemo(() => totalHiveUsage(services), [services]);
  const frontDoor = hiveQuery.data?.front_door
    ? frontDoorBanner(hiveQuery.data.front_door, remoteMachine)
    : null;

  function toggleSort(col: HiveSortColumn) {
    setSort((current) =>
      current.col === col ? { col, desc: !current.desc } : { col, desc: false },
    );
  }

  async function handleReload() {
    setError(null);
    const result = await hiveQuery.refetch();
    if (result.error) {
      setError(
        `Couldn't reload hive config: ${
          result.error instanceof Error ? result.error.message : "The request failed."
        }`,
      );
    }
  }

  async function handleToggleService(service: HiveService, start: boolean) {
    const rowId = `${service.project ?? ""}:${service.name}`;
    setBusyRow(rowId);
    setError(null);
    setNotice(null);
    try {
      const payload = { project: service.project ?? null, service: service.name };
      if (start) {
        await startHiveService(source, payload);
        setNotice(`Started “${service.name}”.`);
      } else {
        await stopHiveService(source, payload);
        setNotice(`Stopped “${service.name}”.`);
      }
      await cache.invalidateQueries({ queryKey: hiveKey(source) });
    } catch (cause) {
      const verb = start ? "start" : "stop";
      setError(
        `Couldn't ${verb} ${service.name}: ${
          cause instanceof Error ? cause.message : "The request failed."
        }`,
      );
    } finally {
      setBusyRow(null);
    }
  }

  return (
    <SettingsSection
      data-slot="settings-hive"
      title="Hive"
      description={hivePageSummary(remoteMachine)}
      actions={
        <>
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={hiveQuery.isFetching}
            disabledReason="Reloading Hive config…"
            title="Re-read every project's .adi/hive.yaml and the global hive from disk"
            onClick={() => void handleReload()}
          >
            <RefreshCw
              className={`size-3.5 ${hiveQuery.isFetching ? "motion-safe:animate-spin" : ""}`}
              aria-hidden="true"
            />
            Reload config
          </Button>
          <Button
            type="button"
            size="sm"
            disabled={!canHiveManage}
            disabledReason="Missing hive:manage permission."
            onClick={() => setShowCreate((open) => !open)}
          >
            <Plus className="size-3.5" aria-hidden="true" />
            Add service
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        {frontDoor && (
          <div
            data-slot="hive-front-door-banner"
            className={cn(
              "flex flex-wrap items-start justify-between gap-3 rounded-xl border px-4 py-3 text-xs",
              frontDoor.tone === "ok"
                ? "border-emerald-500/30 bg-emerald-500/5"
                : frontDoor.tone === "warn"
                  ? "border-amber-500/40 bg-amber-500/10"
                  : "bg-muted/40",
            )}
          >
            <div className="space-y-0.5">
              <div className="flex items-center gap-2 font-medium">
                <StatusBadge
                  slot="hive-front-door-status"
                  status={frontDoor.tone}
                  variant={
                    frontDoor.tone === "ok"
                      ? "success"
                      : frontDoor.tone === "warn"
                        ? "warning"
                        : "muted"
                  }
                >
                  {frontDoor.title}
                </StatusBadge>
              </div>
              <p className="text-muted-foreground leading-relaxed">{frontDoor.detail}</p>
            </div>
          </div>
        )}

        {showCreate && (
          <CreateServiceCard
            source={source}
            projects={projects}
            onCreated={async (name) => {
              setShowCreate(false);
              setNotice(`Added service “${name}”.`);
              await cache.invalidateQueries({ queryKey: hiveKey(source) });
            }}
            onCancel={() => setShowCreate(false)}
          />
        )}

        {notice && (
          <p
            role="status"
            data-slot="hive-notice"
            className="bg-muted rounded-lg border p-3 text-sm"
          >
            {notice}
          </p>
        )}
        {error && (
          <p
            role="alert"
            data-slot="hive-error"
            className="text-destructive rounded-lg border p-3 text-sm"
          >
            {error}
          </p>
        )}

        {hiveQuery.isPending ? (
          <p role="status" className="text-muted-foreground flex items-center gap-2 py-12 text-sm">
            <LoaderCircle className="size-4 motion-safe:animate-spin" aria-hidden="true" />
            Loading Hive services…
          </p>
        ) : hiveQuery.isError && !hiveQuery.data ? (
          <LoadProblem subject="Hive services" machine={machine} query={hiveQuery} />
        ) : services.length === 0 ? (
          <div
            data-slot="hive-empty"
            className="rounded-xl border border-dashed px-6 py-14 text-center"
          >
            <Server className="text-muted-foreground mx-auto mb-4 size-6" aria-hidden="true" />
            <h4 className="font-medium">No hive services declared on {machine} yet</h4>
            <p className="text-muted-foreground mx-auto mt-2 max-w-md text-sm leading-relaxed">
              Services appear here once a project, a dashboard, or{" "}
              {remoteMachine ? `${remoteMachine}'s` : "this machine's"} front door declares one in{" "}
              <code className="font-mono">.adi/hive.yaml</code>.
            </p>
            <Button type="button" className="mt-5" onClick={() => setShowCreate(true)}>
              <Plus className="size-4" aria-hidden="true" />
              Add service
            </Button>
          </div>
        ) : (
          <>
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="text-muted-foreground flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
                <span data-slot="hive-summary">{hiveSummaryText(services)}</span>
                <span
                  data-slot="hive-usage"
                  className="font-mono tabular-nums"
                  title="Total CPU and memory of every running service"
                >
                  {formatCpu(usage.cpuPercent)} CPU · {formatBytes(usage.memoryBytes)}
                </span>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <div role="group" aria-label="Filter by source" className="flex gap-1">
                  {(
                    [
                      ["all", "All"],
                      ["front-door", "Front door"],
                      ["project", "Projects"],
                      ["dashboard", "Dashboards"],
                    ] as const
                  ).map(([value, label]) => (
                    <Button
                      key={value}
                      type="button"
                      size="sm"
                      variant={groupFilter === value ? "secondary" : "ghost"}
                      aria-pressed={groupFilter === value}
                      onClick={() => setGroupFilter(value)}
                    >
                      {label}
                    </Button>
                  ))}
                </div>

                <div className="focus-within:ring-ring flex w-full items-center gap-2 rounded-lg border px-3 focus-within:ring-2 sm:w-56">
                  <Search className="text-muted-foreground size-4 shrink-0" aria-hidden="true" />
                  <input
                    aria-label="Search services"
                    placeholder="Search services…"
                    value={search}
                    onChange={(event) => setSearch(event.target.value)}
                    className="placeholder:text-muted-foreground h-8 w-full min-w-0 bg-transparent text-sm outline-none"
                  />
                  {search && (
                    <button
                      type="button"
                      aria-label="Clear search"
                      onClick={() => setSearch("")}
                      className="focus-visible:ring-ring rounded-sm outline-none focus-visible:ring-2"
                    >
                      <X className="text-muted-foreground size-4" aria-hidden="true" />
                    </button>
                  )}
                </div>
              </div>
            </div>

            {resolvedRows.length === 0 ? (
              <div className="rounded-xl border border-dashed py-12 text-center">
                <h4 className="font-medium">No services match your filter</h4>
                <Button
                  type="button"
                  variant="outline"
                  className="mt-4"
                  onClick={() => {
                    setSearch("");
                    setGroupFilter("all");
                  }}
                >
                  Reset filters
                </Button>
              </div>
            ) : (
              <Card className="gap-0 overflow-hidden p-0 shadow-none">
                <div className="overflow-x-auto">
                  <table className="w-full border-collapse text-left text-xs">
                    <thead>
                      <tr className="bg-muted/40 text-muted-foreground border-b">
                        {SORTABLE_COLUMNS.map(({ col, label }) => {
                          const active = sort.col === col;
                          return (
                            <th
                              key={col}
                              scope="col"
                              className="px-3 py-2.5 font-medium whitespace-nowrap"
                            >
                              <button
                                type="button"
                                onClick={() => toggleSort(col)}
                                className="hover:text-foreground inline-flex cursor-pointer items-center gap-1"
                              >
                                {label}
                                {active &&
                                  (sort.desc ? (
                                    <ArrowDown className="size-3" aria-hidden="true" />
                                  ) : (
                                    <ArrowUp className="size-3" aria-hidden="true" />
                                  ))}
                              </button>
                            </th>
                          );
                        })}
                        <th scope="col" className="px-3 py-2.5 text-right font-medium">
                          Action
                        </th>
                      </tr>
                    </thead>
                    <tbody className="divide-y">
                      {resolvedRows.map(({ service, source: src }) => {
                        const rowKey = `${src.kind}:${src.id ?? "front-door"}:${service.name}`;
                        const controllable = canControlService(service);
                        const rowBusy = busyRow === `${service.project ?? ""}:${service.name}`;
                        const href = service.host ? serviceUrl(service.host, source) : null;
                        const onDemand = service.start === "on-demand";
                        return (
                          <tr
                            key={rowKey}
                            data-slot="hive-service-row"
                            data-service={service.name}
                            className="hover:bg-muted/20"
                          >
                            <td className="px-3 py-2.5 whitespace-nowrap">
                              {src.kind === "front-door" ? (
                                <Badge
                                  variant="outline"
                                  title={`read-only — ${FRONT_DOOR_READ_ONLY_REASON}`}
                                >
                                  front-door
                                </Badge>
                              ) : (
                                <span title={src.id ? `${src.kind} ${src.id}` : undefined}>
                                  {src.label}
                                </span>
                              )}
                            </td>
                            <td className="px-3 py-2.5 font-mono font-medium whitespace-nowrap">
                              {service.name}
                            </td>
                            <td className="px-3 py-2.5 font-mono whitespace-nowrap">
                              {!service.host ? (
                                <span className="text-muted-foreground">—</span>
                              ) : href ? (
                                <a
                                  href={href}
                                  target="_blank"
                                  rel="noreferrer"
                                  title={href}
                                  className="text-primary inline-flex items-center gap-1 underline-offset-4 hover:underline"
                                >
                                  {service.host}
                                  <ExternalLink className="size-3" aria-hidden="true" />
                                </a>
                              ) : (
                                service.host
                              )}
                            </td>
                            <td className="text-muted-foreground px-3 py-2.5 font-mono whitespace-nowrap tabular-nums">
                              {formatPorts(service.ports)}
                            </td>
                            <td
                              className="text-muted-foreground max-w-56 truncate px-3 py-2.5 font-mono"
                              title={service.run ?? undefined}
                            >
                              {service.run ?? "—"}
                            </td>
                            <td className="text-muted-foreground px-3 py-2.5 font-mono whitespace-nowrap">
                              {service.restart ?? "—"}
                            </td>
                            <td
                              className={cn(
                                "px-3 py-2.5 font-mono whitespace-nowrap",
                                !onDemand && "text-muted-foreground",
                              )}
                              title={
                                onDemand
                                  ? `started by a visit; stopped after ${service.idle_stop ?? "1h"} with no request`
                                  : "started with the hive and kept alive"
                              }
                            >
                              {onDemand ? "on-demand" : "always"}
                            </td>
                            <td className="px-3 py-2.5 font-mono whitespace-nowrap tabular-nums">
                              {service.usage ? (
                                formatCpu(service.usage.cpu_percent)
                              ) : (
                                <span className="text-muted-foreground">—</span>
                              )}
                            </td>
                            <td className="px-3 py-2.5 font-mono whitespace-nowrap tabular-nums">
                              {service.usage ? (
                                formatBytes(service.usage.memory_bytes)
                              ) : (
                                <span className="text-muted-foreground">—</span>
                              )}
                            </td>
                            <td className="px-3 py-2.5 whitespace-nowrap">
                              <StatusBadge
                                slot="hive-service-status"
                                status={service.state}
                                variant={stateVariant[service.state]}
                                title={stateTitle[service.state]}
                              >
                                {service.state}
                              </StatusBadge>
                            </td>
                            <td className="px-3 py-2.5 text-right whitespace-nowrap">
                              {controllable ? (
                                service.running ? (
                                  <Button
                                    type="button"
                                    variant="outline"
                                    size="sm"
                                    disabled={!canHiveControl || busyRow !== null}
                                    disabledReason={
                                      !canHiveControl
                                        ? "Missing hive:control or apps:launch permission."
                                        : "Wait for the current action to finish."
                                    }
                                    title="Stop this service"
                                    onClick={() => void handleToggleService(service, false)}
                                  >
                                    {rowBusy ? (
                                      <LoaderCircle
                                        className="size-3 motion-safe:animate-spin"
                                        aria-hidden="true"
                                      />
                                    ) : (
                                      <Square className="size-3" aria-hidden="true" />
                                    )}
                                    Stop
                                  </Button>
                                ) : (
                                  <Button
                                    type="button"
                                    variant="outline"
                                    size="sm"
                                    disabled={!canHiveControl || busyRow !== null}
                                    disabledReason={
                                      !canHiveControl
                                        ? "Missing hive:control or apps:launch permission."
                                        : "Wait for the current action to finish."
                                    }
                                    title={
                                      service.state === "idle-stopped"
                                        ? "Start it now rather than waiting for a visit to its host"
                                        : "Run this service's command with its ports-manager port"
                                    }
                                    onClick={() => void handleToggleService(service, true)}
                                  >
                                    {rowBusy ? (
                                      <LoaderCircle
                                        className="size-3 motion-safe:animate-spin"
                                        aria-hidden="true"
                                      />
                                    ) : (
                                      <Play className="size-3" aria-hidden="true" />
                                    )}
                                    Start
                                  </Button>
                                )
                              ) : (
                                <span
                                  className="text-muted-foreground"
                                  title={
                                    src.kind === "front-door"
                                      ? `Read-only — ${FRONT_DOOR_READ_ONLY_REASON}`
                                      : undefined
                                  }
                                >
                                  —
                                </span>
                              )}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              </Card>
            )}
          </>
        )}
      </div>
    </SettingsSection>
  );
}

export function HiveSettings() {
  const [source] = useSettingsSource();
  return <HiveSection key={source ?? ""} source={source} />;
}

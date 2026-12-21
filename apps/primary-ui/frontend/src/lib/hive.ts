import { settingsRequest, type SettingsProject } from "./settings-api";

export {
  loadSettingsProjects,
  settingsProjectsKey,
  settingsRequest,
  type SettingsProject,
} from "./settings-api";

/*
 * Hive: every supervised service declared across projects, dashboards, and the machine's global
 * front-door hive (`GET /api/hive`, `POST /api/hive/{start,stop,create}`).
 */

export const FRONT_DOOR_READ_ONLY_REASON =
  "this is generated from your DNS/front-door config and rewritten automatically — edit it with `adi-mono dns …`, not here";

export const HIVE_PAGE_SUMMARY =
  "Every service declared across your projects, dashboards, and this machine's front door, with what is actually running.";

export function hivePageSummary(machine?: string): string {
  if (!machine) return HIVE_PAGE_SUMMARY;
  return `Every service declared across projects, dashboards, and ${machine}'s front door, with what is actually running.`;
}

export type ServiceState = "running" | "starting" | "idle-stopped" | "stopped";

export type ServicePort = {
  key: string;
  port: number;
};

export type ProcessUsage = {
  pid: number;
  cpu_percent: number;
  memory_bytes: number;
  processes: number;
  uptime_secs: number;
};

export type HiveService = {
  project?: string | null;
  dashboard?: string | null;
  name: string;
  host?: string | null;
  ports: ServicePort[];
  run?: string | null;
  restart?: string | null;
  start?: string | null;
  idle_stop?: string | null;
  primary_port?: number | null;
  running: boolean;
  state: ServiceState;
  usage?: ProcessUsage | null;
};

export type FrontDoorStatus = {
  routed: boolean;
  answering: boolean;
};

export type HiveState = {
  services: HiveService[];
  front_door: FrontDoorStatus;
};

export type HiveDashboard = {
  id: string;
  name: string;
  project?: string | null;
};

export type StartServiceBody = {
  project: string | null;
  service: string;
};

export type StartResult = {
  service: string;
  port?: number | null;
  pid: number;
};

export type StopResult = {
  service: string;
  port?: number | null;
};

export type NewServiceDocker = {
  image: string;
  container_port: number | null;
  volumes: string[];
  environment: Record<string, string>;
  pull: string | null;
  args: string[];
  command: string[];
};

export type NewServiceBody = {
  project: string;
  name: string;
  run: string;
  host: string | null;
  port: number | null;
  working_dir: string | null;
  restart: string | null;
  start: string | null;
  idle_stop: string | null;
  stop_grace: string | null;
  docker: NewServiceDocker | null;
};

export const hiveKey = (source?: string) => ["settings-hive", source ?? ""] as const;
export const hiveDashboardsKey = (source?: string) =>
  ["settings-hive-dashboards", source ?? ""] as const;

export const loadHive =
  (source?: string) =>
  ({ signal }: { signal: AbortSignal }) =>
    settingsRequest<HiveState>(source, "/hive", undefined, signal);

export const loadHiveDashboards =
  (source?: string) =>
  async ({ signal }: { signal: AbortSignal }) =>
    (
      await settingsRequest<{ dashboards?: HiveDashboard[] }>(
        source,
        "/dashboards",
        undefined,
        signal,
      )
    ).dashboards ?? [];

export const startHiveService = (source: string | undefined, body: StartServiceBody) =>
  settingsRequest<StartResult>(source, "/hive/start", body);

export const stopHiveService = (source: string | undefined, body: StartServiceBody) =>
  settingsRequest<StopResult>(source, "/hive/stop", body);

export const createHiveService = (source: string | undefined, body: NewServiceBody) =>
  settingsRequest<unknown>(source, "/hive/create", body);

export type FrontDoorBannerInfo = {
  tone: "ok" | "warn" | "muted";
  title: string;
  detail: string;
};

export function frontDoorBanner(frontDoor: FrontDoorStatus, machine?: string): FrontDoorBannerInfo {
  const subject = machine ? `${machine}'s` : "This machine's";
  const where = machine ? `on ${machine}` : "here";

  if (frontDoor.routed && frontDoor.answering) {
    return {
      tone: "ok",
      title: "Front door active",
      detail: machine
        ? `${subject} front door is running and \`.adi\` is routed ${where} — http://app.adi works ${where}.`
        : "This machine's front door is running and `.adi` is routed here — http://app.adi works.",
    };
  }
  if (frontDoor.routed && !frontDoor.answering) {
    return {
      tone: "warn",
      title: "Front door not answering",
      detail: machine
        ? `\`.adi\` is routed ${where}, but nothing is answering behind it — run \`adi-mono dns grant-network\` ${where} to repair it.`
        : "`.adi` is routed here, but nothing is answering behind it — `adi-mono dns grant-network` repairs it.",
    };
  }
  if (!frontDoor.routed && frontDoor.answering) {
    return {
      tone: "warn",
      title: "`.adi` route not installed",
      detail: machine
        ? `${subject} front door is running, but \`.adi\` is not routed ${where} yet — run \`adi-mono dns install-route\` ${where} to finish it.`
        : "This machine's front door is running, but `.adi` is not routed here yet — `adi-mono dns install-route` finishes it.",
    };
  }
  return {
    tone: "muted",
    title: "Front door off",
    detail: machine
      ? `${subject} front door is off, which is normal for a node reached over the mesh; local \`.adi\` ${where} needs \`adi-mono dns install-route\` there.`
      : "This machine's front door is off, which is the normal state until you ask for it: the panel already works over plain http; `.adi` needs `adi-mono dns install-route`.",
  };
}

export function frontDoorHint(frontDoor: FrontDoorStatus, machine?: string): string {
  return `${hivePageSummary(machine)} ${frontDoorBanner(frontDoor, machine).detail}`;
}

export type HiveSourceKind = "front-door" | "dashboard" | "project";

export type HiveResolvedSource = {
  group: 0 | 1 | 2;
  kind: HiveSourceKind;
  label: string;
  id: string | null;
};

const PATH_SEP = " > ";

/** Resolve a project's full name path (`root > child > leaf`), guarding against parent cycles. */
export function projectPath(projects: readonly SettingsProject[], id: string): string {
  const steps: string[] = [];
  let cursor: string | null | undefined = id;
  while (cursor) {
    const project = projects.find((item) => item.id === cursor);
    if (!project) {
      steps.push(cursor);
      break;
    }
    steps.push(project.name);
    cursor = project.parent;
    if (steps.length > projects.length) break;
  }
  steps.reverse();
  return steps.join(PATH_SEP);
}

export function dashboardPath(
  dashboard: HiveDashboard,
  projects: readonly SettingsProject[],
): string {
  if (!dashboard.project) return dashboard.name;
  const path = projectPath(projects, dashboard.project);
  const parts = path.split(PATH_SEP);
  if (parts[parts.length - 1] === dashboard.name) return path;
  return `${path}${PATH_SEP}${dashboard.name}`;
}

export function resolveHiveSource(
  service: Pick<HiveService, "project" | "dashboard">,
  projects: readonly SettingsProject[],
  dashboards: readonly HiveDashboard[],
): HiveResolvedSource {
  if (service.project) {
    return {
      group: 2,
      kind: "project",
      label: projectPath(projects, service.project),
      id: service.project,
    };
  }
  if (service.dashboard) {
    const board = dashboards.find((item) => item.id === service.dashboard);
    return {
      group: 1,
      kind: "dashboard",
      label: board ? dashboardPath(board, projects) : service.dashboard,
      id: service.dashboard,
    };
  }
  return {
    group: 0,
    kind: "front-door",
    label: "front-door",
    id: null,
  };
}

/** Whether the panel can start/stop this service (front-door, dashboards, and runnerless rows cannot). */
export function canControlService(
  service: Pick<HiveService, "run" | "dashboard" | "project">,
): boolean {
  return Boolean(service.run) && !service.dashboard && Boolean(service.project);
}

export function serviceStateLabel(state: ServiceState): string {
  return state;
}

export function serviceLiveness(state: ServiceState): number {
  switch (state) {
    case "stopped":
      return 0;
    case "idle-stopped":
      return 1;
    case "starting":
      return 2;
    case "running":
      return 3;
  }
}

export type HiveSortColumn =
  | "Source"
  | "Service"
  | "Host"
  | "Ports"
  | "Command"
  | "Restart"
  | "Start"
  | "CPU"
  | "Memory"
  | "Status";

export type HiveSort = {
  col: HiveSortColumn;
  desc: boolean;
};

export type HiveRow = {
  service: HiveService;
  source: HiveResolvedSource;
};

function compareSources(a: HiveResolvedSource, b: HiveResolvedSource): number {
  if (a.group !== b.group) return a.group - b.group;
  return a.label < b.label ? -1 : a.label > b.label ? 1 : 0;
}

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function sortHiveRows(rows: readonly HiveRow[], sort: HiveSort): HiveRow[] {
  const copy = [...rows];
  copy.sort((a, b) => {
    let ord = 0;
    switch (sort.col) {
      case "Service":
        ord = compareStrings(a.service.name, b.service.name);
        break;
      case "Host":
        ord = compareStrings(a.service.host ?? "", b.service.host ?? "");
        break;
      case "Ports":
        ord = (a.service.primary_port ?? 0) - (b.service.primary_port ?? 0);
        break;
      case "Command":
        ord = compareStrings(a.service.run ?? "", b.service.run ?? "");
        break;
      case "Restart":
        ord = compareStrings(a.service.restart ?? "", b.service.restart ?? "");
        break;
      case "Start":
        ord = compareStrings(a.service.start ?? "", b.service.start ?? "");
        break;
      case "CPU":
        ord = (a.service.usage?.cpu_percent ?? 0) - (b.service.usage?.cpu_percent ?? 0);
        break;
      case "Memory":
        ord = (a.service.usage?.memory_bytes ?? 0) - (b.service.usage?.memory_bytes ?? 0);
        break;
      case "Status":
        ord = serviceLiveness(a.service.state) - serviceLiveness(b.service.state);
        break;
      case "Source":
      default:
        ord = compareSources(a.source, b.source);
        break;
    }
    if (ord !== 0) return sort.desc ? -ord : ord;
    const srcOrd = compareSources(a.source, b.source);
    if (srcOrd !== 0) return srcOrd;
    return compareStrings(a.service.name, b.service.name);
  });
  return copy;
}

export function filterHiveRows(
  rows: readonly HiveRow[],
  query: string,
  groupFilter: "all" | HiveSourceKind = "all",
): HiveRow[] {
  const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  return rows.filter(({ service, source }) => {
    if (groupFilter !== "all" && source.kind !== groupFilter) return false;
    if (words.length === 0) return true;
    const text = [
      source.label,
      service.project ?? "",
      service.dashboard ?? "",
      service.name,
      service.host ?? "",
      service.run ?? "",
      service.restart ?? "",
      service.start ?? "",
      service.state,
      ...service.ports.map((port) => `${port.key}:${port.port}`),
    ]
      .join(" ")
      .toLowerCase();
    return words.every((word) => text.includes(word));
  });
}

export function formatPorts(ports: readonly ServicePort[]): string {
  if (ports.length === 0) return "—";
  return ports.map((port) => `${port.key}:${port.port}`).join(", ");
}

export function formatBytes(bytes: number): string {
  const safe = Math.max(0, bytes);
  if (safe < 1_000_000) return `${Math.round(safe / 1_000)} KB`;
  if (safe < 1_000_000_000) return `${(safe / 1_000_000).toFixed(1)} MB`;
  return `${(safe / 1_000_000_000).toFixed(2)} GB`;
}

export function formatCpu(percent: number): string {
  if (percent >= 10) return `${Math.round(percent)}%`;
  return `${percent.toFixed(1)}%`;
}

export function totalHiveUsage(services: readonly HiveService[]): {
  cpuPercent: number;
  memoryBytes: number;
} {
  let cpuPercent = 0;
  let memoryBytes = 0;
  for (const service of services) {
    if (service.usage) {
      cpuPercent += service.usage.cpu_percent;
      memoryBytes += service.usage.memory_bytes;
    }
  }
  return { cpuPercent, memoryBytes };
}

export function hiveSummaryText(services: readonly HiveService[]): string {
  const running = services.filter((service) => service.running).length;
  const idle = services.filter((service) => service.state === "idle-stopped").length;
  if (idle === 0) return `${services.length} declared · ${running} running`;
  return `${services.length} declared · ${running} running · ${idle} idle-stopped`;
}

/** Extract the paired node label from a fleet host like `app.zomro-de1.n.adi`. */
export function fleetNodeFromHost(viewHost: string): string | null {
  const trimmed = viewHost.trim().split(":")[0]?.replace(/\.$/, "").toLowerCase() ?? "";
  const labels = trimmed.split(".");
  if (labels.length < 4) return null;
  if (labels[labels.length - 1] !== "adi" || labels[labels.length - 2] !== "n") return null;
  const node = labels[labels.length - 3];
  const service = labels.slice(0, -3);
  if (!node || service.length === 0 || service.some((label) => !label)) return null;
  return node;
}

/** Map a service hostname for the target node (`node` from settings source or current window host). */
export function serviceHostForNode(host: string, node?: string | null): string | null {
  const cleaned = host.trim().replace(/\.+$/, "").trim();
  if (!cleaned) return null;
  if (!node) return cleaned;
  const labels = cleaned.split(".");
  if (labels[labels.length - 1] !== "adi") return cleaned;
  const service = labels.slice(0, -1);
  if (service.length === 0 || service[service.length - 1] === "n") return null;
  if (service.some((label) => !label)) return null;
  return `${service.join(".")}.${node}.n.adi`;
}

export function serviceUrl(host: string, node?: string | null): string | null {
  const effectiveNode =
    node ?? (typeof window !== "undefined" ? fleetNodeFromHost(window.location.host) : null);
  const mapped = serviceHostForNode(host, effectiveNode);
  return mapped ? `http://${mapped}/` : null;
}

export type NewServiceDraft = {
  project: string;
  name: string;
  kind: "script" | "docker";
  run: string;
  workingDir: string;
  host: string;
  port: string;
  restart: string;
  start: "on-demand" | "always";
  idleStop: string;
  image: string;
  containerPort: string;
  pull: string;
  volumes: string;
  env: string;
};

export const emptyServiceDraft: NewServiceDraft = {
  project: "",
  name: "",
  kind: "script",
  run: "",
  workingDir: "",
  host: "",
  port: "",
  restart: "",
  start: "on-demand",
  idleStop: "",
  image: "",
  containerPort: "",
  pull: "",
  volumes: "",
  env: "",
};

export function parseOptionalPort(
  raw: string,
): { ok: true; value: number | null } | { ok: false; error: string } {
  const trimmed = raw.trim();
  if (!trimmed) return { ok: true, value: null };
  if (!/^\d+$/.test(trimmed)) {
    return {
      ok: false,
      error: "The port must be a number (1–65535), or empty for an auto-leased one.",
    };
  }
  const num = Number(trimmed);
  if (!Number.isInteger(num) || num < 1 || num > 65535) {
    return {
      ok: false,
      error: "The port must be a number (1–65535), or empty for an auto-leased one.",
    };
  }
  return { ok: true, value: num };
}

export function parseLines(text: string): string[] {
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
}

export function parseEnvMap(text: string): Record<string, string> {
  const map: Record<string, string> = {};
  for (const line of text.split(/\r?\n/)) {
    const idx = line.indexOf("=");
    if (idx < 0) continue;
    const key = line.slice(0, idx).trim();
    if (!key) continue;
    map[key] = line.slice(idx + 1).trim();
  }
  return map;
}

export function buildNewServiceBody(
  draft: NewServiceDraft,
): { ok: true; body: NewServiceBody } | { ok: false; error: string } {
  const project = draft.project.trim();
  if (!project) return { ok: false, error: "Pick a project for this service." };
  const name = draft.name.trim();
  if (!name) return { ok: false, error: "A service name is required." };

  const hostTrimmed = draft.host.trim();
  const host = hostTrimmed || null;
  const parsedPort = parseOptionalPort(draft.port);
  if (!parsedPort.ok) return parsedPort;

  let run = "";
  let docker: NewServiceDocker | null = null;
  let workingDir: string | null = null;

  if (draft.kind === "docker") {
    const image = draft.image.trim();
    if (!image) return { ok: false, error: "A docker image is required." };
    const parsedCport = parseOptionalPort(draft.containerPort);
    if (!parsedCport.ok) {
      return { ok: false, error: "The container port must be a number (1–65535)." };
    }
    const pull = draft.pull.trim() || null;
    docker = {
      image,
      container_port: parsedCport.value,
      volumes: parseLines(draft.volumes),
      environment: parseEnvMap(draft.env),
      pull,
      args: [],
      command: [],
    };
  } else {
    run = draft.run.trim();
    if (!run) return { ok: false, error: "A run command is required." };
    workingDir = draft.workingDir.trim() || null;
  }

  const onDemand = draft.start === "on-demand";
  const hasHost = host !== null;
  const start = onDemand !== hasHost ? (onDemand ? "on-demand" : "always") : null;
  const idleTrimmed = draft.idleStop.trim();
  const idleStop = onDemand && idleTrimmed ? idleTrimmed : null;
  const restart = draft.restart.trim() || null;

  return {
    ok: true,
    body: {
      project,
      name,
      run,
      host,
      port: parsedPort.value,
      working_dir: workingDir,
      restart,
      start,
      idle_stop: idleStop,
      stop_grace: null,
      docker,
    },
  };
}

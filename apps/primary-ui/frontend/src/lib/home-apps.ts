import {
  Activity,
  Blocks,
  BookOpen,
  Bot,
  Braces,
  Bug,
  Code,
  FlaskConical,
  HeartPulse,
  MessageCircleQuestion,
  MessageSquare,
  ShieldCheck,
  Terminal,
  Video,
  Wallet,
  Zap,
  type LucideIcon,
} from "lucide-react";

import { appApiBase } from "./app-api";
import { browserStorage, readSaved, writeSaved } from "./saved-results";

export type HomeApp = {
  id: string;
  key: string;
  name: string;
  description: string;
  source: string;
  href: string | null;
  icon: LucideIcon | null;
  iconUrl: string | null;
  fallbackIconUrl?: string | null;
  notice?: string;
  /** Optional project id this app/dashboard is filed under. */
  project?: string;
  /** Optional local `.adi` hostname (e.g. `nosh.adi`). */
  host?: string;
  /** Whether the app's frontend/backend service is currently running. */
  running?: boolean;
  /** Whether this app was installed from a marketplace and has never been started yet. */
  neverStarted?: boolean;
  /** Unix timestamp (seconds) if this dashboard has been archived, or undefined/null when active. */
  archivedAt?: number | null;
  /** Paired node petname if this dashboard was moved to another machine. */
  movedTo?: string;
  /** Individual service status flags when available on the local/proxied dashboard listing. */
  frontendRunning?: boolean;
  backendRunning?: boolean;
};

export type HomeMachine = {
  id: string;
  label: string;
  locked: boolean;
  apps: HomeApp[];
  issue?: string;
  href?: string;
  /** Restored from this browser's saved catalog, not read from the machine on this visit. */
  saved?: boolean;
};

const icons: Record<string, LucideIcon> = {
  activity: Activity,
  blocks: Blocks,
  "book-open": BookOpen,
  bot: Bot,
  braces: Braces,
  bug: Bug,
  code: Code,
  "flask-conical": FlaskConical,
  "heart-pulse": HeartPulse,
  "message-circle-question": MessageCircleQuestion,
  "message-square": MessageSquare,
  "shield-check": ShieldCheck,
  terminal: Terminal,
  video: Video,
  wallet: Wallet,
  zap: Zap,
};
const defaultIcons: Record<string, LucideIcon> = {
  adin: Bot,
  "agent-board": MessageSquare,
  "ask-the-founder": MessageCircleQuestion,
  "automate-this": Zap,
  "company-handbook": BookOpen,
  "debt-ledger": Wallet,
  "defence-security-operation": ShieldCheck,
  "design-system": Blocks,
  "jev-lab": FlaskConical,
  "llm-gateway": Activity,
  pulse: HeartPulse,
  recorder: Video,
  "vite-starter": Braces,
};
type JsonObject = Record<string, unknown>;
const object = (value: unknown): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const text = (value: unknown) => (typeof value === "string" ? value.trim() : "");
const dnsLabel = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const validHost = (value: string) =>
  value.length <= 253 && value.split(".").every((label) => dnsLabel.test(label));

function resolveIconUrl(value: unknown): string | null {
  const raw = text(value);
  if (!raw) return null;
  if (/^(https:\/\/|data:image\/)/i.test(raw)) return raw;
  if (raw.startsWith("/api/dashboards/") || raw.startsWith("/api/node/")) {
    return `${appApiBase()}${raw.slice("/api".length)}`;
  }
  return null;
}

function appInfo(value: unknown, source: string): HomeApp | null {
  if (!object(value) || !text(value.id)) return null;
  const id = text(value.id);
  const project = text(value.project) || undefined;
  return {
    id,
    key: JSON.stringify([source, id]),
    source,
    name: text(value.name) || id,
    description: text(value.description),
    href: null,
    icon: Object.hasOwn(icons, text(value.icon))
      ? icons[text(value.icon)]
      : Object.hasOwn(defaultIcons, id)
        ? defaultIcons[id]
        : null,
    iconUrl: resolveIconUrl(value.icon_url),
    ...(project ? { project } : {}),
  };
}

function currentScheme(): "http:" | "https:" {
  return typeof location !== "undefined" && location.protocol === "https:" ? "https:" : "http:";
}

function parseDashboardRow(
  value: unknown,
  source: string,
  scheme: "http:" | "https:",
  includeArchived: boolean,
): HomeApp | null {
  const app = appInfo(value, source);
  if (!app || !object(value)) return null;
  const neverStarted = value.never_started === true;
  const isArchived = value.archived_at != null;
  if (isArchived && !neverStarted && !includeArchived) return null;

  if (neverStarted) app.neverStarted = true;
  if (typeof value.archived_at === "number") app.archivedAt = value.archived_at;
  const movedTo = text(value.moved_to);
  if (movedTo) app.movedTo = movedTo;

  const host = text(value.host).toLowerCase();
  if (host && validHost(host)) {
    app.host = host;
    app.href = `${scheme}//${host}/`;
  } else if (
    value.frontend_running === true &&
    Number.isInteger(value.frontend_port) &&
    Number(value.frontend_port) > 0 &&
    Number(value.frontend_port) <= 65535
  ) {
    app.href = `http://127.0.0.1:${value.frontend_port}/`;
  }
  if (typeof value.frontend_running === "boolean") app.frontendRunning = value.frontend_running;
  if (typeof value.backend_running === "boolean") app.backendRunning = value.backend_running;
  if (typeof value.frontend_running === "boolean" || typeof value.backend_running === "boolean") {
    app.running = value.frontend_running === true || value.backend_running === true;
  }
  // Only this showcase's own tile enters its local gallery. Remote copies open their node.
  if (!source && app.id === "design-system" && host === "design-system.adi") app.href = "/library";
  if (neverStarted && !app.href) app.notice = "Installed · Not started yet";
  else if (!app.href) app.notice = "No app address is available.";
  return app;
}

export function localApps(payload: unknown): HomeApp[] {
  if (!object(payload) || !Array.isArray(payload.dashboards))
    throw new Error("The app catalog could not be read.");
  const scheme = currentScheme();
  return payload.dashboards.flatMap((value) => {
    const app = parseDashboardRow(value, "", scheme, false);
    return app ? [app] : [];
  });
}

export function allLocalApps(
  payload: unknown,
  source = "",
): { active: HomeApp[]; archived: HomeApp[] } {
  if (!object(payload) || !Array.isArray(payload.dashboards))
    throw new Error("The app catalog could not be read.");
  const scheme = currentScheme();
  const active: HomeApp[] = [];
  const archived: HomeApp[] = [];
  for (const value of payload.dashboards) {
    const app = parseDashboardRow(value, source, scheme, true);
    if (!app) continue;
    if (app.archivedAt != null && !app.neverStarted) {
      archived.push(app);
    } else {
      active.push(app);
    }
  }
  return { active, archived };
}

function remoteUrl(value: unknown, node: string): string | null {
  try {
    const url = new URL(text(value));
    if (
      !["http:", "https:"].includes(url.protocol) ||
      url.username ||
      url.password ||
      !validHost(url.hostname) ||
      !url.hostname.endsWith(`.${node}.n.adi`)
    )
      return null;
    if (url.protocol === "http:" && currentScheme() === "https:") {
      url.protocol = "https:";
    }
    return url.href;
  } catch {
    return null;
  }
}

export function fleetMachines(payload: unknown): HomeMachine[] {
  if (!object(payload) || !Array.isArray(payload.nodes))
    throw new Error("The machines’ app catalog could not be read.");
  return payload.nodes.flatMap((value) => {
    if (!object(value) || !dnsLabel.test(text(value.node))) return [];
    const node = text(value.node);
    const href = `${currentScheme()}//app.${node}.n.adi/`;
    const locked = value.locked === true;
    const issue = locked
      ? text(value.error) || "Unlock this machine to see its apps."
      : text(value.error) ||
        (!Array.isArray(value.dashboards)
          ? "This machine’s app catalog could not be read."
          : undefined);
    const apps = issue
      ? []
      : (Array.isArray(value.dashboards) ? value.dashboards : []).flatMap((row) => {
          const app = appInfo(row, node);
          if (!app || !object(row)) return [];
          const host = text(row.host).toLowerCase();
          if (host && validHost(host)) app.host = host;
          if (typeof row.running === "boolean") app.running = row.running;
          const url = remoteUrl(row.url, node);
          if (!url) app.notice = "No app address is available.";
          else if (row.allowed === true) app.href = url;
          else {
            app.href = href;
            app.notice = "Access required · Open machine";
          }
          return [app];
        });
    return [{ id: node, label: node, locked, apps, issue, href }];
  });
}

async function request(path: string, signal?: AbortSignal): Promise<unknown> {
  const response = await fetch(`${appApiBase()}${path}`, { signal });
  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    throw new Error("ADI returned an unreadable response. Try again.");
  }
  if (!response.ok || (object(payload) && payload.ok === false)) {
    throw new Error(
      (object(payload) && text(payload.error)) || "The request could not be completed. Try again.",
    );
  }
  return payload;
}

/*
 * The last catalogs this browser read (lib/saved-results). Home opens with them and refreshes in
 * the background, so a visit starts with its apps instead of an empty grid that fills in as each
 * read answers.
 *
 * What is kept is the server's own rows, cut down to the fields the parsers above read, and a
 * saved catalog goes through the same parser as a live one. Nothing in storage can therefore
 * become a link the server could not have sent, and a machine that was locked or unreachable
 * when it was last read comes back exactly that way, without apps.
 */
export const homeCatalogKeys = {
  local: "adi.home-apps.local.v1",
  fleet: "adi.home-apps.fleet.v1",
} as const;
type CatalogKind = keyof typeof homeCatalogKeys;

const localFields = [
  "id",
  "name",
  "description",
  "icon",
  "icon_url",
  "host",
  "project",
  "archived_at",
  "never_started",
  "frontend_running",
  "backend_running",
  "frontend_port",
];
const remoteFields = [
  "id",
  "name",
  "description",
  "icon",
  "icon_url",
  "host",
  "project",
  "url",
  "allowed",
  "running",
];
const keep = (value: unknown, fields: string[]) =>
  object(value)
    ? Object.fromEntries(
        fields.filter((field) => Object.hasOwn(value, field)).map((field) => [field, value[field]]),
      )
    : null;
const keepRows = (rows: unknown, fields: string[]) =>
  Array.isArray(rows) ? rows.map((row) => keep(row, fields)) : null;

function saveCatalog(
  kind: CatalogKind,
  payload: JsonObject,
  storage: Storage | undefined,
  now: number,
) {
  const catalog =
    kind === "local"
      ? { dashboards: keepRows(payload.dashboards, localFields) }
      : {
          nodes: (payload.nodes as unknown[]).map((node) =>
            object(node)
              ? {
                  ...keep(node, ["node", "locked", "error"]),
                  // The parser lists no apps for a locked or failing machine, so none are kept for one.
                  dashboards:
                    node.locked === true || text(node.error)
                      ? []
                      : keepRows(node.dashboards, remoteFields),
                }
              : null,
          ),
        };
  writeSaved(homeCatalogKeys[kind], catalog, storage, now);
}

const savedCatalog = <T>(
  kind: CatalogKind,
  parse: (payload: unknown) => T,
  storage: Storage | undefined,
) => readSaved(homeCatalogKeys[kind], parse, storage);

export function saveLocalApps(payload: unknown, storage = browserStorage(), now = Date.now()) {
  const apps = localApps(payload);
  saveCatalog("local", payload as JsonObject, storage, now);
  return apps;
}
export function saveFleetMachines(payload: unknown, storage = browserStorage(), now = Date.now()) {
  const machines = fleetMachines(payload);
  saveCatalog("fleet", payload as JsonObject, storage, now);
  return machines;
}
export const savedLocalApps = (storage = browserStorage()) =>
  savedCatalog("local", localApps, storage);
export const savedFleetMachines = (storage = browserStorage()) =>
  savedCatalog(
    "fleet",
    (payload) =>
      fleetMachines(payload).map((machine): HomeMachine => ({ ...machine, saved: true })),
    storage,
  );

export async function getLocalApps(signal?: AbortSignal) {
  return saveLocalApps(await request("/dashboards", signal));
}
export async function getAllDashboards(source?: string, signal?: AbortSignal) {
  const response = await fetch(`${appApiBase(source)}/dashboards`, { signal });
  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    throw new Error("ADI returned an unreadable response. Try again.");
  }
  if (!response.ok || (object(payload) && payload.ok === false)) {
    throw new Error(
      (object(payload) && text(payload.error)) || "The request could not be completed. Try again.",
    );
  }
  if (!source) {
    saveCatalog("local", payload as JsonObject, browserStorage(), Date.now());
  }
  return allLocalApps(payload, source ?? "");
}
export async function getFleetMachines(signal?: AbortSignal) {
  return saveFleetMachines(await request("/fleet/dashboards", signal));
}

async function postDashboardApi<T>(
  path: string,
  body: Record<string, unknown>,
  source?: string,
): Promise<T> {
  const response = await fetch(`${appApiBase(source)}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    throw new Error("ADI returned an unreadable response. Try again.");
  }
  if (!response.ok || (object(payload) && payload.ok === false)) {
    throw new Error(
      (object(payload) && text(payload.error)) || "The request could not be completed. Try again.",
    );
  }
  return payload as T;
}

export interface DashboardTemplateOption {
  id: string;
  label: string;
  missing_requires: string[];
}

export async function getDashboardTemplates(
  source?: string,
  signal?: AbortSignal,
): Promise<DashboardTemplateOption[]> {
  const response = await fetch(`${appApiBase(source)}/dashboards/templates`, { signal });
  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    throw new Error("ADI returned an unreadable response. Try again.");
  }
  if (!response.ok || !object(payload) || !Array.isArray(payload.templates)) {
    throw new Error(
      (object(payload) && text(payload.error)) || "Could not load dashboard templates.",
    );
  }
  return payload.templates.flatMap((t) => {
    if (!object(t) || !text(t.id)) return [];
    return [
      {
        id: text(t.id),
        label: text(t.label) || text(t.id),
        missing_requires: Array.isArray(t.missing_requires)
          ? t.missing_requires.filter((item): item is string => typeof item === "string")
          : [],
      },
    ];
  });
}

export async function createDashboardApp(
  input: { name: string; description?: string; project?: string; template?: string },
  source?: string,
): Promise<{ id: string; name: string }> {
  const payload = await postDashboardApi<{ dashboard?: { id?: string; name?: string } }>(
    "/dashboards/create",
    {
      name: input.name.trim(),
      ...(input.description?.trim() ? { description: input.description.trim() } : {}),
      ...(input.project?.trim() ? { project: input.project.trim() } : {}),
      ...(input.template?.trim() ? { template: input.template.trim() } : {}),
    },
    source,
  );
  const id = payload.dashboard?.id?.trim();
  if (!id) throw new Error("App was created but no ID was returned.");
  return { id, name: payload.dashboard?.name?.trim() || id };
}

export async function startMarketplaceDashboard(id: string, source?: string): Promise<void> {
  await postDashboardApi("/marketplace/start", { id }, source);
}

export async function archiveDashboardApp(id: string, source?: string): Promise<void> {
  await postDashboardApi("/dashboards/archive", { id }, source);
}

export async function unarchiveDashboardApp(id: string, source?: string): Promise<void> {
  await postDashboardApi("/dashboards/unarchive", { id }, source);
}

export async function setDashboardAppProject(
  id: string,
  project: string | null,
  source?: string,
): Promise<void> {
  await postDashboardApi("/dashboards/project", { id, project: project || null }, source);
}

export async function deleteDashboardApp(id: string, source?: string): Promise<void> {
  await postDashboardApi("/dashboards/delete", { id }, source);
}

export type TransferMode = "copy" | "move";

export type TransferDashboardRequest = {
  id: string;
  node: string;
  mode: TransferMode;
  delete_local?: boolean;
  username?: string | null;
  password: string;
};

export type DashboardTransferred = {
  node: string;
  dashboard: {
    id: string;
    name: string;
    host?: string | null;
    [key: string]: unknown;
  };
  url?: string | null;
  granted?: boolean;
  dashboards?: { dashboards?: unknown[] };
};

export async function transferDashboardApp(
  input: TransferDashboardRequest,
  source?: string,
): Promise<DashboardTransferred> {
  const username = input.username?.trim();
  return postDashboardApi<DashboardTransferred>(
    "/dashboards/transfer",
    {
      id: input.id.trim(),
      node: input.node.trim(),
      mode: input.mode,
      delete_local: input.mode === "move" && Boolean(input.delete_local),
      ...(username ? { username } : {}),
      password: input.password,
    },
    source,
  );
}

export function transferResultMessage(done: DashboardTransferred): {
  summary: string;
  warning: string | null;
} {
  const name = done.dashboard?.name?.trim() || done.dashboard?.id || "Dashboard";
  const summary = `Transferred “${name}” to ${done.node}.`;
  if (!done.url) {
    return {
      summary,
      warning: `“${name}” is on ${done.node}, but has no routable name there yet.`,
    };
  }
  if (!done.granted) {
    const rawHost = typeof done.dashboard?.host === "string" ? done.dashboard.host.trim() : "";
    const stripped = rawHost.replace(/\.$/, "").endsWith(".adi")
      ? rawHost.replace(/\.$/, "").slice(0, -4)
      : "";
    const service = stripped || "<service>";
    return {
      summary,
      warning: `“${name}” is on ${done.node}, but ${done.url} will refuse until ${done.node} grants this machine http:${service} — add it from ${done.node}’s Fleet settings.`,
    };
  }
  return { summary, warning: null };
}

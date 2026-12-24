import { settingsRequest, type SettingsProject } from "./settings-api";

/*
 * Secrets: encrypted key-values a machine injects into runs as environment variables. A secret
 * lives in one scope — global, or one project (where it overrides a global of the same name).
 *
 * The list is metadata only: the native API never returns a value with it. A value leaves the
 * machine through one deliberate request per secret (`/secrets/reveal`), and this module never
 * puts one in a cache — the page holds a revealed value in its own state and drops it again.
 */

export type SecretOAuth = {
  provider: string;
  obtained_at?: number;
  expires_at?: number | null;
  scope?: string | null;
  has_refresh?: boolean;
};
export type Secret = {
  project?: string | null;
  name: string;
  description?: string | null;
  created_at: number;
  updated_at: number;
  oauth?: SecretOAuth | null;
};
export type SecretsState = { secrets: Secret[] };
export type SecretRef = { name: string; project: string | null };
/** `POST /secrets/set` — create or overwrite. An omitted description is stored as none. */
export type SetSecret = SecretRef & { value: string; description: string | null };
export type SetOAuthSecret = SecretRef & {
  description: string | null;
  provider: string;
  access_token: string;
  refresh_token: string | null;
  expires_in: number | null;
  scope: string | null;
};
export type RevealedSecret = SecretRef & { value: string };

export const secretsKey = (source?: string) => ["settings-secrets", source ?? ""] as const;
export const loadSecrets =
  (source?: string) =>
  ({ signal }: { signal: AbortSignal }) =>
    settingsRequest<SecretsState>(source, "/secrets", undefined, signal);

/** A secret is its scope and its name; a global and a project secret of one name are two secrets. */
export const secretId = (secret: { project?: string | null; name: string }) =>
  `${secret.project ?? ""}\u0001${secret.name}`;
export const secretRef = (secret: { project?: string | null; name: string }): SecretRef => ({
  name: secret.name,
  project: secret.project || null,
});

/** A secret reaches a run as an environment variable, so its name is an identifier. */
export const secretNamePattern = /^[A-Za-z_][A-Za-z0-9_]*$/;
export function secretNameProblem(name: string): string | null {
  const trimmed = name.trim();
  if (!trimmed) return "A secret name is required.";
  if (!secretNamePattern.test(trimmed))
    return "Use letters, digits and underscores, not starting with a digit: the name is the environment variable.";
  return null;
}

/** Where a secret's views live; the name and scope travel in the query. */
export function secretHref(secret?: { project?: string | null; name: string }): string {
  if (!secret) return "/settings/secrets";
  return `/settings/secrets?${new URLSearchParams({ secret: secret.name, ...(secret.project ? { project: secret.project } : {}) })}`;
}
export const newSecretHref = (project?: string | null) =>
  `/settings/secrets?${new URLSearchParams({ new: "1", ...(project ? { project } : {}) })}`;

/** Global first, then project by project, each by name. */
export function sortSecrets(secrets: Secret[]): Secret[] {
  return [...secrets].sort(
    (a, b) => (a.project ?? "").localeCompare(b.project ?? "") || a.name.localeCompare(b.name),
  );
}

/** The scope filter's value: every scope, the global one, or one project's id. */
export type ScopeFilter = "all" | "global" | { project: string };
export const scopeFilterValue = (filter: ScopeFilter) =>
  typeof filter === "string" ? filter : `project:${filter.project}`;
export function parseScopeFilter(value: string): ScopeFilter {
  if (value === "global") return "global";
  return value.startsWith("project:") && value.length > 8 ? { project: value.slice(8) } : "all";
}

export function projectName(project: string, projects: SettingsProject[] = []): string {
  return projects.find((item) => item.id === project)?.name ?? project;
}

/** The scopes that hold secrets, with how many each holds: global first, then projects by name. */
export function secretScopes(
  secrets: Secret[],
  projects: SettingsProject[] = [],
): { value: string; label: string; count: number }[] {
  const counts = new Map<string, number>();
  for (const secret of secrets)
    if (secret.project) counts.set(secret.project, (counts.get(secret.project) ?? 0) + 1);
  const global = secrets.length - [...counts.values()].reduce((sum, count) => sum + count, 0);
  return [
    { value: "all", label: "All scopes", count: secrets.length },
    { value: "global", label: "Global", count: global },
    ...[...counts]
      .map(([project, count]) => ({
        value: `project:${project}`,
        label: projectName(project, projects),
        count,
      }))
      .sort((a, b) => a.label.localeCompare(b.label)),
  ];
}

/** The list's filter: a scope, and every search word against name, description, project and provider. */
export function filterSecrets(
  secrets: Secret[],
  query: string,
  scope: ScopeFilter = "all",
  projects: SettingsProject[] = [],
): Secret[] {
  const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  return secrets.filter((secret) => {
    if (scope === "global" ? !!secret.project : scope !== "all" && secret.project !== scope.project)
      return false;
    if (!words.length) return true;
    const text = [
      secret.name,
      secret.description,
      secret.project,
      secret.project ? projectName(secret.project, projects) : "global",
      secret.oauth?.provider,
    ]
      .join(" ")
      .toLowerCase();
    return words.every((word) => text.includes(word));
  });
}

// ---- OAuth-sourced secrets ----------------------------------------------------------------

export function providerLabel(provider: string): string {
  if (provider === "google") return "Google";
  if (provider === "github") return "GitHub";
  return provider ? provider[0].toUpperCase() + provider.slice(1) : "OAuth";
}

/** A coarse "expires in …" / "expired" from an absolute expiry, or `null` when the provider gave none. */
export function expiryText(expiresAt: number | null | undefined, now = Date.now()): string | null {
  if (expiresAt == null) return null;
  const seconds = expiresAt - Math.floor(now / 1000);
  if (seconds <= 0) return "expired";
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `expires in ${minutes}m`;
  if (minutes < 48 * 60) return `expires in ${Math.floor(minutes / 60)}h`;
  return `expires in ${Math.floor(minutes / 1440)}d`;
}

export const oauthProviders = [
  { value: "google", label: "Google" },
  { value: "github", label: "GitHub" },
] as const;

/**
 * The access a provider can be asked for, as scope and label. These are requested; the provider
 * answers with what it granted, and that is what is stored. A provider without a list is asked
 * for its default access.
 */
export function providerAccesses(provider: string): readonly { scope: string; label: string }[] {
  if (provider !== "google") return [];
  return [
    {
      scope: "https://www.googleapis.com/auth/gmail.readonly",
      label: "Gmail — read (messages, threads, labels)",
    },
    { scope: "https://www.googleapis.com/auth/gmail.send", label: "Gmail — send email" },
    {
      scope: "https://www.googleapis.com/auth/gmail.modify",
      label: "Gmail — read, send and manage (labels, drafts, archive; no permanent delete)",
    },
    {
      scope: "https://mail.google.com/",
      label: "Gmail — full access (including permanent delete)",
    },
    { scope: "email", label: "Account email address" },
  ];
}

/**
 * The router that runs a provider's sign-in and hands the token back in the redirect fragment.
 * Off this machine by necessity: a provider will not redirect to a private `.adi` name.
 */
export const oauthRouter =
  (import.meta.env?.VITE_OAUTH_ROUTER_URL as string | undefined)?.replace(/\/+$/, "") ||
  "https://oauth-router.withadi.dev";

/** The sign-in address for a provider, returning to `returnTo` with the token in its fragment. */
export function oauthLoginUrl(
  provider: string,
  returnTo: string,
  scope?: string | null,
  router = oauthRouter,
): string {
  const query = new URLSearchParams({
    redirect: returnTo,
    ...(scope?.trim() ? { scope: scope.trim() } : {}),
  });
  return `${router}/login/${encodeURIComponent(provider)}?${query}`;
}

/** The secret a sign-in is for, parked across the provider round-trip. */
export type PendingOAuth = SecretRef & {
  description: string | null;
  provider: string;
  /** The machine the secret is stored on. */ source?: string;
};

/**
 * Parked in localStorage, not sessionStorage: the sign-in runs in a new tab, a separate browsing
 * context, and has to find the intent there. Several can be open at once and return in any order,
 * so each is parked under this key and an id of its own, which its return address carries.
 *
 * The key without an id is where a page loaded before there were ids parks its latest sign-in,
 * which then returns without one.
 */
export const pendingOAuthKey = "adi.oauth.pending";
type Storage = Pick<globalThis.Storage, "getItem" | "setItem" | "removeItem" | "key" | "length">;

/** How long a sign-in stays parked. The router itself gives up on one after ten minutes. */
const parkedForMs = 60 * 60_000;

/**
 * Clear away the sign-ins that can no longer return. One parked without an id has no time either,
 * so its hour starts when it is first seen here. Without that, one that was given up would wait for
 * good, and the token of any address without an id would be stored under its name.
 *
 * Runs whenever Secrets opens, which has to work in a browser that keeps nothing too.
 */
export function sweepOAuth(storage?: Storage, now = Date.now()) {
  try {
    const store = storage ?? localStorage;
    for (const key of Array.from({ length: store.length }, (_, index) => store.key(index))) {
      if (key !== pendingOAuthKey && !key?.startsWith(`${pendingOAuthKey}.`)) continue;
      if (!readParked(key, store, now)) store.removeItem(key);
      else if (key === pendingOAuthKey)
        // Spread last: a time it already has stays.
        store.setItem(key, JSON.stringify({ parkedAt: now, ...JSON.parse(store.getItem(key)!) }));
    }
  } catch {
    /* Without storage nothing is parked. In a full one, the time is set on a later visit. */
  }
}

/** Park a sign-in. Answers the path it has to return to, by which it finds this intent again. */
export function parkOAuth(
  pending: PendingOAuth,
  storage: Storage = localStorage,
  now = Date.now(),
): string {
  sweepOAuth(storage, now);
  // Not randomUUID: a browser offers it only in a secure context, and http://app.adi is not one.
  const id = Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
  storage.setItem(`${pendingOAuthKey}.${id}`, JSON.stringify({ ...pending, parkedAt: now }));
  return `/settings/secrets?${new URLSearchParams({ signin: id })}`;
}

/** Park a sign-in and answer the address that starts it, which brings it back to `origin`. */
export function startOAuthLogin(
  pending: PendingOAuth,
  scope: string | null,
  origin: string,
  storage: Storage = localStorage,
): string {
  return oauthLoginUrl(pending.provider, `${origin}${parkOAuth(pending, storage)}`, scope);
}

/**
 * Read and remove the intent a returned sign-in was parked with: one shot, so a reload of the
 * return address cannot store twice. One parked for another provider is not this sign-in's, and
 * stays for its own.
 */
export function takeOAuth(
  { id, provider }: { id: string | null; provider: string | null },
  storage: Storage = localStorage,
  now = Date.now(),
): PendingOAuth | null {
  const key = id === null ? pendingOAuthKey : `${pendingOAuthKey}.${id}`;
  const pending = readParked(key, storage, now);
  if (pending && provider && pending.provider !== provider) return null;
  storage.removeItem(key);
  return pending;
}

/** The intent parked under `key`, unless it is malformed or too old to return. */
function readParked(key: string, storage: Storage, now: number): PendingOAuth | null {
  try {
    const value = JSON.parse(storage.getItem(key) ?? "null");
    if (
      !value ||
      typeof value.name !== "string" ||
      !secretNamePattern.test(value.name) ||
      typeof value.provider !== "string" ||
      !value.provider ||
      // Only one parked without an id may have no time, until `sweepOAuth` has seen it.
      (value.parkedAt === undefined
        ? key !== pendingOAuthKey
        : !(now - value.parkedAt < parkedForMs))
    )
      return null;
    const source =
      typeof value.source === "string" &&
      /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(value.source)
        ? value.source
        : undefined;
    return {
      name: value.name,
      project: typeof value.project === "string" && value.project ? value.project : null,
      description:
        typeof value.description === "string" && value.description.trim()
          ? value.description
          : null,
      provider: value.provider,
      ...(source ? { source } : {}),
    };
  } catch {
    return null;
  }
}

export type OAuthReturn =
  | { kind: "none" }
  | { kind: "error"; id: string | null; message: string; provider: string | null }
  | {
      kind: "token";
      id: string | null;
      accessToken: string;
      refreshToken: string | null;
      expiresIn: number | null;
      scope: string | null;
      provider: string | null;
    };

/**
 * What an address says about a returning sign-in: which one it is in the query, how it ended in the
 * fragment. Anything else on the page is `none`.
 */
export function parseOAuthReturn({ search, hash }: Pick<Location, "search" | "hash">): OAuthReturn {
  const fragment = hash.replace(/^#/, "");
  if (!fragment) return { kind: "none" };
  const id = new URLSearchParams(search).get("signin");
  const params = new URLSearchParams(fragment);
  const provider = params.get("provider") || null;
  const error = params.get("error");
  if (error)
    return { kind: "error", id, message: params.get("error_description") || error, provider };
  const accessToken = params.get("access_token");
  if (!accessToken) return { kind: "none" };
  const expiresIn = Number(params.get("expires_in"));
  return {
    kind: "token",
    id,
    accessToken,
    refreshToken: params.get("refresh_token") || null,
    expiresIn: Number.isFinite(expiresIn) && expiresIn > 0 ? Math.floor(expiresIn) : null,
    scope: params.get("scope") || null,
    provider,
  };
}

/** The store request for a token that came back for a parked intent. */
export function oauthSecretBody(
  pending: PendingOAuth,
  token: Extract<OAuthReturn, { kind: "token" }>,
): SetOAuthSecret {
  return {
    name: pending.name,
    project: pending.project,
    description: pending.description,
    provider: token.provider ?? pending.provider,
    access_token: token.accessToken,
    refresh_token: token.refreshToken,
    expires_in: token.expiresIn,
    scope: token.scope,
  };
}

// ---- OAuth via the callback relay (ADI-MONO-248) ------------------------------------------
//
// A third value source, separate from the oauth-router flow above: this node registers its own
// stable callback URL on `callback.withadi.dev` and exchanges the code itself, so the client
// secret never leaves this machine and no browser redirect fragment is involved — the panel
// starts a flow and polls `/oauth/status` until it is done.

export type OAuthCallbackUrlRequest = { name: string; provider: string; project?: string | null };
export type OAuthCallbackUrlResponse = { callback_url: string };

export type StartOAuthFlow = {
  name: string;
  provider: string;
  project?: string | null;
  scope?: string[] | null;
  description?: string | null;
};
export type StartedOAuthFlow = { flow_id: string; authorize_url: string; callback_url: string };

export type OAuthFlowStatus =
  | { status: "pending" }
  | { status: "exchanging" }
  | { status: "done"; name: string }
  | { status: "error"; message: string }
  /** `flow_id` named nothing this node knows about — an unrecognized id, or one whose entry
   * already aged out after finishing. */
  | { status: "unknown" };

/** X first: the DevRel dashboard's own worked example is X. */
export const relayProviders = [
  { value: "x", label: "X" },
  { value: "google", label: "Google" },
  { value: "github", label: "GitHub" },
  { value: "slack", label: "Slack" },
] as const;

/** Register (idempotently) this node's stable callback URL for `(provider, project, name)`. */
export const oauthCallbackUrl = (source: string | undefined, body: OAuthCallbackUrlRequest) =>
  settingsRequest<OAuthCallbackUrlResponse>(source, "/oauth/callback-url", body);

/** Start an OAuth sign-in through the callback relay. */
export const startOAuthFlow = (source: string | undefined, body: StartOAuthFlow) =>
  settingsRequest<StartedOAuthFlow>(source, "/oauth/start", body);

/** Poll one flow's status. */
export const oauthFlowStatus = (source: string | undefined, flowId: string) =>
  settingsRequest<OAuthFlowStatus>(source, `/oauth/status?flow=${encodeURIComponent(flowId)}`);

export const CUSTOM_SECRET_SENTINEL = "__custom__";

function shortSecretDescription(description?: string | null): string | null {
  const trimmed = description?.trim();
  if (!trimmed) return null;
  return trimmed.length > 48 ? `${trimmed.slice(0, 47).trimEnd()}…` : trimmed;
}

/**
 * Build `<Select>` options for choosing a Global Secret (with an optional suggested/default name
 * and a `Custom secret name…` option for entering any custom environment variable name).
 */
export function secretSelectOptions(
  secrets: readonly Secret[],
  currentName: string,
  suggestedName?: string,
): {
  options: { value: string; label: string }[];
  storedNames: Set<string>;
  knownNames: Set<string>;
  isStored: boolean;
  isCustom: boolean;
} {
  const globalSecrets = [...secrets]
    .filter((item) => !item.project)
    .sort((a, b) => a.name.localeCompare(b.name));

  const storedNames = new Set(globalSecrets.map((item) => item.name));
  const knownNames = new Set(storedNames);
  const suggested = suggestedName?.trim() || "";
  if (suggested) knownNames.add(suggested);

  const options: { value: string; label: string }[] = [{ value: "", label: "— Select a secret —" }];

  if (suggested) {
    options.push({
      value: suggested,
      label: storedNames.has(suggested)
        ? `${suggested} · Default`
        : `${suggested} · Default (not in Secrets yet)`,
    });
  }

  for (const item of globalSecrets) {
    if (item.name === suggested) continue;
    const desc = shortSecretDescription(item.description);
    options.push({
      value: item.name,
      label: desc ? `${item.name} — ${desc}` : item.name,
    });
  }

  options.push({ value: CUSTOM_SECRET_SENTINEL, label: "Custom secret name…" });

  const trimmed = currentName.trim();
  const isStored = !!trimmed && storedNames.has(trimmed);
  const isCustom = !!trimmed && !knownNames.has(trimmed);
  return { options, storedNames, knownNames, isStored, isCustom };
}

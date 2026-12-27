import { useQuery } from "@tanstack/react-query";

import { settingsRequest } from "./settings-api";

export type RiskLevel = "low" | "medium" | "high" | "critical";

export type AclPolicy = {
  preset?: string | null;
  allow?: string[];
  deny?: string[];
};

export type AclDomainInfo = {
  id: string;
  label: string;
  description: string;
};

export type AclPermissionInfo = {
  id: string;
  domain: string;
  label: string;
  description: string;
  risk: RiskLevel;
  resource_hint?: string | null;
};

export type AclPresetInfo = {
  id: string;
  label: string;
  description: string;
  rules: string[];
};

export type AclCatalog = {
  domains: AclDomainInfo[];
  permissions: AclPermissionInfo[];
  presets: AclPresetInfo[];
};

export type AclMe = {
  local: boolean;
  petname?: string | null;
  user?: string | null;
  role: string;
  preset: string;
  is_full_admin: boolean;
  policy: AclPolicy;
  permissions: Record<string, boolean>;
  permissions_any: Record<string, boolean>;
  self_id?: string;
  siblings?: string[];
  pending_sibling_requests?: number;
};

export type RuleOverride = "inherit" | "allow" | "deny";

export const aclCatalogKey = (source?: string) => ["acl-catalog", source ?? ""] as const;
export const aclMeKey = (source?: string) => ["acl-me", source ?? ""] as const;

export const loadAclCatalog =
  (source?: string) =>
  ({ signal }: { signal?: AbortSignal } = {}) =>
    settingsRequest<AclCatalog>(source, "/acl/catalog", undefined, signal);

export const loadMyAcl =
  (source?: string) =>
  ({ signal }: { signal?: AbortSignal } = {}) =>
    settingsRequest<AclMe>(source, "/acl/me", undefined, signal);

export function normalizePolicy(policy?: AclPolicy | null): Required<
  Pick<AclPolicy, "allow" | "deny">
> & {
  preset: string | null;
} {
  const preset = policy?.preset?.trim() || null;
  const allow = Array.from(
    new Set((policy?.allow ?? []).map((r) => r.trim()).filter(Boolean)),
  ).sort();
  const deny = Array.from(
    new Set((policy?.deny ?? []).map((r) => r.trim()).filter(Boolean)),
  ).sort();
  return { preset, allow, deny };
}

export function policiesEqual(a?: AclPolicy | null, b?: AclPolicy | null): boolean {
  const na = normalizePolicy(a);
  const nb = normalizePolicy(b);
  if (na.preset !== nb.preset) return false;
  if (na.allow.length !== nb.allow.length || na.deny.length !== nb.deny.length) return false;
  return na.allow.every((v, i) => v === nb.allow[i]) && na.deny.every((v, i) => v === nb.deny[i]);
}

/** Match a permission pattern (`*`, `<prefix>:*`, or exact id) against an exact permission id. */
export function permissionPatternMatches(pattern: string, permission: string): boolean {
  if (pattern === "*" || pattern === permission) return true;
  if (pattern.endsWith(":*")) {
    const prefix = pattern.slice(0, -1); // keeps trailing `:`
    return permission.startsWith(prefix);
  }
  return false;
}

/** Check if an unscoped rule string matches `permission`. */
function unscopedRuleMatches(rule: string, permission: string): boolean {
  const at = rule.indexOf("@");
  if (at !== -1) {
    const resource = rule.slice(at + 1);
    if (resource !== "*") return false;
    return permissionPatternMatches(rule.slice(0, at), permission);
  }
  return permissionPatternMatches(rule, permission);
}

/** Compute whether a permission is allowed by the base role/preset alone (ignoring allow/deny). */
export function inheritedAllowed(
  role: string,
  policy: AclPolicy | null | undefined,
  catalog: AclCatalog | undefined,
  permission: string,
): boolean {
  const presetId = policy?.preset?.trim() || (role === "member" ? "member" : "admin");
  const preset = catalog?.presets.find((p) => p.id === presetId);
  if (!preset) return role !== "member";
  return preset.rules.some((rule) => unscopedRuleMatches(rule, permission));
}

/** Evaluate whether a permission is effectively allowed globally given `role` + `policy` + `catalog`. */
export function effectiveAllowed(
  role: string,
  policy: AclPolicy | null | undefined,
  catalog: AclCatalog | undefined,
  permission: string,
): boolean {
  const norm = normalizePolicy(policy);
  if (norm.deny.some((r) => unscopedRuleMatches(r, permission))) return false;
  if (norm.allow.some((r) => unscopedRuleMatches(r, permission))) return true;
  return inheritedAllowed(role, norm, catalog, permission);
}

/** Get the explicit override state for an exact permission id (ignoring wildcards/scoped rules). */
export function getExplicitOverride(
  policy: AclPolicy | null | undefined,
  permission: string,
): RuleOverride {
  const norm = normalizePolicy(policy);
  if (norm.deny.includes(permission)) return "deny";
  if (norm.allow.includes(permission)) return "allow";
  return "inherit";
}

/** Return a new normalized policy with `permission` set to `inherit`, `allow`, or `deny`. */
export function setExplicitOverride(
  policy: AclPolicy | null | undefined,
  permission: string,
  state: RuleOverride,
): AclPolicy {
  const norm = normalizePolicy(policy);
  const allow = norm.allow.filter((r) => r !== permission);
  const deny = norm.deny.filter((r) => r !== permission);
  if (state === "allow") allow.push(permission);
  if (state === "deny") deny.push(permission);
  allow.sort();
  deny.sort();
  return {
    ...(norm.preset ? { preset: norm.preset } : {}),
    allow,
    deny,
  };
}

/** Add a custom rule (wildcard or `@resource` scoped) to allow or deny. */
export function addPolicyRule(
  policy: AclPolicy | null | undefined,
  kind: "allow" | "deny",
  rawRule: string,
): AclPolicy {
  const rule = rawRule.trim();
  const norm = normalizePolicy(policy);
  if (!rule) return norm;
  const allow = norm.allow.filter((r) => r !== rule);
  const deny = norm.deny.filter((r) => r !== rule);
  if (kind === "allow") allow.push(rule);
  else deny.push(rule);
  allow.sort();
  deny.sort();
  return {
    ...(norm.preset ? { preset: norm.preset } : {}),
    allow,
    deny,
  };
}

/** Remove a rule from both allow and deny lists. */
export function removePolicyRule(policy: AclPolicy | null | undefined, rule: string): AclPolicy {
  const norm = normalizePolicy(policy);
  return {
    ...(norm.preset ? { preset: norm.preset } : {}),
    allow: norm.allow.filter((r) => r !== rule),
    deny: norm.deny.filter((r) => r !== rule),
  };
}

/** Hook returning the current caller's resolved ACL on `source` (local or remote node). */
export function useAcl(source?: string) {
  const query = useQuery({
    queryKey: aclMeKey(source),
    queryFn: loadMyAcl(source),
    staleTime: 30_000,
    retry: false,
  });

  const me = query.data;

  function can(permission: string): boolean {
    if (!me) return true; // Avoid flickering local controls while loading; backend still enforces.
    if (me.local || me.is_full_admin) return true;
    return Boolean(me.permissions[permission]);
  }

  function canAny(permission: string): boolean {
    if (!me) return true;
    if (me.local || me.is_full_admin) return true;
    return Boolean(me.permissions_any[permission] ?? me.permissions[permission]);
  }

  function canAnyOf(permissions: readonly string[]): boolean {
    return permissions.some((p) => canAny(p));
  }

  return {
    me,
    isLoading: query.isPending,
    isFullAdmin: me ? me.local || me.is_full_admin : true,
    isRestricted: Boolean(me && !me.local && !me.is_full_admin),
    can,
    canAny,
    canAnyOf,
    refetch: query.refetch,
  };
}

import { useMemo, useState } from "react";
import { Check, LoaderCircle, Plus, RotateCcw, Search, ShieldAlert, X } from "lucide-react";

import { Badge, Button, Input, Select, cn } from "@design-system/ui";

import {
  addPolicyRule,
  effectiveAllowed,
  getExplicitOverride,
  inheritedAllowed,
  normalizePolicy,
  policiesEqual,
  removePolicyRule,
  setExplicitOverride,
  type AclCatalog,
  type AclPolicy,
  type RiskLevel,
  type RuleOverride,
} from "../../../lib/acl";
import type { FleetRole } from "../../../lib/users";

const QUICK_PERMISSIONS: { id: string; label: string }[] = [
  { id: "update:run", label: "Run updates" },
  { id: "apps:launch", label: "Launch apps" },
  { id: "hive:control", label: "Start/stop Hive" },
  { id: "marketplace:install", label: "Install apps" },
  { id: "agents:run", label: "Run agents" },
  { id: "projects:terminal", label: "Terminals" },
  { id: "secrets:reveal", label: "Reveal secrets" },
  { id: "fleet:manage", label: "Manage users/ACL" },
  { id: "fleet:proxy", label: "Remote node proxy" },
];

const RISK_VARIANT: Record<RiskLevel, "muted" | "secondary" | "warning" | "destructive"> = {
  low: "muted",
  medium: "secondary",
  high: "warning",
  critical: "destructive",
};

const roleOptions = [
  { value: "member", label: "Member" },
  { value: "admin", label: "Admin" },
] as const;

export function AclEditor({
  catalog,
  role,
  policy,
  onChange,
  onSave,
  busy = false,
  compact = false,
}: {
  catalog: AclCatalog | undefined;
  role: FleetRole;
  policy: AclPolicy;
  onChange: (nextRole: FleetRole, nextPolicy: AclPolicy) => void;
  /** Provided when editing an existing user (shows Save / Reset bar). Omit in InviteCreator. */
  onSave?: () => void | Promise<void>;
  /** Initial server values for dirty detection when `onSave` is provided. */
  savedRole?: FleetRole;
  savedPolicy?: AclPolicy;
  busy?: boolean;
  compact?: boolean;
}) {
  return (
    <AclEditorInner
      catalog={catalog}
      role={role}
      policy={policy}
      onChange={onChange}
      onSave={onSave}
      busy={busy}
      compact={compact}
    />
  );
}

export function AclEditorWithSave({
  catalog,
  savedRole,
  savedPolicy,
  onSave,
  busy = false,
}: {
  catalog: AclCatalog | undefined;
  savedRole: FleetRole;
  savedPolicy: AclPolicy;
  onSave: (role: FleetRole, policy: AclPolicy) => Promise<void> | void;
  busy?: boolean;
}) {
  const [role, setRole] = useState<FleetRole>(savedRole);
  const [policy, setPolicy] = useState<AclPolicy>(() => normalizePolicy(savedPolicy));

  const dirty = role !== savedRole || !policiesEqual(policy, savedPolicy);

  return (
    <div data-slot="acl-editor" className="space-y-3">
      <AclEditorInner
        catalog={catalog}
        role={role}
        policy={policy}
        onChange={(nextRole, nextPolicy) => {
          setRole(nextRole);
          setPolicy(nextPolicy);
        }}
        busy={busy}
      />

      <div className="flex flex-wrap items-center justify-between gap-2 border-t pt-3">
        <span className="text-muted-foreground text-xs">
          Deny rules override allow rules and base presets. Changes take effect immediately,
          including active WebSocket sessions.
        </span>
        <div className="flex items-center gap-2">
          {dirty && (
            <Button
              type="button"
              size="sm"
              variant="ghost"
              disabled={busy}
              disabledReason="Saving ACL…"
              onClick={() => {
                setRole(savedRole);
                setPolicy(normalizePolicy(savedPolicy));
              }}
            >
              <RotateCcw className="size-3.5" aria-hidden="true" />
              Reset
            </Button>
          )}
          <Button
            type="button"
            size="sm"
            data-slot="acl-save"
            disabled={!dirty || busy}
            disabledReason={busy ? "Saving ACL…" : "Edit role, preset, or permissions first."}
            onClick={() => void onSave(role, normalizePolicy(policy))}
          >
            {busy ? (
              <LoaderCircle className="size-3.5 animate-spin" aria-hidden="true" />
            ) : (
              <Check className="size-3.5" aria-hidden="true" />
            )}
            {busy ? "Saving ACL…" : "Save ACL"}
          </Button>
        </div>
      </div>
    </div>
  );
}

function AclEditorInner({
  catalog,
  role,
  policy,
  onChange,
  busy = false,
  compact = false,
}: {
  catalog: AclCatalog | undefined;
  role: FleetRole;
  policy: AclPolicy;
  onChange: (nextRole: FleetRole, nextPolicy: AclPolicy) => void;
  onSave?: () => void | Promise<void>;
  busy?: boolean;
  compact?: boolean;
}) {
  const [search, setSearch] = useState("");
  const [domainFilter, setDomainFilter] = useState<string>("all");
  const [overridesOnly, setOverridesOnly] = useState(false);
  const [customRule, setCustomRule] = useState("");
  const [customKind, setCustomKind] = useState<"allow" | "deny">("allow");
  const [showMatrix, setShowMatrix] = useState(!compact);

  const norm = useMemo(() => normalizePolicy(policy), [policy]);

  const presetOptions = useMemo(() => {
    const base = [
      {
        value: "",
        label: role === "admin" ? "Role default (Admin — full access)" : "Role default (Member)",
      },
    ];
    for (const preset of catalog?.presets ?? []) {
      base.push({ value: preset.id, label: `${preset.label} preset` });
    }
    return base;
  }, [catalog, role]);

  const activePresetDef = useMemo(() => {
    const id = norm.preset ?? role;
    return catalog?.presets.find((p) => p.id === id);
  }, [catalog, norm.preset, role]);

  const customRules = useMemo(() => {
    const permIds = new Set((catalog?.permissions ?? []).map((p) => p.id));
    const allow = norm.allow.filter((r) => !permIds.has(r));
    const deny = norm.deny.filter((r) => !permIds.has(r));
    return { allow, deny };
  }, [catalog, norm.allow, norm.deny]);

  const groupedDomains = useMemo(() => {
    if (!catalog) return [];
    const needle = search.trim().toLowerCase();
    return catalog.domains
      .filter((d) => domainFilter === "all" || d.id === domainFilter)
      .map((domain) => {
        const perms = catalog.permissions.filter((p) => {
          if (p.domain !== domain.id) return false;
          if (overridesOnly && getExplicitOverride(norm, p.id) === "inherit") return false;
          if (!needle) return true;
          return `${p.id} ${p.label} ${p.description} ${domain.label}`
            .toLowerCase()
            .includes(needle);
        });
        return { domain, perms };
      })
      .filter((group) => group.perms.length > 0);
  }, [catalog, domainFilter, needleOrEmpty(search), overridesOnly, norm]);

  function toggleQuickPermission(permId: string) {
    const currentlyAllowed = effectiveAllowed(role, norm, catalog, permId);
    const inherited = inheritedAllowed(role, norm, catalog, permId);
    const desired = !currentlyAllowed;
    const nextState: RuleOverride = desired === inherited ? "inherit" : desired ? "allow" : "deny";
    onChange(role, setExplicitOverride(norm, permId, nextState));
  }

  function addCustomRule() {
    const trimmed = customRule.trim();
    if (!trimmed) return;
    onChange(role, addPolicyRule(norm, customKind, trimmed));
    setCustomRule("");
  }

  return (
    <div className="space-y-4">
      {/* Role & Preset selectors */}
      <div className="grid gap-3 sm:grid-cols-2">
        <div className="space-y-1">
          <label className="text-xs font-medium">Base role</label>
          <Select
            data-slot="acl-role-select"
            options={roleOptions}
            value={role}
            disabled={busy}
            onValueChange={(value) => {
              const nextRole: FleetRole = value === "admin" ? "admin" : "member";
              onChange(nextRole, norm);
            }}
          />
        </div>

        <div className="space-y-1">
          <label className="text-xs font-medium">Permission preset</label>
          <Select
            data-slot="acl-preset-select"
            options={presetOptions}
            value={norm.preset ?? ""}
            disabled={busy}
            onValueChange={(value) => {
              onChange(role, {
                ...(value ? { preset: value } : {}),
                allow: norm.allow,
                deny: norm.deny,
              });
            }}
          />
        </div>
      </div>

      {activePresetDef && (
        <p className="text-muted-foreground text-xs leading-relaxed">
          <span className="text-foreground font-medium">{activePresetDef.label}:</span>{" "}
          {activePresetDef.description}
        </p>
      )}

      {/* Quick common capability toggles */}
      <div className="space-y-1.5">
        <div className="flex items-center justify-between gap-2">
          <span className="text-xs font-medium">Quick capabilities</span>
          {compact && (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => setShowMatrix((prev) => !prev)}
            >
              {showMatrix ? "Hide full matrix" : "Customize all permissions"}
            </Button>
          )}
        </div>
        <div className="flex flex-wrap gap-1.5">
          {QUICK_PERMISSIONS.map((item) => {
            const allowed = effectiveAllowed(role, norm, catalog, item.id);
            const override = getExplicitOverride(norm, item.id);
            return (
              <button
                key={item.id}
                type="button"
                disabled={busy}
                data-slot="acl-quick-toggle"
                data-perm={item.id}
                onClick={() => toggleQuickPermission(item.id)}
                className={cn(
                  "inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1 text-xs font-medium transition-colors",
                  allowed
                    ? "border-primary/40 bg-primary/10 text-foreground"
                    : "border-border bg-muted/30 text-muted-foreground hover:text-foreground",
                  override === "deny" && "border-destructive/40 bg-destructive/5 text-destructive",
                )}
                title={`${item.id} (${allowed ? "allowed" : "denied"}${override !== "inherit" ? `, explicit ${override}` : ", inherited"})`}
              >
                <span
                  className={cn(
                    "size-1.5 rounded-full",
                    allowed ? "bg-emerald-500" : "bg-muted-foreground/50",
                    override === "deny" && "bg-destructive",
                  )}
                />
                {item.label}
              </button>
            );
          })}
        </div>
      </div>

      {/* Custom & resource-scoped rules */}
      <div className="space-y-2 rounded-lg border p-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <div className="text-xs font-medium">Wildcard &amp; resource-scoped rules</div>
            <p className="text-muted-foreground text-[11px]">
              Examples: <code className="font-mono">update:*</code>,{" "}
              <code className="font-mono">apps:launch@nosh</code>,{" "}
              <code className="font-mono">agents:run@support-*</code>,{" "}
              <code className="font-mono">fleet:proxy@studio</code>
            </p>
          </div>
          {(norm.allow.length > 0 || norm.deny.length > 0) && (
            <Button
              type="button"
              size="sm"
              variant="ghost"
              disabled={busy}
              disabledReason="Saving ACL…"
              onClick={() =>
                onChange(role, {
                  ...(norm.preset ? { preset: norm.preset } : {}),
                  allow: [],
                  deny: [],
                })
              }
            >
              Clear overrides
            </Button>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <Select
            options={[
              { value: "allow", label: "Allow" },
              { value: "deny", label: "Deny" },
            ]}
            value={customKind}
            disabled={busy}
            onValueChange={(v) => setCustomKind(v === "deny" ? "deny" : "allow")}
            className="w-28"
          />
          <Input
            data-slot="acl-custom-rule-input"
            mono
            size="sm"
            className="min-w-[200px] flex-1"
            placeholder="update:run or apps:launch@nosh"
            value={customRule}
            disabled={busy}
            onChange={(e) => setCustomRule(e.currentTarget.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                addCustomRule();
              }
            }}
          />
          <Button
            type="button"
            size="sm"
            variant="outline"
            data-slot="acl-custom-rule-add"
            disabled={busy || !customRule.trim()}
            disabledReason={busy ? "Saving ACL…" : "Enter an ACL rule first."}
            onClick={addCustomRule}
          >
            <Plus className="size-3.5" aria-hidden="true" />
            Add rule
          </Button>
        </div>

        {(customRules.allow.length > 0 || customRules.deny.length > 0) && (
          <div className="flex flex-wrap gap-1.5 pt-1">
            {customRules.allow.map((rule) => (
              <span
                key={`a:${rule}`}
                className="border-primary/40 bg-primary/10 inline-flex items-center gap-1 rounded-md border px-2 py-0.5 font-mono text-xs"
              >
                <span className="text-[10px] font-sans font-semibold uppercase text-emerald-600 dark:text-emerald-400">
                  allow
                </span>
                {rule}
                <button
                  type="button"
                  disabled={busy}
                  aria-label={`Remove allow rule ${rule}`}
                  onClick={() => onChange(role, removePolicyRule(norm, rule))}
                  className="text-muted-foreground hover:text-destructive rounded p-0.5"
                >
                  <X className="size-3" aria-hidden="true" />
                </button>
              </span>
            ))}
            {customRules.deny.map((rule) => (
              <span
                key={`d:${rule}`}
                className="border-destructive/40 bg-destructive/10 inline-flex items-center gap-1 rounded-md border px-2 py-0.5 font-mono text-xs"
              >
                <span className="text-destructive text-[10px] font-sans font-semibold uppercase">
                  deny
                </span>
                {rule}
                <button
                  type="button"
                  disabled={busy}
                  aria-label={`Remove deny rule ${rule}`}
                  onClick={() => onChange(role, removePolicyRule(norm, rule))}
                  className="text-muted-foreground hover:text-destructive rounded p-0.5"
                >
                  <X className="size-3" aria-hidden="true" />
                </button>
              </span>
            ))}
          </div>
        )}
      </div>

      {/* Full permission matrix */}
      {showMatrix && catalog && (
        <div className="space-y-3">
          <div className="flex flex-wrap items-center gap-2">
            <div className="relative min-w-[180px] flex-1">
              <Search
                className="text-muted-foreground pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2"
                aria-hidden="true"
              />
              <Input
                data-slot="acl-search"
                size="sm"
                className="pl-8"
                placeholder="Filter permissions (e.g. update, apps, terminal, secret)…"
                value={search}
                onChange={(e) => setSearch(e.currentTarget.value)}
              />
            </div>

            <Select
              options={[
                { value: "all", label: `All domains (${catalog.domains.length})` },
                ...catalog.domains.map((d) => ({ value: d.id, label: d.label })),
              ]}
              value={domainFilter}
              onValueChange={setDomainFilter}
              className="w-48"
            />

            <Button
              type="button"
              size="sm"
              variant={overridesOnly ? "secondary" : "outline"}
              onClick={() => setOverridesOnly((prev) => !prev)}
            >
              Overrides ({norm.allow.length + norm.deny.length})
            </Button>
          </div>

          <div className="max-h-[420px] space-y-3 overflow-y-auto pr-1">
            {groupedDomains.length === 0 ? (
              <p className="text-muted-foreground rounded-lg border border-dashed py-6 text-center text-xs">
                No permissions match that filter.
              </p>
            ) : (
              groupedDomains.map(({ domain, perms }) => (
                <div key={domain.id} className="rounded-lg border">
                  <div className="bg-muted/30 flex flex-wrap items-center justify-between gap-2 border-b px-3 py-2">
                    <div>
                      <div className="text-xs font-semibold">{domain.label}</div>
                      <div className="text-muted-foreground text-[11px]">{domain.description}</div>
                    </div>
                    <div className="flex items-center gap-1">
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        disabled={busy}
                        disabledReason="Saving ACL…"
                        onClick={() =>
                          onChange(role, addPolicyRule(norm, "allow", `${domain.id}:*`))
                        }
                        title={`Add allow rule ${domain.id}:*`}
                      >
                        Allow all
                      </Button>
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        disabled={busy}
                        disabledReason="Saving ACL…"
                        onClick={() =>
                          onChange(role, addPolicyRule(norm, "deny", `${domain.id}:*`))
                        }
                        title={`Add deny rule ${domain.id}:*`}
                      >
                        Deny all
                      </Button>
                    </div>
                  </div>

                  <div className="divide-y">
                    {perms.map((p) => {
                      const override = getExplicitOverride(norm, p.id);
                      const inherited = inheritedAllowed(role, norm, catalog, p.id);
                      const effective = effectiveAllowed(role, norm, catalog, p.id);

                      return (
                        <div
                          key={p.id}
                          data-slot="acl-perm-row"
                          data-perm={p.id}
                          className="flex flex-wrap items-center justify-between gap-2 px-3 py-2"
                        >
                          <div className="min-w-0 flex-1 space-y-0.5">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <span className="text-xs font-medium">{p.label}</span>
                              <code className="bg-muted rounded px-1 py-0.5 font-mono text-[10px]">
                                {p.id}
                              </code>
                              <Badge
                                variant={RISK_VARIANT[p.risk]}
                                dot={false}
                                className="text-[10px]"
                              >
                                {p.risk === "critical" && (
                                  <ShieldAlert className="size-2.5" aria-hidden="true" />
                                )}
                                {p.risk}
                              </Badge>
                              {p.resource_hint && (
                                <span className="text-muted-foreground font-mono text-[10px]">
                                  @{p.resource_hint}
                                </span>
                              )}
                            </div>
                            <p className="text-muted-foreground text-[11px] leading-snug">
                              {p.description}
                            </p>
                          </div>

                          <div
                            className="bg-muted/40 inline-flex shrink-0 items-center rounded-md border p-0.5 text-[11px]"
                            role="group"
                            aria-label={`${p.label} permission`}
                          >
                            {(["allow", "inherit", "deny"] as const).map((choice) => {
                              const active = override === choice;
                              const label =
                                choice === "inherit"
                                  ? inherited
                                    ? "Default (allow)"
                                    : "Default (deny)"
                                  : choice === "allow"
                                    ? "Allow"
                                    : "Deny";
                              return (
                                <button
                                  key={choice}
                                  type="button"
                                  disabled={busy}
                                  onClick={() =>
                                    onChange(role, setExplicitOverride(norm, p.id, choice))
                                  }
                                  className={cn(
                                    "rounded px-2 py-0.5 font-medium transition-colors",
                                    active && choice === "allow" && "bg-emerald-600 text-white",
                                    active && choice === "deny" && "bg-destructive text-white",
                                    active &&
                                      choice === "inherit" &&
                                      (effective
                                        ? "bg-background text-foreground shadow-2xs"
                                        : "bg-background text-muted-foreground shadow-2xs"),
                                    !active && "text-muted-foreground hover:text-foreground",
                                  )}
                                >
                                  {label}
                                </button>
                              );
                            })}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>
              ))
            )}
          </div>
        </div>
      )}
    </div>
  );
}

function needleOrEmpty(s: string): string {
  return s.trim().toLowerCase();
}

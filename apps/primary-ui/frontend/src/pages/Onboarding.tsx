import { useEffect, useMemo, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  ArrowLeft,
  Check,
  ChevronDown,
  ChevronRight,
  HelpCircle,
  LoaderCircle,
  Sparkles,
  X,
} from "lucide-react";
import { Link, useNavigate, useSearchParams } from "react-router-dom";

import { Badge, Button, Card, Input, Select, cn } from "@design-system/ui";

import { agentsKey, fieldApplies, loadAgents } from "../lib/agents";
import { chatQueryKeys } from "../lib/app-chat-queries";
import {
  buildOnboardingSaveBody,
  loadMeta,
  matchPresetForAgent,
  mergeMetaBinTools,
  metaKey,
  RUNTIME_GUIDES,
  type AgentSetupPreset,
} from "../lib/onboarding";
import { loadSecrets, secretsKey } from "../lib/secrets";
import { settingsRequest } from "../lib/settings-api";

type SetupMode = "simple" | "extended";

const MANUAL_SKIP = new Set(["name", "backend", "project", "system_prompt"]);

export function Onboarding() {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [searchParams] = useSearchParams();
  const reconfigureName = searchParams.get("reconfigure")?.trim() || "";

  const metaQuery = useQuery({
    queryKey: metaKey(),
    queryFn: loadMeta(),
  });
  const agentsQuery = useQuery({
    queryKey: agentsKey(),
    queryFn: loadAgents(),
    enabled: Boolean(reconfigureName),
  });
  const secretsQuery = useQuery({
    queryKey: secretsKey(),
    queryFn: loadSecrets(),
  });

  const meta = metaQuery.data;
  const targetAgent = useMemo(() => {
    if (!meta) return null;
    if (reconfigureName) {
      return agentsQuery.data?.agents.find((a) => a.name === reconfigureName) ?? null;
    }
    return meta.agent ?? null;
  }, [meta, reconfigureName, agentsQuery.data]);

  const targetName = reconfigureName || meta?.name || "adi-agent";
  const isCreating = !targetAgent;
  const presets = meta?.form.presets ?? [];
  const storedSecrets = useMemo(
    () => new Set((secretsQuery.data?.secrets ?? []).filter((s) => !s.project).map((s) => s.name)),
    [secretsQuery.data],
  );

  const [mode, setMode] = useState<SetupMode | null>(() => (reconfigureName ? "simple" : null));
  const [selectedPresetId, setSelectedPresetId] = useState<string>("");
  const [backend, setBackend] = useState<string>("");
  const [argValues, setArgValues] = useState<Record<string, string>>({});
  const [apiKey, setApiKey] = useState<string>("");
  const [systemPrompt, setSystemPrompt] = useState<string>("");
  const [showPrompt, setShowPrompt] = useState(false);
  const [showHelp, setShowHelp] = useState(false);
  const [seededFor, setSeededFor] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [savedNotice, setSavedNotice] = useState<string | null>(null);

  useEffect(() => {
    document.title = isCreating ? "Set up ADI — ADI" : `Configure ${targetName} — ADI`;
  }, [isCreating, targetName]);

  useEffect(() => {
    if (!meta) return;
    if (reconfigureName && agentsQuery.isPending) return;
    const key = `${meta.name}:${reconfigureName}:${targetAgent?.updated_at ?? "new"}`;
    if (seededFor === key) return;
    setSeededFor(key);

    if (targetAgent) {
      setBackend(targetAgent.backend);
      const nextArgs: Record<string, string> = {};
      for (const [k, v] of Object.entries(targetAgent.arguments ?? {})) {
        if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") {
          nextArgs[k] = String(v);
        }
      }
      setArgValues(nextArgs);
      setSystemPrompt(
        typeof targetAgent.arguments?.system_prompt === "string"
          ? targetAgent.arguments.system_prompt
          : meta.default_prompt,
      );
      setSelectedPresetId(matchPresetForAgent(presets, targetAgent));
      setMode("simple");
    } else {
      setSystemPrompt(meta.default_prompt);
      const first = presets[0];
      if (first) {
        applyPreset(first);
      } else {
        setBackend(meta.form.backends[0]?.id ?? "");
      }
    }
  }, [meta, reconfigureName, agentsQuery.isPending, targetAgent, presets, seededFor]);

  function applyPreset(preset: AgentSetupPreset) {
    setSelectedPresetId(preset.id);
    setApiKey("");
    setError(null);
    if (preset.backend) {
      setBackend(preset.backend);
    }
    if (preset.arguments) {
      setArgValues((prev) => ({ ...prev, ...preset.arguments }));
    }
  }

  const activePreset = presets.find((p) => p.id === selectedPresetId) ?? null;
  const isManual = !activePreset || Boolean(activePreset.manual) || mode === "extended";

  const visibleFields = useMemo(() => {
    if (!meta) return [];
    const specFields = meta.form.fields ?? [];
    if (!isManual && activePreset?.fields && activePreset.fields.length > 0) {
      return activePreset.fields
        .map((name) => specFields.find((f) => f.name === name))
        .filter((f): f is NonNullable<typeof f> => Boolean(f));
    }
    const provider = argValues.provider ?? "";
    return specFields.filter((f) => !MANUAL_SKIP.has(f.name) && fieldApplies(f, backend, provider));
  }, [meta, isManual, activePreset, argValues.provider, backend]);

  const presetSecret = !isManual ? (activePreset?.secret ?? null) : null;
  const secretAlreadyStored = Boolean(presetSecret && storedSecrets.has(presetSecret.env));

  async function handleSubmit(event: React.FormEvent) {
    event.preventDefault();
    if (!meta || saving) return;
    setError(null);
    setSavedNotice(null);

    if (!backend.trim()) {
      setError("Pick a runtime backend before saving.");
      return;
    }
    if (presetSecret?.required && !secretAlreadyStored && !apiKey.trim()) {
      setError(`${presetSecret.label} (${presetSecret.env}) is required for this preset.`);
      return;
    }

    setSaving(true);
    try {
      if (presetSecret && apiKey.trim()) {
        await settingsRequest(undefined, "/secrets/set", {
          name: presetSecret.env,
          project: null,
          value: apiKey.trim(),
          description: `${presetSecret.label} (saved from onboarding)`,
        });
        void queryClient.invalidateQueries({ queryKey: secretsKey() });
      }

      const argsOut: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(argValues)) {
        if (k === "system_prompt") continue;
        const field = meta.form.fields.find((f) => f.name === k);
        if (field?.type === "checkbox") {
          if (v === "true") argsOut[k] = true;
        } else if (field?.type === "number" || field?.numeric) {
          if (v.trim()) {
            const n = Number(v.trim());
            argsOut[k] = Number.isFinite(n) ? n : v.trim();
          }
        } else if (v.trim()) {
          argsOut[k] = v.trim();
        }
      }

      const body = buildOnboardingSaveBody({
        name: targetName,
        backend: backend.trim(),
        arguments: argsOut,
        systemPrompt,
        binTools: mergeMetaBinTools(meta, targetAgent),
        secretEnv: presetSecret?.env ?? null,
        existing: targetAgent,
      });

      await settingsRequest(undefined, "/agents/save", body);
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: metaKey() }),
        queryClient.invalidateQueries({ queryKey: agentsKey() }),
        queryClient.invalidateQueries({ queryKey: chatQueryKeys.all }),
      ]);
      setSavedNotice(`Saved ${targetName}.`);
      navigate("/chats", { replace: true });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not save agent configuration.");
    } finally {
      setSaving(false);
    }
  }

  if (metaQuery.isPending || (reconfigureName && agentsQuery.isPending)) {
    return (
      <main className="mx-auto flex w-full max-w-2xl flex-1 items-center justify-center px-4 py-16">
        <p role="status" className="text-muted-foreground flex items-center gap-2 text-sm">
          <LoaderCircle className="size-4 animate-spin" aria-hidden="true" />
          Loading setup…
        </p>
      </main>
    );
  }

  if (metaQuery.isError || !meta) {
    return (
      <main className="mx-auto w-full max-w-2xl px-4 py-12">
        <Card className="space-y-3 p-6">
          <p className="font-medium">Could not load ADI setup state.</p>
          <p className="text-muted-foreground text-sm">
            {metaQuery.error instanceof Error ? metaQuery.error.message : "Request failed."}
          </p>
          <Button variant="outline" onClick={() => void metaQuery.refetch()}>
            Try again
          </Button>
        </Card>
      </main>
    );
  }

  if (reconfigureName && !targetAgent) {
    return (
      <main className="mx-auto w-full max-w-2xl px-4 py-12">
        <Card className="space-y-3 p-6 text-center">
          <p className="font-medium">No agent named “{reconfigureName}”</p>
          <p className="text-muted-foreground text-sm">
            It may have been deleted or renamed on this machine.
          </p>
          <div className="pt-2">
            <Button asChild variant="outline">
              <Link to="/settings/agents">Back to Agents</Link>
            </Button>
          </div>
        </Card>
      </main>
    );
  }

  // Step 0: Welcome choice on first run.
  if (mode === null && isCreating) {
    return (
      <main
        data-slot="onboarding-welcome"
        className="mx-auto flex w-full max-w-2xl flex-1 flex-col justify-center gap-6 px-4 py-12"
      >
        <div className="space-y-2">
          <Badge variant="muted" className="gap-1.5">
            <Sparkles className="size-3" aria-hidden="true" />
            First-run setup
          </Badge>
          <h1 className="text-2xl font-semibold tracking-tight">Welcome to ADI</h1>
          <p className="text-muted-foreground text-sm leading-relaxed">
            Set up your primary agent (<code className="font-mono">{targetName}</code>) so you can
            chat, manage projects, build dashboards, and automate workflows from one place.
          </p>
        </div>

        <div className="grid gap-3 sm:grid-cols-2">
          <button
            type="button"
            onClick={() => {
              setMode("simple");
              if (presets[0]) applyPreset(presets[0]);
            }}
            className="hover:border-foreground/30 hover:bg-accent/40 focus-visible:ring-ring flex cursor-pointer flex-col gap-1.5 rounded-xl border p-5 text-left transition-colors outline-none focus-visible:ring-2"
          >
            <span className="text-sm font-semibold">Quick setup</span>
            <span className="text-muted-foreground text-xs leading-relaxed">
              Pick a preset (existing Claude/Codex/Antigravity login or an API key) and get running
              in one step.
            </span>
          </button>

          <button
            type="button"
            onClick={() => {
              setMode("extended");
              const manual = presets.find((p) => p.manual);
              if (manual) applyPreset(manual);
            }}
            className="hover:border-foreground/30 hover:bg-accent/40 focus-visible:ring-ring flex cursor-pointer flex-col gap-1.5 rounded-xl border p-5 text-left transition-colors outline-none focus-visible:ring-2"
          >
            <span className="text-sm font-semibold">Full configuration</span>
            <span className="text-muted-foreground text-xs leading-relaxed">
              Choose any runtime backend and customize every model argument and system prompt.
            </span>
          </button>
        </div>

        <div>
          <Button asChild variant="ghost" size="sm">
            <Link to="/">Skip for now</Link>
          </Button>
        </div>
      </main>
    );
  }

  return (
    <main
      data-slot="onboarding-wizard"
      className="mx-auto w-full max-w-2xl space-y-6 px-4 py-8 sm:px-6"
    >
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold tracking-tight">
            {isCreating ? `Set up ${targetName}` : `Reconfigure ${targetName}`}
          </h1>
          <p className="text-muted-foreground mt-1 text-xs leading-relaxed">
            {targetName === meta.name
              ? "Your default environment agent — comes preloaded with every active tool and ADI system instructions."
              : "Update this agent’s runtime preset, model arguments, or system prompt."}
          </p>
        </div>
        <Button asChild variant="outline" size="sm">
          <Link to={reconfigureName ? "/settings/agents" : "/"}>
            <ArrowLeft className="size-3.5" aria-hidden="true" />
            Cancel
          </Link>
        </Button>
      </div>

      {savedNotice && (
        <div
          role="status"
          className="flex items-center gap-2 rounded-lg border border-emerald-500/30 bg-emerald-500/5 px-3.5 py-2.5 text-sm text-emerald-700 dark:text-emerald-300"
        >
          <Check className="size-4 shrink-0" aria-hidden="true" />
          {savedNotice}
        </div>
      )}

      {error && (
        <div
          role="alert"
          className="border-destructive/40 bg-destructive/5 text-destructive rounded-lg border px-3.5 py-2.5 text-sm"
        >
          {error}
        </div>
      )}

      <form onSubmit={(e) => void handleSubmit(e)} className="space-y-6">
        {presets.length > 0 && (
          <div className="space-y-2.5">
            <label className="text-sm font-medium">Setup preset</label>
            <div className="grid gap-2 sm:grid-cols-2">
              {presets.map((preset) => {
                const selected = preset.id === selectedPresetId;
                return (
                  <button
                    key={preset.id}
                    type="button"
                    onClick={() => {
                      setMode(preset.manual ? "extended" : "simple");
                      applyPreset(preset);
                    }}
                    className={cn(
                      "flex cursor-pointer flex-col gap-1 rounded-xl border p-3.5 text-left transition-colors",
                      selected
                        ? "border-primary bg-primary/5 ring-primary/30 ring-1"
                        : "hover:border-foreground/25",
                    )}
                  >
                    <span className="text-sm font-medium">{preset.label}</span>
                    {preset.blurb && (
                      <span className="text-muted-foreground text-xs leading-relaxed">
                        {preset.blurb}
                      </span>
                    )}
                  </button>
                );
              })}
            </div>
          </div>
        )}

        {isManual && (
          <Card className="space-y-4 p-4">
            <div className="flex items-center justify-between gap-2">
              <label className="text-sm font-medium" htmlFor="onb-backend">
                Runtime backend
              </label>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="h-7 gap-1 text-xs"
                onClick={() => setShowHelp((prev) => !prev)}
              >
                <HelpCircle className="size-3.5" aria-hidden="true" />
                Help me choose
              </Button>
            </div>

            <Select
              aria-label="Runtime backend"
              options={meta.form.backends.map((b) => ({ value: b.id, label: b.label }))}
              value={backend}
              onValueChange={setBackend}
            />

            {showHelp && (
              <div className="bg-muted/40 space-y-3 rounded-lg border p-3.5 text-xs">
                <div className="flex items-center justify-between">
                  <span className="font-medium">Which runtime fits what you already have?</span>
                  <button
                    type="button"
                    aria-label="Close guide"
                    onClick={() => setShowHelp(false)}
                    className="text-muted-foreground hover:text-foreground"
                  >
                    <X className="size-3.5" aria-hidden="true" />
                  </button>
                </div>
                <div className="space-y-2.5">
                  {RUNTIME_GUIDES.map((guide) => (
                    <div key={guide.question} className="space-y-1">
                      <p className="font-medium">{guide.question}</p>
                      <p className="text-muted-foreground">{guide.note}</p>
                      <div className="flex flex-wrap gap-1.5 pt-0.5">
                        {guide.options.map((opt) => {
                          const exists = meta.form.backends.some((b) => b.id === opt.id);
                          return (
                            <Button
                              key={opt.id}
                              type="button"
                              size="sm"
                              variant={backend === opt.id ? "secondary" : "outline"}
                              disabled={!exists}
                              disabledReason="This runtime backend is not installed on this machine."
                              onClick={() => {
                                setBackend(opt.id);
                                setShowHelp(false);
                              }}
                              className="h-7 text-xs"
                            >
                              {opt.id} — {opt.how}
                            </Button>
                          );
                        })}
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </Card>
        )}

        {presetSecret && (
          <Card className="space-y-2 p-4">
            <div className="flex items-center justify-between gap-2">
              <label className="text-sm font-medium" htmlFor="onb-secret">
                {presetSecret.label}
              </label>
              <Badge
                variant={secretAlreadyStored ? "success" : "muted"}
                className="font-mono text-[11px]"
              >
                {presetSecret.env}
                {secretAlreadyStored ? " · already saved" : ""}
              </Badge>
            </div>
            {presetSecret.hint && (
              <p className="text-muted-foreground text-xs">{presetSecret.hint}</p>
            )}
            <Input
              id="onb-secret"
              type="password"
              autoComplete="off"
              value={apiKey}
              onChange={(e) => setApiKey(e.target.value)}
              placeholder={
                secretAlreadyStored
                  ? "Leave blank to keep existing saved secret"
                  : presetSecret.placeholder || "Paste API key…"
              }
            />
          </Card>
        )}

        {visibleFields.length > 0 && (
          <Card className="space-y-4 p-4">
            <h2 className="text-sm font-medium">Configuration</h2>
            <div className="space-y-3.5">
              {visibleFields.map((field) => {
                const value = argValues[field.name] ?? "";
                if (field.type === "checkbox") {
                  return (
                    <label key={field.name} className="flex items-start gap-2.5 text-sm">
                      <input
                        type="checkbox"
                        checked={value === "true"}
                        onChange={(e) =>
                          setArgValues((prev) => ({
                            ...prev,
                            [field.name]: e.target.checked ? "true" : "",
                          }))
                        }
                        className="mt-1"
                      />
                      <span>
                        <span className="font-medium">{field.label}</span>
                        {field.hint && (
                          <span className="text-muted-foreground block text-xs">{field.hint}</span>
                        )}
                      </span>
                    </label>
                  );
                }
                if (field.type === "select" && field.options?.length) {
                  return (
                    <div key={field.name} className="space-y-1">
                      <label className="text-xs font-medium">{field.label}</label>
                      <Select
                        aria-label={field.label}
                        options={field.options.map((opt) => ({
                          value: opt.value,
                          label: opt.label,
                        }))}
                        value={value}
                        onValueChange={(next) =>
                          setArgValues((prev) => ({ ...prev, [field.name]: next }))
                        }
                      />
                      {field.hint && <p className="text-muted-foreground text-xs">{field.hint}</p>}
                    </div>
                  );
                }
                return (
                  <div key={field.name} className="space-y-1">
                    <label className="text-xs font-medium" htmlFor={`onb-field-${field.name}`}>
                      {field.label}
                    </label>
                    <Input
                      id={`onb-field-${field.name}`}
                      type={field.type === "number" || field.numeric ? "number" : "text"}
                      value={value}
                      placeholder={field.placeholder ?? ""}
                      onChange={(e) =>
                        setArgValues((prev) => ({ ...prev, [field.name]: e.target.value }))
                      }
                    />
                    {field.hint && <p className="text-muted-foreground text-xs">{field.hint}</p>}
                  </div>
                );
              })}
            </div>
          </Card>
        )}

        <div className="rounded-xl border">
          <button
            type="button"
            aria-expanded={showPrompt}
            onClick={() => setShowPrompt((prev) => !prev)}
            className="hover:bg-accent/40 flex w-full cursor-pointer items-center justify-between px-4 py-3 text-left text-sm font-medium"
          >
            <span className="flex items-center gap-2">
              {showPrompt ? (
                <ChevronDown className="text-muted-foreground size-4" aria-hidden="true" />
              ) : (
                <ChevronRight className="text-muted-foreground size-4" aria-hidden="true" />
              )}
              System prompt
            </span>
            <span className="text-muted-foreground text-xs">
              {systemPrompt.trim() ? `${systemPrompt.length} chars` : "Empty"}
            </span>
          </button>
          {showPrompt && (
            <div className="border-t p-4">
              <textarea
                rows={12}
                value={systemPrompt}
                onChange={(e) => setSystemPrompt(e.target.value)}
                placeholder="How this agent should operate your ADI environment…"
                className="border-input bg-background focus-visible:ring-ring w-full rounded-md border p-3 font-mono text-xs leading-relaxed outline-none focus-visible:ring-2"
              />
            </div>
          )}
        </div>

        <div className="flex items-center justify-end gap-2">
          <Button type="submit" disabled={saving} disabledReason="Saving agent configuration…">
            {saving && <LoaderCircle className="size-4 animate-spin" aria-hidden="true" />}
            {isCreating ? `Create ${targetName}` : "Save changes"}
          </Button>
        </div>
      </form>
    </main>
  );
}

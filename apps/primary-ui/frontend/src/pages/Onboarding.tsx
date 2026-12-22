import { Fragment, useEffect, useMemo, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  ArrowLeft,
  ArrowRight,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  Download,
  ExternalLink,
  LoaderCircle,
  RefreshCw,
} from "lucide-react";
import { Link, useNavigate, useSearchParams } from "react-router-dom";

import { Button, Card, Input, Select, cn } from "@design-system/ui";

import { AdiLogo } from "../components/AdiLogo";
import { softwareIconFor } from "../components/settings/SoftwareIcon";
import { agentsKey, loadAgents } from "../lib/agents";
import { chatQueryKeys } from "../lib/app-chat-queries";
import { llmBackendsKey, loadLlmBackends } from "../lib/llm-backends";
import {
  applyApiServerConfig,
  buildOnboardingOptions,
  buildOnboardingSaveBody,
  cacheOnboardingAgents,
  cacheOnboardingBackends,
  cacheOnboardingSecrets,
  DEFAULT_API_SERVER_CONFIG,
  formatAccountIdentityParts,
  formatDataFlowNotice,
  loadMeta,
  matchOptionForAgent,
  mergeMetaBinTools,
  metaKey,
  onboardingHeading,
  pickDefaultOnboardingOption,
  readApiServerConfig,
  readCachedMeta,
  readCachedOnboardingAgents,
  readCachedOnboardingBackends,
  readCachedOnboardingSecrets,
  type ApiServerConfig,
  type ApiServerMode,
  type OnboardingOption,
} from "../lib/onboarding";
import { loadSecrets, secretsKey } from "../lib/secrets";
import { settingsRequest } from "../lib/settings-api";
import {
  cancelSoftwareAuth,
  getSoftwareAuthStatus,
  installSoftware,
  loadSoftware,
  readCachedSoftware,
  rescanSoftware,
  SOFTWARE_STALE_TIME_MS,
  softwareKey,
  startSoftwareAuth,
  submitSoftwareAuthCode,
  type SoftwareAuthStatus,
} from "../lib/software";

function CopyCommand({ command }: { command: string }) {
  const [copied, setCopied] = useState(false);

  async function handleCopy() {
    try {
      await navigator.clipboard.writeText(command);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      // Clipboard API unavailable in non-secure contexts; command remains selectable.
    }
  }

  return (
    <div className="border-border bg-background flex min-w-0 items-center justify-between gap-2 rounded-lg border px-3 py-2">
      <code className="text-foreground min-w-0 flex-1 overflow-x-auto font-mono text-xs whitespace-nowrap">
        {command}
      </code>
      <button
        type="button"
        data-plain="true"
        onClick={() => void handleCopy()}
        aria-label={`Copy command: ${command}`}
        className="text-foreground/75 hover:text-foreground inline-flex shrink-0 cursor-pointer items-center gap-1 text-xs font-medium transition-colors"
      >
        {copied ? (
          <>
            <Check className="size-3.5 text-emerald-500" aria-hidden="true" />
            <span>Copied</span>
          </>
        ) : (
          <>
            <Copy className="size-3.5" aria-hidden="true" />
            <span>Copy</span>
          </>
        )}
      </button>
    </div>
  );
}

function ProviderMark({
  option,
  size = "md",
}: {
  option: Pick<OnboardingOption, "iconSlug" | "label" | "providerName">;
  size?: "sm" | "md";
}) {
  const bundled = option.iconSlug ? softwareIconFor(option.iconSlug) : undefined;
  const monogram = (option.providerName || option.label).trim().slice(0, 1).toUpperCase() || "?";

  return (
    <span
      data-slot="provider-mark"
      data-provider-icon={bundled ? option.iconSlug : "monogram"}
      aria-hidden="true"
      className={cn(
        "bg-background border-border flex shrink-0 items-center justify-center border",
        size === "sm" ? "size-7 rounded-md" : "size-10 rounded-lg",
      )}
    >
      {bundled ? (
        <img
          src={bundled.src}
          alt=""
          className={cn(
            "object-contain",
            size === "sm" ? "size-4" : "size-5",
            bundled.monochrome && "dark:invert",
          )}
        />
      ) : (
        <span
          className={cn(
            "text-foreground/85 font-semibold tracking-tight",
            size === "sm" ? "text-xs" : "text-sm",
          )}
        >
          {monogram}
        </span>
      )}
    </span>
  );
}

export function Onboarding() {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [searchParams] = useSearchParams();
  const reconfigureName = searchParams.get("reconfigure")?.trim() || "";

  // Hydrate synchronously from localStorage so returning to /setup paints on frame 0 (no spinner flash).
  const [cached] = useState(() => ({
    meta: readCachedMeta(),
    software: readCachedSoftware(),
    backends: readCachedOnboardingBackends(),
    secrets: readCachedOnboardingSecrets(),
    agents: readCachedOnboardingAgents(),
  }));

  const metaQuery = useQuery({
    queryKey: metaKey(),
    queryFn: loadMeta(),
    initialData: cached.meta?.data,
    initialDataUpdatedAt: cached.meta?.savedAt,
    retry: false,
  });
  const softwareQuery = useQuery({
    queryKey: softwareKey(),
    queryFn: loadSoftware(),
    initialData: cached.software,
    staleTime: SOFTWARE_STALE_TIME_MS,
    retry: false,
  });
  const llmBackendsQuery = useQuery({
    queryKey: llmBackendsKey(),
    queryFn: async (ctx) => {
      const state = await loadLlmBackends()(ctx);
      cacheOnboardingBackends(undefined, state);
      return state;
    },
    initialData: cached.backends?.data,
    initialDataUpdatedAt: cached.backends?.savedAt,
    retry: false,
  });
  const secretsQuery = useQuery({
    queryKey: secretsKey(),
    queryFn: async (ctx) => {
      const state = await loadSecrets()(ctx);
      cacheOnboardingSecrets(undefined, state);
      return state;
    },
    initialData: cached.secrets?.data,
    initialDataUpdatedAt: cached.secrets?.savedAt,
    retry: false,
  });
  const agentsQuery = useQuery({
    queryKey: agentsKey(),
    queryFn: async (ctx) => {
      const state = await loadAgents()(ctx);
      cacheOnboardingAgents(undefined, state);
      return state;
    },
    initialData: cached.agents?.data,
    initialDataUpdatedAt: cached.agents?.savedAt,
    enabled: Boolean(reconfigureName),
    retry: false,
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
  const isCreating = !reconfigureName && !targetAgent;

  const storedSecrets = useMemo(
    () => new Set((secretsQuery.data?.secrets ?? []).filter((s) => !s.project).map((s) => s.name)),
    [secretsQuery.data],
  );

  const options = useMemo(
    () =>
      buildOnboardingOptions({
        meta,
        software: softwareQuery.data,
        llmBackends: llmBackendsQuery.data?.backends,
        secrets: secretsQuery.data?.secrets,
      }),
    [meta, softwareQuery.data, llmBackendsQuery.data, secretsQuery.data],
  );

  const readyAccounts = useMemo(
    () => options.filter((o) => (o.kind === "llm-backend" || o.kind === "cli") && o.detected),
    [options],
  );
  const cliOptions = useMemo(() => options.filter((o) => o.kind === "cli"), [options]);
  const undetectedCliOptions = useMemo(() => cliOptions.filter((o) => !o.detected), [cliOptions]);
  const apiOptions = useMemo(() => options.filter((o) => o.kind === "api"), [options]);
  const featuredApiOptions = useMemo(() => apiOptions.filter((o) => o.featured), [apiOptions]);
  const moreApiOptions = useMemo(() => apiOptions.filter((o) => !o.featured), [apiOptions]);

  const [selectedId, setSelectedId] = useState<string>("");
  const [userPicked, setUserPicked] = useState(false);
  const [showSwitchProvider, setShowSwitchProvider] = useState(false);
  const [showMoreProviders, setShowMoreProviders] = useState(false);
  const [customRuntime, setCustomRuntime] = useState<string>("");
  const [modelOverride, setModelOverride] = useState<string>("");
  const [autonomyValue, setAutonomyValue] = useState<string>("");
  const [apiKey, setApiKey] = useState<string>("");
  const [oauthToken, setOauthToken] = useState<string>("");
  const [showHeroOauthInput, setShowHeroOauthInput] = useState(false);
  const [replaceSavedKey, setReplaceSavedKey] = useState(false);
  const [systemPrompt, setSystemPrompt] = useState<string>("");
  const [wizardStep, setWizardStep] = useState<1 | 2>(1);
  const [apiServer, setApiServer] = useState<ApiServerConfig>(DEFAULT_API_SERVER_CONFIG);
  const [showPrompt, setShowPrompt] = useState(false);
  const [seededFor, setSeededFor] = useState<string | null>(null);
  const [rescanning, setRescanning] = useState(false);
  const [rescanNotice, setRescanNotice] = useState<string | null>(null);
  const [installingCategory, setInstallingCategory] = useState<string | null>(null);
  const [showManualInstall, setShowManualInstall] = useState(false);
  const [installedDuringSetup, setInstalledDuringSetup] = useState(false);
  const [authStatus, setAuthStatus] = useState<SoftwareAuthStatus | null>(null);
  const [authCode, setAuthCode] = useState("");
  const [authSubmitting, setAuthSubmitting] = useState(false);
  const [authLinkCopied, setAuthLinkCopied] = useState(false);
  const [deviceCodeCopied, setDeviceCodeCopied] = useState(false);
  const [showManualOauthToken, setShowManualOauthToken] = useState(false);
  const [showManualLoginCmd, setShowManualLoginCmd] = useState(false);
  const autoAuthStartedFor = useRef<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    document.title = isCreating ? "Set up ADI" : `Configure ${targetName} — ADI`;
  }, [isCreating, targetName]);

  const initialDataPending =
    (!meta && metaQuery.isPending) ||
    (!llmBackendsQuery.data && llmBackendsQuery.isPending) ||
    (!softwareQuery.data && softwareQuery.isPending) ||
    (Boolean(reconfigureName) && !targetAgent && agentsQuery.isPending);

  // Seed initial state once meta + backends + software (+ targetAgent when reconfiguring) are ready.
  useEffect(() => {
    if (initialDataPending || !meta || options.length === 0) return;
    const key = `${meta.name}:${reconfigureName}:${targetAgent?.updated_at ?? "new"}`;
    if (seededFor === key) return;
    setSeededFor(key);

    if (targetAgent) {
      const matchedId = matchOptionForAgent(options, targetAgent);
      const chosen = matchedId ?? pickDefaultOnboardingOption(options);
      setSelectedId(chosen);
      setCustomRuntime(targetAgent.backend);
      setModelOverride(
        typeof targetAgent.arguments?.model === "string" ? targetAgent.arguments.model : "",
      );
      const matchedOption = options.find((o) => o.id === chosen);
      if (matchedOption?.autonomyField) {
        const current = targetAgent.arguments?.[matchedOption.autonomyField];
        setAutonomyValue(typeof current === "string" ? current : "");
      }
      setSystemPrompt(
        typeof targetAgent.arguments?.system_prompt === "string"
          ? targetAgent.arguments.system_prompt
          : meta.default_prompt,
      );
      setApiServer(readApiServerConfig(targetAgent));
    } else {
      setSystemPrompt(meta.default_prompt);
      setApiServer({ ...DEFAULT_API_SERVER_CONFIG });
      const best = pickDefaultOnboardingOption(options);
      setSelectedId(best);
      const opt = options.find((o) => o.id === best);
      if (opt) {
        setCustomRuntime(opt.backend);
        setModelOverride(opt.arguments.model ?? "");
        setAutonomyValue(opt.autonomyField ? (opt.arguments[opt.autonomyField] ?? "") : "");
      }
    }
  }, [initialDataPending, meta, options, reconfigureName, targetAgent, seededFor]);

  // Upgrade the auto-selected option if detected software/backends arrive right after meta.
  useEffect(() => {
    if (!isCreating || userPicked || options.length === 0) return;
    const best = pickDefaultOnboardingOption(options);
    if (!best || best === selectedId) return;
    const current = options.find((o) => o.id === selectedId);
    const next = options.find((o) => o.id === best);
    if (
      !current ||
      (!current.detected && next?.detected) ||
      (current.kind !== "llm-backend" && next?.kind === "llm-backend")
    ) {
      setSelectedId(best);
      if (next) {
        setCustomRuntime(next.backend);
        setModelOverride(next.arguments.model ?? "");
        setAutonomyValue(next.autonomyField ? (next.arguments[next.autonomyField] ?? "") : "");
      }
    }
  }, [isCreating, userPicked, options, selectedId]);

  const activeOption: OnboardingOption | null =
    options.find((o) => o.id === selectedId) ?? options[0] ?? null;

  function selectOption(option: OnboardingOption) {
    setUserPicked(true);
    setSelectedId(option.id);
    setCustomRuntime(option.backend);
    setModelOverride(option.arguments.model ?? "");
    setAutonomyValue(option.autonomyField ? (option.arguments[option.autonomyField] ?? "") : "");
    setApiKey("");
    setReplaceSavedKey(false);
    setApiServer({ ...DEFAULT_API_SERVER_CONFIG });
    setAuthCode("");
    setShowManualOauthToken(false);
    setShowManualLoginCmd(false);
    setRescanNotice(null);
    setError(null);
  }

  async function handleRescan() {
    if (rescanning || installingCategory) return;
    setRescanning(true);
    setRescanNotice(null);
    setError(null);
    const wantedCategory = activeOption?.subscriptionSetup?.softwareCategory;
    const wasMissing = Boolean(activeOption?.kind === "cli" && !activeOption.cliInstalled);
    try {
      const freshSoftware = await rescanSoftware();
      queryClient.setQueryData(softwareKey(), freshSoftware);
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: metaKey() }),
        queryClient.invalidateQueries({ queryKey: llmBackendsKey() }),
        queryClient.invalidateQueries({ queryKey: secretsKey() }),
      ]);
      if (wasMissing && wantedCategory) {
        const found = freshSoftware.installs.some(
          (inst) => inst.category === wantedCategory && inst.available,
        );
        if (found) {
          setInstalledDuringSetup(true);
        } else {
          setRescanNotice(
            `${activeOption?.subscriptionSetup?.toolName || activeOption?.label} was not found yet. Install it above, then check again.`,
          );
        }
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not check installed tools.");
    } finally {
      setRescanning(false);
    }
  }

  async function handleInstallTool(category: string) {
    if (installingCategory || rescanning) return;
    setInstallingCategory(category);
    setRescanNotice(null);
    setError(null);
    try {
      const res = await installSoftware(category);
      if (res.state) {
        queryClient.setQueryData(softwareKey(), res.state);
      }
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: metaKey() }),
        queryClient.invalidateQueries({ queryKey: llmBackendsKey() }),
        queryClient.invalidateQueries({ queryKey: secretsKey() }),
      ]);
      if (res.ok) {
        setInstalledDuringSetup(true);
      } else {
        setError(res.error || "Installation did not complete. You can install manually below.");
        setShowManualInstall(true);
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not install automatically.");
      setShowManualInstall(true);
    } finally {
      setInstallingCategory(null);
    }
  }

  const hasReadyAccount = readyAccounts.length > 0;
  // When a local account is already detected on arrival (or we are reconfiguring), show the
  // single Hero card. When the user started on a fresh machine and installed a CLI during setup,
  // stay in the same inline layout so Step 2 opens right below Step 1 with zero view jump.
  const showSingleHeroMode = (hasReadyAccount && !installedDuringSetup) || !isCreating;

  const pairedCliOption = useMemo(
    () =>
      activeOption
        ? (cliOptions.find((c) => c.providerName === activeOption.providerName) ?? null)
        : null,
    [activeOption, cliOptions],
  );
  const pairedApiOption = useMemo(
    () =>
      activeOption
        ? (apiOptions.find((a) => a.providerName === activeOption.providerName) ?? null)
        : null,
    [activeOption, apiOptions],
  );

  const requiredSecret = activeOption?.secret?.required ? activeOption.secret : null;
  const optionalSecret =
    activeOption?.secret && !activeOption.secret.required ? activeOption.secret : null;
  const oauthTokenSecret = activeOption?.oauthTokenSecret ?? null;
  const requiredSecretStored = Boolean(requiredSecret && storedSecrets.has(requiredSecret.env));
  const oauthTokenStored = Boolean(
    oauthTokenSecret &&
    (storedSecrets.has(oauthTokenSecret.env) ||
      (authStatus?.token_saved && authStatus.secret_name === oauthTokenSecret.env)),
  );
  const showPrimaryKeyInput = Boolean(requiredSecret && (!requiredSecretStored || replaceSavedKey));
  const cliMissing = Boolean(activeOption?.kind === "cli" && !activeOption.cliInstalled);
  const inInlineSubscriptionFlow = Boolean(
    !showSingleHeroMode && activeOption?.kind === "cli" && activeOption.subscriptionSetup,
  );
  const activeAutoAuthCategory =
    wizardStep === 1 &&
    activeOption?.kind === "cli" &&
    activeOption.cliInstalled &&
    !activeOption.accountEmail &&
    (inInlineSubscriptionFlow || installedDuringSetup)
      ? activeOption.subscriptionSetup?.softwareCategory === "claude-code" && !oauthTokenStored
        ? "claude-code"
        : activeOption.subscriptionSetup?.softwareCategory === "codex"
          ? "codex"
          : activeOption.subscriptionSetup?.softwareCategory === "antigravity"
            ? "antigravity"
            : null
      : null;

  async function beginBackgroundAuth(category: string) {
    setAuthCode("");
    setAuthStatus({
      category,
      status: "starting",
      needs_code: false,
      token_saved: false,
    });
    try {
      const status = await startSoftwareAuth(category);
      setAuthStatus(status);
      if (status.token_saved || status.status === "completed") {
        void queryClient.invalidateQueries({ queryKey: secretsKey() });
        void queryClient.invalidateQueries({ queryKey: metaKey() });
      } else if (status.status === "failed") {
        if (category === "claude-code") setShowManualOauthToken(true);
        if (category === "codex" || category === "antigravity") setShowManualLoginCmd(true);
      }
    } catch (cause) {
      setAuthStatus({
        category,
        status: "failed",
        needs_code: false,
        token_saved: false,
        error: cause instanceof Error ? cause.message : "Could not start automatic sign-in.",
      });
      if (category === "claude-code") setShowManualOauthToken(true);
      if (category === "codex" || category === "antigravity") setShowManualLoginCmd(true);
    }
  }

  async function handleSubmitAuthCode(category: string) {
    const trimmed = authCode.trim();
    if (!trimmed || authSubmitting) return;
    setAuthSubmitting(true);
    try {
      const status = await submitSoftwareAuthCode(category, trimmed);
      setAuthStatus(status);
      if (status.token_saved || status.status === "completed") {
        setAuthCode("");
        await Promise.all([
          queryClient.invalidateQueries({ queryKey: secretsKey() }),
          queryClient.invalidateQueries({ queryKey: metaKey() }),
        ]);
      } else if (status.status === "failed") {
        if (category === "claude-code") setShowManualOauthToken(true);
        if (category === "antigravity") setShowManualLoginCmd(true);
      }
    } catch (cause) {
      setAuthStatus((prev) => ({
        category,
        status: "failed",
        auth_url: prev?.auth_url ?? null,
        needs_code: false,
        token_saved: false,
        error: cause instanceof Error ? cause.message : "Could not submit authorization code.",
      }));
      if (category === "claude-code") setShowManualOauthToken(true);
      if (category === "antigravity") setShowManualLoginCmd(true);
    } finally {
      setAuthSubmitting(false);
    }
  }

  // Automatically start background `claude setup-token` when Step 2 opens for Claude subscription.
  useEffect(() => {
    if (!activeAutoAuthCategory) {
      if (autoAuthStartedFor.current) {
        const previous = autoAuthStartedFor.current;
        autoAuthStartedFor.current = null;
        void cancelSoftwareAuth(previous).catch(() => {});
      }
      return;
    }
    if (autoAuthStartedFor.current === activeAutoAuthCategory) return;
    autoAuthStartedFor.current = activeAutoAuthCategory;
    void beginBackgroundAuth(activeAutoAuthCategory);
  }, [activeAutoAuthCategory]);

  // Poll the background sign-in session while it is starting or waiting on browser/code completion.
  const pollingAuthCategory =
    authStatus && ["starting", "waiting_browser", "needs_code"].includes(authStatus.status)
      ? authStatus.category
      : null;
  useEffect(() => {
    if (!pollingAuthCategory) {
      return;
    }
    let cancelled = false;
    const timer = window.setInterval(() => {
      void getSoftwareAuthStatus(pollingAuthCategory)
        .then((next) => {
          if (cancelled) return;
          setAuthStatus(next);
          if (next.token_saved || next.status === "completed") {
            void queryClient.invalidateQueries({ queryKey: secretsKey() });
            void queryClient.invalidateQueries({ queryKey: metaKey() });
          } else if (next.status === "failed") {
            if (pollingAuthCategory === "claude-code") setShowManualOauthToken(true);
            if (pollingAuthCategory === "codex" || pollingAuthCategory === "antigravity") {
              setShowManualLoginCmd(true);
            }
          }
        })
        .catch(() => {
          // Transient polling errors are ignored; next tick retries.
        });
    }, 1200);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [pollingAuthCategory, queryClient]);

  // Stop any background sign-in PTY if the user leaves /setup.
  useEffect(() => {
    return () => {
      if (autoAuthStartedFor.current) {
        void cancelSoftwareAuth(autoAuthStartedFor.current).catch(() => {});
      }
    };
  }, []);

  const autonomyFieldSpec = useMemo(() => {
    if (!meta || !activeOption?.autonomyField) return null;
    return meta.form.fields.find((f) => f.name === activeOption.autonomyField) ?? null;
  }, [meta, activeOption]);

  const visibleApiChoices = showMoreProviders ? apiOptions : featuredApiOptions;

  const heading = onboardingHeading({
    isCreating,
    targetName,
    hasReadyAccount,
    activeOption,
  });

  const activeIdentityParts = activeOption ? formatAccountIdentityParts(activeOption) : [];

  function validateStepOne(): boolean {
    if (!meta || !activeOption) return false;
    const effectiveBackend =
      activeOption.kind === "llm-backend" ? "" : customRuntime.trim() || activeOption.backend;

    if (activeOption.kind !== "llm-backend" && !effectiveBackend) {
      setError("Choose a provider before continuing.");
      return false;
    }

    if (cliMissing) {
      setError(
        `Install ${activeOption.subscriptionSetup?.toolName || activeOption.label} on this machine, then click Check again.`,
      );
      return false;
    }

    if (requiredSecret && !requiredSecretStored && !apiKey.trim()) {
      setError(`Paste your ${requiredSecret.label} to continue.`);
      return false;
    }

    return true;
  }

  function openStepTwoPrestep() {
    setError(null);
    if (!validateStepOne()) return;
    if (autoAuthStartedFor.current) {
      const prev = autoAuthStartedFor.current;
      autoAuthStartedFor.current = null;
      void cancelSoftwareAuth(prev).catch(() => {});
    }
    setWizardStep(2);
  }

  async function handleSubmit(event: React.FormEvent) {
    event.preventDefault();
    if (!meta || !activeOption || saving) return;
    setError(null);

    if (!validateStepOne()) return;

    const effectiveBackend =
      activeOption.kind === "llm-backend" ? "" : customRuntime.trim() || activeOption.backend;

    if (apiServer.mode === "custom" && !apiServer.baseUrl.trim()) {
      setError("Enter an API server URL, or switch API server back to Default.");
      return;
    }

    setSaving(true);
    try {
      const effectiveOptionalSecret =
        optionalSecret && apiServer.mode === "bedrock" && /claude/i.test(effectiveBackend)
          ? {
              env: "AWS_BEARER_TOKEN_BEDROCK",
              label: "Bedrock API key / bearer token",
              placeholder: "Leave blank to use AWS credentials on this machine",
              required: false,
            }
          : optionalSecret;
      const secretToSave = requiredSecret ?? effectiveOptionalSecret;
      let attachedSecretEnv: string | null = requiredSecret?.env ?? null;

      if (oauthTokenSecret && oauthToken.trim()) {
        await settingsRequest(undefined, "/secrets/set", {
          name: oauthTokenSecret.env,
          project: null,
          value: oauthToken.trim(),
          description: `${oauthTokenSecret.label} (saved from setup)`,
        });
        attachedSecretEnv = oauthTokenSecret.env;
        void queryClient.invalidateQueries({ queryKey: secretsKey() });
      } else if (oauthTokenSecret && oauthTokenStored) {
        attachedSecretEnv = oauthTokenSecret.env;
      }

      if (secretToSave && apiKey.trim()) {
        await settingsRequest(undefined, "/secrets/set", {
          name: secretToSave.env,
          project: null,
          value: apiKey.trim(),
          description: `${secretToSave.label} (saved from setup)`,
        });
        if (!attachedSecretEnv) attachedSecretEnv = secretToSave.env;
        void queryClient.invalidateQueries({ queryKey: secretsKey() });
      }

      const argsOut: Record<string, unknown> = { ...activeOption.arguments };
      if (modelOverride.trim()) {
        argsOut.model = modelOverride.trim();
      } else if (!activeOption.arguments.model) {
        delete argsOut.model;
      }
      if (activeOption.autonomyField && autonomyValue.trim()) {
        argsOut[activeOption.autonomyField] = autonomyValue.trim();
      }

      const serverApplied =
        activeOption.kind === "llm-backend"
          ? { env: targetAgent?.env ?? {}, args: argsOut }
          : applyApiServerConfig({
              backend: effectiveBackend,
              existingEnv: targetAgent?.env,
              args: argsOut,
              config: apiServer,
            });

      const body = buildOnboardingSaveBody({
        name: targetName,
        backend: activeOption.kind === "llm-backend" ? null : effectiveBackend,
        llmBackendId: activeOption.kind === "llm-backend" ? activeOption.llmBackendId : null,
        arguments: serverApplied.args,
        env: serverApplied.env,
        systemPrompt,
        binTools: mergeMetaBinTools(meta, targetAgent),
        secretEnv: attachedSecretEnv,
        existing: targetAgent,
      });

      await settingsRequest(undefined, "/agents/save", body);
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: metaKey() }),
        queryClient.invalidateQueries({ queryKey: agentsKey() }),
        queryClient.invalidateQueries({ queryKey: chatQueryKeys.all }),
        queryClient.refetchQueries({ queryKey: chatQueryKeys.userConfig }),
      ]);
      navigate(reconfigureName ? "/settings/agents" : "/chats", { replace: true });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not save setup.");
    } finally {
      setSaving(false);
    }
  }

  function renderSubscriptionInstallStep(option: OnboardingOption) {
    const setup = option.subscriptionSetup;
    if (!setup) return null;
    const isInstallingThis = installingCategory === setup.softwareCategory;

    return (
      <div className="space-y-3">
        <div className="space-y-1">
          <p className="text-foreground text-sm font-medium">
            {setup.toolName} is not installed yet
          </p>
          <p className="text-foreground/75 text-[13px] leading-relaxed">{setup.installNote}</p>
        </div>

        <div className="flex flex-wrap items-center gap-3">
          <Button
            type="button"
            variant="outline"
            size="sm"
            data-slot="onboarding-install-cli"
            onClick={() => void handleInstallTool(setup.softwareCategory)}
            disabled={Boolean(installingCategory) || rescanning}
            disabledReason={
              isInstallingThis
                ? `Installing ${setup.toolName}…`
                : "Wait for the current check to finish."
            }
          >
            {isInstallingThis ? (
              <>
                <LoaderCircle className="size-3.5 animate-spin" aria-hidden="true" />
                <span>Installing {setup.toolName}…</span>
              </>
            ) : (
              <>
                <Download className="size-3.5" aria-hidden="true" />
                <span>Install {setup.toolName}</span>
              </>
            )}
          </Button>

          {setup.installCommand && (
            <button
              type="button"
              data-slot="onboarding-manual-install-toggle"
              data-plain="true"
              aria-expanded={showManualInstall}
              onClick={() => setShowManualInstall((prev) => !prev)}
              className="text-foreground/75 hover:text-foreground inline-flex cursor-pointer items-center gap-1 text-xs font-medium underline-offset-4 hover:underline"
            >
              <span>Or install manually</span>
              {showManualInstall ? (
                <ChevronDown className="size-3.5" aria-hidden="true" />
              ) : (
                <ChevronRight className="size-3.5" aria-hidden="true" />
              )}
            </button>
          )}
        </div>

        {showManualInstall && setup.installCommand && (
          <div className="space-y-1.5" data-slot="onboarding-manual-install-panel">
            <CopyCommand command={setup.installCommand} />
            <p className="text-foreground/70 text-xs">
              Run this in a terminal on this machine, then click Check for {setup.toolName} below.
            </p>
          </div>
        )}

        {rescanNotice && (
          <p role="status" className="text-foreground/80 text-xs">
            {rescanNotice}
          </p>
        )}
      </div>
    );
  }

  function renderSubscriptionSignInStep(option: OnboardingOption, { inlineStep = false } = {}) {
    const setup = option.subscriptionSetup;
    if (!setup) return null;
    const identityDetails = formatAccountIdentityParts(option).slice(1).join(" · ");
    const category = setup.softwareCategory;
    const hasAutoAuthFlow =
      category === "claude-code" || category === "codex" || category === "antigravity";
    const isClaudeOauthFlow = Boolean(oauthTokenSecret && category === "claude-code");
    const liveAuth = authStatus?.category === category ? authStatus : null;
    const isReconnecting = Boolean(
      liveAuth && ["starting", "waiting_browser", "needs_code", "failed"].includes(liveAuth.status),
    );
    const manualOpen = showManualOauthToken || Boolean(oauthToken.trim());

    return (
      <div
        className={cn("space-y-3 border-t", inlineStep ? "pt-3" : "pt-4")}
        data-slot="onboarding-subscription-signin"
      >
        {option.accountEmail ? (
          <div className="space-y-1">
            <div className="text-foreground flex items-center justify-between gap-2 text-sm font-medium">
              <span>
                {inlineStep ? "2. " : ""}Signed in to {option.providerName}
              </span>
              <Check className="size-4 shrink-0 text-emerald-500" aria-hidden="true" />
            </div>
            <div className="flex items-baseline justify-between gap-2">
              <p
                data-slot="onboarding-account-identity"
                className="text-foreground/80 min-w-0 text-[13px] break-all"
              >
                {identityDetails || option.accountEmail}
              </p>
              <button
                type="button"
                data-slot="onboarding-rescan"
                data-plain="true"
                onClick={() => void handleRescan()}
                disabled={rescanning}
                className="text-foreground/75 hover:text-foreground inline-flex shrink-0 cursor-pointer items-center gap-1.5 text-xs font-medium underline-offset-4 hover:underline disabled:opacity-50"
              >
                <RefreshCw
                  className={cn("size-3.5", rescanning && "animate-spin")}
                  aria-hidden="true"
                />
                <span>{rescanning ? "Refreshing…" : "Refresh"}</span>
              </button>
            </div>
          </div>
        ) : isClaudeOauthFlow && oauthTokenStored && !isReconnecting ? (
          <div className="space-y-1" data-slot="onboarding-oauth-connected">
            <div className="text-foreground flex items-center justify-between gap-2 text-sm font-medium">
              <span>{inlineStep ? "2. " : ""}Claude OAuth token connected</span>
              <Check className="size-4 shrink-0 text-emerald-500" aria-hidden="true" />
            </div>
            <div className="flex items-baseline justify-between gap-2">
              <p className="text-foreground/75 min-w-0 text-[13px]">
                Saved encrypted on this computer.
              </p>
              <button
                type="button"
                data-slot="onboarding-auth-retry"
                data-plain="true"
                onClick={() => {
                  autoAuthStartedFor.current = category;
                  void beginBackgroundAuth(category);
                }}
                className="text-foreground/75 hover:text-foreground inline-flex shrink-0 cursor-pointer items-center gap-1.5 text-xs font-medium underline-offset-4 hover:underline"
              >
                <RefreshCw className="size-3.5" aria-hidden="true" />
                <span>Reconnect</span>
              </button>
            </div>
          </div>
        ) : hasAutoAuthFlow && liveAuth?.status === "completed" ? (
          <div className="space-y-1" data-slot="onboarding-oauth-connected">
            <div className="text-foreground flex items-center justify-between gap-2 text-sm font-medium">
              <span>
                {inlineStep ? "2. " : ""}Signed in to {option.providerName}
              </span>
              <Check className="size-4 shrink-0 text-emerald-500" aria-hidden="true" />
            </div>
            <div className="flex items-baseline justify-between gap-2">
              <p className="text-foreground/75 min-w-0 text-[13px]">
                Connected via {setup.toolName}.
              </p>
              <button
                type="button"
                data-slot="onboarding-rescan"
                data-plain="true"
                onClick={() => void handleRescan()}
                disabled={rescanning}
                className="text-foreground/75 hover:text-foreground inline-flex shrink-0 cursor-pointer items-center gap-1.5 text-xs font-medium underline-offset-4 hover:underline disabled:opacity-50"
              >
                <RefreshCw
                  className={cn("size-3.5", rescanning && "animate-spin")}
                  aria-hidden="true"
                />
                <span>{rescanning ? "Refreshing…" : "Refresh"}</span>
              </button>
            </div>
          </div>
        ) : hasAutoAuthFlow ? (
          <>
            <div className="flex items-center justify-between gap-2">
              <p className="text-foreground text-sm font-medium">
                {inlineStep ? "2. " : ""}Connect your {option.providerName} login
              </p>
              <button
                type="button"
                data-slot="onboarding-rescan"
                data-plain="true"
                onClick={() => void handleRescan()}
                disabled={rescanning}
                className="text-foreground/75 hover:text-foreground inline-flex cursor-pointer items-center gap-1.5 text-xs font-medium underline-offset-4 hover:underline disabled:opacity-50"
              >
                <RefreshCw
                  className={cn("size-3.5", rescanning && "animate-spin")}
                  aria-hidden="true"
                />
                <span>{rescanning ? "Refreshing…" : "Refresh"}</span>
              </button>
            </div>

            {/* Option 1 (automatic): background `claude setup-token` or `codex login --device-auth` */}
            <div className="space-y-2.5" data-slot="onboarding-auto-auth">
              {(!liveAuth || liveAuth.status === "starting" || liveAuth.status === "idle") &&
              !liveAuth?.auth_url &&
              !liveAuth?.device_code ? (
                <p role="status" className="text-foreground/80 flex items-center gap-2 text-[13px]">
                  <LoaderCircle className="size-3.5 shrink-0 animate-spin" aria-hidden="true" />
                  <span>Starting {option.providerName} sign-in in the background…</span>
                </p>
              ) : liveAuth.status === "failed" ? (
                <div className="space-y-2">
                  <p className="text-destructive text-[13px] leading-relaxed">
                    {liveAuth.error || `Could not start automatic ${option.providerName} sign-in.`}
                  </p>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    data-slot="onboarding-auth-retry"
                    onClick={() => {
                      autoAuthStartedFor.current = category;
                      void beginBackgroundAuth(category);
                    }}
                  >
                    <RefreshCw className="size-3.5" aria-hidden="true" />
                    <span>Try automatic sign-in again</span>
                  </Button>
                </div>
              ) : (
                <>
                  <p className="text-foreground/75 text-[13px] leading-relaxed">
                    {category === "codex"
                      ? "Open the sign-in link in your browser and enter this one-time code to connect ChatGPT."
                      : "Open the sign-in link in your browser, approve access, then paste the authorization code below."}
                  </p>

                  {liveAuth.device_code && (
                    <div className="border-border bg-background flex items-center justify-between gap-2 rounded-lg border px-3 py-2">
                      <code
                        data-slot="onboarding-device-code"
                        className="text-foreground font-mono text-base font-semibold tracking-widest"
                      >
                        {liveAuth.device_code}
                      </code>
                      <button
                        type="button"
                        data-slot="onboarding-device-code-copy"
                        data-plain="true"
                        onClick={() => {
                          if (!liveAuth.device_code) return;
                          void navigator.clipboard
                            .writeText(liveAuth.device_code)
                            .then(() => {
                              setDeviceCodeCopied(true);
                              setTimeout(() => setDeviceCodeCopied(false), 1800);
                            })
                            .catch(() => {});
                        }}
                        className="text-foreground/75 hover:text-foreground inline-flex shrink-0 cursor-pointer items-center gap-1 text-xs font-medium transition-colors"
                      >
                        {deviceCodeCopied ? (
                          <>
                            <Check className="size-3.5 text-emerald-500" aria-hidden="true" />
                            <span>Copied</span>
                          </>
                        ) : (
                          <>
                            <Copy className="size-3.5" aria-hidden="true" />
                            <span>Copy code</span>
                          </>
                        )}
                      </button>
                    </div>
                  )}

                  {liveAuth.auth_url && (
                    <div className="flex flex-wrap items-center gap-2">
                      <Button asChild variant="outline" size="sm">
                        <a
                          href={liveAuth.auth_url}
                          target="_blank"
                          rel="noopener noreferrer"
                          data-slot="onboarding-auth-link"
                        >
                          <span>Open {option.providerName} sign-in</span>
                          <ExternalLink className="size-3.5" aria-hidden="true" />
                        </a>
                      </Button>
                      <button
                        type="button"
                        data-plain="true"
                        onClick={() => {
                          if (!liveAuth.auth_url) return;
                          void navigator.clipboard
                            .writeText(liveAuth.auth_url)
                            .then(() => {
                              setAuthLinkCopied(true);
                              setTimeout(() => setAuthLinkCopied(false), 1800);
                            })
                            .catch(() => {});
                        }}
                        className="text-foreground/75 hover:text-foreground inline-flex cursor-pointer items-center gap-1 text-xs font-medium underline-offset-4 hover:underline"
                      >
                        {authLinkCopied ? (
                          <>
                            <Check className="size-3.5 text-emerald-500" aria-hidden="true" />
                            <span>Copied link</span>
                          </>
                        ) : (
                          <>
                            <Copy className="size-3.5" aria-hidden="true" />
                            <span>Copy link</span>
                          </>
                        )}
                      </button>
                    </div>
                  )}

                  {liveAuth.needs_code && (
                    <div className="flex min-w-0 items-center gap-2">
                      <label className="sr-only" htmlFor="onb-auth-code">
                        Authorization code
                      </label>
                      <Input
                        id="onb-auth-code"
                        data-slot="onboarding-auth-code-input"
                        type="text"
                        autoComplete="off"
                        value={authCode}
                        onChange={(e) => setAuthCode(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === "Enter") {
                            e.preventDefault();
                            void handleSubmitAuthCode(category);
                          }
                        }}
                        placeholder="Paste authorization code…"
                        className="min-w-0 flex-1 font-mono text-xs"
                      />
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        data-slot="onboarding-auth-code-submit"
                        disabled={!authCode.trim() || authSubmitting}
                        disabledReason={
                          authSubmitting
                            ? "Verifying code…"
                            : `Paste the authorization code from ${option.providerName} first.`
                        }
                        onClick={() => void handleSubmitAuthCode(category)}
                      >
                        {authSubmitting ? (
                          <>
                            <LoaderCircle className="size-3.5 animate-spin" aria-hidden="true" />
                            <span>Connecting…</span>
                          </>
                        ) : (
                          <span>Submit code</span>
                        )}
                      </Button>
                    </div>
                  )}

                  {category === "codex" && liveAuth.status === "waiting_browser" && (
                    <p
                      role="status"
                      className="text-foreground/70 flex items-center gap-1.5 text-xs"
                    >
                      <LoaderCircle className="size-3 shrink-0 animate-spin" aria-hidden="true" />
                      <span>Waiting for approval in your browser…</span>
                    </p>
                  )}
                </>
              )}
            </div>

            {/* Option 2 (fallback): collapsed manual token paste (Claude) or manual terminal command (Codex) */}
            {isClaudeOauthFlow && oauthTokenSecret ? (
              <div className="space-y-2 border-t pt-2.5">
                <button
                  type="button"
                  data-slot="onboarding-manual-token-toggle"
                  data-plain="true"
                  aria-expanded={manualOpen}
                  onClick={() => setShowManualOauthToken((prev) => !prev)}
                  className="text-foreground/75 hover:text-foreground inline-flex cursor-pointer items-center gap-1 text-xs font-medium underline-offset-4 hover:underline"
                >
                  <span>Or paste an OAuth token manually</span>
                  {manualOpen ? (
                    <ChevronDown className="size-3.5" aria-hidden="true" />
                  ) : (
                    <ChevronRight className="size-3.5" aria-hidden="true" />
                  )}
                </button>
                {manualOpen && (
                  <div className="space-y-1.5 pt-0.5" data-slot="onboarding-manual-token-panel">
                    <label
                      className="text-foreground/90 text-xs font-medium"
                      htmlFor="onb-oauth-token"
                    >
                      {oauthTokenSecret.label}
                    </label>
                    <Input
                      id="onb-oauth-token"
                      type="password"
                      autoComplete="off"
                      value={oauthToken}
                      onChange={(e) => setOauthToken(e.target.value)}
                      placeholder={oauthTokenSecret.placeholder || "sk-ant-oat01-…"}
                    />
                    <p className="text-foreground/70 text-xs">
                      Run <code className="font-mono">claude setup-token</code> on another computer
                      and paste the token here.
                    </p>
                  </div>
                )}
                <div>
                  <button
                    type="button"
                    data-slot="onboarding-skip-oauth-server"
                    data-plain="true"
                    onClick={() => {
                      setError(null);
                      if (autoAuthStartedFor.current) {
                        const prev = autoAuthStartedFor.current;
                        autoAuthStartedFor.current = null;
                        void cancelSoftwareAuth(prev).catch(() => {});
                      }
                      setApiServer((prev) =>
                        prev.mode === "default" ? { ...prev, mode: "bedrock" } : prev,
                      );
                      setWizardStep(2);
                    }}
                    className="text-foreground/70 hover:text-foreground inline-flex cursor-pointer items-center gap-1 text-xs font-medium underline-offset-4 hover:underline"
                  >
                    <span>Using Amazon Bedrock or a custom API server? Skip Claude login</span>
                    <ArrowRight className="size-3" aria-hidden="true" />
                  </button>
                </div>
              </div>
            ) : (
              <div className="space-y-2 border-t pt-2.5">
                <button
                  type="button"
                  data-slot="onboarding-manual-login-toggle"
                  data-plain="true"
                  aria-expanded={showManualLoginCmd}
                  onClick={() => setShowManualLoginCmd((prev) => !prev)}
                  className="text-foreground/75 hover:text-foreground inline-flex cursor-pointer items-center gap-1 text-xs font-medium underline-offset-4 hover:underline"
                >
                  <span>Or sign in manually in a terminal</span>
                  {showManualLoginCmd ? (
                    <ChevronDown className="size-3.5" aria-hidden="true" />
                  ) : (
                    <ChevronRight className="size-3.5" aria-hidden="true" />
                  )}
                </button>
                {showManualLoginCmd && (
                  <div className="space-y-1.5 pt-0.5" data-slot="onboarding-manual-login-panel">
                    <CopyCommand command={setup.loginCommand} />
                    <p className="text-foreground/70 text-xs">
                      Run this in a terminal on this machine, then click Refresh above.
                    </p>
                  </div>
                )}
              </div>
            )}
          </>
        ) : (
          <>
            <div className="flex items-center justify-between gap-2">
              <p className="text-foreground text-sm font-medium">
                {inlineStep ? "2. " : ""}Connect your {option.providerName} login
              </p>
              <button
                type="button"
                data-slot="onboarding-rescan"
                data-plain="true"
                onClick={() => void handleRescan()}
                disabled={rescanning}
                className="text-foreground/75 hover:text-foreground inline-flex cursor-pointer items-center gap-1.5 text-xs font-medium underline-offset-4 hover:underline disabled:opacity-50"
              >
                <RefreshCw
                  className={cn("size-3.5", rescanning && "animate-spin")}
                  aria-hidden="true"
                />
                <span>{rescanning ? "Refreshing…" : "Refresh"}</span>
              </button>
            </div>

            <p className="text-foreground/75 text-[13px] leading-relaxed">{setup.loginNote}</p>
            <CopyCommand command={setup.loginCommand} />
          </>
        )}
      </div>
    );
  }

  function renderCheckForToolButton(option: OnboardingOption) {
    const toolName = option.subscriptionSetup?.toolName || option.label;
    return (
      <Button
        type="button"
        size="lg"
        data-slot="onboarding-rescan"
        className="w-full min-w-0 overflow-hidden"
        onClick={() => void handleRescan()}
        disabled={rescanning || Boolean(installingCategory)}
        disabledReason={
          installingCategory ? `Installing ${toolName}…` : `Checking for ${toolName}…`
        }
      >
        <RefreshCw
          className={cn("size-4 shrink-0", rescanning && "animate-spin")}
          aria-hidden="true"
        />
        <span className="truncate">
          {rescanning ? `Checking for ${toolName}…` : `Check for ${toolName}`}
        </span>
      </Button>
    );
  }

  function renderStepTwoControls() {
    if (!activeOption) return null;
    const isClaudeProvider =
      activeOption.providerName === "Claude" || /claude/i.test(activeOption.backend);
    const apiServerOptions = isClaudeProvider
      ? [
          { value: "default", label: "Default (Anthropic)" },
          { value: "bedrock", label: "Amazon Bedrock" },
          { value: "vertex", label: "Google Vertex AI" },
          { value: "custom", label: "Custom API server" },
        ]
      : [
          { value: "default", label: `Default (${activeOption.dataRecipient})` },
          { value: "custom", label: "Custom API server (Bedrock gateway, Ollama, proxy)" },
        ];

    return (
      <div className="space-y-4" data-slot="onboarding-advanced-drawer">
        {activeOption.kind !== "llm-backend" && (
          <div className="space-y-2">
            <label className="text-foreground/90 text-xs font-medium" htmlFor="onb-model">
              Model
            </label>
            {activeOption.modelSuggestions.length > 0 && (
              <div className="flex flex-wrap gap-1.5">
                <button
                  type="button"
                  data-slot="onboarding-model-chip"
                  data-plain="true"
                  aria-pressed={!modelOverride.trim()}
                  onClick={() => setModelOverride("")}
                  className={cn(
                    "cursor-pointer rounded-md border px-2.5 py-1 text-xs transition-colors",
                    !modelOverride.trim()
                      ? "border-brand bg-brand/10 text-foreground font-medium"
                      : "border-border text-foreground/75 hover:border-foreground/30 hover:text-foreground",
                  )}
                >
                  Automatic
                </button>
                {activeOption.modelSuggestions.map((modelId) => {
                  const active = modelOverride.trim() === modelId;
                  return (
                    <button
                      key={modelId}
                      type="button"
                      data-slot="onboarding-model-chip"
                      data-plain="true"
                      aria-pressed={active}
                      onClick={() => setModelOverride(modelId)}
                      className={cn(
                        "cursor-pointer rounded-md border px-2.5 py-1 font-mono text-xs transition-colors",
                        active
                          ? "border-brand bg-brand/10 text-foreground font-medium"
                          : "border-border text-foreground/75 hover:border-foreground/30 hover:text-foreground",
                      )}
                    >
                      {modelId}
                    </button>
                  );
                })}
              </div>
            )}
            <Input
              id="onb-model"
              value={modelOverride}
              onChange={(e) => setModelOverride(e.target.value)}
              placeholder="Automatic (recommended)"
              className="font-mono text-xs"
            />
          </div>
        )}

        {autonomyFieldSpec?.options && autonomyFieldSpec.options.length > 0 && (
          <div className="space-y-1.5">
            <label className="text-foreground/90 text-xs font-medium">
              {autonomyFieldSpec.label}
            </label>
            <Select
              aria-label={autonomyFieldSpec.label}
              options={autonomyFieldSpec.options.map((opt) => ({
                value: opt.value,
                label: opt.label,
              }))}
              value={autonomyValue}
              onValueChange={setAutonomyValue}
            />
          </div>
        )}

        {activeOption.kind !== "llm-backend" && (
          <div className="space-y-2" data-slot="onboarding-api-server">
            <label className="text-foreground/90 text-xs font-medium">API server</label>
            <Select
              aria-label="API server"
              options={apiServerOptions}
              value={apiServer.mode}
              onValueChange={(value) => {
                setError(null);
                setApiServer((prev) => ({ ...prev, mode: value as ApiServerMode }));
              }}
            />

            {apiServer.mode === "bedrock" && (
              <div className="grid gap-2.5 pt-1 sm:grid-cols-[130px_1fr]">
                <div className="space-y-1">
                  <label
                    className="text-foreground/85 text-xs font-medium"
                    htmlFor="onb-aws-region"
                  >
                    AWS region
                  </label>
                  <Input
                    id="onb-aws-region"
                    value={apiServer.awsRegion}
                    onChange={(e) =>
                      setApiServer((prev) => ({ ...prev, awsRegion: e.target.value }))
                    }
                    placeholder="us-east-1"
                    className="font-mono text-xs"
                  />
                </div>
                <div className="space-y-1">
                  <label
                    className="text-foreground/85 text-xs font-medium"
                    htmlFor="onb-api-base-url"
                  >
                    Custom base URL (optional)
                  </label>
                  <Input
                    id="onb-api-base-url"
                    value={apiServer.baseUrl}
                    onChange={(e) => setApiServer((prev) => ({ ...prev, baseUrl: e.target.value }))}
                    placeholder="https://bedrock-gateway.example.com"
                    className="font-mono text-xs"
                  />
                </div>
              </div>
            )}

            {apiServer.mode === "vertex" && (
              <div className="grid gap-2.5 pt-1 sm:grid-cols-2">
                <div className="space-y-1">
                  <label
                    className="text-foreground/85 text-xs font-medium"
                    htmlFor="onb-vertex-project"
                  >
                    GCP project ID
                  </label>
                  <Input
                    id="onb-vertex-project"
                    value={apiServer.vertexProject}
                    onChange={(e) =>
                      setApiServer((prev) => ({ ...prev, vertexProject: e.target.value }))
                    }
                    placeholder="my-gcp-project"
                    className="font-mono text-xs"
                  />
                </div>
                <div className="space-y-1">
                  <label
                    className="text-foreground/85 text-xs font-medium"
                    htmlFor="onb-vertex-region"
                  >
                    Region
                  </label>
                  <Input
                    id="onb-vertex-region"
                    value={apiServer.vertexRegion}
                    onChange={(e) =>
                      setApiServer((prev) => ({ ...prev, vertexRegion: e.target.value }))
                    }
                    placeholder="us-east5"
                    className="font-mono text-xs"
                  />
                </div>
              </div>
            )}

            {apiServer.mode === "custom" && (
              <div className="space-y-1 pt-1">
                <label
                  className="text-foreground/85 text-xs font-medium"
                  htmlFor="onb-api-base-url"
                >
                  API server URL
                </label>
                <Input
                  id="onb-api-base-url"
                  value={apiServer.baseUrl}
                  onChange={(e) => setApiServer((prev) => ({ ...prev, baseUrl: e.target.value }))}
                  placeholder="https://api.example.com/v1 or http://localhost:11434"
                  className="font-mono text-xs"
                />
              </div>
            )}
          </div>
        )}

        {optionalSecret &&
          (() => {
            const isBedrockClaude = apiServer.mode === "bedrock" && isClaudeProvider;
            const stepTwoOptionalSecret = isBedrockClaude
              ? {
                  env: "AWS_BEARER_TOKEN_BEDROCK",
                  label: "Bedrock API key / bearer token",
                  placeholder: "Leave blank to use AWS credentials on this machine",
                }
              : optionalSecret;
            const stepTwoOptionalStored = storedSecrets.has(stepTwoOptionalSecret.env);
            return (
              <div className="space-y-1.5">
                <label
                  className="text-foreground/90 text-xs font-medium"
                  htmlFor="onb-optional-secret"
                >
                  {stepTwoOptionalSecret.label} (optional)
                </label>
                <Input
                  id="onb-optional-secret"
                  type="password"
                  autoComplete="off"
                  value={apiKey}
                  onChange={(e) => setApiKey(e.target.value)}
                  placeholder={
                    stepTwoOptionalStored
                      ? "Leave blank to keep saved key"
                      : stepTwoOptionalSecret.placeholder || "Optional key…"
                  }
                />
              </div>
            );
          })()}

        <div className="border-border rounded-lg border">
          <button
            type="button"
            data-plain="true"
            aria-expanded={showPrompt}
            onClick={() => setShowPrompt((prev) => !prev)}
            className="hover:bg-accent/40 flex w-full cursor-pointer items-center justify-between px-3 py-2 text-left text-xs font-medium transition-colors"
          >
            <span>Custom instructions</span>
            <span className="text-foreground/65">
              {systemPrompt.trim() ? `${systemPrompt.length} chars` : "Default"}
            </span>
          </button>
          {showPrompt && (
            <div className="border-t p-3">
              <textarea
                aria-label="Custom instructions"
                rows={8}
                value={systemPrompt}
                onChange={(e) => setSystemPrompt(e.target.value)}
                className="border-input bg-background focus-visible:ring-ring w-full rounded-md border p-2.5 font-mono text-xs leading-relaxed outline-none focus-visible:ring-2"
              />
            </div>
          )}
        </div>

        <p className="text-foreground/75 text-xs">
          Need full agent configuration?{" "}
          <Link to="/settings/agents" className="text-foreground underline underline-offset-4">
            Open Agent settings
          </Link>
          .
        </p>
      </div>
    );
  }

  return (
    <div className="bg-canvas adi-dot-grid text-foreground flex min-h-screen flex-col">
      <div className="bg-brand h-0.5 w-full shrink-0" aria-hidden="true" />

      <a
        href="#page-content"
        className="bg-background focus:not-sr-only focus:fixed focus:top-4 focus:left-4 focus:z-50 focus:rounded-md focus:border focus:p-3 sr-only"
      >
        Skip to content
      </a>

      {/* Header shares the exact same column width as the setup card */}
      <header className="mx-auto flex w-full max-w-lg items-center justify-between px-5 pt-7 pb-2">
        <Link
          to="/"
          className="inline-flex items-center gap-2 text-sm font-semibold tracking-tight"
        >
          <AdiLogo colored className="size-5" />
          <span>ADI</span>
        </Link>
        <Link
          to={reconfigureName ? "/settings/agents" : "/"}
          data-slot="onboarding-defer"
          className="text-foreground/75 hover:text-foreground inline-flex items-center gap-1.5 text-sm font-medium underline-offset-4 transition-colors hover:underline"
        >
          {reconfigureName && <ArrowLeft className="size-3.5" aria-hidden="true" />}
          <span>{isCreating ? "Set up later" : "Back"}</span>
        </Link>
      </header>

      {initialDataPending ? (
        <main
          id="page-content"
          className="mx-auto flex w-full max-w-lg flex-1 items-center justify-center px-5 py-16"
        >
          <p role="status" className="text-foreground/75 flex items-center gap-2 text-sm">
            <LoaderCircle className="size-4 animate-spin" aria-hidden="true" />
            Preparing setup…
          </p>
        </main>
      ) : metaQuery.isError && !meta ? (
        <main
          id="page-content"
          className="mx-auto flex w-full max-w-lg flex-1 items-center px-5 py-12"
        >
          <Card className="w-full gap-3 p-6">
            <h1 className="text-base font-semibold">Could not load ADI setup</h1>
            <p className="text-foreground/75 text-sm">
              {metaQuery.error instanceof Error ? metaQuery.error.message : "Request failed."}
            </p>
            <div>
              <Button variant="outline" onClick={() => void metaQuery.refetch()}>
                Try again
              </Button>
            </div>
          </Card>
        </main>
      ) : reconfigureName && !agentsQuery.isPending && !targetAgent ? (
        <main
          id="page-content"
          className="mx-auto flex w-full max-w-lg flex-1 items-center px-5 py-12"
        >
          <Card className="w-full gap-3 p-6">
            <h1 className="text-base font-semibold">Agent “{reconfigureName}” was not found</h1>
            <p className="text-foreground/75 text-sm">
              It may have been removed or renamed on this computer.
            </p>
            <div className="pt-1">
              <Button asChild variant="outline">
                <Link to="/settings/agents">Back to Agents</Link>
              </Button>
            </div>
          </Card>
        </main>
      ) : (
        <main
          id="page-content"
          data-slot="onboarding-wizard"
          className="mx-auto flex w-full max-w-lg flex-1 flex-col justify-center gap-6 px-5 pt-6 pb-12"
        >
          <div className="space-y-2">
            {wizardStep === 2 ? (
              <>
                <div className="flex items-center justify-between gap-2">
                  <button
                    type="button"
                    data-slot="onboarding-step-back"
                    data-plain="true"
                    onClick={() => {
                      setError(null);
                      setWizardStep(1);
                    }}
                    className="text-foreground/75 hover:text-foreground inline-flex cursor-pointer items-center gap-1.5 text-xs font-medium transition-colors"
                  >
                    <ArrowLeft className="size-3.5" aria-hidden="true" />
                    <span>Back to provider</span>
                  </button>
                </div>
                <h1 className="text-2xl font-semibold tracking-tight sm:text-[26px]">
                  {isCreating ? "Configure your agent" : `Configure ${targetName}`}
                </h1>
                <p className="text-foreground/75 text-sm leading-relaxed">
                  Defaults work for most people — adjust model, permissions, or API server below, or
                  finish now.
                </p>
              </>
            ) : (
              <>
                {isCreating && !inInlineSubscriptionFlow && (
                  <p
                    data-slot="onboarding-progress"
                    className="text-foreground/65 font-mono text-xs tracking-wide uppercase"
                  >
                    Step 1 of 1
                  </p>
                )}
                <h1 className="text-2xl font-semibold tracking-tight sm:text-[26px]">
                  {heading.title}
                </h1>
                <p className="text-foreground/75 text-sm leading-relaxed">{heading.subtitle}</p>
              </>
            )}
          </div>

          {error && (
            <div
              role="alert"
              className="border-destructive/40 bg-destructive/10 text-destructive rounded-xl border px-4 py-3 text-sm"
            >
              {error}
            </div>
          )}

          <form onSubmit={(e) => void handleSubmit(e)} className="space-y-4">
            {/* Step 2 prestep: Model, permissions, API server (Bedrock, Vertex, custom URL), instructions */}
            {wizardStep === 2 && activeOption && (
              <div className="space-y-4" data-slot="onboarding-step2">
                <Card
                  className="min-w-0 gap-4 overflow-hidden p-5 shadow-xs"
                  data-slot="onboarding-step2-card"
                >
                  <div className="flex items-center justify-between gap-3 border-b pb-3.5">
                    <div className="flex min-w-0 flex-1 items-center gap-2.5">
                      <ProviderMark option={activeOption} size="sm" />
                      <div className="min-w-0 flex-1">
                        <div className="truncate text-sm font-semibold">
                          {activeOption.label.length > 36
                            ? activeOption.providerName
                            : activeOption.label}
                        </div>
                        <div className="text-foreground/70 truncate text-xs">
                          {apiServer.mode === "bedrock"
                            ? "Amazon Bedrock"
                            : apiServer.mode === "vertex"
                              ? "Google Vertex AI"
                              : apiServer.mode === "custom"
                                ? "Custom API server"
                                : activeIdentityParts.slice(1).join(" · ") ||
                                  activeOption.sourceLabel}
                        </div>
                      </div>
                    </div>
                    <button
                      type="button"
                      data-plain="true"
                      onClick={() => {
                        setError(null);
                        setWizardStep(1);
                      }}
                      className="text-foreground/75 hover:text-foreground shrink-0 cursor-pointer text-xs font-medium underline-offset-4 hover:underline"
                    >
                      Change
                    </button>
                  </div>

                  {renderStepTwoControls()}

                  <Button
                    type="submit"
                    size="lg"
                    data-slot="onboarding-finish"
                    className="w-full min-w-0 overflow-hidden"
                    disabled={saving}
                    disabledReason="Saving setup…"
                  >
                    {saving ? (
                      <LoaderCircle className="size-4 animate-spin" aria-hidden="true" />
                    ) : (
                      <>
                        <span className="truncate">
                          {isCreating ? "Finish setup" : "Save changes"}
                        </span>
                        <ArrowRight className="size-4 shrink-0" aria-hidden="true" />
                      </>
                    )}
                  </Button>
                </Card>
              </div>
            )}

            {/* Step 1 — Case A: Detected account or reconfiguring -> single focused card */}
            {wizardStep === 1 && showSingleHeroMode && activeOption && (
              <Card
                data-slot="onboarding-option"
                data-option-id={activeOption.id}
                data-kind={activeOption.kind}
                data-detected={activeOption.detected ? "true" : "false"}
                className="min-w-0 gap-4 overflow-hidden p-5 shadow-xs"
              >
                <div className="flex items-start gap-3.5">
                  <ProviderMark option={activeOption} />
                  <div className="min-w-0 flex-1 space-y-1">
                    <div
                      data-slot="onboarding-account-identity"
                      className="text-foreground text-sm leading-snug"
                    >
                      {activeIdentityParts[0] && activeIdentityParts[0].length > 28 ? (
                        <div className="space-y-0.5">
                          <div className="font-semibold break-words">{activeIdentityParts[0]}</div>
                          {activeIdentityParts.length > 1 && (
                            <div className="text-foreground/85 flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-[13px]">
                              {activeIdentityParts.slice(1).map((part, idx) => (
                                <Fragment key={`${part}-${idx}`}>
                                  {idx > 0 && (
                                    <span aria-hidden="true" className="text-foreground/40">
                                      ·
                                    </span>
                                  )}
                                  <span className="break-all font-normal">{part}</span>
                                </Fragment>
                              ))}
                            </div>
                          )}
                        </div>
                      ) : (
                        <div className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5">
                          {activeIdentityParts.map((part, idx) => (
                            <Fragment key={`${part}-${idx}`}>
                              {idx > 0 && (
                                <span aria-hidden="true" className="text-foreground/40">
                                  ·
                                </span>
                              )}
                              <span
                                className={cn(
                                  idx === 0
                                    ? "font-semibold"
                                    : "text-foreground/85 break-all font-normal",
                                )}
                              >
                                {part}
                              </span>
                            </Fragment>
                          ))}
                        </div>
                      )}
                    </div>
                    <p className="text-foreground/75 text-[13px] leading-relaxed">
                      {activeOption.blurb}
                    </p>
                  </div>
                </div>

                {/* Step 1 of 2: Install tool when user picked a subscription not installed yet */}
                {activeOption.kind === "cli" &&
                  !activeOption.cliInstalled &&
                  activeOption.subscriptionSetup && (
                    <div className="border-t pt-4" data-slot="onboarding-subscription-setup">
                      {renderSubscriptionInstallStep(activeOption)}
                    </div>
                  )}

                {/* Step 2 of 2: Sign-in & headless OAuth token right after installing during setup */}
                {activeOption.kind === "cli" &&
                  activeOption.cliInstalled &&
                  installedDuringSetup &&
                  !activeOption.accountEmail &&
                  renderSubscriptionSignInStep(activeOption)}

                {/* Headless server Claude OAuth token disclosure (only when claude was already installed without local email) */}
                {activeOption.kind === "cli" &&
                  activeOption.cliInstalled &&
                  !installedDuringSetup &&
                  oauthTokenSecret &&
                  !activeOption.accountEmail && (
                    <div className="space-y-2 border-t pt-3.5">
                      {oauthTokenStored && !showHeroOauthInput && !oauthToken.trim() ? (
                        <p className="text-foreground/80 text-[13px]">
                          Saved Claude OAuth token on this computer.
                        </p>
                      ) : (
                        <>
                          <button
                            type="button"
                            data-slot="onboarding-oauth-toggle"
                            data-plain="true"
                            aria-expanded={showHeroOauthInput || Boolean(oauthToken.trim())}
                            onClick={() => setShowHeroOauthInput((prev) => !prev)}
                            className="text-foreground/80 hover:text-foreground inline-flex cursor-pointer items-center gap-1 text-xs font-medium transition-colors"
                          >
                            <span>
                              Running on a server without a browser? Paste a Claude OAuth token
                            </span>
                            {showHeroOauthInput || oauthToken.trim() ? (
                              <ChevronDown className="size-3.5" aria-hidden="true" />
                            ) : (
                              <ChevronRight className="size-3.5" aria-hidden="true" />
                            )}
                          </button>
                          {(showHeroOauthInput || Boolean(oauthToken.trim())) && (
                            <div className="space-y-1.5 pt-1">
                              <label className="sr-only" htmlFor="onb-hero-oauth-token">
                                {oauthTokenSecret.label}
                              </label>
                              <Input
                                id="onb-hero-oauth-token"
                                type="password"
                                autoComplete="off"
                                value={oauthToken}
                                onChange={(e) => setOauthToken(e.target.value)}
                                placeholder={oauthTokenSecret.placeholder || "sk-ant-oat01-…"}
                              />
                              {oauthTokenSecret.hint && (
                                <p className="text-foreground/75 text-xs">
                                  {oauthTokenSecret.hint}
                                </p>
                              )}
                            </div>
                          )}
                        </>
                      )}
                    </div>
                  )}

                {/* Single API key input if user switched to an API provider without a saved key */}
                {requiredSecret && (
                  <div className="space-y-2 border-t pt-4" data-slot="onboarding-api-key-card">
                    <div className="flex items-center justify-between gap-2">
                      <label className="text-xs font-medium" htmlFor="onb-secret">
                        {requiredSecret.label}
                      </label>
                      {requiredSecretStored && !replaceSavedKey && (
                        <button
                          type="button"
                          data-plain="true"
                          onClick={() => setReplaceSavedKey(true)}
                          className="text-foreground/75 hover:text-foreground cursor-pointer text-xs underline underline-offset-4"
                        >
                          Replace saved key
                        </button>
                      )}
                    </div>
                    {showPrimaryKeyInput ? (
                      <>
                        <Input
                          id="onb-secret"
                          type="password"
                          autoComplete="off"
                          autoFocus
                          value={apiKey}
                          onChange={(e) => setApiKey(e.target.value)}
                          placeholder={requiredSecret.placeholder || "Paste key…"}
                        />
                        {requiredSecret.hint && (
                          <p className="text-foreground/75 text-[13px]">{requiredSecret.hint}</p>
                        )}
                      </>
                    ) : (
                      <p className="text-foreground/80 text-[13px]">
                        Saved key on this computer — nothing to enter.
                      </p>
                    )}
                  </div>
                )}

                {cliMissing ? (
                  renderCheckForToolButton(activeOption)
                ) : (
                  <Button
                    type="submit"
                    size="lg"
                    data-slot="onboarding-continue"
                    className="w-full min-w-0 overflow-hidden"
                    disabled={saving}
                    disabledReason="Saving setup…"
                  >
                    {saving ? (
                      <LoaderCircle className="size-4 animate-spin" aria-hidden="true" />
                    ) : (
                      <>
                        <span className="truncate">
                          {isCreating
                            ? `Continue with ${activeOption.label.length > 28 ? activeOption.providerName : activeOption.label}`
                            : "Save changes"}
                        </span>
                        <ArrowRight className="size-4 shrink-0" aria-hidden="true" />
                      </>
                    )}
                  </Button>
                )}
              </Card>
            )}

            {/* Step 1 — Case B: No local account detected -> 3 mainstream provider cards (Subscription or API key) */}
            {wizardStep === 1 && !showSingleHeroMode && (
              <div className="space-y-4">
                <div className="grid gap-2.5 sm:grid-cols-3">
                  {visibleApiChoices.map((option) => {
                    const pairedCli = cliOptions.find(
                      (c) => c.providerName === option.providerName,
                    );
                    const selected =
                      activeOption?.providerName === option.providerName &&
                      (activeOption.id === option.id || activeOption.id === pairedCli?.id);
                    const supportsSubscription = Boolean(pairedCli);
                    return (
                      <button
                        key={option.id}
                        type="button"
                        data-slot="onboarding-option"
                        data-option-id={option.id}
                        data-kind={option.kind}
                        data-detected={option.detected ? "true" : "false"}
                        data-plain="true"
                        aria-pressed={selected}
                        onClick={() =>
                          selectOption(
                            activeOption?.kind === "cli" && pairedCli ? pairedCli : option,
                          )
                        }
                        className={cn(
                          "bg-card focus-visible:ring-ring flex cursor-pointer flex-col gap-2.5 rounded-xl border p-3.5 text-left transition-colors outline-none focus-visible:ring-2",
                          selected
                            ? "border-brand ring-brand/25 ring-1"
                            : "border-border hover:border-foreground/30 hover:bg-accent/40",
                        )}
                      >
                        <div className="flex items-center justify-between gap-2">
                          <ProviderMark option={option} size="sm" />
                          {selected && (
                            <span className="bg-brand text-brand-foreground flex size-4 shrink-0 items-center justify-center rounded-full">
                              <Check className="size-2.5" aria-hidden="true" />
                            </span>
                          )}
                        </div>
                        <div className="space-y-0.5">
                          <div className="text-sm font-semibold">{option.label}</div>
                          <div className="text-foreground/70 text-xs">
                            {option.detected
                              ? "Saved key"
                              : supportsSubscription
                                ? "Subscription or key"
                                : "API key"}
                          </div>
                        </div>
                      </button>
                    );
                  })}
                </div>

                {moreApiOptions.length > 0 && !showMoreProviders && (
                  <div>
                    <button
                      type="button"
                      data-slot="onboarding-more-providers"
                      data-plain="true"
                      onClick={() => setShowMoreProviders(true)}
                      className="text-foreground/75 hover:text-foreground cursor-pointer text-sm underline underline-offset-4 transition-colors"
                    >
                      More providers ({moreApiOptions.map((o) => o.label).join(", ")})
                    </button>
                  </div>
                )}

                {activeOption && (
                  <Card
                    className="min-w-0 gap-3.5 overflow-hidden p-4 shadow-xs"
                    data-slot={
                      activeOption.kind === "cli"
                        ? "onboarding-subscription-setup"
                        : "onboarding-api-key-card"
                    }
                  >
                    {/* Connection mode switch for providers that support both Subscription and API key */}
                    {pairedCliOption && pairedApiOption && (
                      <div
                        role="tablist"
                        aria-label={`How to connect ${activeOption.providerName}`}
                        className="bg-muted/70 border-border grid grid-cols-2 gap-1 rounded-lg border p-1"
                      >
                        <button
                          type="button"
                          role="tab"
                          data-slot="onboarding-mode-subscription"
                          data-plain="true"
                          aria-selected={activeOption.kind === "cli"}
                          onClick={() => selectOption(pairedCliOption)}
                          className={cn(
                            "cursor-pointer rounded-md px-3 py-1.5 text-xs font-medium transition-colors",
                            activeOption.kind === "cli"
                              ? "bg-card text-foreground shadow-xs"
                              : "text-foreground/70 hover:text-foreground",
                          )}
                        >
                          Subscription
                        </button>
                        <button
                          type="button"
                          role="tab"
                          data-slot="onboarding-mode-api"
                          data-plain="true"
                          aria-selected={activeOption.kind === "api"}
                          onClick={() => selectOption(pairedApiOption)}
                          className={cn(
                            "cursor-pointer rounded-md px-3 py-1.5 text-xs font-medium transition-colors",
                            activeOption.kind === "api"
                              ? "bg-card text-foreground shadow-xs"
                              : "text-foreground/70 hover:text-foreground",
                          )}
                        >
                          API key
                        </button>
                      </div>
                    )}

                    {/* API key mode */}
                    {requiredSecret && (
                      <div className="space-y-2.5">
                        <div className="flex items-center justify-between gap-2">
                          <label className="text-sm font-medium" htmlFor="onb-secret">
                            {requiredSecret.label}
                          </label>
                          {requiredSecretStored && !replaceSavedKey && (
                            <button
                              type="button"
                              data-plain="true"
                              onClick={() => setReplaceSavedKey(true)}
                              className="text-foreground/75 hover:text-foreground cursor-pointer text-xs underline underline-offset-4"
                            >
                              Replace key
                            </button>
                          )}
                        </div>
                        {showPrimaryKeyInput ? (
                          <>
                            <Input
                              id="onb-secret"
                              type="password"
                              autoComplete="off"
                              autoFocus
                              value={apiKey}
                              onChange={(e) => setApiKey(e.target.value)}
                              placeholder={requiredSecret.placeholder || "Paste key…"}
                            />
                            {requiredSecret.hint && (
                              <p className="text-foreground/75 text-[13px]">
                                {requiredSecret.hint}
                              </p>
                            )}
                          </>
                        ) : (
                          <p className="text-foreground/80 text-[13px]">
                            Saved key on this computer — nothing to enter.
                          </p>
                        )}
                        <p className="text-foreground/70 text-[13px]">{activeOption.blurb}</p>
                      </div>
                    )}

                    {/* Inline 2-step subscription flow (Step 1 install -> Step 2 sign-in right inside the same card) */}
                    {activeOption.kind === "cli" && activeOption.subscriptionSetup && (
                      <div className="space-y-3">
                        <p className="text-foreground/70 text-[13px] leading-relaxed">
                          {activeOption.accountEmail
                            ? activeOption.blurb
                            : `Uses your ${activeOption.subscriptionSetup.planSummary} via ${activeOption.subscriptionSetup.toolName}. Usage counts toward your plan limits.`}
                        </p>
                        {activeOption.cliInstalled ? (
                          <>
                            <div
                              data-slot="onboarding-cli-installed"
                              className="text-foreground flex items-center justify-between gap-2 text-sm font-medium"
                            >
                              <span>1. {activeOption.subscriptionSetup.toolName} installed</span>
                              <Check
                                data-slot="onboarding-cli-installed-check"
                                className="size-4 shrink-0 text-emerald-500"
                                aria-hidden="true"
                              />
                            </div>
                            {renderSubscriptionSignInStep(activeOption, { inlineStep: true })}
                          </>
                        ) : (
                          renderSubscriptionInstallStep(activeOption)
                        )}
                      </div>
                    )}
                  </Card>
                )}

                {activeOption && cliMissing ? (
                  renderCheckForToolButton(activeOption)
                ) : (
                  <>
                    <Button
                      type="submit"
                      size="lg"
                      data-slot="onboarding-continue"
                      className="w-full min-w-0 overflow-hidden"
                      disabled={saving || !activeOption}
                      disabledReason={saving ? "Saving setup…" : "Choose a provider to continue."}
                    >
                      {saving ? (
                        <LoaderCircle className="size-4 animate-spin" aria-hidden="true" />
                      ) : (
                        <>
                          <span className="truncate">
                            {activeOption
                              ? `Continue with ${activeOption.label.length > 28 ? activeOption.providerName : activeOption.label}`
                              : "Continue"}
                          </span>
                          <ArrowRight className="size-4 shrink-0" aria-hidden="true" />
                        </>
                      )}
                    </Button>
                    {activeOption && (
                      <div>
                        <button
                          type="button"
                          data-slot="onboarding-open-step2"
                          data-plain="true"
                          onClick={openStepTwoPrestep}
                          className="text-foreground/75 hover:text-foreground inline-flex cursor-pointer items-center gap-1 text-xs font-medium transition-colors"
                        >
                          <span>Model, permissions, or API server (Bedrock, custom URL)</span>
                          <ChevronRight className="size-3.5" aria-hidden="true" />
                        </button>
                      </div>
                    )}
                  </>
                )}
              </div>
            )}

            {/* Step 1 secondary action in Hero mode: provider switcher */}
            {wizardStep === 1 && showSingleHeroMode && (
              <div className="space-y-3">
                <div>
                  <button
                    type="button"
                    data-slot="onboarding-switch-provider"
                    data-plain="true"
                    aria-expanded={showSwitchProvider}
                    onClick={() => setShowSwitchProvider((prev) => !prev)}
                    className="text-foreground/80 hover:text-foreground inline-flex cursor-pointer items-center gap-1 text-sm font-medium transition-colors"
                  >
                    <span>Use a different provider</span>
                    {showSwitchProvider ? (
                      <ChevronDown className="size-4" aria-hidden="true" />
                    ) : (
                      <ChevronRight className="size-4" aria-hidden="true" />
                    )}
                  </button>
                </div>

                {showSwitchProvider && (
                  <Card
                    className="min-w-0 gap-4 overflow-hidden p-4 shadow-xs"
                    data-slot="onboarding-provider-switcher"
                  >
                    {readyAccounts.length > 0 && (
                      <div className="min-w-0 space-y-2">
                        <p className="text-foreground/70 text-xs font-medium">
                          Accounts on this computer
                        </p>
                        <div className="flex max-h-72 flex-col gap-2 overflow-y-auto">
                          {readyAccounts.map((option) => {
                            const selected = option.id === activeOption?.id;
                            const details = formatAccountIdentityParts(option).slice(1).join(" · ");
                            return (
                              <button
                                key={option.id}
                                type="button"
                                title={option.label}
                                data-slot="onboarding-option"
                                data-option-id={option.id}
                                data-kind={option.kind}
                                data-detected="true"
                                data-plain="true"
                                aria-pressed={selected}
                                onClick={() => selectOption(option)}
                                className={cn(
                                  "flex w-full min-w-0 shrink-0 cursor-pointer items-center justify-between gap-3 rounded-lg border px-3 py-2.5 text-left transition-colors",
                                  selected
                                    ? "border-brand bg-brand/[0.06]"
                                    : "border-border hover:border-foreground/30 hover:bg-accent/40",
                                )}
                              >
                                <div className="flex min-w-0 flex-1 items-center gap-2.5">
                                  <ProviderMark option={option} size="sm" />
                                  <div className="min-w-0 flex-1">
                                    <div className="truncate text-sm font-medium">
                                      {option.label}
                                    </div>
                                    <div className="text-foreground/70 truncate text-xs">
                                      {details || option.sourceLabel}
                                    </div>
                                  </div>
                                </div>
                                {selected && (
                                  <Check
                                    className="text-brand size-4 shrink-0"
                                    aria-hidden="true"
                                  />
                                )}
                              </button>
                            );
                          })}
                        </div>
                      </div>
                    )}

                    {undetectedCliOptions.length > 0 && (
                      <div className="min-w-0 space-y-2">
                        <p className="text-foreground/70 text-xs font-medium">
                          Set up another subscription
                        </p>
                        <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
                          {undetectedCliOptions.map((option) => {
                            const selected = option.id === activeOption?.id;
                            return (
                              <button
                                key={option.id}
                                type="button"
                                title={option.label}
                                data-slot="onboarding-option"
                                data-option-id={option.id}
                                data-kind={option.kind}
                                data-detected="false"
                                data-plain="true"
                                aria-pressed={selected}
                                onClick={() => selectOption(option)}
                                className={cn(
                                  "flex w-full min-w-0 cursor-pointer items-center justify-between gap-2 rounded-lg border px-2.5 py-2 text-left text-xs transition-colors",
                                  selected
                                    ? "border-brand bg-brand/[0.06] font-medium"
                                    : "border-border hover:border-foreground/30 hover:bg-accent/40",
                                )}
                              >
                                <span className="flex min-w-0 flex-1 items-center gap-2">
                                  <ProviderMark option={option} size="sm" />
                                  <span className="truncate">{option.label}</span>
                                </span>
                                {selected && (
                                  <Check
                                    className="text-brand size-3.5 shrink-0"
                                    aria-hidden="true"
                                  />
                                )}
                              </button>
                            );
                          })}
                        </div>
                      </div>
                    )}

                    <div className="min-w-0 space-y-2">
                      <p className="text-foreground/70 text-xs font-medium">
                        Connect with an API key
                      </p>
                      <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
                        {apiOptions.map((option) => {
                          const selected = option.id === activeOption?.id;
                          return (
                            <button
                              key={option.id}
                              type="button"
                              title={option.label}
                              data-slot="onboarding-option"
                              data-option-id={option.id}
                              data-kind={option.kind}
                              data-detected={option.detected ? "true" : "false"}
                              data-plain="true"
                              aria-pressed={selected}
                              onClick={() => selectOption(option)}
                              className={cn(
                                "flex w-full min-w-0 cursor-pointer items-center justify-between gap-2 rounded-lg border px-2.5 py-2 text-left text-xs transition-colors",
                                selected
                                  ? "border-brand bg-brand/[0.06] font-medium"
                                  : "border-border hover:border-foreground/30 hover:bg-accent/40",
                              )}
                            >
                              <span className="flex min-w-0 flex-1 items-center gap-2">
                                <ProviderMark option={option} size="sm" />
                                <span className="truncate">{option.label}</span>
                              </span>
                              {selected && (
                                <Check
                                  className="text-brand size-3.5 shrink-0"
                                  aria-hidden="true"
                                />
                              )}
                            </button>
                          );
                        })}
                      </div>
                    </div>
                    <div className="border-t pt-3">
                      <button
                        type="button"
                        data-slot="onboarding-open-step2"
                        data-plain="true"
                        onClick={openStepTwoPrestep}
                        className="text-foreground/80 hover:text-foreground inline-flex cursor-pointer items-center gap-1 text-xs font-medium transition-colors"
                      >
                        <span>Model, permissions, or API server (Bedrock, custom URL)</span>
                        <ChevronRight className="size-3.5" aria-hidden="true" />
                      </button>
                    </div>
                  </Card>
                )}
              </div>
            )}
          </form>

          <footer className="border-border space-y-1.5 border-t pt-4">
            <p
              data-slot="onboarding-data-flow"
              className="text-foreground/75 text-[13px] leading-relaxed"
            >
              {formatDataFlowNotice(activeOption, apiServer.mode)}
            </p>
            {isCreating && (
              <p
                data-slot="onboarding-defer-note"
                className="text-foreground/65 text-[13px] leading-relaxed"
              >
                If you set up later, you can still browse ADI, but agents and chat won&apos;t run
                until you connect a provider.
              </p>
            )}
          </footer>
        </main>
      )}
    </div>
  );
}

import { useEffect, useMemo, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate, useSearchParams } from "react-router-dom";

import { agentsKey, loadAgents } from "../../lib/agents";
import { chatQueryKeys } from "../../lib/app-chat-queries";
import { llmBackendsKey, loadLlmBackends } from "../../lib/llm-backends";
import {
  applyApiServerConfig,
  buildOnboardingOptions,
  buildOnboardingSaveBody,
  cacheOnboardingAgents,
  cacheOnboardingBackends,
  cacheOnboardingSecrets,
  DEFAULT_API_SERVER_CONFIG,
  formatAccountIdentityParts,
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
  type OnboardingOption,
} from "../../lib/onboarding";
import { loadSecrets, secretsKey } from "../../lib/secrets";
import { settingsRequest } from "../../lib/settings-api";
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
} from "../../lib/software";

export function useOnboardingSetup() {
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
  const [customRuntime, setCustomRuntime] = useState<string>("");
  const [modelOverride, setModelOverride] = useState<string>("");
  const [autonomyValue, setAutonomyValue] = useState<string>("");
  const [apiKey, setApiKey] = useState<string>("");
  const [oauthToken, setOauthToken] = useState<string>("");
  const [replaceSavedKey, setReplaceSavedKey] = useState(false);
  const [systemPrompt, setSystemPrompt] = useState<string>("");
  const [wizardStep, setWizardStep] = useState<1 | 2>(1);
  const [apiServer, setApiServer] = useState<ApiServerConfig>(DEFAULT_API_SERVER_CONFIG);
  const [seededFor, setSeededFor] = useState<string | null>(null);
  const [rescanning, setRescanning] = useState(false);
  const [rescanNotice, setRescanNotice] = useState<string | null>(null);
  const [installingCategory, setInstallingCategory] = useState<string | null>(null);
  const [showManualInstall, setShowManualInstall] = useState(false);
  const [installedDuringSetup, setInstalledDuringSetup] = useState(false);
  const [authStatus, setAuthStatus] = useState<SoftwareAuthStatus | null>(null);
  const [authCode, setAuthCode] = useState("");
  const [authSubmitting, setAuthSubmitting] = useState(false);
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

  function retryBackgroundAuth(category: string) {
    autoAuthStartedFor.current = category;
    void beginBackgroundAuth(category);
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

  function stopAutoAuth() {
    if (autoAuthStartedFor.current) {
      const prev = autoAuthStartedFor.current;
      autoAuthStartedFor.current = null;
      void cancelSoftwareAuth(prev).catch(() => {});
    }
  }

  function openStepTwoPrestep() {
    setError(null);
    if (!validateStepOne()) return;
    stopAutoAuth();
    setWizardStep(2);
  }

  function skipClaudeOauthToServerStep() {
    setError(null);
    stopAutoAuth();
    setApiServer((prev) => (prev.mode === "default" ? { ...prev, mode: "bedrock" } : prev));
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

  return {
    reconfigureName,
    metaQuery,
    agentsQuery,
    meta,
    targetAgent,
    targetName,
    isCreating,
    initialDataPending,
    storedSecrets,
    readyAccounts,
    cliOptions,
    undetectedCliOptions,
    apiOptions,
    featuredApiOptions,
    moreApiOptions,
    activeOption,
    pairedCliOption,
    pairedApiOption,
    requiredSecret,
    optionalSecret,
    oauthTokenSecret,
    requiredSecretStored,
    oauthTokenStored,
    showPrimaryKeyInput,
    cliMissing,
    showSingleHeroMode,
    inInlineSubscriptionFlow,
    autonomyFieldSpec,
    heading,
    activeIdentityParts,
    modelOverride,
    setModelOverride,
    autonomyValue,
    setAutonomyValue,
    apiKey,
    setApiKey,
    oauthToken,
    setOauthToken,
    replaceSavedKey,
    setReplaceSavedKey,
    systemPrompt,
    setSystemPrompt,
    wizardStep,
    setWizardStep,
    apiServer,
    setApiServer,
    rescanning,
    rescanNotice,
    installingCategory,
    showManualInstall,
    setShowManualInstall,
    installedDuringSetup,
    authStatus,
    authCode,
    setAuthCode,
    authSubmitting,
    showManualOauthToken,
    setShowManualOauthToken,
    showManualLoginCmd,
    setShowManualLoginCmd,
    saving,
    error,
    setError,
    selectOption,
    handleRescan,
    handleInstallTool,
    retryBackgroundAuth,
    handleSubmitAuthCode,
    openStepTwoPrestep,
    skipClaudeOauthToServerStep,
    handleSubmit,
  };
}

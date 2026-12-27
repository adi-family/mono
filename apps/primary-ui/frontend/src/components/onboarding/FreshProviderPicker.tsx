import { useState } from "react";
import { ArrowRight, Check, ChevronRight, LoaderCircle } from "lucide-react";

import { Button, Card, Input, cn } from "@design-system/ui";

import type { AgentSetupSecret, OnboardingOption } from "../../lib/onboarding";
import type { SoftwareAuthStatus } from "../../lib/software";
import { CheckForToolButton, ProviderMark } from "./OnboardingPrimitives";
import { SubscriptionInstallStep } from "./SubscriptionInstallStep";
import { SubscriptionSignInStep } from "./SubscriptionSignInStep";

export function FreshProviderPicker({
  activeOption,
  cliOptions,
  apiOptions,
  featuredApiOptions,
  moreApiOptions,
  pairedCliOption,
  pairedApiOption,
  requiredSecret,
  requiredSecretStored,
  replaceSavedKey,
  showPrimaryKeyInput,
  apiKey,
  onApiKeyChange,
  onReplaceSavedKey,
  oauthTokenSecret,
  oauthTokenStored,
  oauthToken,
  onOauthTokenChange,
  cliMissing,
  saving,
  installingCategory,
  rescanning,
  showManualInstall,
  rescanNotice,
  onInstallTool,
  onToggleManualInstall,
  onRescan,
  authStatus,
  authCode,
  onAuthCodeChange,
  authSubmitting,
  showManualOauthToken,
  onToggleManualOauthToken,
  showManualLoginCmd,
  onToggleManualLoginCmd,
  onRetryBackgroundAuth,
  onSubmitAuthCode,
  onSkipClaudeOauthToServerStep,
  onSelectOption,
  onOpenStepTwo,
}: {
  activeOption: OnboardingOption | null;
  cliOptions: readonly OnboardingOption[];
  apiOptions: readonly OnboardingOption[];
  featuredApiOptions: readonly OnboardingOption[];
  moreApiOptions: readonly OnboardingOption[];
  pairedCliOption: OnboardingOption | null;
  pairedApiOption: OnboardingOption | null;
  requiredSecret: AgentSetupSecret | null;
  requiredSecretStored: boolean;
  replaceSavedKey: boolean;
  showPrimaryKeyInput: boolean;
  apiKey: string;
  onApiKeyChange: (next: string) => void;
  onReplaceSavedKey: () => void;
  oauthTokenSecret: AgentSetupSecret | null;
  oauthTokenStored: boolean;
  oauthToken: string;
  onOauthTokenChange: (next: string) => void;
  cliMissing: boolean;
  saving: boolean;
  installingCategory: string | null;
  rescanning: boolean;
  showManualInstall: boolean;
  rescanNotice: string | null;
  onInstallTool: (category: string) => void;
  onToggleManualInstall: () => void;
  onRescan: () => void;
  authStatus: SoftwareAuthStatus | null;
  authCode: string;
  onAuthCodeChange: (next: string) => void;
  authSubmitting: boolean;
  showManualOauthToken: boolean;
  onToggleManualOauthToken: () => void;
  showManualLoginCmd: boolean;
  onToggleManualLoginCmd: () => void;
  onRetryBackgroundAuth: (category: string) => void;
  onSubmitAuthCode: (category: string) => void;
  onSkipClaudeOauthToServerStep: () => void;
  onSelectOption: (option: OnboardingOption) => void;
  onOpenStepTwo: () => void;
}) {
  const [showMoreProviders, setShowMoreProviders] = useState(false);
  const visibleApiChoices = showMoreProviders ? apiOptions : featuredApiOptions;

  return (
    <div className="space-y-4">
      <div className="grid gap-2.5 sm:grid-cols-3">
        {visibleApiChoices.map((option) => {
          const pairedCli = cliOptions.find((c) => c.providerName === option.providerName);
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
                onSelectOption(activeOption?.kind === "cli" && pairedCli ? pairedCli : option)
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
                onClick={() => onSelectOption(pairedCliOption)}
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
                onClick={() => onSelectOption(pairedApiOption)}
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
                    onClick={onReplaceSavedKey}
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
                    onChange={(e) => onApiKeyChange(e.target.value)}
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
                  <SubscriptionSignInStep
                    option={activeOption}
                    inlineStep
                    oauthTokenSecret={oauthTokenSecret}
                    oauthTokenStored={oauthTokenStored}
                    oauthToken={oauthToken}
                    onOauthTokenChange={onOauthTokenChange}
                    authStatus={authStatus}
                    authCode={authCode}
                    onAuthCodeChange={onAuthCodeChange}
                    authSubmitting={authSubmitting}
                    rescanning={rescanning}
                    showManualOauthToken={showManualOauthToken}
                    onToggleManualOauthToken={onToggleManualOauthToken}
                    showManualLoginCmd={showManualLoginCmd}
                    onToggleManualLoginCmd={onToggleManualLoginCmd}
                    onRescan={onRescan}
                    onRetryBackgroundAuth={onRetryBackgroundAuth}
                    onSubmitAuthCode={onSubmitAuthCode}
                    onSkipClaudeOauthToServerStep={onSkipClaudeOauthToServerStep}
                  />
                </>
              ) : (
                <SubscriptionInstallStep
                  option={activeOption}
                  installingCategory={installingCategory}
                  rescanning={rescanning}
                  showManualInstall={showManualInstall}
                  rescanNotice={rescanNotice}
                  onInstallTool={onInstallTool}
                  onToggleManualInstall={onToggleManualInstall}
                />
              )}
            </div>
          )}
        </Card>
      )}

      {activeOption && cliMissing ? (
        <CheckForToolButton
          option={activeOption}
          rescanning={rescanning}
          installingCategory={installingCategory}
          onRescan={onRescan}
        />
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
                onClick={onOpenStepTwo}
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
  );
}

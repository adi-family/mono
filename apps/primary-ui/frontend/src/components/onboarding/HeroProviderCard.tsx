import { Fragment, useState } from "react";
import { ArrowRight, ChevronDown, ChevronRight, LoaderCircle } from "lucide-react";

import { Button, Card, Input, cn } from "@design-system/ui";

import type { AgentSetupSecret, OnboardingOption } from "../../lib/onboarding";
import type { SoftwareAuthStatus } from "../../lib/software";
import { CheckForToolButton, ProviderMark } from "./OnboardingPrimitives";
import { SubscriptionInstallStep } from "./SubscriptionInstallStep";
import { SubscriptionSignInStep } from "./SubscriptionSignInStep";

export function HeroProviderCard({
  activeOption,
  activeIdentityParts,
  isCreating,
  saving,
  cliMissing,
  installedDuringSetup,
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
}: {
  activeOption: OnboardingOption;
  activeIdentityParts: readonly string[];
  isCreating: boolean;
  saving: boolean;
  cliMissing: boolean;
  installedDuringSetup: boolean;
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
}) {
  const [showHeroOauthInput, setShowHeroOauthInput] = useState(false);

  return (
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
                        idx === 0 ? "font-semibold" : "text-foreground/85 break-all font-normal",
                      )}
                    >
                      {part}
                    </span>
                  </Fragment>
                ))}
              </div>
            )}
          </div>
          <p className="text-foreground/75 text-[13px] leading-relaxed">{activeOption.blurb}</p>
        </div>
      </div>

      {/* Step 1 of 2: Install tool when user picked a subscription not installed yet */}
      {activeOption.kind === "cli" &&
        !activeOption.cliInstalled &&
        activeOption.subscriptionSetup && (
          <div className="border-t pt-4" data-slot="onboarding-subscription-setup">
            <SubscriptionInstallStep
              option={activeOption}
              installingCategory={installingCategory}
              rescanning={rescanning}
              showManualInstall={showManualInstall}
              rescanNotice={rescanNotice}
              onInstallTool={onInstallTool}
              onToggleManualInstall={onToggleManualInstall}
            />
          </div>
        )}

      {/* Step 2 of 2: Sign-in & headless OAuth token right after installing during setup */}
      {activeOption.kind === "cli" &&
        activeOption.cliInstalled &&
        installedDuringSetup &&
        !activeOption.accountEmail && (
          <SubscriptionSignInStep
            option={activeOption}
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
        )}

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
                  <span>Running on a server without a browser? Paste a Claude OAuth token</span>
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
                      onChange={(e) => onOauthTokenChange(e.target.value)}
                      placeholder={oauthTokenSecret.placeholder || "sk-ant-oat01-…"}
                    />
                    {oauthTokenSecret.hint && (
                      <p className="text-foreground/75 text-xs">{oauthTokenSecret.hint}</p>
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
                onClick={onReplaceSavedKey}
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
        </div>
      )}

      {cliMissing ? (
        <CheckForToolButton
          option={activeOption}
          rescanning={rescanning}
          installingCategory={installingCategory}
          onRescan={onRescan}
        />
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
  );
}

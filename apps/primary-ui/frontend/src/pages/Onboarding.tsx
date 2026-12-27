import { ArrowLeft } from "lucide-react";
import { Link } from "react-router-dom";

import { Button, Card } from "@design-system/ui";

import { AdiLogo } from "../components/AdiLogo";
import { PageLoader } from "../components/PageLoader";
import { FreshProviderPicker } from "../components/onboarding/FreshProviderPicker";
import { HeroProviderCard } from "../components/onboarding/HeroProviderCard";
import { ProviderSwitcherSection } from "../components/onboarding/ProviderSwitcherSection";
import { StepTwoConfigureCard } from "../components/onboarding/StepTwoConfigureCard";
import { useOnboardingSetup } from "../components/onboarding/useOnboardingSetup";
import { formatDataFlowNotice } from "../lib/onboarding";

export function Onboarding() {
  const setup = useOnboardingSetup();
  const {
    reconfigureName,
    metaQuery,
    agentsQuery,
    meta,
    targetAgent,
    targetName,
    isCreating,
    initialDataPending,
    activeOption,
    wizardStep,
    showSingleHeroMode,
    inInlineSubscriptionFlow,
    heading,
    error,
  } = setup;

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
          <PageLoader label="Preparing setup…" />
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
                      setup.setError(null);
                      setup.setWizardStep(1);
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

          <form onSubmit={(e) => void setup.handleSubmit(e)} className="space-y-4">
            {wizardStep === 2 && activeOption && (
              <StepTwoConfigureCard
                activeOption={activeOption}
                activeIdentityParts={setup.activeIdentityParts}
                isCreating={isCreating}
                saving={setup.saving}
                modelOverride={setup.modelOverride}
                onModelOverrideChange={setup.setModelOverride}
                autonomyFieldSpec={setup.autonomyFieldSpec}
                autonomyValue={setup.autonomyValue}
                onAutonomyValueChange={setup.setAutonomyValue}
                apiServer={setup.apiServer}
                onApiServerChange={setup.setApiServer}
                optionalSecret={setup.optionalSecret}
                storedSecrets={setup.storedSecrets}
                apiKey={setup.apiKey}
                onApiKeyChange={setup.setApiKey}
                systemPrompt={setup.systemPrompt}
                onSystemPromptChange={setup.setSystemPrompt}
                onClearError={() => setup.setError(null)}
                onBackToStepOne={() => {
                  setup.setError(null);
                  setup.setWizardStep(1);
                }}
              />
            )}

            {wizardStep === 1 && showSingleHeroMode && activeOption && (
              <HeroProviderCard
                activeOption={activeOption}
                activeIdentityParts={setup.activeIdentityParts}
                isCreating={isCreating}
                saving={setup.saving}
                cliMissing={setup.cliMissing}
                installedDuringSetup={setup.installedDuringSetup}
                requiredSecret={setup.requiredSecret}
                requiredSecretStored={setup.requiredSecretStored}
                replaceSavedKey={setup.replaceSavedKey}
                showPrimaryKeyInput={setup.showPrimaryKeyInput}
                apiKey={setup.apiKey}
                onApiKeyChange={setup.setApiKey}
                onReplaceSavedKey={() => setup.setReplaceSavedKey(true)}
                oauthTokenSecret={setup.oauthTokenSecret}
                oauthTokenStored={setup.oauthTokenStored}
                oauthToken={setup.oauthToken}
                onOauthTokenChange={setup.setOauthToken}
                installingCategory={setup.installingCategory}
                rescanning={setup.rescanning}
                showManualInstall={setup.showManualInstall}
                rescanNotice={setup.rescanNotice}
                onInstallTool={(cat) => void setup.handleInstallTool(cat)}
                onToggleManualInstall={() => setup.setShowManualInstall((prev) => !prev)}
                onRescan={() => void setup.handleRescan()}
                authStatus={setup.authStatus}
                authCode={setup.authCode}
                onAuthCodeChange={setup.setAuthCode}
                authSubmitting={setup.authSubmitting}
                showManualOauthToken={setup.showManualOauthToken}
                onToggleManualOauthToken={() => setup.setShowManualOauthToken((prev) => !prev)}
                showManualLoginCmd={setup.showManualLoginCmd}
                onToggleManualLoginCmd={() => setup.setShowManualLoginCmd((prev) => !prev)}
                onRetryBackgroundAuth={setup.retryBackgroundAuth}
                onSubmitAuthCode={(cat) => void setup.handleSubmitAuthCode(cat)}
                onSkipClaudeOauthToServerStep={setup.skipClaudeOauthToServerStep}
              />
            )}

            {wizardStep === 1 && !showSingleHeroMode && (
              <FreshProviderPicker
                activeOption={activeOption}
                cliOptions={setup.cliOptions}
                apiOptions={setup.apiOptions}
                featuredApiOptions={setup.featuredApiOptions}
                moreApiOptions={setup.moreApiOptions}
                pairedCliOption={setup.pairedCliOption}
                pairedApiOption={setup.pairedApiOption}
                requiredSecret={setup.requiredSecret}
                requiredSecretStored={setup.requiredSecretStored}
                replaceSavedKey={setup.replaceSavedKey}
                showPrimaryKeyInput={setup.showPrimaryKeyInput}
                apiKey={setup.apiKey}
                onApiKeyChange={setup.setApiKey}
                onReplaceSavedKey={() => setup.setReplaceSavedKey(true)}
                oauthTokenSecret={setup.oauthTokenSecret}
                oauthTokenStored={setup.oauthTokenStored}
                oauthToken={setup.oauthToken}
                onOauthTokenChange={setup.setOauthToken}
                cliMissing={setup.cliMissing}
                saving={setup.saving}
                installingCategory={setup.installingCategory}
                rescanning={setup.rescanning}
                showManualInstall={setup.showManualInstall}
                rescanNotice={setup.rescanNotice}
                onInstallTool={(cat) => void setup.handleInstallTool(cat)}
                onToggleManualInstall={() => setup.setShowManualInstall((prev) => !prev)}
                onRescan={() => void setup.handleRescan()}
                authStatus={setup.authStatus}
                authCode={setup.authCode}
                onAuthCodeChange={setup.setAuthCode}
                authSubmitting={setup.authSubmitting}
                showManualOauthToken={setup.showManualOauthToken}
                onToggleManualOauthToken={() => setup.setShowManualOauthToken((prev) => !prev)}
                showManualLoginCmd={setup.showManualLoginCmd}
                onToggleManualLoginCmd={() => setup.setShowManualLoginCmd((prev) => !prev)}
                onRetryBackgroundAuth={setup.retryBackgroundAuth}
                onSubmitAuthCode={(cat) => void setup.handleSubmitAuthCode(cat)}
                onSkipClaudeOauthToServerStep={setup.skipClaudeOauthToServerStep}
                onSelectOption={setup.selectOption}
                onOpenStepTwo={setup.openStepTwoPrestep}
              />
            )}

            {wizardStep === 1 && showSingleHeroMode && (
              <ProviderSwitcherSection
                activeOption={activeOption}
                readyAccounts={setup.readyAccounts}
                undetectedCliOptions={setup.undetectedCliOptions}
                apiOptions={setup.apiOptions}
                onSelectOption={setup.selectOption}
                onOpenStepTwo={setup.openStepTwoPrestep}
              />
            )}
          </form>

          <footer className="border-border space-y-1.5 border-t pt-4">
            <p
              data-slot="onboarding-data-flow"
              className="text-foreground/75 text-[13px] leading-relaxed"
            >
              {formatDataFlowNotice(activeOption, setup.apiServer.mode)}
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

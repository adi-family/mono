import { useState } from "react";
import {
  ArrowRight,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  ExternalLink,
  LoaderCircle,
  RefreshCw,
} from "lucide-react";

import { Button, Input, cn } from "@design-system/ui";

import {
  formatAccountIdentityParts,
  type AgentSetupSecret,
  type OnboardingOption,
} from "../../lib/onboarding";
import type { SoftwareAuthStatus } from "../../lib/software";
import { CopyCommand } from "./OnboardingPrimitives";

export function SubscriptionSignInStep({
  option,
  inlineStep = false,
  oauthTokenSecret,
  oauthTokenStored,
  oauthToken,
  onOauthTokenChange,
  authStatus,
  authCode,
  onAuthCodeChange,
  authSubmitting,
  rescanning,
  showManualOauthToken,
  onToggleManualOauthToken,
  showManualLoginCmd,
  onToggleManualLoginCmd,
  onRescan,
  onRetryBackgroundAuth,
  onSubmitAuthCode,
  onSkipClaudeOauthToServerStep,
}: {
  option: OnboardingOption;
  inlineStep?: boolean;
  oauthTokenSecret: AgentSetupSecret | null;
  oauthTokenStored: boolean;
  oauthToken: string;
  onOauthTokenChange: (next: string) => void;
  authStatus: SoftwareAuthStatus | null;
  authCode: string;
  onAuthCodeChange: (next: string) => void;
  authSubmitting: boolean;
  rescanning: boolean;
  showManualOauthToken: boolean;
  onToggleManualOauthToken: () => void;
  showManualLoginCmd: boolean;
  onToggleManualLoginCmd: () => void;
  onRescan: () => void;
  onRetryBackgroundAuth: (category: string) => void;
  onSubmitAuthCode: (category: string) => void;
  onSkipClaudeOauthToServerStep: () => void;
}) {
  const [authLinkCopied, setAuthLinkCopied] = useState(false);
  const [deviceCodeCopied, setDeviceCodeCopied] = useState(false);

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
              onClick={onRescan}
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
              onClick={() => onRetryBackgroundAuth(category)}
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
              onClick={onRescan}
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
              onClick={onRescan}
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
                  onClick={() => onRetryBackgroundAuth(category)}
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
                      onChange={(e) => onAuthCodeChange(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") {
                          e.preventDefault();
                          onSubmitAuthCode(category);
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
                      onClick={() => onSubmitAuthCode(category)}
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
                  <p role="status" className="text-foreground/70 flex items-center gap-1.5 text-xs">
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
                onClick={onToggleManualOauthToken}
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
                    onChange={(e) => onOauthTokenChange(e.target.value)}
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
                  onClick={onSkipClaudeOauthToServerStep}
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
                onClick={onToggleManualLoginCmd}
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
              onClick={onRescan}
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

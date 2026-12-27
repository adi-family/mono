import { useState } from "react";
import { Check, ChevronDown, ChevronRight } from "lucide-react";

import { Card, cn } from "@design-system/ui";

import { formatAccountIdentityParts, type OnboardingOption } from "../../lib/onboarding";
import { ProviderMark } from "./OnboardingPrimitives";

export function ProviderSwitcherSection({
  activeOption,
  readyAccounts,
  undetectedCliOptions,
  apiOptions,
  onSelectOption,
  onOpenStepTwo,
}: {
  activeOption: OnboardingOption | null;
  readyAccounts: readonly OnboardingOption[];
  undetectedCliOptions: readonly OnboardingOption[];
  apiOptions: readonly OnboardingOption[];
  onSelectOption: (option: OnboardingOption) => void;
  onOpenStepTwo: () => void;
}) {
  const [showSwitchProvider, setShowSwitchProvider] = useState(false);

  return (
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
              <p className="text-foreground/70 text-xs font-medium">Accounts on this computer</p>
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
                      onClick={() => onSelectOption(option)}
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
                          <div className="truncate text-sm font-medium">{option.label}</div>
                          <div className="text-foreground/70 truncate text-xs">
                            {details || option.sourceLabel}
                          </div>
                        </div>
                      </div>
                      {selected && (
                        <Check className="text-brand size-4 shrink-0" aria-hidden="true" />
                      )}
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          {undetectedCliOptions.length > 0 && (
            <div className="min-w-0 space-y-2">
              <p className="text-foreground/70 text-xs font-medium">Set up another subscription</p>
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
                      onClick={() => onSelectOption(option)}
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
                        <Check className="text-brand size-3.5 shrink-0" aria-hidden="true" />
                      )}
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          <div className="min-w-0 space-y-2">
            <p className="text-foreground/70 text-xs font-medium">Connect with an API key</p>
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
                    onClick={() => onSelectOption(option)}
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
                      <Check className="text-brand size-3.5 shrink-0" aria-hidden="true" />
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
              onClick={onOpenStepTwo}
              className="text-foreground/80 hover:text-foreground inline-flex cursor-pointer items-center gap-1 text-xs font-medium transition-colors"
            >
              <span>Model, permissions, or API server (Bedrock, custom URL)</span>
              <ChevronRight className="size-3.5" aria-hidden="true" />
            </button>
          </div>
        </Card>
      )}
    </div>
  );
}

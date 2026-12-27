import { ChevronDown, ChevronRight, Download, LoaderCircle } from "lucide-react";

import { Button } from "@design-system/ui";

import type { OnboardingOption } from "../../lib/onboarding";
import { CopyCommand } from "./OnboardingPrimitives";

export function SubscriptionInstallStep({
  option,
  installingCategory,
  rescanning,
  showManualInstall,
  rescanNotice,
  onInstallTool,
  onToggleManualInstall,
}: {
  option: OnboardingOption;
  installingCategory: string | null;
  rescanning: boolean;
  showManualInstall: boolean;
  rescanNotice: string | null;
  onInstallTool: (category: string) => void;
  onToggleManualInstall: () => void;
}) {
  const setup = option.subscriptionSetup;
  if (!setup) return null;
  const isInstallingThis = installingCategory === setup.softwareCategory;

  return (
    <div className="space-y-3">
      <div className="space-y-1">
        <p className="text-foreground text-sm font-medium">{setup.toolName} is not installed yet</p>
        <p className="text-foreground/75 text-[13px] leading-relaxed">{setup.installNote}</p>
      </div>

      <div className="flex flex-wrap items-center gap-3">
        <Button
          type="button"
          variant="outline"
          size="sm"
          data-slot="onboarding-install-cli"
          onClick={() => onInstallTool(setup.softwareCategory)}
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
            onClick={onToggleManualInstall}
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
